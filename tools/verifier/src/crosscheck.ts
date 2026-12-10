// 跨證明包與公開鏡像之 STH 比對。
//
// 日誌層：依 log_id 彙整所有證明包中簽章已驗之 STH（含 consistency 中者）：
//   同 tree_size 不同 root_hash → ✗「ADR Ledger 分叉證據（同一日誌出現兩個不同歷史）」；
//   較大的樹之 STH 簽署時間早於較小的樹之 STH → ✗「STH 回退」（日誌只增，正常不會先簽大樹、後簽小樹；
//     典型成因為資料庫還原到較舊時點後重新簽發）；
//   不同 tree_size 之間沒有可驗的一致性證明相連 → 必要項「未驗（無一致性證明相連）」。
//   「相連」須每個大小都能沿一致性證明（小→大）走到最大的那個大小（先前以無向連通判斷，
//     兩份證明包各自從同一個小樹延伸到不同大樹時會被誤判為同一歷史，但兩棵大樹之間其實沒有證明）。
// 區域層（公開鏡像 adrl-mirror/1，spec 05-anchoring §4）：鏡像之區域總樹 STH 以鏡像 keys.json 之金鑰驗章，
//   金鑰須在內建清單或 --trust-key（否則鏡像不參與比對、該項未驗）；
//   同大小不同根（鏡像之間或與證明包所附 region_sth）→ ✗「ADR Ledger 分叉證據（區域總樹）」；
//   證明包／證明書所附區域總樹根與鏡像同大小之根不同 → ✗；鏡像相鄰版本之一致性證明不成立 → ✗。

import { fromB64url, keyFingerprint, verifyConsistencyHex, verifyObject, SPEC_ID, type SignatureObject } from './core.js';
import { Collector, userFingerprints, type CheckResult } from './checks.js';
import type { NamedJson } from './inputs.js';
import { judgeKey, type KeyTrust } from './trust.js';
import { DUPLICATE_KEY_PROBLEM } from './strict-json.js';

export const MIRROR_FORMAT = 'adrl-mirror/1';
/** 區域總樹 STH 之簽章網域（與 ADR Ledger 錨定服務相同） */
const REGION_STH_KIND = 'log_head' as const;

export interface SthNode {
  log_id: string;
  tree_size: number;
  root_hash: string;
  timestamp: string;
  key_id: string;
  source: string;
}

export interface RegionRootClaim {
  region: string;
  tree_size: number;
  root_hash: string;
  source: string;
  /** 若附 ADR Ledger 簽區域 STH（05-anchoring §2.1 region_sth），有鏡像金鑰時另驗 */
  region_sth?: unknown;
}

interface RegionSth {
  payload: { spec: string; type: string; region: string; tree_size: number; root_hash: string; timestamp: string };
  signature: SignatureObject;
}

