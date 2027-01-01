#!/usr/bin/env node
// adr-verify：ADR Ledger 開源驗證器（離線；不連線 ADR Ledger 的任何服務）。

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { formatText } from './format.js';
import { parseHeadersJson, parseTsaRootFile } from './l2l3.js';
import { parseJsonStrict } from './strict-json.js';
import { escrowChecks, formatEscrowText, openEscrowInputs, parseEscrowKey, type EscrowOpenOutcome } from './escrow.js';
import type { NamedJson } from './inputs.js';
import { EXIT_CODE, verifyFiles, type CaseReport } from './verify.js';
import { authorizationFailed, formatAuthorizationText, inspectAuthorization, isAuthorization } from './authorization.js';
import { controlReportFailed, formatControlReportText, inspectControlReport, isControlReport } from './control-report.js';
import { formatApportionmentText, type Lang } from './apportionment.js';
import { renderApportionmentHtml } from './apportionment-render.js';
import { LOCKUP_URI } from './brand.js';

const USAGE = `用法：adr-verify [選項] <檔案…>

  檔案可為證明包（type=proof_bundle）、原文包（type=original，含完整紀錄與鹽）、
  完整紀錄 JSON、存證證明書（certificate）、釋出授權書（adr-release-authorization/1、/2：
  顯示開啟依據與來源文件指紋；一併給證明包即驗 ADR 簽章）或 AI 控制報告（control_report：驗 ADR 簽章與內容雜湊）；可一次給多筆（例：config／intent／result 三段），
  自動配對並驗串接。任何 JSON 檔含重複鍵即視為格式錯誤（無法驗證）。

第一步：比對 ADR Ledger 金鑰指紋。ADR Ledger 簽章所用金鑰須在驗證器內建清單，或以 --trust-key 指定
  （指定前先與 ADR Ledger 公開之指紋——官網、公開鏡像、證明書——比對）；否則結論為「無法驗證」。

選項：
  -b, --bundle <檔>      指定證明包（可重複）
  -r, --record <檔>      指定原文包或完整紀錄（可重複）
      --salt <值>        該筆的鹽（base64url 或 64 位 hex；只有一筆原文時可用）
      --m <值>           該筆的主秘密 m（同上；先以 HKDF 衍生鹽）
      --trust-key <指紋> 信任之 ADR Ledger 金鑰指紋（SHA-256(公鑰) hex，可重複；含公開鏡像之區域 STH 金鑰）
      --tsa-root <檔>    另行信任之 TSA 根憑證（PEM 或 DER，可重複）；預設只信內建根
      --block-headers <檔>  比特幣區塊頭 JSON（{"<高度>": "<80 bytes hex>"}）；主網錨定必備
                         （取自自有 Bitcoin Core 或兩個公開來源交叉比對；未給時，主網只採用能鏈回內建檢查點之證明包快照）
      --mirror <檔或目錄>  公開樹根鏡像快照（adrl-mirror/1；可重複），參與跨證明包 STH 比對
      --escrow <檔>      託管輸入（可重複）：以 --escrow-key 解密取得原文包後一併驗證。可為
                         託管信封（adr-escrow/1、/2、/3）、託管取回回應（{"envelope": …}）或釋出包
                         （type=escrow_release_package）；全程本機解密
      --escrow-key <檔>  私鑰檔（{"secret_key": "<base64url>"}；tools/escrow keygen 之輸出）：
                         /1、/2 為收件人私鑰；/3 信封為代理商自鑰或部署者鑰；釋出包為申請時之一次性私鑰
      --escrow-export <目錄>  另將解出之原文包（04 §1 格式，含鹽、不含主秘密）寫入此目錄
      --bitcoin-network <mainnet|regtest>
                         預設 mainnet；regtest 僅供示範，報告標示「不具證據力」
      --strict           時間點（檢查 4）、錨定（檢查 5）未驗時，結論為「無法驗證」
      --json             輸出機器可讀 JSON
      --no-legend        不列各項檢查之白話說明
      --apportionment    改輸出歸因報告（規格 07-apportionment）：以本次提供之紀錄為範圍，逐筆列「設定是否載入、
                         動作是否在設定範圍內、是否經人工確認、是否補送／有缺口」並對應四格事實（保戶設錯／
                         廠商未載入新設定／AI 偏離／人為核可）；只列事實與依據紀錄，不寫誰該賠、不給比例，
                         結論欄留白（分攤由保險人依保單規則決定）。配 --json 輸出報告 JSON。結束碼同驗證結論
      --apportionment-out <目錄>
                         另寫出 apportionment.json、apportionment.zh.html、apportionment.en.html（隱含 --apportionment）
      --lang <zh|en>     歸因報告文字語言（預設 zh）
  -h, --help

結束碼：0 一致、1 不一致、2 無法驗證、64 用法或讀檔錯誤
例：adr-verify bundle.json --record original.json --trust-key <ADR Ledger 公開之金鑰指紋>
    adr-verify config.*.json intent.*.json result.*.json --trust-key <指紋> --json
    adr-verify bundle.json --escrow envelope.json --escrow-key my-escrow-key.json --trust-key <指紋>
    adr-verify bundle.json --escrow release-package.json --escrow-key requester-key.json --trust-key <指紋>
    adr-verify 證明書.json 商店-設定.original.json AI廠商-*.original.json --trust-key <指紋> --apportionment
    adr-verify <同上> --trust-key <指紋> --apportionment-out ./歸因報告 --lang en
    示範（demo 金鑰、regtest，不具證據力）：
    adr-verify examples/demo/*.json --trust-key $(cut -d' ' -f2 examples/demo/trusted-keys.txt) \
      --tsa-root examples/l2l3-demo/demo-tsa-root.crt \
      --block-headers examples/l2l3-demo/block-headers.regtest.json --bitcoin-network regtest --strict`;

