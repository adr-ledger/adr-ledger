// 網頁版端到端：以 Playwright（chromium）開啟 file:// 單檔頁面，模擬拖入檔案，檢查三態結論並截圖。
// 用法：node test/web-e2e.mjs [截圖目錄]（先 npm run build）
// 頁面不得發出任何非 file:// 請求（離線驗證）；一旦發出即判失敗。

import { chromium } from 'playwright';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const shots = process.argv[2] ?? root + 'dist/screenshots/';
mkdirSync(shots, { recursive: true });
const page_url = pathToFileURL(root + 'dist/adr-verify.html').href;
const ex = (p) => ({ name: p.split('/').pop(), text: readFileSync(root + 'examples/' + p, 'utf8') });
const DEMO_FP = readFileSync(root + 'examples/demo/trusted-keys.txt', 'utf8').split(' ')[1].trim();
// 審查 新輸入之臨時檔（託管信封與私鑰、公開鏡像、含重複鍵之原文）；測完刪除
const fxDir = mkdtempSync(join(tmpdir(), 'adrv-web-'));
const gen = spawnSync(fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url)), ['test/web-e2e-fixtures.ts', fxDir], { cwd: root, encoding: 'utf8' });
if (gen.status !== 0) throw new Error(gen.stderr);
const fx = JSON.parse(readFileSync(join(fxDir, 'fixtures.json'), 'utf8'));

const demo = ['config', 'intent', 'result'].flatMap((n) => [ex(`demo/${n}.original.json`), ex(`demo/${n}.bundle.json`)]);
const tsTampered = demo.map((f) => (f.name === 'intent.bundle.json' ? ex('tampered/intent.bundle.timestamp-tampered.json') : f));
const tampered = [
  ex('demo/config.original.json'), ex('demo/config.bundle.json'),
  ex('tampered/intent.original.json'), ex('demo/intent.bundle.json'),
  ex('demo/result.original.json'), ex('demo/result.bundle.json'),
];

let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
};

