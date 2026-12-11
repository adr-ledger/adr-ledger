// Evidence certificate (存證證明書) — spec 06 (the tenant console addendum; additive, no change to v0.1 definitions 01–05).
//
// ADR Ledger certificate is signed by ADR Ledger's LOG key in its own signature domain:
//   signing input = UTF-8("adr-ledger/0.1/certificate\n") || JCS(NFC(payload))
//   content_hash  = SHA-256( JCS(NFC(payload.content)) )           (hex)
// `payload.content` (claims, coverage, proof bundles, fixed "not proven" clauses) is a pure function of the evidence
// state and the requested subject: it never contains applicant data, so two parties applying for the same records
// under the same evidence state receive byte-identical content (一視同仁出證). Applicant and issuance time live in
// `payload.issuance`; the custody history (調閱歷程) at issuance lives in `payload.custody`.

import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalize } from './jcs.js';
import { concatBytes, fromB64url, toB64url, toHex, utf8 } from './encoding.js';
import { sha256 } from './hash.js';
import { SPEC_ID, type SignatureObject, type Signer } from './sign.js';

export const CERTIFICATE_SIGNATURE_KIND = 'certificate' as const;
/** Signature domain: "adr-ledger/0.1/certificate". */
export const CERTIFICATE_SIGNATURE_DOMAIN = `${SPEC_ID}/${CERTIFICATE_SIGNATURE_KIND}` as const;
/** Template id of the Taiwan certificate (the US FRE 902 three-in-one template is reserved, fields only). */
export const CERTIFICATE_TEMPLATE_TW = 'tw/0.1' as const;

/** 裁決三態: 紀錄支持／紀錄矛盾／不可判定. Missing records are always 'undeterminable'. */
export const CLAIM_VERDICTS = ['supported', 'contradicted', 'undeterminable'] as const;
export type ClaimVerdict = (typeof CLAIM_VERDICTS)[number];
export const CLAIM_VERDICT_LABELS_ZH: Record<ClaimVerdict, string> = {
  supported: '紀錄支持',
  contradicted: '紀錄矛盾',
  undeterminable: '不可判定',
};

/**
 * Fixed 「ADR Ledger 不證明什麼」 clauses . Every certificate carries them verbatim; the first three are
 * the ones the the tenant console brief names explicitly (content true / unsubmitted actions / responsibility).
 */
export const NOT_PROVEN_CLAUSES_ZH = [
  '本證明書不證明紀錄所對應原文之內容當初為真，亦不證明動作合法或在授權範圍內。',
  '本證明書不證明未送交 ADR Ledger 之動作不存在；ADR Ledger 僅持有客戶提交之紀錄，「查無紀錄」不等於「未發生」。',
  '本證明書不認定任何一方之責任歸屬，ADR Ledger 不就爭議之是非表示意見。',
  '本證明書不證明紀錄係代理人實際行為之忠實擷取：ADR Ledger 僅驗證提交者持有登錄之簽章金鑰；客戶端於送交前偽造或替換紀錄，ADR Ledger 無法偵測。',
  '本證明書不證明客戶端時鐘正確；所載時間除另有標示外均為 ADR Ledger 收件時鐘或外部時戳之「不晚於」時間。',
  '本證明書不證明紀錄「完整」；完整性主張須以 ADR Ledger 以外、被稽核方不寫之紀錄（相對人紀錄、非由被稽核方營運之閘道日誌、授權伺服器紀錄）對照，由申請人提出；被稽核方自架之閘道，須經可信執行環境（TEE）遠端證明未被繞過或改動，始足當之。',
] as const;

/** 一視同仁出證註記. `{others}` is replaced by the other entitled parties. */
export const EQUAL_ISSUANCE_NOTE_ZH =
  '本證明書之內容（主張、覆蓋聲明、證明包）不因申請人而異：ADR Ledger 對紀錄所載各方一視同仁出證，{others}亦得向 ADR Ledger 申請，於相同證據狀態下取得內容相同之證明書。';

export interface CertificatePayload {
  spec: typeof SPEC_ID;
  type: 'certificate';
  template: string;
  certificate_id: string;
  /** SHA-256(JCS(NFC(content))) — equal for every applicant of the same subject and evidence state. */
  content_hash: string;
  content: Record<string, unknown>;
  issuance: Record<string, unknown>;
  custody: Record<string, unknown>;
}

export interface Certificate {
  payload: CertificatePayload;
  signature: SignatureObject;
}

export function certificateContentHash(content: unknown): string {
  return toHex(sha256(canonicalize(content)));
}

