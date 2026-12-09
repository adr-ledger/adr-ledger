// 託管輸入（spec 06-escrow §1）：收件人以自己的 X25519 私鑰解密託管信封，得原文包（只含鹽、不含 m），
// 交一般流程驗證。私鑰只在記憶體中使用：CLI 讀檔後用完即清零；網頁不寫入任何儲存。CLI 與網頁共用。

import { fromB64url, openEscrow } from './core.js';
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

/** 解密一份託管信封 → 原文包（名稱 `<信封檔名>（託管解密）`）。信封含重複鍵、非信封、金鑰不符、密文遭改皆拋錯。 */
export async function openEscrowFile(secretKey: Uint8Array, f: NamedJson): Promise<NamedJson> {
  if (f.duplicateKeys?.length) throw new Error(DUPLICATE_KEY_PROBLEM(f.duplicateKeys));
  const o = await openEscrow(secretKey, f.json);
  return { name: `${f.name}（託管解密）`, json: o.original };
}
