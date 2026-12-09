// X.509 certificate parsing and path validation (RFC 5280 subset adequate for TSA chains).

import {
  type Der,
  TAG,
  children,
  decodeBitString,
  decodeBoolean,
  decodeNamedBits,
  decodeOid,
  decodeString,
  decodeTime,
  expectTag,
  parseDer,
  seq,
} from './der.js';
import { type AlgorithmIdentifier, type PublicKey, parseAlgId, parseSpki, verifySignature } from './pkix.js';
import { bytesEqual, toHex } from './bytes.js';
import { sha256 } from './hash.js';

export const OID_EKU_TIMESTAMPING = '1.3.6.1.5.5.7.3.8';

export interface Certificate {
  der: Uint8Array;
  tbs: Uint8Array;
  serialHex: string;
  serialRaw: Uint8Array;
  issuerRaw: Uint8Array;
  subjectRaw: Uint8Array;
  issuer: string;
  subject: string;
  notBefore: Date;
  notAfter: Date;
  spkiRaw: Uint8Array;
  publicKey: PublicKey;
  sigAlg: AlgorithmIdentifier;
  signature: Uint8Array;
  isCA: boolean;
  keyUsage?: boolean[];
  eku?: { oids: string[]; critical: boolean };
  subjectKeyId?: Uint8Array;
  authorityKeyId?: Uint8Array;
  /** basicConstraints pathLenConstraint (RFC 5280 §4.2.1.9), when present. */
  pathLen?: number;
  /** Critical extensions this parser does not process (RFC 5280 §4.2: such a certificate MUST be rejected). */
  unknownCriticalExtensions?: string[];
  /** SHA-256 of DER, hex. */
  fingerprint: string;
}

const NAME_ATTRS: Record<string, string> = {
  '2.5.4.3': 'CN',
  '2.5.4.6': 'C',
  '2.5.4.7': 'L',
  '2.5.4.8': 'ST',
  '2.5.4.10': 'O',
  '2.5.4.11': 'OU',
  '2.5.4.5': 'serialNumber',
  '2.5.4.97': 'organizationIdentifier',
  '1.2.840.113549.1.9.1': 'emailAddress',
};

export function nameToString(name: Der): string {
  const parts: string[] = [];
  for (const rdn of children(expectTag(name, TAG.SEQUENCE, 'Name'))) {
    for (const atv of children(rdn)) {
      const [t, v] = children(atv);
      const oid = decodeOid(t!);
      parts.push(`${NAME_ATTRS[oid] ?? oid}=${decodeString(v!)}`);
    }
  }
  return parts.join(', ');
}

