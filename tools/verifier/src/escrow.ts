// 託管輸入（spec 06-escrow §1、§2.1、§7）：持有金鑰者在本機解密託管密文，得原文包（只含鹽、不含 m），交一般流程驗證。
// 私鑰只在記憶體中使用：CLI 讀檔後用完即清零；網頁不寫入任何儲存。CLI 與網頁共用。
//
// 支援三種輸入（皆不連網）：
//   1. adr-escrow/1、/2 信封（收件人私鑰；舊格式，背景上傳，不在日誌項目承諾內）
//   2. adr-escrow/3 信封（代理商自鑰 owner 或部署者鑰 deployer）；亦接受 GET /v1/escrow/sealed/{record_hash} 之回應
//      `{envelope, escrow_sha256, …}`。可由信封重算 escrow_sha256，與證明包（日誌項目＋收據）或證明書所承諾者比對。
//   3. 釋出包 `escrow_release_package`（申請人一次性私鑰；內容金鑰之重封綁定 release_id）。釋出包不含收件時之包裝，
//      escrow_sha256 無法由內容重算，只比對釋出包所載值與證明包／證明書所承諾者是否相同。

import {
  escrowContentHeaderOf,
  escrowKeyId,
  escrowPublicKeyFromSecret,
  escrowSha256,
  fromB64url,
  openEscrow,
  openEscrowCustodyContentOnly,
  openEscrowCustodyWithKey,
  openForRequester,
  ESCROW_FORMAT_CUSTODY,
  type EscrowContentHeader,
  type OpenedEscrow,
} from './core.js';
import type { NamedJson } from './inputs.js';
import { DUPLICATE_KEY_PROBLEM, parseJsonStrict } from './strict-json.js';

/** 私鑰檔：tools/escrow keygen 之輸出 `{"type":"adr-escrow-secret-key","alg":"X25519","secret_key":"<base64url>",…}`，或裸 base64url。 */
export function parseEscrowKey(text: string): Uint8Array {
  const t = text.trim();
  let b64 = t;
  if (t.startsWith('{')) {
    const { json, duplicateKeys } = parseJsonStrict(t);
    if (duplicateKeys.length) throw new Error(DUPLICATE_KEY_PROBLEM(duplicateKeys));
    const j = json as Record<string, unknown>;
    if (typeof j.secret_key !== 'string') throw new Error('私鑰檔缺 secret_key');
    if (j.alg !== undefined && j.alg !== 'X25519') throw new Error(`私鑰演算法 ${String(j.alg)} 不支援（須 X25519）`);
    b64 = j.secret_key;
  }
  const k = fromB64url(b64);
  if (k.length !== 32) throw new Error('X25519 私鑰須為 32 bytes');
  return k;
}

/** 解密一份 /1、/2 託管信封 → 原文包（名稱 `<信封檔名>（託管解密）`）。信封含重複鍵、非信封、金鑰不符、密文遭改皆拋錯。 */
export async function openEscrowFile(secretKey: Uint8Array, f: NamedJson): Promise<NamedJson> {
  if (f.duplicateKeys?.length) throw new Error(DUPLICATE_KEY_PROBLEM(f.duplicateKeys));
  const o = await openEscrow(secretKey, f.json);
  return { name: `${f.name}（託管解密）`, json: o.original };
}

// ------------------------------------------------------------------------------------------------ adr-escrow/3

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type EscrowInputKind = 'envelope' | 'sealed_download' | 'release_package' | 'unknown';

/** 託管輸入之種類：信封（/1、/2、/3）、託管取回回應（`{envelope:{…}}`）、釋出包。 */
export function escrowInputKind(json: unknown): EscrowInputKind {
  if (!isObj(json)) return 'unknown';
  if (json.type === 'escrow_release_package') return 'release_package';
  if (json.type === 'escrow' && 'ct' in json) return 'envelope';
  if (isObj(json.envelope) && json.envelope.type === 'escrow' && 'ct' in json.envelope) return 'sealed_download';
  return 'unknown';
}