export interface MirrorSnapshot {
  files: string[];
  /** purpose: keys.json v0.1.2 (spec 05 §4) also lists the log key (purpose "log"); only region_sth keys verify region STHs. Missing → region_sth. */
  keys: Array<{ key_id: string; pk: Uint8Array; fingerprint: string; purpose: 'log' | 'region_sth' }>;
  sths: Array<{ source: string; sth: RegionSth; consistency: { first: number; second: number; proof: string[] } | null }>;
  problems: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNat = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const HEX64 = /^[0-9a-f]{64}$/;
const short = (h: string) => (h.length > 16 ? `${h.slice(0, 12)}…` : h);

function isRegionSth(v: unknown): v is RegionSth {
  if (!isObj(v) || !isObj(v.payload) || !isObj(v.signature)) return false;
  const p = v.payload;
  return p.type === 'region_sth' && typeof p.region === 'string' && isNat(p.tree_size) && typeof p.root_hash === 'string' && HEX64.test(p.root_hash);
}

/** 鏡像檔（keys.json、regions/<r>/sth/*.json、latest.json；index.json 與 ots/*.json 略過）→ 快照。 */
export function parseMirror(files: NamedJson[]): MirrorSnapshot {
  const out: MirrorSnapshot = { files: [], keys: [], sths: [], problems: [] };
  const seen = new Set<string>();
  for (const f of files) {
    const j = f.json;
    if (f.duplicateKeys?.length) {
      out.problems.push(`${f.name}：${DUPLICATE_KEY_PROBLEM(f.duplicateKeys)}`);
      continue;
    }
    if (!isObj(j) || j.format !== MIRROR_FORMAT) {
      out.problems.push(`${f.name}：不是 ${MIRROR_FORMAT} 檔`);
      continue;
    }
    out.files.push(f.name);
    if (Array.isArray(j.keys)) {
      for (const k of j.keys) {
        if (!isObj(k) || typeof k.key_id !== 'string' || k.alg !== 'Ed25519' || typeof k.public_key !== 'string') {
          out.problems.push(`${f.name}：金鑰欄位缺漏或演算法不支援`);
          continue;
        }
        try {
          const pk = fromB64url(k.public_key);
          if (pk.length !== 32) throw new Error();
          const purpose = k.purpose === 'log' ? 'log' : 'region_sth';
          const fingerprint = keyFingerprint(pk);
          // v0.1.2：keys.json 可另載 fingerprint；與公鑰算出的不同＝鏡像遭竄改或產生錯誤
          if (typeof k.fingerprint === 'string' && k.fingerprint.toLowerCase() !== fingerprint) out.problems.push(`${f.name}：${k.key_id} 所載指紋與公鑰不符`);
          out.keys.push({ key_id: k.key_id, pk, fingerprint, purpose });
        } catch {
          out.problems.push(`${f.name}：${k.key_id} 公鑰格式錯誤`);
        }
      }
    } else if ('region_sth' in j) {
      if (!isRegionSth(j.region_sth)) {
        out.problems.push(`${f.name}：region_sth 欄位缺漏`);
        continue;
      }
      const c = j.consistency;
      const cons = isObj(c) && isNat(c.first) && isNat(c.second) && Array.isArray(c.proof) && c.proof.every((x) => typeof x === 'string' && HEX64.test(x))
        ? { first: c.first, second: c.second, proof: c.proof as string[] }
        : null;
      const key = `${j.region_sth.payload.region}|${j.region_sth.payload.tree_size}|${j.region_sth.payload.root_hash}|${j.region_sth.signature.value}`;
      if (seen.has(key)) continue; // latest.json 與 sth/<n>.json 相同
      seen.add(key);
      out.sths.push({ source: f.name, sth: j.region_sth, consistency: cons });
    }
    // index.json、ots/*.json：不含可比對之簽章資料，略過
  }
  return out;
}

export interface CrossInput {
  items: Array<{ sths: SthNode[]; links: Array<[number, number]>; source: string }>;
  regionRoots: RegionRootClaim[];
  mirror?: MirrorSnapshot;
  trusted?: string[];
}

export function crossChecks(input: CrossInput): { checks: CheckResult[]; trust: KeyTrust[] } {
  const c = new Collector();
  const trust: KeyTrust[] = [];

  // ---- 日誌層 ---------------------------------------------------------------------------------
  const logs = new Map<string, { nodes: SthNode[]; links: Array<[number, number]>; sources: Set<string> }>();
  for (const it of input.items) {
    for (const n of it.sths) {
      const g = logs.get(n.log_id) ?? { nodes: [], links: [], sources: new Set<string>() };
      g.nodes.push(n);
      g.sources.add(it.source);
      logs.set(n.log_id, g);
    }
    const logId = it.sths[0]?.log_id;
    if (logId) logs.get(logId)!.links.push(...it.links);
  }
  for (const [logId, g] of [...logs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (g.sources.size < 2) continue; // 單一證明包：其內部一致性已由檢查 2 驗證
    const id = `x.sth[${logId}]`;
    const title = `日誌 ${logId} 跨證明包 STH 比對`;
    const bySize = new Map<number, Map<string, SthNode[]>>();
    for (const n of g.nodes) {
      const m = bySize.get(n.tree_size) ?? new Map<string, SthNode[]>();
      m.set(n.root_hash, [...(m.get(n.root_hash) ?? []), n]);
      bySize.set(n.tree_size, m);
    }
    const forks = [...bySize].filter(([, m]) => m.size > 1);
    if (forks.length) {
      const desc = forks
        .map(([size, m]) => {
          const roots = [...m].map(([root, ns]) => `${short(root)}（${[...new Set(ns.map((x) => x.source))].join('、')}；金鑰 ${[...new Set(ns.map((x) => x.key_id))].join('、')}）`);
          const keys = new Set([...m.values()].flatMap((ns) => ns.map((x) => x.key_id)));
          return `大小 ${size} 有 ${m.size} 個不同樹根：${roots.join(' ≠ ')}${keys.size > 1 ? '（簽章金鑰不同）' : ''}`;
        })
        .join('；');
      c.add('crosscheck', id, title, 'fail', `ADR Ledger 分叉證據（同一日誌出現兩個不同歷史）：${desc}。ADR Ledger 已簽之 STH 不可能在同一大小有兩個樹根，除非 ADR Ledger 對不同對象出示不同的日誌`);
      continue;
    }
    // STH 回退：已驗簽之 STH 中，較大的樹簽署時間早於較小的樹（同一日誌只增，時間也只進不退）。
    const sorted = [...g.nodes].sort((a, b) => a.tree_size - b.tree_size);
    const rollbacks: string[] = [];
    for (const big of sorted) {
      const later = sorted.filter((small) => small.tree_size < big.tree_size && Date.parse(small.timestamp) > Date.parse(big.timestamp));
      if (later.length) {
        const small = later.reduce((a, b) => (Date.parse(b.timestamp) > Date.parse(a.timestamp) ? b : a));
        rollbacks.push(
          `大小 ${big.tree_size} 之 STH 簽於 ${big.timestamp}（${big.source}），之後卻簽出較小的大小 ${small.tree_size}（${small.timestamp}，${small.source}）`,
        );
      }
    }
    if (rollbacks.length) {
      c.add(
        'crosscheck',
        id,
        title,
        'fail',
        `STH 回退（日誌被倒回較舊狀態後重新簽發，等同分叉證據）：${rollbacks.join('；')}。日誌只增不減，ADR Ledger 不可能先簽較大的樹、之後再簽較小的樹`,
      );
      continue;
    }
    // 每個大小須沿一致性證明（小→大）到達最大的大小：都是同一棵最大樹的前綴，才是同一歷史。
    const sizes = [...bySize.keys()].sort((a, b) => a - b);
    const maxSize = sizes[sizes.length - 1]!;
    const up = new Map<number, Set<number>>();
    for (const [a, b] of g.links) if (a < b) up.set(a, new Set([...(up.get(a) ?? []), b]));
    const reaches = (from: number): boolean => {
      const stack = [from];
      const seen = new Set<number>();
      while (stack.length) {
        const x = stack.pop()!;
        if (x === maxSize) return true;
        if (seen.has(x)) continue;
        seen.add(x);
        stack.push(...(up.get(x) ?? []));
      }
      return false;
    };
    const unlinked = sizes.filter((x) => !reaches(x));
    if (unlinked.length) {
      const linked = sizes.filter((x) => !unlinked.includes(x));
      c.add(
        'crosscheck',
        id,
        title,
        'unverified',
        `${g.sources.size} 份證明包之 STH 分成互不相連的部分：大小 ${unlinked.join('、')} 沒有可驗的一致性證明延伸到最大的樹（大小 ${linked.join('、')}）——互不相連，無法確認屬同一歷史（未驗不等於通過）`,
        { reason: 'not_linked', required: true },
      );
    } else {
      c.add('crosscheck', id, title, 'pass', `${g.sources.size} 份證明包之 STH（大小 ${sizes.join('、')}）同大小同根、不同大小以一致性證明相連：同一歷史`);
    }
  }

  // ---- 區域層：公開鏡像 ---------------------------------------------------------------------------
  const m = input.mirror;
  if (m) {
    const user = userFingerprints(input.trusted);
    const keyState = new Map<string, KeyTrust>();
    for (const k of m.keys) {
      const j = judgeKey(k.key_id, k.fingerprint, k.purpose, undefined, user);
      keyState.set(k.key_id, j);
      trust.push(j);
    }
    const verified: Array<{ region: string; size: number; root: string; source: string }> = [];
    const sigProblems: Array<{ region: string; text: string }> = [];
    const untrusted = new Set<string>();
    const verifySth = (s: RegionSth, source: string): boolean => {
      const key = m.keys.find((k) => k.key_id === s.signature.key_id && k.purpose === 'region_sth');
      const st = keyState.get(s.signature.key_id);
      if (!key || !st) {
        untrusted.add(`${s.signature.key_id}（鏡像 keys.json 無此金鑰）`);
        return false;
      }
      if (st.state !== 'pinned') {
        untrusted.add(`${st.key_id}（指紋 ${st.fingerprint}）`);
        return false;
      }
      if (s.payload.spec !== SPEC_ID || !verifyObject(key.pk, REGION_STH_KIND, s.payload, s.signature)) {
        sigProblems.push({ region: s.payload.region, text: `${source}：區域 STH（大小 ${s.payload.tree_size}）之 ADR Ledger 簽章無效（鏡像或證明包遭竄改）` });
        return false;
      }
      return true;
    };
    for (const x of m.sths) if (verifySth(x.sth, x.source)) verified.push({ region: x.sth.payload.region, size: x.sth.payload.tree_size, root: x.sth.payload.root_hash, source: x.source });
    for (const r of input.regionRoots) {
      if (isRegionSth(r.region_sth) && verifySth(r.region_sth, `${r.source} region_sth`)) {
        verified.push({ region: r.region_sth.payload.region, size: r.region_sth.payload.tree_size, root: r.region_sth.payload.root_hash, source: `${r.source} region_sth` });
      }
    }
    const regions = [...new Set([...verified.map((v) => v.region), ...input.regionRoots.map((r) => r.region), ...m.sths.map((x) => x.sth.payload.region)])].sort();
    for (const region of regions) {
      const id = `x.mirror[${region}]`;
      const title = `區域 ${region} 與公開鏡像比對`;
      const probs: string[] = sigProblems.filter((x) => x.region === region).map((x) => x.text);
      const vs = verified.filter((v) => v.region === region);
      const bySize = new Map<number, Map<string, string[]>>();
      for (const v of vs) {
        const mm = bySize.get(v.size) ?? new Map<string, string[]>();
        mm.set(v.root, [...(mm.get(v.root) ?? []), v.source]);
        bySize.set(v.size, mm);
      }
      for (const [size, mm] of bySize) {
        if (mm.size > 1) probs.push(`ADR Ledger 分叉證據（區域總樹）：大小 ${size} 有 ${mm.size} 個 ADR Ledger 簽之不同樹根：${[...mm].map(([r, src]) => `${short(r)}（${src.join('、')}）`).join(' ≠ ')}`);
      }
      // 鏡像相鄰版本之一致性證明
      let consOk = 0;
      for (const x of m.sths.filter((y) => y.sth.payload.region === region && y.consistency)) {
        const cons = x.consistency!;
        const a = bySize.get(cons.first);
        const b = bySize.get(cons.second);
        if (!a || !b || a.size !== 1 || b.size !== 1) continue;
        if (verifyConsistencyHex(cons.first, cons.second, cons.proof, [...a.keys()][0]!, [...b.keys()][0]!)) consOk++;
        else probs.push(`${x.source}：區域總樹 ${cons.first}→${cons.second} 一致性證明不成立（鏡像歷史被改寫）`);
      }
      const notInMirror: string[] = [];
      let matched = 0;
      for (const r of input.regionRoots.filter((x) => x.region === region)) {
        const mm = bySize.get(r.tree_size);
        if (!mm) {
          notInMirror.push(`${r.source}（大小 ${r.tree_size}）`);
          continue;
        }
        if (!mm.has(r.root_hash)) probs.push(`${r.source} 之區域總樹根 ${short(r.root_hash)}（大小 ${r.tree_size}）與公開鏡像 ${[...mm.keys()].map(short).join('、')} 不同`);
        else matched++;
      }
      if (probs.length) {
        c.add('crosscheck', id, title, 'fail', probs.join('；'));
      } else if (!vs.length) {
        c.add(
          'crosscheck',
          id,
          title,
          'unverified',
          untrusted.size
            ? `鏡像之區域 STH 簽章金鑰 ${[...untrusted].join('、')} 不在內建清單、亦未以 --trust-key 指定：鏡像不參與比對`
            : '鏡像中沒有此區域之 ADR Ledger 簽區域 STH',
          { reason: untrusted.size ? 'not_pinned' : 'not_provided', required: false },
        );
      } else if (notInMirror.length && !matched) {
        c.add('crosscheck', id, title, 'unverified', `鏡像中沒有與證明包相同大小之區域 STH，未能比對：${notInMirror.join('、')}`, { reason: 'not_provided', required: false });
      } else {
        c.add(
          'crosscheck',
          id,
          title,
          'pass',
          `鏡像 ${vs.length} 個 ADR Ledger 簽區域 STH 無分叉${consOk ? `、${consOk} 段一致性證明成立` : ''}；${matched} 個證明包區域總樹根與鏡像相同${notInMirror.length ? `（另 ${notInMirror.length} 個鏡像無同大小版本，未比對）` : ''}`,
        );
      }
    }
    if (!regions.length) {
      c.add('crosscheck', 'x.mirror', '公開鏡像', 'unverified', m.problems.join('；') || '鏡像快照中沒有區域 STH', { reason: 'malformed', required: false });
    } else if (m.problems.length) {
      c.add('crosscheck', 'x.mirror.input', '公開鏡像檔', 'unverified', `部分鏡像檔未採用：${m.problems.join('；')}`, { reason: 'malformed', required: false });
    }
  }
  return { checks: c.checks, trust };
}
