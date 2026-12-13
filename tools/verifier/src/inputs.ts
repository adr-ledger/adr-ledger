// 輸入檔分類、原文包解析（鹽或主秘密 m）、原文與證明包配對。CLI 與網頁共用。

import { computeRecordHash, deriveSalt, fromB64url, fromHex, MIN_SALT_BYTES, SPEC_ID } from './core.js';

export type InputKind = 'bundle' | 'original' | 'record' | 'certificate' | 'mirror' | 'escrow' | 'authorization' | 'unknown';

export interface NamedJson {
  name: string;
  json: unknown;
  /** 解析前偵測之重複鍵路徑（strict-json）；非空＝該檔格式錯誤 */
  duplicateKeys?: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function classify(json: unknown): InputKind {
  if (!isObj(json)) return 'unknown';
  if (json.type === 'proof_bundle') return 'bundle';
  if (json.type === 'original') return 'original';
  if (isObj(json.payload) && json.payload.type === 'certificate' && 'signature' in json) return 'certificate';
  if (json.format === 'adrl-mirror/1') return 'mirror';
  // v0.1.15：釋出授權書（/1 舊格式、/2）——只檢視、不屬證據鏈驗證（authorization.ts）
  if (isObj(json.document) && typeof json.document.format === 'string' && json.document.format.startsWith('adr-release-authorization/')) return 'authorization';
  if (json.type === 'escrow' && 'ct' in json) return 'escrow';
  // v0.1.10：釋出包、託管取回回應（{envelope:{type:"escrow",…}}）同屬託管輸入，須以私鑰解密
  if (json.type === 'escrow_release_package') return 'escrow';
  if (isObj(json.envelope) && json.envelope.type === 'escrow' && 'ct' in json.envelope) return 'escrow';
  if ('entry' in json && 'inclusion' in json && 'sth' in json) return 'bundle';
  if (typeof json.phase === 'string' && 'schema_version' in json) return 'record';
  return 'unknown';
}

/** Accepts unpadded base64url, or 64 lowercase/uppercase hex characters (32 bytes). */
export function parseSecretText(s: string): Uint8Array {
  const t = s.trim();
  if (/^[0-9a-fA-F]{64}$/.test(t)) return fromHex(t.toLowerCase());
  return fromB64url(t);
}

export interface ParsedOriginal {
  name: string;
  record: Record<string, unknown> | undefined;
  salt: Uint8Array | undefined;
  /** 鹽的來源：'salt' 直接提供；'m' 由主秘密衍生 */
  saltSource: 'salt' | 'm' | undefined;
  /** 解析錯誤（版本不符、欄位缺漏、鹽格式錯） */
  problems: string[];
  /** 原文包的 spec 版本（裸紀錄為 undefined） */
  spec: string | undefined;
}

export interface SecretOverride {
  salt?: string;
  m?: string;
}

export function parseOriginal(name: string, json: unknown, override: SecretOverride = {}): ParsedOriginal {
  const out: ParsedOriginal = { name, record: undefined, salt: undefined, saltSource: undefined, problems: [], spec: undefined };
  if (!isObj(json)) {
    out.problems.push('原文檔不是 JSON 物件');
    return out;
  }
  let saltText: string | undefined;
  let mText: string | undefined;
  if (json.type === 'original') {
    out.spec = typeof json.spec === 'string' ? json.spec : undefined;
    if (json.spec !== SPEC_ID) out.problems.push(`原文包版本 ${String(json.spec)} 不支援（本驗證器支援 ${SPEC_ID}）`);
    if (!isObj(json.record)) out.problems.push('原文包缺 record（完整紀錄）');
    else out.record = json.record;
    if (typeof json.salt === 'string') saltText = json.salt;
    // 規格：出證只交 salt；持有人若交的是主秘密 m，也接受並先衍生。
    if (typeof json.record_secret === 'string') mText = json.record_secret;
    if (typeof json.m === 'string') mText = json.m;
  } else {
    out.record = json;
  }
  if (override.salt !== undefined) {
    saltText = override.salt;
    mText = undefined;
  }
  if (override.m !== undefined) {
    mText = override.m;
    saltText = undefined;
  }
  try {
    if (saltText !== undefined) {
      const s = parseSecretText(saltText);
      if (s.length < MIN_SALT_BYTES) out.problems.push(`鹽長度 ${s.length} bytes，少於規格下限 ${MIN_SALT_BYTES}`);
      else {
        out.salt = s;
        out.saltSource = 'salt';
      }
    } else if (mText !== undefined) {
      out.salt = deriveSalt(parseSecretText(mText));
      out.saltSource = 'm';
    }
  } catch (e) {
    out.problems.push(`鹽／主秘密格式錯誤：${(e as Error).message}`);
  }
  if (out.record && !out.salt && !out.problems.some((p) => p.startsWith('鹽'))) {
    out.problems.push('未提供該筆的鹽（salt）或主秘密（m）');
  }
  return out;
}

/** record_hash recomputed from an original; undefined when not computable. */
export function tryRecordHash(o: ParsedOriginal): string | undefined {
  if (!o.record || !o.salt) return undefined;
  try {
    return computeRecordHash(o.record, o.salt);
  } catch {
    return undefined;
  }
}

function submissionOf(bundle: unknown): Record<string, unknown> | undefined {
  if (!isObj(bundle) || !isObj(bundle.entry) || !isObj(bundle.entry.leaf_input)) return undefined;
  const r = bundle.entry.leaf_input.record;
  return isObj(r) ? r : undefined;
}

const PAIR_KEYS = ['tenant_id', 'agent_id', 'phase', 'prev_hash', 'client_time'] as const;

export interface PairedItem {
  label: string;
  original: ParsedOriginal | undefined;
  bundle: NamedJson | undefined;
}

/**
 * 配對原文與證明包：先以重算之 record_hash 精確配對；其次以明文欄位（tenant、agent、phase、prev_hash、
 * client_time）全同者配對——原文的雜湊欄位被改一字時仍能配上，才能報「不一致」而非「缺證明包」；
 * 最後若各只剩一個，直接配對。
 */
export function pairInputs(originals: ParsedOriginal[], bundles: NamedJson[]): PairedItem[] {
  const items: PairedItem[] = [];
  const freeB = new Set(bundles.map((_, i) => i));
  const freeO = new Set(originals.map((_, i) => i));
  const take = (oi: number, bi: number) => {
    freeO.delete(oi);
    freeB.delete(bi);
    items.push({ label: '', original: originals[oi], bundle: bundles[bi] });
  };
  for (const oi of [...freeO]) {
    const h = tryRecordHash(originals[oi]!);
    if (!h) continue;
    for (const bi of freeB) {
      if (submissionOf(bundles[bi]!.json)?.record_hash === h) {
        take(oi, bi);
        break;
      }
    }
  }
  for (const oi of [...freeO]) {
    const rec = originals[oi]!.record;
    if (!rec) continue;
    for (const bi of freeB) {
      const sub = submissionOf(bundles[bi]!.json);
      if (sub && PAIR_KEYS.every((k) => k in sub && JSON.stringify(sub[k]) === JSON.stringify(rec[k]))) {
        take(oi, bi);
        break;
      }
    }
  }
  if (freeO.size === 1 && freeB.size === 1) take([...freeO][0]!, [...freeB][0]!);
  for (const oi of freeO) items.push({ label: '', original: originals[oi], bundle: undefined });
  for (const bi of freeB) items.push({ label: '', original: undefined, bundle: bundles[bi] });
  return items;
}