const browser = await chromium.launch();
try {
  for (const [vw, tag] of [[1280, 'desktop'], [390, 'mobile']]) {
    const ctx = await browser.newContext({ viewport: { width: vw, height: 900 }, deviceScaleFactor: tag === 'mobile' ? 2 : 1 });
    const page = await ctx.newPage();
    const external = [];
    await page.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith('file:') || u.startsWith('blob:') || u.startsWith('data:')) return route.continue();
      external.push(u);
      return route.abort();
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(page_url);
    if (tag === 'desktop') await page.screenshot({ path: shots + '01-empty.png', fullPage: true });

    const dropFiles = async (files) => {
      await page.click('#clear');
      await page.evaluate((files) => {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([f.text], f.name, { type: 'application/json' }));
        const drop = document.getElementById('drop');
        drop.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
        drop.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, files);
      await page.waitForSelector('#verdict');
      return page.getAttribute('#verdict', 'data-verdict');
    };

    const setTrust = async (v) => {
      await page.fill('#trust', v);
      await page.dispatchEvent('#trust', 'change');
    };
    // 0) 未填信任指紋：demo 金鑰不自動信任 → 無法驗證、醒目提示未釘選
    const v0 = await dropFiles(demo);
    check(v0 === 'unverifiable', `[${tag}] 未填 ADR Ledger 金鑰指紋 → 無法驗證（得 ${v0}）`);
    check(await page.isVisible('#unpinned-banner'), `[${tag}] 未釘選 ADR Ledger 金鑰醒目提示`);
    check((await page.locator('li[data-check="3.pin"][data-status="unverified"]').count()) === 3, `[${tag}] 3.pin 三筆皆未驗`);
    check(!(await page.textContent('#verdict h2')).includes('一致'), `[${tag}] 結論不得為一致`);
    const overflow0 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow0 <= 0, `[${tag}] 未釘選頁無水平捲動（溢出 ${overflow0}px；長指紋須換行）`);
    await page.screenshot({ path: shots + `00-unpinned-${tag}.png`, fullPage: true });

    // 1) 填入 demo 指紋：一致（demo 金鑰，不具證據力）
    await setTrust(DEMO_FP);
    await page.waitForFunction(() => document.getElementById('verdict')?.dataset.verdict === 'consistent');
    const v1 = await page.getAttribute('#verdict', 'data-verdict');
    check(v1 === 'consistent', `[${tag}] 示範三段＋demo 指紋 → 一致（得 ${v1}）`);
    check((await page.textContent('#verdict h2')).includes('demo 金鑰，不具證據力'), `[${tag}] 結論旁標示 demo 金鑰不具證據力`);
    check(await page.isVisible('#demo-banner'), `[${tag}] demo 金鑰橫幅`);
    check(!(await page.isVisible('#unpinned-banner')), `[${tag}] 釘選後無未釘選提示`);
    check((await page.locator('#files li').count()) === 6, `[${tag}] 檔案清單 6 筆`);
    check((await page.locator('[data-item="chain"] li[data-status="pass"]').count()) === 3, `[${tag}] 串接 3 項通過`);
    check((await page.locator('li[data-check^="4.tsa"][data-status="unverified"]').count()) === 3, `[${tag}] 時戳 3 筆皆標未驗`);
    // v0.1.18 歸因報告：四格事實＋匯出（示範 intent 金額超出載入設定上限 → AI 偏離＝是；未附部署者設定 → 廠商未載入＝無法判定）
    check((await page.locator('[data-item="apportionment"] [data-apportionment-row]').count()) === 1, `[${tag}] 歸因報告 1 列`);
    check((await page.getAttribute('[data-item="apportionment"] [data-cell="output_deviation"]', 'data-state')) === 'shown', `[${tag}] 歸因報告：AI 偏離＝紀錄顯示`);
    check((await page.getAttribute('[data-item="apportionment"] [data-cell="stale_config"]', 'data-state')) === 'undeterminable', `[${tag}] 歸因報告：廠商未載入新設定＝無法判定（未附部署者設定）`);
    if (tag === 'desktop') {
      // 信任指紋欄仍有焦點：第一次點擊會先觸發 blur→change→重新驗證、重繪結果區，點擊落空。先移開焦點、等重繪完成
      await page.evaluate(() => document.activeElement?.blur());
      await page.waitForTimeout(500);
      for (const [id, want] of [['#ap-json', '"adr-apportionment/1"'], ['#ap-html-zh', '分攤由保險人依保單規則決定'], ['#ap-html-en', 'decided by the insurer under the policy rules']]) {
        const [dl] = await Promise.all([page.waitForEvent('download'), page.click(id)]);
        const p = await dl.path();
        const txt = p ? readFileSync(p, 'utf8') : '';
        check(txt.includes(want), `[${tag}] 歸因報告匯出 ${id} 含「${want}」`);
        if (id !== '#ap-json') check(txt.includes('data:image/svg+xml') && !/https?:\/\//.test(txt.replace(/xmlns(:\w+)?="http:\/\/www\.w3\.org\/[^"]*"/g, '').replace(/http%3A%2F%2Fwww\.w3\.org[^"'\s)]*/g, '')), `[${tag}] 歸因報告 HTML ${id} 內嵌字標、無外部資源`);
      }
    }
    const overflow =await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 0, `[${tag}] 無水平捲動（溢出 ${overflow}px）`);
    await page.screenshot({ path: shots + `02-consistent-${tag}.png`, fullPage: true });

    if (tag === 'desktop') {
      // 2) 原文改一字：不一致
      const v2 = await dropFiles(tampered);
      check(v2 === 'inconsistent', `[${tag}] 原文改一字 → 不一致（得 ${v2}）`);
      check((await page.locator('[data-item^="intent"] li[data-check="1.hash"][data-status="fail"]').count()) === 1, `[${tag}] intent 檢查 1 標 ✗`);
      await page.screenshot({ path: shots + '03-inconsistent-tampered.png', fullPage: true });

      // 3) 只有證明包：無法驗證
      const v3 = await dropFiles([ex('demo/intent.bundle.json')]);
      check(v3 === 'unverifiable', `[${tag}] 只拖證明包 → 無法驗證（得 ${v3}）`);
      await page.screenshot({ path: shots + '04-unverifiable-bundle-only.png', fullPage: true });

      // 4) 嚴格模式：示範三段 → 無法驗證（時間點未驗）
      await dropFiles(demo);
      await page.click('details.opts summary');
      await page.check('#strict');
      await page.waitForFunction(() => document.getElementById('verdict')?.dataset.verdict === 'unverifiable');
      check(true, `[${tag}] 嚴格模式 → 無法驗證`);
      await page.uncheck('#strict');
      // 5) 信任指紋錯誤 → 不一致
      await setTrust('00'.repeat(32));
      await page.waitForFunction(() => document.getElementById('verdict')?.dataset.verdict === 'inconsistent');
      check(true, `[${tag}] 信任指紋不符 → 不一致`);
      await page.screenshot({ path: shots + '05-untrusted-key.png', fullPage: true });
      await setTrust(DEMO_FP);
    }
    // 9) 原文含重複鍵 → 無法驗證、檔案標「含重複鍵」
    await page.evaluate(() => { document.querySelector('details.opts').open = true; });
    const dup = { name: 'intent.original.json', text: readFileSync(fx.dupOriginal, 'utf8') };
    const v9 = await dropFiles(demo.map((f) => (f.name === 'intent.original.json' ? dup : f)));
    check(v9 === 'unverifiable', `[${tag}] 原文含重複鍵 → 無法驗證（得 ${v9}）`);
    check((await page.textContent('#files')).includes('含重複鍵'), `[${tag}] 檔案清單標示含重複鍵`);
    check((await page.locator('li[data-check="0.original"][data-status="unverified"]').count()) === 1, `[${tag}] 0.original 標未驗（格式錯誤）`);
    if (tag === 'desktop') await page.screenshot({ path: shots + '09-duplicate-keys.png', fullPage: true });
    // 10) 解密託管：只拖 intent 證明包＋信封＋私鑰 → 原文包取自託管 → 一致
    await dropFiles([ex('demo/intent.bundle.json')]);
    await page.setInputFiles('#escrow-env', fx.escrow);
    await page.setInputFiles('#escrow-key', fx.escrowKey);
    await page.waitForFunction(() => document.getElementById('verdict')?.dataset.verdict === 'consistent');
    check((await page.textContent('#escrow-status')).includes('已解密 1 份'), `[${tag}] 託管解密 1 份`);
    check((await page.locator('li[data-check="1.hash"][data-status="pass"]').count()) === 1, `[${tag}] 託管原文 → 1.hash 通過`);
    await page.screenshot({ path: shots + `10-escrow-${tag}.png`, fullPage: true });
    await page.click('#escrow-clear');
    await page.waitForFunction(() => document.getElementById('verdict')?.dataset.verdict === 'unverifiable');
    check((await page.textContent('#escrow-key-name')) === '未載入', `[${tag}] 清除後私鑰自記憶體移除`);
    // 10b) adr-escrow/3 釋出包＋申請人一次性私鑰＋帶 escrow_sha256 之證明包 → 一致、承諾比對 ✓、可下載原文包
    await dropFiles([{ name: 'intent.escrow3.bundle.json', text: readFileSync(fx.escrow3Bundle, 'utf8') }]);
    await page.setInputFiles('#escrow-env', fx.releasePackage);
    await page.setInputFiles('#escrow-key', fx.requesterKey);
    await page.waitForFunction(() => document.getElementById('verdict')?.dataset.verdict === 'consistent');
    check((await page.locator('#escrow-status [data-check="escrow.commitment"][data-status="pass"]').count()) === 1, `[${tag}] 釋出包：託管承諾比對 ✓`);
    check((await page.locator('#escrow-status button.escrow-dl').count()) === 1, `[${tag}] 釋出包：可下載原文包`);
    const overflow10 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow10 <= 0, `[${tag}] 託管結果無水平捲動（溢出 ${overflow10}px）`);
    await page.locator('#escrow-status').screenshot({ path: shots + `10b-escrow3-release-${tag}.png` });
    await page.click('#escrow-clear');
    await page.waitForFunction(() => document.getElementById('verdict')?.dataset.verdict === 'unverifiable');
    // 11) 公開鏡像：鏡像金鑰一併釘選 → 跨鏡像比對通過
    await setTrust(`${DEMO_FP} ${fx.mirrorKeyFingerprint}`);
    await page.setInputFiles('#mirror', fx.mirror);
    await dropFiles(demo);
    await page.waitForFunction(() => document.querySelector('li[data-check="x.mirror[tw]"]')?.getAttribute('data-status') === 'pass');
    check((await page.getAttribute('#verdict', 'data-verdict')) === 'consistent', `[${tag}] 鏡像比對通過 → 一致`);
    check((await page.locator('[data-item="crosscheck"] li[data-status="pass"]').count()) === 2, `[${tag}] 跨證明包 STH 與鏡像 2 項通過`);
    const overflow11 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow11 <= 0, `[${tag}] 鏡像頁無水平捲動（溢出 ${overflow11}px）`);
    await page.screenshot({ path: shots + `11-mirror-${tag}.png`, fullPage: true });
    await page.click('#mirror-clear');
    await setTrust(DEMO_FP);
    // 6) L2／L3 三個進階輸入：示範 TSA 根＋regtest 區塊頭＋regtest 開關＋嚴格模式
    if (await page.isChecked('#strict')) await page.uncheck('#strict');
    await page.setInputFiles('#tsaroot', root + 'examples/l2l3-demo/demo-tsa-root.crt');
    await page.setInputFiles('#headers', root + 'examples/l2l3-demo/block-headers.regtest.json');
    await page.waitForFunction(() => document.getElementById('headers-name')?.textContent?.includes('6 個區塊頭'));
    check((await page.textContent('#tsaroot-list')).includes('demo-tsa-root.crt'), `[${tag}] 已載入 TSA 根憑證`);
    await page.check('#regtest');
    await page.check('#strict');
    const v6 = await dropFiles(demo);
    await page.waitForFunction(() => document.querySelectorAll('li[data-check^="5.ots"][data-status="pass"]').length === 3);
    check(v6 === 'consistent', `[${tag}] 三個 L2／L3 輸入＋嚴格 → 一致（得 ${v6}）`);
    check((await page.locator('li[data-check^="4.tsa"][data-status="pass"]').count()) === 3, `[${tag}] 時戳 3 筆通過`);
    check((await page.locator('li[data-check^="5.ots"][data-status="pass"]').count()) === 3, `[${tag}] 錨定 3 筆通過`);
    check((await page.textContent('#verdict h2')).includes('regtest 示範，不具證據力'), `[${tag}] 結論旁標示 regtest 不具證據力`);
    check((await page.textContent('#verdict h2')).includes('demo 金鑰，不具證據力'), `[${tag}] 結論旁標示 demo 金鑰不具證據力`);
    check(await page.isVisible('#regtest-banner'), `[${tag}] regtest 警示橫幅`);
    const overflow6 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow6 <= 0, `[${tag}] L2／L3 一致頁無水平捲動（溢出 ${overflow6}px）`);
    await page.screenshot({ path: shots + `06-l2l3-consistent-${tag}.png`, fullPage: true });
    // 7) 時戳倒填 → 不一致
    const v7 = await dropFiles(tsTampered);
    check(v7 === 'inconsistent', `[${tag}] 時戳遭竄改 → 不一致（得 ${v7}）`);
    check((await page.locator('[data-item^="intent"] li[data-check^="4.tsa"][data-status="fail"]').count()) === 1, `[${tag}] intent 時戳標 ✗`);
    await page.screenshot({ path: shots + `07-l2l3-timestamp-tampered-${tag}.png`, fullPage: true });
    // 8) 關掉 regtest：區塊頭不採用 → 嚴格模式下無法驗證（不誤判竄改）
    await dropFiles(demo);
    await page.uncheck('#regtest');
    await page.waitForFunction(() => document.getElementById('verdict')?.dataset.verdict === 'unverifiable');
    check(!(await page.isVisible('#regtest-banner')), `[${tag}] 主網：regtest 區塊頭不採用 → 無法驗證、無 regtest 橫幅`);

    check(external.length === 0, `[${tag}] 無任何對外網路請求（${external.length}）`);
    check(errors.length === 0, `[${tag}] 無頁面錯誤 ${errors.join(' | ')}`);
    await ctx.close();
  }
} finally {
  await browser.close();
  rmSync(fxDir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} 項失敗` : '\n全部通過');
console.log('截圖：' + shots);
process.exit(failures ? 1 : 0);
