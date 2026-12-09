// 存證證明書（spec 06-certificate）：ADR Ledger 簽章、內容雜湊、金鑰釘選，以及保管鏈頭錨定
// （payload.custody.anchored_head：custody_head 葉之區域總樹包含證明、區域根時戳、OTS；spec 05-anchoring §2.2）。
// 證明書所附之證明包（content.bundles[].bundle）另交一般流程逐筆驗證。

import {
  canonicalize,
  fromB64url,
  fromHex,
  keyFingerprint,
  leafHash,
  toHex,
  verifyCertificate,
  verifyInclusionHex,
  SPEC_ID,
  keyProtectionLabelZh,
  type Certificate,
  type KeyProtection,
} from './core.js';
import { Collector, pinCheck, type CheckResult } from './checks.js';
import {
  anchorTimeOrderProblem,
  BITCOIN_TIME_TOLERANCE_MS,
  blockTimeOf,
  chooseHeaders,
  TSA_CLOCK_SKEW_MS,
  type BitcoinNetwork,
  type ExternalVerifiers,
} from './l2l3.js';
import type { NamedJson } from './inputs.js';
import type { RegionRootClaim } from './crosscheck.js';
import type { KeyTrust } from './trust.js';
import { DUPLICATE_KEY_PROBLEM } from './strict-json.js';

export interface CertificateReport {
  file: string;
  certificate_id?: string;
  checks: CheckResult[];
  /**
   * (spec 06 §1 v0.1.5): issuance.signer.key_protection as stated in the certificate — listed only, never checked
   * and never part of the verdict. `label` is the Traditional-Chinese wording (「未載明」 for older certificates).
   */
  key_protection?: { stated: unknown; label: string };
}

/** 金鑰保護等級：證明書自述，驗證器照列，不影響結論。 */
export const KEY_PROTECTION_NOTE = '證明書自述，未以密碼學檢查，不影響驗證結論；證明效力來自簽章與外部時戳、公開錨定之相互印證';

export interface CertificateOptions {
  strict: boolean;
  trusted?: string[];
  blockHeaders?: Record<number, string>;
  network: BitcoinNetwork;
  ext: ExternalVerifiers;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNat = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const HEX64 = /^[0-9a-f]{64}$/;
const isHex64 = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);
const short = (h: unknown) => (typeof h === 'string' && h.length > 16 ? `${h.slice(0, 12)}…` : String(h));

export interface CertificateResult {
  report: CertificateReport;
  /** 證明書所附證明包，交一般流程 */
  bundles: NamedJson[];
  regionRoots: RegionRootClaim[];
  usedKeys: Map<string, string>;
  trust: KeyTrust[];
}