export function parseCertificate(der: Uint8Array): Certificate {
  const top = parseDer(der);
  const [tbsNode, sigAlgNode, sigNode] = seq(top, 'Certificate');
  const tbs = seq(tbsNode, 'TBSCertificate');
  let i = 0;
  if (tbs[0]!.tag === 0xa0) i++; // version
  const serial = expectTag(tbs[i++], TAG.INTEGER, 'serialNumber');
  i++; // signature alg (inner) - must match outer; checked below
  const issuer = tbs[i++]!;
  const validity = seq(tbs[i++], 'Validity');
  const subject = tbs[i++]!;
  const spki = tbs[i++]!;
  const cert: Certificate = {
    der,
    tbs: tbsNode!.raw,
    serialHex: toHex(serial.value),
    serialRaw: serial.value,
    issuerRaw: issuer.raw,
    subjectRaw: subject.raw,
    issuer: nameToString(issuer),
    subject: nameToString(subject),
    notBefore: decodeTime(validity[0]!),
    notAfter: decodeTime(validity[1]!),
    spkiRaw: spki.raw,
    publicKey: parseSpki(spki),
    sigAlg: parseAlgId(sigAlgNode),
    signature: decodeBitString(sigNode!),
    isCA: false,
    fingerprint: toHex(sha256(der)),
  };
  const innerAlg = tbs[tbsNode!.tag === 0x30 && tbs[0]!.tag === 0xa0 ? 2 : 1]!;
  if (!bytesEqual(innerAlg.raw, sigAlgNode!.raw)) throw new Error('certificate signature algorithm mismatch');
  for (; i < tbs.length; i++) {
    if (tbs[i]!.tag !== 0xa3) continue;
    for (const ext of seq(children(tbs[i]!)[0], 'Extensions').map((e) => children(e))) {
      const oid = decodeOid(ext[0]!);
      const critical = ext.length === 3 ? decodeBoolean(ext[1]!) : false;
      const value = parseDer(expectTag(ext[ext.length - 1], TAG.OCTET_STRING, 'extnValue').value);
      switch (oid) {
        case '2.5.29.19': {
          const bc = children(value);
          cert.isCA = bc[0]?.tag === TAG.BOOLEAN ? decodeBoolean(bc[0]) : false;
          const pl = bc.find((c) => c.tag === TAG.INTEGER);
          if (pl) cert.pathLen = decodePathLen(pl.value);
          break;
        }
        case '2.5.29.15':
          cert.keyUsage = decodeNamedBits(value);
          break;
        case '2.5.29.37':
          cert.eku = { oids: children(value).map(decodeOid), critical };
          break;
        case '2.5.29.14':
          cert.subjectKeyId = expectTag(value, TAG.OCTET_STRING, 'SKI').value;
          break;
        case '2.5.29.35': {
          const kid = children(value).find((c) => c.tag === 0x80);
          if (kid) cert.authorityKeyId = kid.value;
          break;
        }
        default:
          if (critical && !RECOGNIZED_EXTENSIONS.has(oid)) (cert.unknownCriticalExtensions ??= []).push(oid);
          break;
      }
    }
  }
  return cert;
}

/**
 * Extensions this module either processes (basicConstraints, keyUsage, extKeyUsage, SKI, AKI) or that carry no
 * path-validation semantics for a TSA chain verified without policy constraints (certificatePolicies, SAN, IAN,
 * CRL distribution points, AIA). Any other extension marked critical makes the certificate unusable here.
 */
const RECOGNIZED_EXTENSIONS = new Set([
  '2.5.29.19', '2.5.29.15', '2.5.29.37', '2.5.29.14', '2.5.29.35',
  '2.5.29.32', '2.5.29.17', '2.5.29.18', '2.5.29.31', '1.3.6.1.5.5.7.1.1',
]);

function decodePathLen(v: Uint8Array): number {
  if (!v.length || v.length > 4 || (v[0]! & 0x80) !== 0) return -1; // negative or absurd → invalid
  let n = 0;
  for (const b of v) n = n * 256 + b;
  return n;
}

/** keyUsage bit 5 (RFC 5280 §4.2.1.3). */
const KU_KEY_CERT_SIGN = 5;

/**
 * RFC 5280 §6.1.4 checks for a certificate used as an issuer (CA) at `caIndex` in a leaf-first path, or for any
 * certificate (`unknownCriticalExtensions`). Returns problems (empty = acceptable). Trust anchors are exempt from
 * the CA checks (RFC 5280 §6.1.1(d): anchor constraints are out of band) except that, when an anchor carries a
 * keyUsage extension, it must allow keyCertSign.
 */
export function issuerConstraintProblems(cert: Certificate, caIndex: number, isAnchor: boolean): string[] {
  const p: string[] = [];
  if (cert.unknownCriticalExtensions?.length) {
    p.push(`certificate "${cert.subject}" has unrecognized critical extension(s) ${cert.unknownCriticalExtensions.join(', ')}`);
  }
  if (caIndex <= 0) return p;
  if (cert.keyUsage && !cert.keyUsage[KU_KEY_CERT_SIGN]) p.push(`certificate "${cert.subject}" is used as an issuer but its keyUsage lacks keyCertSign`);
  if (isAnchor) return p;
  if (!cert.isCA) p.push(`certificate "${cert.subject}" is used as an issuer but basicConstraints cA is not TRUE`);
  if (!cert.keyUsage) p.push(`certificate "${cert.subject}" is used as an issuer but has no keyUsage extension (keyCertSign required)`);
  if (cert.pathLen !== undefined) {
    // intermediates strictly between the leaf and this certificate (RFC 5280 §6.1.4(l)/(m))
    const below = caIndex - 1;
    if (cert.pathLen < 0) p.push(`certificate "${cert.subject}" has an invalid pathLenConstraint`);
    else if (below > cert.pathLen) p.push(`certificate "${cert.subject}" pathLenConstraint ${cert.pathLen} exceeded (${below} intermediate CA certificate(s) below it)`);
  }
  return p;
}