export function certificateSigningInput(payload: CertificatePayload): Uint8Array {
  return concatBytes(utf8(`${CERTIFICATE_SIGNATURE_DOMAIN}\n`), canonicalize(payload));
}

export async function signCertificate(signer: Signer, payload: CertificatePayload): Promise<SignatureObject> {
  const sig = await signer.sign(certificateSigningInput(payload));
  return { key_id: signer.keyId, alg: 'Ed25519', value: toB64url(sig) };
}

export interface CertificateCheck {
  ok: boolean;
  /** signature: ADR Ledger signature over the payload; content_hash: payload.content_hash recomputed; shape: type/spec fields. */
  problems: Array<'shape' | 'content_hash' | 'signature'>;
}

/** Verifies the ADR Ledger signature (certificate domain) and that `content_hash` matches `content`. */
export function verifyCertificate(publicKey: Uint8Array, cert: Certificate): CertificateCheck {
  const problems: CertificateCheck['problems'] = [];
  const p = cert?.payload;
  if (!p || p.spec !== SPEC_ID || p.type !== 'certificate' || typeof p.content !== 'object' || p.content === null) {
    return { ok: false, problems: ['shape'] };
  }
  try {
    if (certificateContentHash(p.content) !== p.content_hash) problems.push('content_hash');
  } catch {
    problems.push('content_hash');
  }
  let sigOk = false;
  try {
    const s = fromB64url(cert.signature.value);
    sigOk = cert.signature.alg === 'Ed25519' && s.length === 64 && publicKey.length === 32 && ed25519.verify(s, certificateSigningInput(p), publicKey);
  } catch {
    sigOk = false;
  }
  if (!sigOk) problems.push('signature');
  return { ok: problems.length === 0, problems };
}

/**
 * Key protection (金鑰保護等級; spec 06 §1 v0.1.5 增補, additive). Stated on certificates
 * (`issuance.signer.key_protection`), `GET /v1/keys`, the public mirror's keys.json and the website's /keys/ list.
 * It is a self-statement by ADR Ledger for risk assessment; it is NOT checked cryptographically and never changes a verification
 * result (CPS §6.1: probative value comes from the signatures plus external timestamps and public anchoring).
 *   level      'SOFTWARE' — cloud KMS software protection; 'HSM' — hardware security module; 'FILE' — key file on the host
 *   module     e.g. 'FIPS 140-2 Level 1' (SOFTWARE KMS), 'FIPS 140-2 Level 3' (HSM); null for FILE
 *   provider   e.g. 'Google Cloud KMS'; 'file' for FILE
 *   key_version  full KMS resource name (projects/…/cryptoKeyVersions/N) or 'file'
 */
export const KEY_PROTECTION_LEVELS = ['SOFTWARE', 'HSM', 'FILE'] as const;
export type KeyProtectionLevel = (typeof KEY_PROTECTION_LEVELS)[number];
export interface KeyProtection {
  level: KeyProtectionLevel;
  module: string | null;
  provider: string;
  key_version: string;
}

/** A key file on the host (development, or the pre-KMS interim path). */
export const FILE_KEY_PROTECTION: KeyProtection = Object.freeze({ level: 'FILE', module: null, provider: 'file', key_version: 'file' }) as KeyProtection;

/** Short Traditional-Chinese label, same wording as the published evidence-service practice statement (e.g. 「FIPS 140-2 Level 1（雲端金鑰管理服務，軟體保護）」). */
export function keyProtectionLabelZh(k: KeyProtection | null | undefined): string {
  if (!k || typeof k !== 'object') return '未載明';
  if (k.level === 'SOFTWARE') return `${k.module ?? 'FIPS 140-2 Level 1'}（雲端金鑰管理服務，軟體保護；${k.provider}）`;
  if (k.level === 'HSM') return `${k.module ?? '硬體安全模組'}（硬體安全模組；${k.provider}）`;
  if (k.level === 'FILE') return '金鑰檔（未經金鑰管理服務保護；開發、示範或暫用）';
  return `未知等級 ${String((k as { level?: unknown }).level)}`;
}

/** English label (practice statement, English: "software protection level (FIPS 140-2 Level 1)"). */
export function keyProtectionLabelEn(k: KeyProtection | null | undefined): string {
  if (!k || typeof k !== 'object') return 'not stated';
  if (k.level === 'SOFTWARE') return `software protection level (${k.module ?? 'FIPS 140-2 Level 1'}), ${k.provider}`;
  if (k.level === 'HSM') return `hardware security module (${k.module ?? 'level not stated'}), ${k.provider}`;
  if (k.level === 'FILE') return 'key file (not protected by a key management service; development, demo or interim)';
  return `unknown level ${String((k as { level?: unknown }).level)}`;
}
