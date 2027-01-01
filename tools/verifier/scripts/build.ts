// 建置：
//   dist/adr-verify.mjs   CLI 單檔（Node ≥ 22，零執行期相依）
//   dist/adr-verify.html  網頁單檔（JS 內嵌，file:// 直接開啟，離線可用）
// esbuild 為 vite 之相依，repo 根目錄 npm ci 後即有。

import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
mkdirSync(root + 'dist', { recursive: true });
// 歸因報告 HTML 抬頭之字標：brand/svg 原檔逐字（src/brand.ts）
const lockupUri = 'data:image/svg+xml,' + encodeURIComponent(readFileSync(root + '../../brand/svg/adr-ledger-lockup.svg', 'utf8').trim());
const define = { __ADRL_LOCKUP_URI__: JSON.stringify(lockupUri) };

await build({
  entryPoints: [root + 'src/cli.ts'],
  outfile: root + 'dist/adr-verify.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  define,
  legalComments: 'inline',
  logLevel: 'warning',
});

const web = await build({
  entryPoints: [root + 'src/web/main.ts'],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  define,
  minify: true,
  write: false,
  legalComments: 'inline',
  logLevel: 'warning',
});
const js = web.outputFiles[0]!.text.replace(/<\/script/gi, '<\\/script');
// 標誌：brand/svg 原檔（品牌套件，不重繪）逐字以 data URI 內嵌，單檔離線可用。品牌 v1.2：
//   網站圖示＝adr-ledger-mark-small.svg（橘底白符號）；導覽列＝淺色 small-on-white、深色 small-reverse（依主題切換）。
const markUri = (f: string) => 'data:image/svg+xml,' + encodeURIComponent(readFileSync(root + '../../brand/svg/' + f, 'utf8').trim());
const html = readFileSync(root + 'src/web/index.html', 'utf8')
  .replaceAll('{{MARK_SMALL}}', () => markUri('adr-ledger-mark-small.svg'))
  .replaceAll('{{MARK_SMALL_ON_WHITE}}', () => markUri('adr-ledger-mark-small-on-white.svg'))
  .replaceAll('{{MARK_SMALL_REVERSE}}', () => markUri('adr-ledger-mark-small-reverse.svg'))
  .replace('<!--APP-->', () => `<script>${js}</script>`);
writeFileSync(root + 'dist/adr-verify.html', html);
console.log(`built dist/adr-verify.mjs, dist/adr-verify.html (${(html.length / 1024).toFixed(0)} KiB)`);
