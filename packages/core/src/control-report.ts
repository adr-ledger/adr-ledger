// AI control report (保戶 AI 控制報告) — spec 07-control-report (v0.1.16 addendum; additive, no change to 01–06).
//
// ADR Ledger factual summary (counts, ratios, timelines, continuity) of the plaintext classification fields a customer has sent
// to ADR Ledger for a period and a set of agents. It is NOT a score, a rating or an underwriting / pricing opinion.
// Signed by ADR Ledger's LOG key in its own signature domain:
//   signing input = UTF-8("adr-ledger/0.1/control_report\n") || JCS(NFC(payload))
//   content_hash  = SHA-256( JCS(NFC(payload.content)) )           (hex)
// The signer's public key is carried in `payload.issuance.signer.public_key` so the report verifies on its own;
// whether that key is ADR Ledger's is decided by pinning its fingerprint (built-in list / --trust-key), as for receipts.

import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalize } from './jcs.js';
import { concatBytes, fromB64url, toB64url, toHex, utf8 } from './encoding.js';
import { sha256 } from './hash.js';
import { SPEC_ID, keyFingerprint, type SignatureObject, type Signer } from './sign.js';

export const CONTROL_REPORT_SIGNATURE_KIND = 'control_report' as const;
/** Signature domain: "adr-ledger/0.1/control_report" (separate from receipt / sth / custody_event / certificate). */
export const CONTROL_REPORT_SIGNATURE_DOMAIN = `${SPEC_ID}/${CONTROL_REPORT_SIGNATURE_KIND}` as const;
/** Template id of the first control report layout. */
export const CONTROL_REPORT_TEMPLATE = 'control/0.1' as const;
/** Longest period a single report may cover (days). */
export const CONTROL_REPORT_MAX_DAYS = 92;

/**
 * Fixed statements every report carries verbatim (what the numbers are based on). Index-aligned zh / en.
 * Required by the A1 brief: only submitted records; the denominator is customer-registered; declarations come from the
 * customer's SDK settings.
 */
export const CONTROL_REPORT_STATEMENTS_ZH = [
  '本報表只反映客戶已送交 ADR Ledger 之紀錄；未送交之動作不在其內，「無紀錄」不等於「未發生」。',
  '動作類別、風險級、人員參與、核可方式、更正機會與資料類別等分類欄位，由客戶之 SDK 設定申報；ADR Ledger 看得到這些欄位，但不驗證其是否與實際相符。人工確認比例為申報值之統計。',
  '工具清單（分母）由客戶自行登錄；報表只比對已登錄之版本。',
  '時間一律以 ADR Ledger 收件時間計；客戶端時鐘只記不採。心跳連續率以 ADR Ledger 收件時間計算，及時登錄之 ADR Ledger 停機期間自分母扣除，事後補登者不扣除。',
  '選用欄位（例如資料類別）於租戶未啟用時標示「未啟用」，其筆數不得解讀為零。',
] as const;
export const CONTROL_REPORT_STATEMENTS_EN = [
  'This report reflects only records the customer has submitted to ADR Ledger; actions that were not submitted are not in it, and "no record" does not mean "did not happen".',
  'Classification fields (action class, risk tier, human involvement, approval kind, error correction, data categories) are declared by the customer through its SDK settings; ADR Ledger sees them but does not verify that they match what actually happened. Human-confirmation ratios are statistics of these declarations.',
  'The tool manifest (the denominator) is registered by the customer; the report compares against registered versions only.',
  'All times are ADR Ledger receipt times; client clocks are recorded but not relied on. Heartbeat continuity is computed on ADR Ledger receipt times; ADR Ledger outages registered in time are deducted from the denominator, outages registered late are not.',
  'Optional fields (for example data categories) are marked "not enabled" when the tenant has not enabled them; their counts must not be read as zero.',
] as const;

/** What the report is not (fixed). Index-aligned zh / en. */
export const CONTROL_REPORT_NOT_CLAIMS_ZH = [
  '本報表為事實彙總，不評分、不評等，亦不就承保、續保、費率、保險金額或理賠提出任何建議或意見。',
  '本報表不證明代理人之動作合法、正確或在授權範圍內，亦不認定任何一方之責任。',
  '本報表由客戶申請出具；是否分享予保險人由客戶自行決定。分享本報表與保險契約約定之理賠調閱（服務條款第 15 條之 3）為不同管道，不擴大理賠調閱之範圍，亦不開啟任何加密原文。',
] as const;
export const CONTROL_REPORT_NOT_CLAIMS_EN = [
  'This report is a factual summary. It does not score or rate, and gives no recommendation or opinion on underwriting, renewal, pricing, limits or claims.',
  'This report does not show that any agent action was lawful, correct or within authority, and does not attribute responsibility to any party.',
  "This report is issued at the customer's request; whether to share it with an insurer is the customer's decision. Sharing it is a separate channel from claim access under the insurance policy (Terms of Service §15C): it does not widen claim access and opens no encrypted original.",
] as const;

