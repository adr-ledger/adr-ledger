// ADR Ledger 金鑰信任：驗證器內建「已知 ADR Ledger 金鑰指紋」清單，依地區。
//
// 證明包所附之 ADR Ledger 金鑰快照只是「ADR Ledger 停業後仍可驗簽」的材料，本身不證明金鑰屬於 ADR Ledger：任何人都能自產金鑰、
// 自建樹、自簽 STH 與收據。故 ADR Ledger 簽章所用金鑰必須是
//   (a) 本清單中非示範（evidential）之金鑰，或
//   (b) 使用者以 --trust-key 明示信任之指紋（須自行與 ADR Ledger 公開之指紋比對：官網、公開鏡像、證明書），
// 否則「ADR Ledger 金鑰與公開指紋相符」為必要項之「未驗」，結論為「無法驗證」。
//
// 示範（demo）金鑰：私鑰由公開字串衍生（tools/verifier/test/fixtures.ts），任何人都能用它簽；
// 列在清單中只為辨識與標示，不會自動信任——必須以 --trust-key 明示，且報告開頭與結論標示「demo 金鑰，不具證據力」。
//
// 正式金鑰（HSM／KMS）上線時以「新增一列」方式加入並升驗證器版本；撤換金鑰以 not_after 標註，不刪列。

import type { Region } from './core.js';

export interface KnownAKey {
  region: Region;
  key_id: string;
  /** SHA-256(原始 Ed25519 公鑰) hex（core keyFingerprint） */
  fingerprint: string;
  /** log：日誌金鑰（收據、STH、證明書）；region_sth：區域總樹 STH（公開鏡像） */
  purpose: 'log' | 'region_sth';
  /** 示範金鑰：私鑰公開，不具證據力；不自動信任 */
  demo: boolean;
  note: string;
  /**
   * 金鑰保護等級（規格 06 §1 v0.1.5；官網 /keys/ 與 keys.json 照列）。正式金鑰：Cloud KMS 軟體保護
   * {level: 'SOFTWARE', module: 'FIPS 140-2 Level 1', provider: 'Google Cloud KMS', key_version: <資源名>}。只供閱讀，不參與驗證。
   */
  key_protection?: { level: 'SOFTWARE' | 'HSM' | 'FILE'; module: string | null; provider: string; key_version: string };
}

export const DEMO_KEY_LABEL = 'demo 金鑰，不具證據力';

/** 內建清單版本（清單變動即升） */
export const KNOWN_A_KEYS_VERSION = '2026-12-10.1';

export const KNOWN_A_KEYS: readonly KnownAKey[] = Object.freeze([
  {
    region: 'tw',
    key_id: 'adrl-tw-demo',
    fingerprint: '33b039dd4945d766b9cbc866172e910eee30046daea315a0d0010f81fbacc875',
    purpose: 'log',
    demo: true,
    note: '示範情境（tools/verifier/examples/demo）之 ADR Ledger 日誌金鑰；私鑰由公開字串衍生，任何人都能簽。不具證據力。',
    key_protection: { level: 'FILE', module: null, provider: 'file', key_version: 'file' },
  },
  // 台灣正式金鑰（2026-12-10 於 Cloud KMS asia-east1 產生；儀式測試簽章與公鑰由營運端保存）
  {
    region: 'tw',
    key_id: 'adrl-tw-2026a',
    fingerprint: '63b7df8cd3141fabb1625539ebe2f846e489292e0fa8244435628f45beb65a63',
    purpose: 'log',
    demo: false,
    note: '台灣區日誌金鑰（收據、樹頭、證明書）；2026-12-10 生效。',
    key_protection: { level: 'SOFTWARE', module: 'FIPS 140-2 Level 1', provider: 'Google Cloud KMS', key_version: 'projects/adrl-prod-tw/locations/asia-east1/keyRings/adrl-tw/cryptoKeys/adrl-tw-log/cryptoKeyVersions/1' },
  },
  {
    region: 'tw',
    key_id: 'adrl-tw-anchor',
    fingerprint: '92f05acdde033fc027129359e15a827f84be01504b6c9ff9ab539663c46e188b',
    purpose: 'region_sth',
    demo: false,
    note: '台灣區區域總樹金鑰（公開鏡像）；2026-12-10 生效。',
    key_protection: { level: 'SOFTWARE', module: 'FIPS 140-2 Level 1', provider: 'Google Cloud KMS', key_version: 'projects/adrl-prod-tw/locations/asia-east1/keyRings/adrl-tw/cryptoKeys/adrl-tw-anchor/cryptoKeyVersions/1' },
  },
]);

export function knownKey(fingerprint: string, purpose: KnownAKey['purpose']): KnownAKey | undefined {
  const fp = fingerprint.toLowerCase();
  return KNOWN_A_KEYS.find((k) => k.fingerprint === fp && k.purpose === purpose);
}

export type TrustSource = 'builtin' | 'user';

export interface KeyTrust {
  key_id: string;
  fingerprint: string;
  purpose: KnownAKey['purpose'];
  /** pinned：在內建正式清單或使用者信任清單；demo_unconfirmed：內建 demo 金鑰但未以 --trust-key 明示；unknown：都不在；rejected：使用者給了清單而本金鑰不在其中 */
  state: 'pinned' | 'demo_unconfirmed' | 'unknown' | 'rejected';
  source?: TrustSource;
  demo: boolean;
  /** 內建清單之地區與證明包地區不同（金鑰屬他區） */
  region_mismatch?: string;
}

/**
 * 判定一把 ADR Ledger 金鑰之信任狀態。`userFps`：使用者 --trust-key（小寫 hex）。
 * 內建清單只在地區相符時採用（證明包 region 未知時不比地區）。
 */
export function judgeKey(keyId: string, fingerprint: string, purpose: KnownAKey['purpose'], region: string | undefined, userFps: Set<string>): KeyTrust {
  const fp = fingerprint.toLowerCase();
  const k = knownKey(fp, purpose);
  const demo = !!k?.demo;
  const base = { key_id: keyId, fingerprint: fp, purpose, demo };
  const regionMismatch = k && region && k.region !== region ? `內建清單記此金鑰屬 ${k.region} 區，證明包為 ${region} 區` : undefined;
  if (userFps.has(fp)) return { ...base, state: 'pinned', source: 'user', ...(regionMismatch ? { region_mismatch: regionMismatch } : {}) };
  if (k && !k.demo && !regionMismatch) return { ...base, state: 'pinned', source: 'builtin' };
  if (userFps.size) return { ...base, state: 'rejected', ...(regionMismatch ? { region_mismatch: regionMismatch } : {}) };
  if (k && k.demo) return { ...base, state: 'demo_unconfirmed' };
  return { ...base, state: 'unknown', ...(regionMismatch ? { region_mismatch: regionMismatch } : {}) };
}