export function sameEntity(a: Certificate, b: Certificate): boolean {
  return bytesEqual(a.subjectRaw, b.subjectRaw) && bytesEqual(a.spkiRaw, b.spkiRaw);
}

export interface ChainResult {
  ok: boolean;
  /** The only problem is that the path ends at a certificate that is not a supplied trust anchor. */
  untrustedRoot?: boolean;
  /** Leaf first, ending with the trust anchor. */
  path: Certificate[];
  errors: string[];
}

/**
 * Build and validate a path from `leaf` to one of `anchors`, using `pool` as intermediates.
 * Validity is checked at `at` (the timestamp's genTime: a TSA token stays valid after the
 * TSA certificate expires, as long as it was issued while the certificate was valid).
 * Revocation is not checked (offline); callers report that limitation.
 */
export function validateChain(leaf: Certificate, pool: Certificate[], anchors: Certificate[], at: Date): ChainResult {
  const errors: string[] = [];
  const path: Certificate[] = [leaf];
  let cur = leaf;
  for (let depth = 0; depth < 8; depth++) {
    if (cur.notBefore > at || cur.notAfter < at) {
      errors.push(
        `certificate "${cur.subject}" not valid at ${at.toISOString()} (valid ${cur.notBefore.toISOString()} .. ${cur.notAfter.toISOString()})`,
      );
      return { ok: false, path, errors };
    }
    const curIsAnchor = anchors.some((a) => sameEntity(a, cur));
    if (depth > 0 && !cur.isCA) {
      errors.push(`certificate "${cur.subject}" is used as an issuer but is not a CA`);
      return { ok: false, path, errors };
    }
    const constraint = issuerConstraintProblems(cur, depth, curIsAnchor);
    if (constraint.length) {
      errors.push(...constraint);
      return { ok: false, path, errors };
    }
    if (curIsAnchor) return { ok: errors.length === 0, path, errors };
    const signedBy = (issuer: Certificate) =>
      bytesEqual(issuer.subjectRaw, cur.issuerRaw) && verifySignature(issuer.publicKey, cur.sigAlg, cur.tbs, cur.signature).ok;
    const anchor = anchors.find(signedBy);
    if (anchor) {
      if (anchor.notBefore > at || anchor.notAfter < at) {
        errors.push(`trust anchor "${anchor.subject}" not valid at ${at.toISOString()}`);
        return { ok: false, path: [...path, anchor], errors };
      }
      const ac = issuerConstraintProblems(anchor, depth + 1, true);
      if (ac.length) {
        errors.push(...ac);
        return { ok: false, path: [...path, anchor], errors };
      }
      return { ok: true, path: [...path, anchor], errors };
    }
    const next = pool.find((c) => !path.includes(c) && !sameEntity(c, cur) && signedBy(c));
    if (!next) {
      const issuerKnown = pool.some((c) => bytesEqual(c.subjectRaw, cur.issuerRaw)) || anchors.some((c) => bytesEqual(c.subjectRaw, cur.issuerRaw));
      const selfSigned = bytesEqual(cur.issuerRaw, cur.subjectRaw) && verifySignature(cur.publicKey, cur.sigAlg, cur.tbs, cur.signature).ok;
      if (selfSigned || !issuerKnown) {
        errors.push(`no trusted path: "${selfSigned ? cur.subject : cur.issuer}" is not a supplied trust anchor`);
        return { ok: false, untrustedRoot: true, path, errors };
      }
      errors.push(`signature of certificate "${cur.subject}" does not verify under its issuer "${cur.issuer}"`);
      return { ok: false, path, errors };
    }
    path.push(next);
    cur = next;
  }
  errors.push('chain too long');
  return { ok: false, path, errors };
}