async function main(argv: string[]): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        bundle: { type: 'string', short: 'b', multiple: true },
        record: { type: 'string', short: 'r', multiple: true },
        salt: { type: 'string' },
        m: { type: 'string' },
        'trust-key': { type: 'string', multiple: true },
        'tsa-root': { type: 'string', multiple: true },
        'block-headers': { type: 'string' },
        mirror: { type: 'string', multiple: true },
        escrow: { type: 'string', multiple: true },
        'escrow-key': { type: 'string' },
        'escrow-export': { type: 'string' },
        'bitcoin-network': { type: 'string' },
        strict: { type: 'boolean' },
        json: { type: 'boolean' },
        'no-legend': { type: 'boolean' },
        apportionment: { type: 'boolean' },
        'apportionment-out': { type: 'string' },
        lang: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n\n${USAGE}\n`);
    return 64;
  }
  const v = args.values;
  if (v.help) {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  const paths = [...(v.bundle ?? []), ...(v.record ?? []), ...args.positionals];
  if (!paths.length && !(v.escrow ?? []).length) {
    process.stderr.write(USAGE + '\n');
    return 64;
  }
  if (v.salt !== undefined && v.m !== undefined) {
    process.stderr.write('--salt 與 --m 只能擇一\n');
    return 64;
  }
  const files: NamedJson[] = [];
  for (const p of paths) {
    try {
      files.push(readJson(p, basename(p)));
    } catch (e) {
      process.stderr.write(`無法讀取 ${p}：${(e as Error).message}\n`);
      return 64;
    }
  }
  if ((v.escrow ?? []).length && v['escrow-key'] === undefined) {
    process.stderr.write('--escrow 須搭配 --escrow-key\n');
    return 64;
  }
  let escrow: EscrowOpenOutcome | undefined;
  if (v['escrow-key'] !== undefined) {
    let key: Uint8Array;
    try {
      key = parseEscrowKey(readFileSync(v['escrow-key'], 'utf8'));
    } catch (e) {
      process.stderr.write(`無法讀取託管私鑰 ${v['escrow-key']}：${(e as Error).message}\n`);
      return 64;
    }
    const inputs: NamedJson[] = [];
    for (const p of v.escrow ?? []) {
      try {
        inputs.push(readJson(p, basename(p)));
      } catch (e) {
        key.fill(0);
        process.stderr.write(`無法讀取託管輸入 ${p}：${(e as Error).message}\n`);
        return 64;
      }
    }
    escrow = await openEscrowInputs(key, inputs);
    key.fill(0);
    if (escrow.failures.length) {
      for (const f of escrow.failures) process.stderr.write(`無法解密託管信封 ${f.source}：${f.error}\n`);
      return 64;
    }
    if (v['escrow-export'] !== undefined) {
      try {
        mkdirSync(v['escrow-export'], { recursive: true });
        for (const [i, o] of escrow.opened.entries()) {
          writeFileSync(join(v['escrow-export'], `${String(i + 1).padStart(3, '0')}-${o.record_hash.slice(0, 16)}.original.json`), JSON.stringify(o.original.json, null, 2) + '\n');
        }
      } catch (e) {
        process.stderr.write(`無法寫入 ${v['escrow-export']}：${(e as Error).message}\n`);
        return 64;
      }
    }
    files.push(...escrow.opened.map((o) => o.original));
  }
  const mirror: NamedJson[] = [];
  for (const p of v.mirror ?? []) {
    try {
      mirror.push(...readMirror(p));
    } catch (e) {
      process.stderr.write(`無法讀取鏡像 ${p}：${(e as Error).message}\n`);
      return 64;
    }
  }
  const net = v['bitcoin-network'] ?? 'mainnet';
  if (net !== 'mainnet' && net !== 'regtest') {
    process.stderr.write(`--bitcoin-network 只接受 mainnet 或 regtest（得 ${net}）\n`);
    return 64;
  }
  const extraTsaRoots: Uint8Array[] = [];
  for (const p of v['tsa-root'] ?? []) {
    try {
      extraTsaRoots.push(...parseTsaRootFile(new Uint8Array(readFileSync(p))));
    } catch (e) {
      process.stderr.write(`無法讀取 TSA 根憑證 ${p}：${(e as Error).message}\n`);
      return 64;
    }
  }
  let blockHeaders: Record<number, string> | undefined;
  if (v['block-headers'] !== undefined) {
    try {
      blockHeaders = parseHeadersJson(readFileSync(v['block-headers'], 'utf8'));
    } catch (e) {
      process.stderr.write(`無法讀取區塊頭 ${v['block-headers']}：${(e as Error).message}\n`);
      return 64;
    }
  }
  // v0.1.15：釋出授權書只檢視（開啟依據、來源文件指紋、ADR 簽章），不進證據鏈驗證
  const authFiles = files.filter((f) => isAuthorization(f.json));
  const auths = authFiles.map((f) => inspectAuthorization(f, files, { trustedKeyFingerprints: v['trust-key'] }));
  for (let i = files.length - 1; i >= 0; i--) if (isAuthorization(files[i]!.json)) files.splice(i, 1);
  // v0.1.16：AI 控制報告只驗 ADR 簽章與內容雜湊（報表自帶公鑰，以指紋釘選判定），不進證據鏈驗證
  const reports = files.filter((f) => isControlReport(f.json)).map((f) => inspectControlReport(f, { trustedKeyFingerprints: v['trust-key'] }));
  for (let i = files.length - 1; i >= 0; i--) if (isControlReport(files[i]!.json)) files.splice(i, 1);
  if ((auths.length || reports.length) && !files.length && !escrow) {
    if (v.json) process.stdout.write(JSON.stringify({ ...(auths.length ? { authorizations: auths } : {}), ...(reports.length ? { control_reports: reports } : {}) }, null, 2) + '\n');
    else process.stdout.write(((auths.length ? formatAuthorizationText(auths) : '') + (reports.length ? formatControlReportText(reports) : '')).replace(/^\n+/, '') + '\n');
    if (auths.some(authorizationFailed) || reports.some(controlReportFailed)) return EXIT_CODE.inconsistent;
    return auths.every((a) => a.signature.status === 'pass') && reports.every((r) => r.signature.status === 'pass') ? EXIT_CODE.consistent : EXIT_CODE.unverifiable;
  }
  const lang = (v.lang ?? 'zh') as Lang;
  if (lang !== 'zh' && lang !== 'en') {
    process.stderr.write(`--lang 只接受 zh 或 en（得 ${String(v.lang)}）\n`);
    return 64;
  }
  const apportion = !!v.apportionment || v['apportionment-out'] !== undefined;
  const secret = v.salt !== undefined ? { salt: v.salt } : v.m !== undefined ? { m: v.m } : undefined;
  const report: CaseReport = await verifyFiles(
    { files, ...(secret ? { secret } : {}) },
    {
      strict: !!v.strict,
      ...(v['trust-key'] ? { trustedKeyFingerprints: v['trust-key'] } : {}),
      extraTsaRoots,
      bitcoinNetwork: net,
      ...(blockHeaders ? { blockHeaders } : {}),
      ...(mirror.length ? { mirror } : {}),
      ...(apportion ? { apportionment: true } : {}),
    },
  );
  if (apportion) {
    const ap = report.apportionment!;
    if (v['apportionment-out'] !== undefined) {
      const dir = v['apportionment-out'];
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'apportionment.json'), JSON.stringify(ap, null, 2) + '\n');
        for (const l of ['zh', 'en'] as const) writeFileSync(join(dir, `apportionment.${l}.html`), renderApportionmentHtml(ap, l, LOCKUP_URI ? { lockupDataUri: LOCKUP_URI } : {}));
      } catch (e) {
        process.stderr.write(`無法寫入 ${dir}：${(e as Error).message}\n`);
        return 64;
      }
    }
    if (v.json) process.stdout.write(JSON.stringify(ap, null, 2) + '\n');
    else process.stdout.write(formatApportionmentText(ap, lang) + '\n');
    return EXIT_CODE[report.verdict];
  }
  const escrowReport = escrow?.opened.map((o) => ({
    source: o.source,
    original: o.original.name,
    format: o.format,
    via: o.via,
    ...(o.release_id ? { release_id: o.release_id } : {}),
    record_hash: o.record_hash,
    checks: escrowChecks(o, files),
  }));
  if (v.json) process.stdout.write(JSON.stringify({ ...report, ...(escrowReport ? { escrow: escrowReport } : {}), ...(auths.length ? { authorizations: auths } : {}), ...(reports.length ? { control_reports: reports } : {}) }, null, 2) + '\n');
  else process.stdout.write(formatText(report, { legend: !v['no-legend'] }) + (escrow ? formatEscrowText(escrow, files) : '') + (auths.length ? formatAuthorizationText(auths) : '') + (reports.length ? formatControlReportText(reports) : '') + '\n');
  if (auths.some(authorizationFailed) || reports.some(controlReportFailed)) return EXIT_CODE.inconsistent;
  // 託管承諾不符＝不一致（同主流程：任何 ✗ 即不一致）
  if (escrowReport?.some((x) => x.checks.some((c) => c.status === 'fail'))) return EXIT_CODE.inconsistent;
  return EXIT_CODE[report.verdict];
}

function readJson(path: string, name: string): NamedJson {
  const { json, duplicateKeys } = parseJsonStrict(readFileSync(path, 'utf8'));
  return { name, json, ...(duplicateKeys.length ? { duplicateKeys } : {}) };
}

/** 鏡像：單一檔或目錄（遞迴讀 *.json；ots/*.json 等無簽章資料者由驗證核心略過）。 */
function readMirror(p: string): NamedJson[] {
  if (!statSync(p).isDirectory()) return [readJson(p, basename(p))];
  const out: NamedJson[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== '.git') walk(full);
      } else if (e.name.endsWith('.json')) out.push(readJson(full, relative(p, full)));
    }
  };
  walk(p);
  return out;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`驗證器內部錯誤：${(e as Error).stack ?? String(e)}\n`);
    process.exit(70);
  },
);
