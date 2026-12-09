import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalize } from './jcs.js';
import { concatBytes, fromB64url, toB64url, toHex, utf8 } from './encoding.js';
import { sha256 } from './hash.js';

export const SPEC_ID = 'adr-ledger/0.1' as const;
export type SignatureKind = 'submission' | 'receipt' | 'sth' | 'log_head';

export interface SignatureObject {
  key_id: string;
  alg: 'Ed25519';
  value: string; // base64url, 64 bytes
}

/** signing_input(kind, obj) = UTF-8("adr-ledger/0.1/" + kind + "\n") || JCS(NFC(obj))  (spec 02 §2) */
export function signingInput(kind: SignatureKind, obj: unknown): Uint8Array {
  return concatBytes(utf8(`${SPEC_ID}/${kind}\n`), canonicalize(obj));
}

/** Signing abstraction. Software Ed25519 in development; HSM/KMS implementations plug in here. */
export interface Signer {
  readonly keyId: string;
  readonly alg: 'Ed25519';
  readonly publicKey: Uint8Array;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export class SoftwareEd25519Signer implements Signer {
  readonly alg = 'Ed25519' as const;
  readonly publicKey: Uint8Array;
  constructor(
    readonly keyId: string,
    private readonly secretKey: Uint8Array,
  ) {
    if (secretKey.length !== 32) throw new Error('Ed25519 secret key must be 32 bytes');
    this.publicKey = ed25519.getPublicKey(secretKey);
  }
  static generate(keyId: string): SoftwareEd25519Signer {
    return new SoftwareEd25519Signer(keyId, ed25519.utils.randomSecretKey());
  }
  async sign(message: Uint8Array): Promise<Uint8Array> {
    return ed25519.sign(message, this.secretKey);
  }
  exportSecret(): Uint8Array {
    return this.secretKey.slice();
  }
}

export async function signObject(signer: Signer, kind: SignatureKind, obj: unknown): Promise<SignatureObject> {
  const sig = await signer.sign(signingInput(kind, obj));
  return { key_id: signer.keyId, alg: 'Ed25519', value: toB64url(sig) };
}

export function verifyObject(publicKey: Uint8Array, kind: SignatureKind, obj: unknown, sig: SignatureObject): boolean {
  if (sig.alg !== 'Ed25519') return false;
  let sigBytes: Uint8Array;
  try {
    sigBytes = fromB64url(sig.value);
  } catch {
    return false;
  }
  if (sigBytes.length !== 64 || publicKey.length !== 32) return false;
  try {
    return ed25519.verify(sigBytes, signingInput(kind, obj), publicKey);
  } catch {
    return false;
  }
}

export function publicKeyFromSecret(secret: Uint8Array): Uint8Array {
  return ed25519.getPublicKey(secret);
}

export function keyFingerprint(publicKey: Uint8Array): string {
  return toHex(sha256(publicKey));
}

export function isValidEd25519PublicKey(pk: Uint8Array): boolean {
  if (pk.length !== 32) return false;
  try {
    ed25519.Point.fromBytes(pk);
    return true;
  } catch {
    return false;
  }
}