export async function verifyCertificateDoc(f: NamedJson, opts: CertificateOptions): Promise<CertificateResult> {
  const c = new Collector();
  const report: CertificateReport = { file: f.name, checks: c.checks };
  const out: CertificateResult = { report, bundles: [], regionRoots: [], usedKeys: new Map(), trust: [] };
  const j = f.json;
  const fail = (why: string, reason: 'malformed' | 'unsupported' = 'malformed') => {
    c.skip('certificate', 'cert.format', '證明書格式', why, reason);
    c.skip('certificate', 'cert.sig', '證明書 ADR Ledger 簽章與內容雜湊', '證明書無法使用');
    c.skip('custody', 'custody.head', '保管鏈頭併入區域總樹', '證明書無法使用', 'dependency', opts.strict);
    return out;
  };
  if (f.duplicateKeys?.length) return fail(DUPLICATE_KEY_PROBLEM(f.duplicateKeys));
  if (!isObj(j) || !isObj(j.payload) || !isObj(j.signature)) return fail('證明書缺 payload 或 signature');
  const p = j.payload;
  if (p.spec !== SPEC_ID || p.type !== 'certificate') return fail(`證明書版本 ${String(p.spec)} 不支援`, 'unsupported');
  if (!isObj(p.content) || !isObj(p.issuance) || !isObj(p.custody)) return fail('證明書缺 content／issuance／custody');
  if (typeof p.certificate_id === 'string') report.certificate_id = p.certificate_id;
  {
    const sg = isObj(p.issuance.signer) ? p.issuance.signer : {};
    const kp = isObj(sg.key_protection) ? sg.key_protection : undefined;
    report.key_protection = {
      stated: kp ?? null,
      label: kp ? `${keyProtectionLabelZh(kp as unknown as KeyProtection)}${typeof kp.key_version === 'string' && kp.key_version !== 'file' ? `；金鑰版本 ${kp.key_version}` : ''}` : '未載明（v0.1.5 以前之證明書無此欄）',
    };
  }
  const content = p.content;
  const subject = isObj(content.subject) ? content.subject : {};
  const logId = typeof subject.log_id === 'string' ? subject.log_id : undefined;
  const bundles = Array.isArray(content.bundles) ? content.bundles : [];
  bundles.forEach((b, i) => {
    if (isObj(b) && isObj(b.bundle)) out.bundles.push({ name: `${f.name}:${typeof b.file === 'string' ? b.file : `bundles[${i}]`}`, json: b.bundle });
  });
  const region = out.bundles.map((b) => (isObj(b.json) && typeof b.json.region === 'string' ? b.json.region : undefined)).find(Boolean);
  c.add('certificate', 'cert.format', '證明書格式', 'pass', `${SPEC_ID} certificate ${String(p.template ?? '')}；附證明包 ${out.bundles.length} 份（另逐筆驗證）`);

  // ---- ADR Ledger 簽章（證明書網域）＋ content_hash -------------------------------------------------------
  const sig = j.signature;
  const keyId = typeof sig.key_id === 'string' ? sig.key_id : '';
  let pk: Uint8Array | undefined;
  for (const b of out.bundles) {
    const keys = isObj(b.json) && isObj(b.json.keys) && Array.isArray(b.json.keys.a_log_keys) ? b.json.keys.a_log_keys : [];
    const k = keys.find((x) => isObj(x) && x.key_id === keyId && x.alg === 'Ed25519' && typeof x.public_key === 'string') as Record<string, string> | undefined;
    if (k) {
      try {
        pk = fromB64url(k.public_key!);
        if (pk.length !== 32) pk = undefined;
      } catch {
        pk = undefined;
      }
      if (pk) break;
    }
  }
  if (!pk) {
    c.add('certificate', 'cert.sig', '證明書 ADR Ledger 簽章與內容雜湊', 'fail', `簽章金鑰 ${keyId} 不在證明書所附證明包之 ADR Ledger 金鑰快照中`);
  } else {
    const r = verifyCertificate(pk, j as unknown as Certificate);
    const fp = keyFingerprint(pk);
    const signer = isObj(p.issuance.signer) ? p.issuance.signer : {};
    const probs: string[] = [];
    if (r.problems.includes('signature')) probs.push('ADR Ledger 簽章無效：證明書在簽署後被改動或簽章偽造');
    if (r.problems.includes('content_hash')) probs.push('content_hash 與 content 不符');
    if (r.problems.includes('shape')) probs.push('格式不符');
    if (typeof signer.fingerprint === 'string' && signer.fingerprint !== fp) probs.push(`issuance.signer.fingerprint ${short(signer.fingerprint)} 與簽章金鑰指紋 ${short(fp)} 不同`);
    if (probs.length) c.add('certificate', 'cert.sig', '證明書 ADR Ledger 簽章與內容雜湊', 'fail', probs.join('；'));
    else {
      out.usedKeys.set(keyId, fp);
      c.add('certificate', 'cert.sig', '證明書 ADR Ledger 簽章與內容雜湊', 'pass', `金鑰 ${keyId}（指紋 ${short(fp)}）；content_hash ${short(p.content_hash)}`);
    }
  }
  out.trust = pinCheck(c, 'certificate', 'cert.pin', out.usedKeys, region, opts.trusted);

  // ---- 保管鏈頭錨定 -------------------------------------------------------------------------------
  const custody = p.custody;
  const ah = custody.anchored_head;
  if (ah === null || ah === undefined) {
    c.skip('custody', 'custody.head', '保管鏈頭併入區域總樹', '證明書未附已錨定之保管鏈頭（尚未併入區域總樹；下次總樹發布時併入）', 'not_provided', opts.strict);
    return out;
  }
  if (
    !isObj(ah) ||
    !isObj(ah.leaf_input) ||
    !isHex64(ah.leaf_hash) ||
    !isObj(ah.inclusion) ||
    !isNat(ah.inclusion.index) ||
    !isNat(ah.inclusion.tree_size) ||
    !Array.isArray(ah.inclusion.audit_path) ||
    !ah.inclusion.audit_path.every(isHex64) ||
    !isHex64(ah.region_root)
  ) {
    c.skip('custody', 'custody.head', '保管鏈頭併入區域總樹', 'custody.anchored_head 欄位缺漏或型別錯誤', 'malformed');
    return out;
  }
  const li = ah.leaf_input;
  const inc = ah.inclusion as { index: number; tree_size: number; audit_path: string[] };
  const regionRoot = ah.region_root as string;
  const probs: string[] = [];
  if (li.type !== 'custody_head' || li.spec !== SPEC_ID) probs.push('葉類型不是 custody_head');
  if (!isNat(li.size) || !isHex64(li.head_hash) || typeof li.recorded_at !== 'string' || typeof li.log_id !== 'string') probs.push('custody_head 葉欄位缺漏');
  if (logId !== undefined && li.log_id !== logId) probs.push(`保管鏈頭之 log_id ${String(li.log_id)} ≠ 證明書所列日誌 ${logId}`);
  const after = isObj(custody.head_after_issuance) ? custody.head_after_issuance : undefined;
  if (after && isNat(after.size) && isNat(li.size)) {
    if (li.size > after.size) probs.push(`已錨定之鏈頭大小 ${li.size} 大於本次申請後之鏈頭 ${after.size}`);
    else if (li.size === after.size && li.head_hash !== after.head_hash) probs.push('已錨定之鏈頭與本次申請後之鏈頭大小相同但雜湊不同');
  }
  const events = Array.isArray(custody.events) ? custody.events : [];
  const atHead = events.find((e) => isObj(e) && isNat(li.size) && e.seq === (li.size as number) - 1) as Record<string, unknown> | undefined;
  if (atHead && atHead.event_hash !== li.head_hash) probs.push(`調閱歷程中第 ${String(atHead.seq)} 筆事件之雜湊與已錨定之鏈頭不同`);
  let lh: string | undefined;
  try {
    lh = toHex(leafHash(canonicalize(li)));
  } catch {
    probs.push('custody_head 葉無法正規化');
  }
  if (lh !== undefined && lh !== ah.leaf_hash) probs.push('custody_head 葉雜湊不符');
  if (!probs.length && !verifyInclusionHex(ah.leaf_hash as string, inc.index, inc.tree_size, inc.audit_path, regionRoot)) probs.push('區域總樹 inclusion proof 不成立');
  const headOk = !probs.length;
  c.add(
    'custody',
    'custody.head',
    '保管鏈頭併入區域總樹',
    headOk ? 'pass' : 'fail',
    headOk
      ? `保管紀錄鏈頭（大小 ${String(li.size)}、雜湊 ${short(li.head_hash)}、${String(li.recorded_at)}）併入區域總樹根 ${short(regionRoot)}（大小 ${inc.tree_size}）`
      : probs.join('；'),
  );
  if (!headOk) {
    c.skip('custody', 'custody.tsa', '保管鏈頭之區域根時戳', '保管鏈頭併入區域總樹未通過', 'dependency', opts.strict);
    c.skip('custody', 'custody.ots', '保管鏈頭之比特幣錨定', '保管鏈頭併入區域總樹未通過', 'dependency', opts.strict);
    return out;
  }
  const regionSth = isObj(ah.region_sth) ? ah.region_sth : undefined;
  const claimRegion = regionSth && isObj(regionSth.payload) && typeof regionSth.payload.region === 'string' ? regionSth.payload.region : region;
  if (claimRegion) out.regionRoots.push({ region: claimRegion, tree_size: inc.tree_size, root_hash: regionRoot, source: `${f.name} custody.anchored_head`, ...(regionSth ? { region_sth: regionSth } : {}) });
  const recordedAt = String(li.recorded_at);

  // 區域根時戳（L2）
  const ts = Array.isArray(ah.timestamps) ? ah.timestamps : [];
  if (!ts.length) c.skip('custody', 'custody.tsa', '保管鏈頭之區域根時戳', '未附區域根時戳（L2 未提供）', 'not_provided', opts.strict);
  for (const [i, t] of ts.entries()) {
    const id = `custody.tsa[${i}]`;
    const title = `保管鏈頭之區域根時戳 #${i + 1}`;
    if (!isObj(t) || typeof t.token !== 'string' || typeof t.tsa !== 'string') {
      c.skip('custody', id, title, `timestamps[${i}] 欄位缺漏`, 'malformed', opts.strict);
      continue;
    }
    let token: Uint8Array;
    let chain: Uint8Array[];
    try {
      token = fromB64url(t.token);
      chain = (Array.isArray(t.chain) ? t.chain : []).map((x) => fromB64url(String(x)));
    } catch {
      c.skip('custody', id, title, `timestamps[${i}] 不是 base64url`, 'malformed', opts.strict);
      continue;
    }
    const r = await opts.ext.timestamp.verify({ tsa: t.tsa, token, chain, imprint: fromHex(regionRoot), imprintAlg: 'sha-256' });
    const where = `TSA ${t.tsa}，蓋於區域總樹根 ${short(regionRoot)}`;
    const order = r.status === 'pass' ? anchorTimeOrderProblem(r.gen_time, recordedAt, TSA_CLOCK_SKEW_MS) : undefined;
    if (order) c.add('custody', id, title, 'fail', `${where}；${order}`);
    else if (r.status === 'pass') c.add('custody', id, title, 'pass', `${where}；保管鏈頭不晚於 ${r.gen_time ?? '?'}`);
    else if (r.status === 'fail') c.add('custody', id, title, 'fail', `${where}；${r.reason}`);
    else c.add('custody', id, title, 'unverified', `${where}；${r.reason}`, { reason: opts.ext.timestamp.id.startsWith('stub') ? 'stub' : 'not_trusted', required: opts.strict });
  }

  // 比特幣錨定（L3）
  const o = ah.ots;
  if (!isObj(o) || typeof o.ots !== 'string') {
    c.skip('custody', 'custody.ots', '保管鏈頭之比特幣錨定', '未附區域根 OTS（L3 未提供）', 'not_provided', opts.strict);
    return out;
  }
  let ots: Uint8Array;
  try {
    ots = fromB64url(o.ots);
  } catch {
    c.skip('custody', 'custody.ots', '保管鏈頭之比特幣錨定', 'ots 不是 base64url', 'malformed', opts.strict);
    return out;
  }
  const choice = chooseHeaders(ots, opts.blockHeaders, o.bitcoin_headers, opts.network);
  const r = await opts.ext.anchor.verify({
    kind: 'opentimestamps',
    ots,
    digest: fromHex(regionRoot),
    claimed_block_height: isNat(o.bitcoin_block_height) ? o.bitcoin_block_height : undefined,
    ...(choice.headers ? { block_headers: choice.headers } : {}),
  });
  const blockTime = blockTimeOf(choice.headers, r.bitcoin_block_height, opts.network) ?? r.block_time;
  const order = r.status === 'pass' ? anchorTimeOrderProblem(blockTime, recordedAt, BITCOIN_TIME_TOLERANCE_MS) : undefined;
  const title = '保管鏈頭之比特幣錨定';
  if (order) c.add('custody', 'custody.ots', title, 'fail', `${choice.note}區塊 #${r.bitcoin_block_height ?? '?'}；${order}`);
  else if (r.status === 'pass') c.add('custody', 'custody.ots', title, 'pass', `${choice.note}區塊 #${r.bitcoin_block_height ?? '?'}；不晚於 ${r.block_time ?? '?'}`);
  else if (r.status === 'fail') c.add('custody', 'custody.ots', title, 'fail', choice.note + r.reason);
  else
    c.add('custody', 'custody.ots', title, 'unverified', choice.note + r.reason, {
      reason: opts.ext.anchor.id.startsWith('stub') ? 'stub' : choice.needsHeaders ? 'needs_headers' : 'not_confirmed',
      required: opts.strict,
    });
  return out;
}