export interface ControlReportPayload {
  spec: typeof SPEC_ID;
  type: 'control_report';
  template: string;
  report_id: string;
  /** SHA-256(JCS(NFC(content))). */
  content_hash: string;
  content: Record<string, unknown>;
  issuance: Record<string, unknown>;
}

export interface ControlReport {
  payload: ControlReportPayload;
  signature: SignatureObject;
}

export function controlReportContentHash(content: unknown): string {
  return toHex(sha256(canonicalize(content)));
}

export function controlReportSigningInput(payload: ControlReportPayload): Uint8Array {
  return concatBytes(utf8(`${CONTROL_REPORT_SIGNATURE_DOMAIN}\n`), canonicalize(payload));
}

export async function signControlReport(signer: Signer, payload: ControlReportPayload): Promise<SignatureObject> {
  const sig = await signer.sign(controlReportSigningInput(payload));
  return { key_id: signer.keyId, alg: 'Ed25519', value: toB64url(sig) };
}

export interface ControlReportCheck {
  ok: boolean;
  /**
   * shape: type/spec/content fields; content_hash: recomputed ≠ stated; signature: ADR Ledger signature over the payload;
   * signer_key: issuance.signer.public_key missing or its fingerprint ≠ issuance.signer.fingerprint.
   */
  problems: Array<'shape' | 'content_hash' | 'signature' | 'signer_key'>;
  /** Fingerprint of the key the signature was checked with (pin it to decide whether it is ADR Ledger's). */
  fingerprint?: string;
}

/**
 * Verifies a control report. With `publicKey` the signature is checked against it; without, against the key carried in
 * `issuance.signer.public_key` (self-contained; the caller must still pin the returned fingerprint).
 */
export function verifyControlReport(report: ControlReport, publicKey?: Uint8Array): ControlReportCheck {
  const problems: ControlReportCheck['problems'] = [];
  const p = report?.payload;
  if (!p || p.spec !== SPEC_ID || p.type !== 'control_report' || typeof p.content !== 'object' || p.content === null || typeof p.issuance !== 'object' || p.issuance === null) {
    return { ok: false, problems: ['shape'] };
  }
  try {
    if (controlReportContentHash(p.content) !== p.content_hash) problems.push('content_hash');
  } catch {
    problems.push('content_hash');
  }
  const signer = (p.issuance as Record<string, unknown>).signer as Record<string, unknown> | undefined;
  let pk = publicKey;
  if (!pk) {
    try {
      pk = typeof signer?.public_key === 'string' ? fromB64url(signer.public_key) : undefined;
    } catch {
      pk = undefined;
    }
  }
  if (!pk || pk.length !== 32) {
    problems.push('signer_key');
    problems.push('signature');
    return { ok: false, problems };
  }
  const fp = keyFingerprint(pk);
  if (signer && typeof signer.fingerprint === 'string' && signer.fingerprint !== fp) problems.push('signer_key');
  let sigOk = false;
  try {
    const s = fromB64url(report.signature.value);
    sigOk = report.signature.alg === 'Ed25519' && s.length === 64 && ed25519.verify(s, controlReportSigningInput(p), pk);
  } catch {
    sigOk = false;
  }
  if (!sigOk) problems.push('signature');
  return { ok: problems.length === 0, problems, fingerprint: fp };
}

/** Ratio as a fixed 4-decimal string ("0.8750"), or null when the denominator is 0 (spec 06 §1: no floats in signed JSON). */
export function ratioString(numerator: number, denominator: number): string | null {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator <= 0 || numerator < 0) return null;
  // integer arithmetic: round half up on the 5th decimal
  const scaled = Math.floor((numerator * 100000) / denominator);
  const r = Math.floor((scaled + 5) / 10);
  const whole = Math.floor(r / 10000);
  return `${whole}.${String(r % 10000).padStart(4, '0')}`;
}
