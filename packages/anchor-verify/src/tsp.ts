// RFC 3161 Time-Stamp Protocol: request builder, response parser, token verifier.
// Pure and synchronous; usable in browsers (the verifier verifier) and in the anchor service.

import {
  type Der,
  DerError,
  TAG,
  children,
  decodeBoolean,
  decodeInteger,
  decodeOid,
  decodeSmallInt,
  decodeString,
  decodeTime,
  encodeBoolean,
  encodeNull,
  encodeOctetString,
  encodeOid,
  encodeSequence,
  encodeTlv,
  encodeUnsignedInteger,
  expectTag,
  parseDer,
  seq,
  timeText,
} from './der.js';
import { bytesEqual, toHex } from './bytes.js';
import { HASH_OIDS, HASH_OID_BY_NAME, type HashName, hash } from './hash.js';
import { parseAlgId, verifySignature } from './pkix.js';
import { type Certificate, OID_EKU_TIMESTAMPING, nameToString, parseCertificate, validateChain } from './x509.js';

export const OID = {
  signedData: '1.2.840.113549.1.7.2',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificate: '1.2.840.113549.1.9.16.2.12',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
} as const;

// ---------------------------------------------------------------------------------------------
// Request

export interface TimeStampRequestOptions {
  hashAlg?: HashName; // algorithm that produced `digest` (default sha256)
  nonce?: Uint8Array; // big-endian, positive; default: none (caller supplies random bytes)
  certReq?: boolean; // default true: ask TSA to include its certificate
  policy?: string; // reqPolicy OID
}

/** DER TimeStampReq (RFC 3161 §2.4.1) for an already-computed digest. */
export function buildTimeStampReq(digest: Uint8Array, opts: TimeStampRequestOptions = {}): Uint8Array {
  const h = opts.hashAlg ?? 'sha256';
  const parts = [
    encodeTlv(TAG.INTEGER, Uint8Array.of(1)),
    encodeSequence(encodeSequence(encodeOid(HASH_OID_BY_NAME[h]), encodeNull()), encodeOctetString(digest)),
  ];
  if (opts.policy) parts.push(encodeOid(opts.policy));
  if (opts.nonce) parts.push(encodeUnsignedInteger(opts.nonce));
  if (opts.certReq ?? true) parts.push(encodeBoolean(true));
  return encodeSequence(...parts);
}

// ---------------------------------------------------------------------------------------------
// Response

export const PKI_STATUS = ['granted', 'grantedWithMods', 'rejection', 'waiting', 'revocationWarning', 'revocationNotification'] as const;
export type PkiStatus = (typeof PKI_STATUS)[number];

const FAIL_INFO = [
  'badAlg', // 0
  '', 'badRequest', // 2
  '', '', 'badDataFormat', // 5
  '', '', '', '', '', '', '', '', 'timeNotAvailable', // 14
  'unacceptedPolicy', // 15
  'unacceptedExtension', // 16
  'addInfoNotAvailable', // 17
  '', '', '', '', '', '', '', 'systemFailure', // 25
];

export interface TimeStampResponse {
  status: PkiStatus;
  statusText: string[];
  failInfo: string[];
  /** DER ContentInfo (TimeStampToken), when granted. */
  token?: Uint8Array;
}