/** 解出的一筆（原文包＋比對所需之值）。 */
export interface EscrowOpened {
  /** 來源檔名（釋出包多筆時附 #序號） */
  source: string;
  format: string;
  /** owner＝代理商自鑰；deployer＝部署者鑰；recipient＝/1、/2 收件人；requester＝釋出申請人 */
  via: 'owner' | 'deployer' | 'recipient' | 'requester';
  release_id?: string;
  record_hash: string;
  /** 由信封重算之 escrow_sha256（/3 信封）；釋出包為釋出包所載值（無法重算） */
  escrow_sha256?: { value: string; recomputed: boolean };
  /** 託管取回回應所附之 escrow_sha256（ADR Ledger 未簽章之陳述） */
  claimed_escrow_sha256?: string;
  original: NamedJson;
}

export interface EscrowFailure {
  source: string;
  error: string;
}

export interface EscrowOpenOutcome {
  opened: EscrowOpened[];
  failures: EscrowFailure[];
}

const zero = (b: Uint8Array) => b.fill(0);

function errText(e: unknown): string {
  const m = (e as Error).message ?? String(e);
  if (/content decryption failed/.test(m)) return `內容解密失敗：密文或標頭被改過，或內容金鑰不對（${m}）`;
  if (/decryption failed|HPKE/i.test(m)) return `解不開：私鑰不是收件金鑰，或包裝／綁定資料被改過（${m}）`;
  if (/preimage|hash to/.test(m)) return `原文與主秘密算出的指紋與信封標頭不符（${m}）`;
  if (/padding|unpad/i.test(m)) return `填充格式錯誤（${m}）`;
  return m;
}

async function openCustodyEnvelope(secretKey: Uint8Array, name: string, env: Record<string, unknown>): Promise<EscrowOpened> {
  if (env.escrow_format !== ESCROW_FORMAT_CUSTODY) {
    const o = await openEscrow(secretKey, env);
    return { source: name, format: String(env.escrow_format), via: 'recipient', record_hash: o.record_hash, original: { name: `${name}（託管解密）`, json: o.original } };
  }
  const mine = escrowKeyId(escrowPublicKeyFromSecret(secretKey));
  const wraps = Array.isArray(env.wraps) ? (env.wraps as Array<Record<string, unknown>>) : [];
  const holder = (['owner', 'deployer'] as const).find((h) => wraps.some((w) => isObj(w) && w.holder === h && w.key_id === mine));
  if (!holder) {
    throw new Error(
      `此私鑰（金鑰代號 ${mine.slice(0, 16)}…）不是本信封代理商自鑰（owner）或部署者鑰（deployer）之收件金鑰；` +
        '若持有的是釋出結果，請改用釋出包（escrow_release_package）與申請時之一次性私鑰',
    );
  }
  let o: OpenedEscrow & { ck: Uint8Array };
  try {
    o = await openEscrowCustodyWithKey(holder, secretKey, env);
  } catch (e) {
    throw new Error(errText(e));
  }
  zero(o.ck);
  zero(o.record_secret);
  return {
    source: name,
    format: ESCROW_FORMAT_CUSTODY,
    via: holder,
    record_hash: o.record_hash,
    escrow_sha256: { value: escrowSha256(env), recomputed: true },
    original: { name: `${name}（託管解密）`, json: o.original },
  };
}

const RELEASE_ID = /^rl_[a-z2-7]{16}$/;

async function openReleasePackage(secretKey: Uint8Array, name: string, pkg: Record<string, unknown>, out: EscrowOpenOutcome) {
  const releaseId = pkg.release_id;
  if (typeof releaseId !== 'string' || !RELEASE_ID.test(releaseId)) {
    out.failures.push({ source: name, error: '釋出包缺 release_id 或格式不符' });
    return;
  }
  if (!Array.isArray(pkg.items) || !pkg.items.length) {
    out.failures.push({ source: name, error: '釋出包沒有 items' });
    return;
  }
  for (const [i, it] of (pkg.items as unknown[]).entries()) {
    const src = `${name}#${i + 1}`;
    try {
      if (!isObj(it) || !isObj(it.content) || !isObj(it.rewrap) || typeof it.rewrap.enc !== 'string' || typeof it.rewrap.ct !== 'string') {
        throw new Error('項目缺 content 或 rewrap');
      }
      const header: EscrowContentHeader = escrowContentHeaderOf(it.content as unknown as EscrowContentHeader);
      if (header.escrow_format !== ESCROW_FORMAT_CUSTODY) throw new Error(`content.escrow_format 須為 ${ESCROW_FORMAT_CUSTODY}`);
      if (it.record_hash !== header.record_hash) throw new Error(`項目 record_hash ${String(it.record_hash)} 與內容標頭 ${String(header.record_hash)} 不同`);
      let ck: Uint8Array;
      try {
        ck = await openForRequester(secretKey, { enc: it.rewrap.enc, ct: it.rewrap.ct }, header, releaseId);
      } catch (e) {
        throw new Error(`解不開：私鑰不是本次釋出（${releaseId}）申請人之一次性金鑰，或 release_id／內容標頭／重封資料被改過（${(e as Error).message}）`);
      }
      let o: OpenedEscrow;
      try {
        o = await openEscrowCustodyContentOnly(ck, it.content);
      } catch (e) {
        throw new Error(errText(e));
      } finally {
        zero(ck);
      }
      zero(o.record_secret);
      out.opened.push({
        source: src,
        format: ESCROW_FORMAT_CUSTODY,
        via: 'requester',
        release_id: releaseId,
        record_hash: o.record_hash,
        ...(typeof it.escrow_sha256 === 'string' ? { escrow_sha256: { value: it.escrow_sha256, recomputed: false } } : {}),
        original: { name: `${name}#${i + 1}（釋出解密）`, json: o.original },
      });
    } catch (e) {
      out.failures.push({ source: src, error: (e as Error).message });
    }
  }
}

