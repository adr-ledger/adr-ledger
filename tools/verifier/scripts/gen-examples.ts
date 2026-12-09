// 產生 examples/：示範情境（AI 客服誤發購物金）三段之原文包與證明包、一份被改一字的原文，
// 以及 L2／L3 示範用品（錨定元件本地假 TSA 根憑證、regtest 區塊頭）與一份時戳遭竄改的證明包。
// 確定性輸出（L2／L3 取自 test/l2l3-demo/ 之已提交產物，不重新簽發）；
// 測試會檢查 repo 內的檔案與此腳本一致。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fromB64url, toB64url } from '../src/core.js';
import { buildDemoCase, clone, DEMO_L2L3_DIR } from '../test/fixtures.js';

/**
 * 把時戳符記內 TSTInfo 的 genTime 往前改一週（ASCII「YYYYMMDD」就地替換，長度不變、DER 仍可解析）：
 * 模擬「倒填時戳」；TSA 簽章所涵蓋之 messageDigest 對不上 → 檢查 4 ✗。
 */
export function backdateTokenGenTime(tokenB64: string): string {
  const der = fromB64url(tokenB64);
  const text = new TextDecoder('latin1').decode(der);
  const m = /(\d{8})(\d{6})Z/.exec(text);
  if (!m) throw new Error('符記內找不到 GeneralizedTime');
  const d = new Date(Date.UTC(+m[1]!.slice(0, 4), +m[1]!.slice(4, 6) - 1, +m[1]!.slice(6, 8)) - 7 * 86400_000);
  const ymd = d.toISOString().slice(0, 10).replace(/-/g, '');
  const out = der.slice();
  for (let i = 0; i < 8; i++) out[m.index + i] = ymd.charCodeAt(i);
  return toB64url(out);
}

export async function exampleFiles(): Promise<Record<string, unknown>> {
  const d = await buildDemoCase();
  const out: Record<string, unknown> = {};
  for (const n of ['config', 'intent', 'result'] as const) {
    out[`demo/${n}.original.json`] = d.original(n);
    out[`demo/${n}.bundle.json`] = d.bundle(n);
  }
  const tampered = clone(d.original('intent')) as { record: { amount: string } };
  tampered.record.amount = '500'; // 原為 5000：事後想把誤發金額改小
  out['tampered/intent.original.json'] = tampered;
  // 時戳被倒填一週（genTime 改早 7 天）：TSA 簽章對不上 → 檢查 4 ✗
  const tb = clone(d.bundle('intent'));
  tb.timestamps[0] = { ...tb.timestamps[0]!, token: backdateTokenGenTime(tb.timestamps[0]!.token) };
  out['tampered/intent.bundle.timestamp-tampered.json'] = tb;
  out['demo/trusted-keys.txt'] = `${d.logSigner.keyId} ${d.logKeyFingerprint}\n`;
  // 示範用 L2／L3 信任材料（不具證據力）：放在 demo/ 之外，免得 demo/*.json 誤收
  out['l2l3-demo/demo-tsa-root.crt'] = readFileSync(DEMO_L2L3_DIR + 'demo-tsa-root.crt', 'utf8');
  out['l2l3-demo/block-headers.regtest.json'] = readFileSync(DEMO_L2L3_DIR + 'block-headers.regtest.json', 'utf8');
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('../examples/', import.meta.url));
  for (const [p, v] of Object.entries(await exampleFiles())) {
    mkdirSync(root + p.replace(/[^/]+$/, ''), { recursive: true });
    writeFileSync(root + p, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n');
    console.log('wrote examples/' + p);
  }
}