export function parseTimeStampResp(der: Uint8Array): TimeStampResponse {
  const c = seq(parseDer(der), 'TimeStampResp');
  const si = seq(c[0], 'PKIStatusInfo');
  const code = decodeSmallInt(si[0]!);
  const status = PKI_STATUS[code];
  if (!status) throw new DerError(`unknown PKIStatus ${code}`);
  const out: TimeStampResponse = { status, statusText: [], failInfo: [] };
  for (const x of si.slice(1)) {
    if (x.tag === TAG.SEQUENCE) out.statusText = children(x).map(decodeString);
    else if (x.tag === TAG.BIT_STRING) {
      const unused = x.value[0] ?? 0;
      const bytes = x.value.subarray(1);
      for (let i = 0; i < bytes.length * 8 - unused; i++) {
        if ((bytes[i >> 3]! >> (7 - (i & 7))) & 1) out.failInfo.push(FAIL_INFO[i] || `bit${i}`);
      }
    }
  }
  if (c[1]) out.token = c[1].raw;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Token

export interface TstInfo {
  policy: string;
  hashAlg: HashName | string;
  hashedMessage: Uint8Array;
  serialHex: string;
  genTime: Date;
  /** GeneralizedTime exactly as encoded. */
  genTimeText: string;
  accuracyMs?: number;
  ordering: boolean;
  nonceHex?: string;
  tsaName?: string;
}

export interface ParsedToken {
  tstInfo: TstInfo;
  tstInfoDer: Uint8Array;
  certificates: Certificate[];
  signer: {
    sidIssuerSerial?: { issuerRaw: Uint8Array; serialRaw: Uint8Array };
    sidKeyId?: Uint8Array;
    digestAlg: HashName | string;
    signedAttrsRaw?: Uint8Array;
    attrs: Map<string, Der[]>;
    sigAlg: ReturnType<typeof parseAlgId>;
    signature: Uint8Array;
  };
}

/** Accepts a TimeStampToken (ContentInfo) or a whole TimeStampResp. */
export function parseTimeStampToken(input: Uint8Array): ParsedToken {
  let ci = parseDer(input);
  let top = seq(ci, 'ContentInfo');
  if (top[0]?.tag === TAG.SEQUENCE) {
    // TimeStampResp: SEQUENCE { PKIStatusInfo, token }
    const resp = parseTimeStampResp(input);
    if (!resp.token) throw new DerError(`TimeStampResp has no token (status ${resp.status})`);
    ci = parseDer(resp.token);
    top = seq(ci, 'ContentInfo');
  }
  if (decodeOid(top[0]!) !== OID.signedData) throw new DerError('token is not CMS SignedData');
  const sd = seq(children(expectTag(top[1], 0xa0, 'content'))[0], 'SignedData');
  let i = 1; // version
  i++; // digestAlgorithms
  const encap = seq(sd[i++], 'EncapsulatedContentInfo');
  if (decodeOid(encap[0]!) !== OID.tstInfo) throw new DerError('eContentType is not id-ct-TSTInfo');
  const eContent = expectTag(children(expectTag(encap[1], 0xa0, 'eContent'))[0], TAG.OCTET_STRING, 'eContent');
  const tstInfoDer = eContent.value;
  const certificates: Certificate[] = [];
  if (sd[i]?.tag === 0xa0) {
    for (const c of children(sd[i]!)) if (c.tag === TAG.SEQUENCE) certificates.push(parseCertificate(c.raw));
    i++;
  }
  if (sd[i]?.tag === 0xa1) i++; // crls
  const signerInfos = children(expectTag(sd[i], TAG.SET, 'signerInfos'));
  if (signerInfos.length !== 1) throw new DerError(`expected exactly one SignerInfo, got ${signerInfos.length}`);
  const s = seq(signerInfos[0], 'SignerInfo');
  let j = 1;
  const sid = s[j++]!;
  const signer: ParsedToken['signer'] = {
    digestAlg: '',
    attrs: new Map(),
    sigAlg: { oid: '' },
    signature: new Uint8Array(),
  };
  if (sid.tag === TAG.SEQUENCE) {
    const [iss, ser] = children(sid);
    signer.sidIssuerSerial = { issuerRaw: iss!.raw, serialRaw: expectTag(ser, TAG.INTEGER, 'serial').value };
  } else if (sid.tag === 0x80) signer.sidKeyId = sid.value;
  else throw new DerError('bad SignerIdentifier');
  const dAlg = parseAlgId(s[j++]).oid;
  signer.digestAlg = HASH_OIDS[dAlg] ?? dAlg;
  if (s[j]?.tag === 0xa0) {
    const attrsNode = s[j++]!;
    // Signature is over the DER of SET OF Attribute (tag 0x31), not the [0] IMPLICIT tag.
    const raw = attrsNode.raw.slice();
    raw[0] = TAG.SET;
    signer.signedAttrsRaw = raw;
    for (const a of children(attrsNode)) {
      const [t, vals] = children(a);
      const oid = decodeOid(t!);
      if (signer.attrs.has(oid)) throw new DerError(`duplicate signed attribute ${oid}`);
      signer.attrs.set(oid, children(expectTag(vals, TAG.SET, 'attrValues')));
    }
  }
  signer.sigAlg = parseAlgId(s[j++]);
  signer.signature = expectTag(s[j++], TAG.OCTET_STRING, 'signature').value;
  return { tstInfo: parseTstInfo(tstInfoDer), tstInfoDer, certificates, signer };
}

function parseTstInfo(der: Uint8Array): TstInfo {
  const c = seq(parseDer(der), 'TSTInfo');
  if (decodeSmallInt(c[0]!) !== 1) throw new DerError('unsupported TSTInfo version');
  const mi = seq(c[2], 'MessageImprint');
  const hOid = parseAlgId(mi[0]).oid;
  const gen = c[4]!;
  expectTag(gen, TAG.GENERALIZED_TIME, 'genTime');
  const out: TstInfo = {
    policy: decodeOid(c[1]!),
    hashAlg: HASH_OIDS[hOid] ?? hOid,
    hashedMessage: expectTag(mi[1], TAG.OCTET_STRING, 'hashedMessage').value,
    serialHex: toHex(expectTag(c[3], TAG.INTEGER, 'serialNumber').value),
    genTime: decodeTime(gen),
    genTimeText: timeText(gen),
    ordering: false,
  };
  for (const x of c.slice(5)) {
    if (x.tag === TAG.SEQUENCE) {
      let ms = 0;
      for (const a of children(x)) {
        if (a.tag === TAG.INTEGER) ms += Number(decodeInteger(a)) * 1000;
        else if (a.tag === 0x80) ms += intFromBytes(a.value);
        else if (a.tag === 0x81) ms += intFromBytes(a.value) / 1000;
      }
      out.accuracyMs = ms;
    } else if (x.tag === TAG.BOOLEAN) out.ordering = decodeBoolean(x);
    else if (x.tag === TAG.INTEGER) out.nonceHex = normHex(toHex(x.value));
    else if (x.tag === 0xa0) out.tsaName = describeGeneralName(children(x)[0]!);
  }
  return out;
}

function intFromBytes(b: Uint8Array): number {
  let n = 0;
  for (const x of b) n = n * 256 + x;
  return n;
}

function normHex(h: string): string {
  const s = h.replace(/^(00)+/, '');
  return s === '' ? '00' : s;
}

function describeGeneralName(g: Der): string {
  if (g.tag === 0xa4) {
    try {
      // directoryName: [4] EXPLICIT Name
      return nameToString(children(g)[0]!);
    } catch {
      return 'directoryName';
    }
  }
  return decodeString(g);
}

// ---------------------------------------------------------------------------------------------
// Verification

export type CheckStatus = 'pass' | 'fail' | 'not_checked' | 'untrusted';

export interface TimestampVerification {
  /**
   * pass: every check passed and the signer chains to a supplied trust anchor.
   * fail: at least one check failed (token is not acceptable evidence for `expectedDigest`).
   * indeterminate: cryptographically consistent, but no trust anchor was supplied, or the chain
   *   ends at a root that is not a supplied anchor (checks.chain = 'untrusted'), so the TSA
   *   identity is unproven. The the verifier verifier must not report this as pass.
   */
  status: 'pass' | 'fail' | 'indeterminate';
  checks: {
    parse: CheckStatus;
    messageImprint: CheckStatus;
    nonce: CheckStatus;
    signedAttributes: CheckStatus;
    signerCertBinding: CheckStatus;
    signature: CheckStatus;
    extendedKeyUsage: CheckStatus;
    chain: CheckStatus;
    revocation: 'not_checked';
  };
  /** Time asserted by the TSA ("not later than"). */
  genTime?: string;
  genTimeText?: string;
  accuracyMs?: number;
  policy?: string;
  serialHex?: string;
  nonceHex?: string;
  tsaSubject?: string;
  tsaCertFingerprint?: string;
  chainSubjects?: string[];
  errors: string[];
  warnings: string[];
}

export interface VerifyTimestampOptions {
  /** Trust anchors (DER certificates). Without them the result is at best 'indeterminate'. */
  trustAnchors?: Uint8Array[];
  /** Extra certificates (e.g. proof bundle `timestamps[].chain`) used as intermediates. */
  extraCerts?: Uint8Array[];
  /** Expected nonce (big-endian bytes) when verifying a fresh response. */
  expectedNonce?: Uint8Array;
  /** Hash algorithm of expectedDigest (default sha256). */
  hashAlg?: HashName;
}

/**
 * Verify an RFC 3161 TimeStampToken (or TimeStampResp) against `expectedDigest`
 * (for ADR Ledger: the 32-byte STH / region-tree root hash, spec 04 §3 item 6).
 * Never throws; all problems are reported in `errors`.
 */
export function verifyTimestampToken(
  token: Uint8Array,
  expectedDigest: Uint8Array,
  options: VerifyTimestampOptions = {},
): TimestampVerification {
  const r: TimestampVerification = {
    status: 'fail',
    checks: {
      parse: 'not_checked',
      messageImprint: 'not_checked',
      nonce: 'not_checked',
      signedAttributes: 'not_checked',
      signerCertBinding: 'not_checked',
      signature: 'not_checked',
      extendedKeyUsage: 'not_checked',
      chain: 'not_checked',
      revocation: 'not_checked',
    },
    errors: [],
    warnings: [],
  };
  let p: ParsedToken;
  try {
    p = parseTimeStampToken(token);
    r.checks.parse = 'pass';
  } catch (e) {
    r.checks.parse = 'fail';
    r.errors.push(`token parse error: ${(e as Error).message}`);
    return r;
  }
  const t = p.tstInfo;
  Object.assign(r, {
    genTime: t.genTime.toISOString(),
    genTimeText: t.genTimeText,
    accuracyMs: t.accuracyMs,
    policy: t.policy,
    serialHex: t.serialHex,
    nonceHex: t.nonceHex,
  });

  // 1. message imprint
  const wantAlg = options.hashAlg ?? 'sha256';
  if (t.hashAlg !== wantAlg) {
    r.checks.messageImprint = 'fail';
    r.errors.push(`message imprint algorithm is ${t.hashAlg}, expected ${wantAlg}`);
  } else if (!bytesEqual(t.hashedMessage, expectedDigest)) {
    r.checks.messageImprint = 'fail';
    r.errors.push(`message imprint ${toHex(t.hashedMessage)} does not match expected digest ${toHex(expectedDigest)}`);
  } else r.checks.messageImprint = 'pass';

  // 2. nonce
  if (options.expectedNonce) {
    const want = normHex(toHex(options.expectedNonce));
    if (t.nonceHex === want) r.checks.nonce = 'pass';
    else {
      r.checks.nonce = 'fail';
      r.errors.push(`nonce mismatch: token ${t.nonceHex ?? '(none)'}, request ${want}`);
    }
  }

  // 3. signed attributes
  const s = p.signer;
  let digestAlg: HashName | undefined;
  if (!s.signedAttrsRaw) {
    r.checks.signedAttributes = 'fail';
    r.errors.push('SignerInfo has no signed attributes (RFC 3161 requires ESS signing-certificate)');
  } else {
    const errs: string[] = [];
    const ct = s.attrs.get(OID.contentType);
    if (!ct || ct.length !== 1 || decodeOid(ct[0]!) !== OID.tstInfo) errs.push('content-type attribute is not id-ct-TSTInfo');
    digestAlg = (Object.values(HASH_OIDS) as string[]).includes(s.digestAlg) ? (s.digestAlg as HashName) : undefined;
    if (!digestAlg) errs.push(`unsupported digest algorithm ${s.digestAlg}`);
    const md = s.attrs.get(OID.messageDigest);
    if (!md || md.length !== 1) errs.push('message-digest attribute missing');
    else if (digestAlg && !bytesEqual(expectTag(md[0], TAG.OCTET_STRING, 'messageDigest').value, hash(digestAlg, p.tstInfoDer))) {
      errs.push('message-digest attribute does not match TSTInfo (token content altered)');
    }
    if (digestAlg === 'sha1') r.warnings.push('SignerInfo uses SHA-1 digest');
    r.checks.signedAttributes = errs.length ? 'fail' : 'pass';
    r.errors.push(...errs);
  }

  // 4. locate signer certificate
  const extra: Certificate[] = [];
  for (const d of options.extraCerts ?? []) {
    try {
      extra.push(parseCertificate(d));
    } catch (e) {
      r.warnings.push(`ignored unparsable extra certificate: ${(e as Error).message}`);
    }
  }
  const anchors: Certificate[] = [];
  for (const d of options.trustAnchors ?? []) {
    try {
      anchors.push(parseCertificate(d));
    } catch (e) {
      r.errors.push(`unparsable trust anchor: ${(e as Error).message}`);
    }
  }
  const pool = [...p.certificates, ...extra];
  const signerCert = pool.find((c) =>
    s.sidIssuerSerial
      ? bytesEqual(c.issuerRaw, s.sidIssuerSerial.issuerRaw) && bytesEqual(c.serialRaw, s.sidIssuerSerial.serialRaw)
      : !!c.subjectKeyId && !!s.sidKeyId && bytesEqual(c.subjectKeyId, s.sidKeyId),
  );
  if (!signerCert) {
    r.checks.signature = 'fail';
    r.errors.push('signer certificate not found in token or supplied chain');
    return finish(r);
  }
  r.tsaSubject = signerCert.subject;
  r.tsaCertFingerprint = signerCert.fingerprint;

  // 5. ESS signing-certificate binding (prevents certificate substitution)
  const v2 = s.attrs.get(OID.signingCertificateV2);
  const v1 = s.attrs.get(OID.signingCertificate);
  try {
    if (v2) {
      const certs = seq(seq(v2[0], 'SigningCertificateV2')[0], 'certs');
      const first = seq(certs[0], 'ESSCertIDv2');
      let k = 0;
      let h: HashName = 'sha256';
      if (first[0]!.tag === TAG.SEQUENCE) {
        const oid = parseAlgId(first[k++]).oid;
        const hn = HASH_OIDS[oid];
        if (!hn) throw new Error(`unsupported ESSCertIDv2 hash ${oid}`);
        h = hn;
      }
      const certHash = expectTag(first[k], TAG.OCTET_STRING, 'certHash').value;
      if (!bytesEqual(certHash, hash(h, signerCert.der))) throw new Error('ESS signing-certificate-v2 hash does not match signer certificate');
      r.checks.signerCertBinding = 'pass';
    } else if (v1) {
      const certs = seq(seq(v1[0], 'SigningCertificate')[0], 'certs');
      const first = seq(certs[0], 'ESSCertID');
      const certHash = expectTag(first[0], TAG.OCTET_STRING, 'certHash').value;
      if (!bytesEqual(certHash, hash('sha1', signerCert.der))) throw new Error('ESS signing-certificate hash does not match signer certificate');
      r.checks.signerCertBinding = 'pass';
    } else throw new Error('no ESS signing-certificate attribute');
  } catch (e) {
    r.checks.signerCertBinding = 'fail';
    r.errors.push((e as Error).message);
  }

  // 6. CMS signature
  if (s.signedAttrsRaw && digestAlg) {
    const v = verifySignature(signerCert.publicKey, s.sigAlg, s.signedAttrsRaw, s.signature, digestAlg);
    if (v.ok) r.checks.signature = 'pass';
    else {
      r.checks.signature = 'fail';
      r.errors.push(`TSA signature invalid${v.error ? `: ${v.error}` : ''}`);
    }
  } else r.checks.signature = 'fail';

  // 7. EKU
  if (!signerCert.eku || !signerCert.eku.oids.includes(OID_EKU_TIMESTAMPING)) {
    r.checks.extendedKeyUsage = 'fail';
    r.errors.push('signer certificate lacks extendedKeyUsage id-kp-timeStamping');
  } else {
    r.checks.extendedKeyUsage = 'pass';
    if (!signerCert.eku.critical) r.warnings.push('timeStamping EKU is not marked critical (RFC 3161 §2.3)');
    if (signerCert.eku.oids.length !== 1) r.warnings.push('signer certificate has EKUs besides timeStamping');
  }

  // 8. chain (at genTime)
  if (anchors.length === 0) {
    r.checks.chain = 'not_checked';
    r.warnings.push('no trust anchors supplied: TSA identity not established');
    if (signerCert.notBefore > t.genTime || signerCert.notAfter < t.genTime) {
      r.checks.chain = 'fail';
      r.errors.push(`TSA certificate not valid at genTime ${t.genTime.toISOString()}`);
    }
  } else {
    const ch = validateChain(signerCert, pool, anchors, t.genTime);
    r.chainSubjects = ch.path.map((c) => c.subject);
    if (ch.untrustedRoot) {
      // Cryptographically consistent but issued under a root the verifier does not trust:
      // the TSA's identity is unproven (indeterminate), not evidence of alteration.
      r.checks.chain = 'untrusted';
      r.warnings.push(...ch.errors);
    } else {
      r.checks.chain = ch.ok ? 'pass' : 'fail';
      r.errors.push(...ch.errors);
    }
  }
  return finish(r);
}

function finish(r: TimestampVerification): TimestampVerification {
  const c = r.checks;
  if (r.errors.length > 0 || Object.values(c).includes('fail')) r.status = 'fail';
  else if (c.chain === 'pass') r.status = 'pass';
  else r.status = 'indeterminate';
  return r;
}

/** Convenience: hex helpers for callers holding hex root hashes. */
export function digestFromHex(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('expected 64 lowercase hex chars');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