/**
 * 以一把私鑰解密所有託管輸入（/1、/2、/3 信封、託管取回回應、釋出包）。解不開者列 failures（不拋錯）。
 * 不修改 secretKey（呼叫端用完自行清零）。
 */
export async function openEscrowInputs(secretKey: Uint8Array, files: NamedJson[]): Promise<EscrowOpenOutcome> {
  const out: EscrowOpenOutcome = { opened: [], failures: [] };
  for (const f of files) {
    if (f.duplicateKeys?.length) {
      out.failures.push({ source: f.name, error: DUPLICATE_KEY_PROBLEM(f.duplicateKeys) });
      continue;
    }
    const kind = escrowInputKind(f.json);
    try {
      if (kind === 'envelope') out.opened.push(await openCustodyEnvelope(secretKey, f.name, f.json as Record<string, unknown>));
      else if (kind === 'sealed_download') {
        const j = f.json as Record<string, unknown>;
        let o = await openCustodyEnvelope(secretKey, f.name, j.envelope as Record<string, unknown>);
        // v0.1.10：移交保管方（包裝更新）後，取回回應另附收件時之包裝 received_wraps；以之重組收件時之原信封重算 escrow_sha256。
        if (Array.isArray(j.received_wraps)) o = { ...o, escrow_sha256: { value: escrowSha256({ ...(j.envelope as Record<string, unknown>), wraps: j.received_wraps }), recomputed: true } };
        out.opened.push(typeof j.escrow_sha256 === 'string' ? { ...o, claimed_escrow_sha256: j.escrow_sha256 } : o);
      } else if (kind === 'release_package') await openReleasePackage(secretKey, f.name, f.json as Record<string, unknown>, out);
      else out.failures.push({ source: f.name, error: '不是託管信封、託管取回回應或釋出包' });
    } catch (e) {
      out.failures.push({ source: f.name, error: errText(e) });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ 承諾比對

export interface EscrowCheck {
  id: 'escrow.decrypt' | 'escrow.commitment';
  title: string;
  status: 'pass' | 'fail' | 'unverified';
  detail: string;
}

interface Commitment {
  source: string;
  value: string | null;
}

/** 證明包（日誌項目＋收據）與證明書（original_custody）中，對 record_hash 之 escrow_sha256 承諾。 */
export function escrowCommitments(recordHash: string, evidence: NamedJson[]): Commitment[] {
  const out: Commitment[] = [];
  for (const f of evidence) {
    const j = f.json;
    if (!isObj(j)) continue;
    const entry = isObj(j.entry) && isObj(j.entry.leaf_input) ? j.entry.leaf_input : undefined;
    if (entry && isObj(entry.record) && entry.record.record_hash === recordHash) {
      const leaf = typeof entry.escrow_sha256 === 'string' ? entry.escrow_sha256 : null;
      const rc = isObj(j.receipt) && isObj(j.receipt.payload) ? j.receipt.payload : undefined;
      const rcv = rc && typeof rc.escrow_sha256 === 'string' ? rc.escrow_sha256 : null;
      out.push({ source: `${f.name}（日誌項目）`, value: leaf });
      if (rc) out.push({ source: `${f.name}（收據）`, value: rcv });
    }
    const recs = isObj(j.payload) && isObj(j.payload.content) && isObj(j.payload.content.subject) ? j.payload.content.subject.records : undefined;
    if (Array.isArray(recs)) {
      for (const r of recs) {
        if (!isObj(r) || r.record_hash !== recordHash || !isObj(r.original_custody)) continue;
        const v = r.original_custody.escrow_sha256;
        out.push({ source: `${f.name}（證明書）`, value: typeof v === 'string' ? v : null });
      }
    }
  }
  return out;
}

/** 一筆解出結果之檢查（解密與指紋、託管承諾）。evidence＝同時提供之證明包／證明書（其簽章與包含證明由主流程驗證）。 */
export function escrowChecks(o: EscrowOpened, evidence: NamedJson[]): EscrowCheck[] {
  const via = { owner: '代理商自鑰', deployer: '部署者鑰', recipient: '收件人私鑰', requester: `釋出申請人一次性私鑰（${o.release_id}）` }[o.via];
  const checks: EscrowCheck[] = [
    {
      id: 'escrow.decrypt',
      title: '解密與原文指紋',
      status: 'pass',
      detail: `${o.format}，以${via}解密；原文＋主秘密重算之指紋＝${o.record_hash}（與標頭相同）`,
    },
  ];
  const title = '託管密文承諾（escrow_sha256）';
  if (o.format !== ESCROW_FORMAT_CUSTODY) {
    checks.push({ id: 'escrow.commitment', title, status: 'unverified', detail: `${o.format} 為背景上傳，不在日誌項目與收據之承諾內` });
    return checks;
  }
  const mine = o.escrow_sha256;
  const what = mine?.recomputed ? `由信封重算 ${mine.value}` : mine ? `釋出包所載 ${mine.value}（釋出包不含收件時之包裝，無法由內容重算）` : '';
  if (!mine) {
    checks.push({ id: 'escrow.commitment', title, status: 'unverified', detail: '釋出包未載 escrow_sha256，無從比對' });
    return checks;
  }
  const commits = escrowCommitments(o.record_hash, evidence);
  if (o.claimed_escrow_sha256 !== undefined && o.claimed_escrow_sha256 !== mine.value) {
    checks.push({ id: 'escrow.commitment', title, status: 'fail', detail: `${what}；取回回應宣稱 ${o.claimed_escrow_sha256}，兩者不同` });
    return checks;
  }
  if (!commits.length) {
    checks.push({ id: 'escrow.commitment', title, status: 'unverified', detail: `${what}；未提供該筆之證明包或證明書，無從比對 ADR Ledger 收件時之承諾` });
    return checks;
  }
  const none = commits.filter((c) => c.value === null);
  const diff = commits.filter((c) => c.value !== null && c.value !== mine.value);
  if (none.length) {
    checks.push({ id: 'escrow.commitment', title, status: 'fail', detail: `${what}；${none.map((c) => c.source).join('、')} 未承諾任何託管密文（該筆收件時未帶託管）` });
  } else if (diff.length) {
    const handover = mine.recomputed ? '。若該筆曾移交保管方（包裝更新），ADR Ledger 回傳之信封包裝為新版，可能因此不同；請以收件時之原信封比對' : '';
    checks.push({ id: 'escrow.commitment', title, status: 'fail', detail: `${what}；${diff.map((c) => `${c.source} 承諾 ${c.value}`).join('、')}，不同${handover}` });
  } else {
    checks.push({
      id: 'escrow.commitment',
      title,
      status: 'pass',
      detail: `${what}；與 ${commits.map((c) => c.source).join('、')} 相同（該證明包／證明書本身之簽章與包含證明見下方驗證結果）`,
    });
  }
  return checks;
}

/** 文字報告之「託管解密」一節（CLI）。 */
export function formatEscrowText(outcome: EscrowOpenOutcome, evidence: NamedJson[]): string {
  const lines = ['', '託管解密（本機解密，未上傳）：'];
  const mark = { pass: '✓', fail: '✗', unverified: '未驗' } as const;
  for (const o of outcome.opened) {
    lines.push(`  ${o.source} → ${o.original.name}`);
    for (const c of escrowChecks(o, evidence)) lines.push(`    ${mark[c.status]} ${c.title}：${c.detail}`);
  }
  for (const f of outcome.failures) lines.push(`  ✗ ${f.source}：${f.error}`);
  return lines.join('\n');
}
