---
title: 快速上手
nav: 快速上手
description: 約 10 分鐘：在自己電腦上啟動本機開發用 ADR Ledger、送出第一筆紀錄（設定、動作前、動作後），再用開源驗證器驗出「一致」，最後改一個字看它變成「不一致」。
group: start
order: 20
lede: 約 10 分鐘，全部在你自己的電腦上：啟動本機 ledger → 送出三筆紀錄 → 驗證器驗出「一致」→ 改一個字，看它變成「不一致」。不需要帳號、不需要 API key、不連外網。
---

> [!warn] 本機開發用 ledger 是記憶體內模擬 ADR Ledger API 的假服務（免資料庫），日誌以公開的示範金鑰簽章、沒有外部時戳與比特幣錨定，產生的紀錄**不具證據力**，只用來開發與測試。

## 0. 準備 {#prepare}

- Node.js 22.13 以上（SDK 使用內建的 `node:sqlite`）
- ADR Ledger 的完整原始碼（含本機開發用 ledger 服務；目前以早期合作方式提供，聯絡 hello@adrledger.com）。開源的規格、SDK 與驗證器在 [GitHub：adr-ledger/adr-ledger](https://github.com/adr-ledger/adr-ledger)。

在 repo 根目錄安裝並建置（第一次約 2–3 分鐘）：

```bash
npm install
npm run build:all
```

## 1. 啟動本機 ledger {#dev-ledger}

開第一個終端機：

```bash
npm run dev-ledger --prefix examples
```

它會在 `http://127.0.0.1:8791` 啟動服務，建好一個租戶、一個代理人與代理人金鑰，並把連線資訊寫進 `examples/adrl-dev.json`（權限 0600，內含代理人私鑰）。畫面最後會印出驗證器要用的**日誌金鑰指紋**，示範金鑰的指紋固定為：

```text
33b039dd4945d766b9cbc866172e910eee30046daea315a0d0010f81fbacc875
```

這個終端機保持開著。按 Ctrl-C 會停止假服務（記憶體資料隨之消失）、刪除 `adrl-dev.json` 與本機原文庫。要換埠：`npm run dev-ledger --prefix examples -- --port 8795`。

## 2. 送出第一筆紀錄 {#first-record}

開第二個終端機（同樣在 repo 根目錄）：

```bash
npx tsx examples/quickstart/first-record.ts examples/adrl-dev.json
```

```text 輸出（節錄）
對外動作帶的標頭： { 'X-Attest-Record': '95dbfa6f…', 'X-Attest-Seq': 'lg_wejpwjdx3jeshttm/1' }
config submitted  seq=0  b9954c68…
intent submitted  seq=1  95dbfa6f…
result submitted  seq=2  1995500e…
已匯出 6 個檔到 examples/adrl-quickstart-out
```

三筆都是 `submitted`：ADR Ledger 已收下指紋，並回了簽章收據與流水號（`seq`）。

## 3. 用驗證器驗 {#verify}

```bash
node tools/verifier/dist/adr-verify.mjs examples/adrl-quickstart-out/*.json \
  --trust-key 33b039dd4945d766b9cbc866172e910eee30046daea315a0d0010f81fbacc875
```

```text 結論
結論：一致（demo 金鑰，不具證據力）
  已驗之檢查全部通過：0. 檔案格式與版本、1. 原文沒被改、2. 紀錄在當批總指紋內、3. ADR Ledger 簽發、設定／輸入／輸出串接、跨證明包與公開鏡像比對。
```

結束碼為 `0`。「4. 時間點」與「5. 連 ADR Ledger 都改不了」顯示「未驗」，因為本機 ledger 沒有外部時戳與比特幣錨定——不影響「一致」，但結論只及於前幾項。

## 4. 改一個字試試 {#tamper}

把動作前紀錄的原文改掉一個參數，再驗一次：

```bash
sed -i 's/shipping_delay_apology/full_refund_offer/' examples/adrl-quickstart-out/2-intent.original.json
node tools/verifier/dist/adr-verify.mjs examples/adrl-quickstart-out/*.json \
  --trust-key 33b039dd4945d766b9cbc866172e910eee30046daea315a0d0010f81fbacc875
```

```text 結論
[1. 原文沒被改] ✗
  ✗ 重算 record_hash — 重算得 34b0ba57…，ADR Ledger 收到的是 95dbfa6f…：原文被改過，或鹽／主秘密 m 不對
結論：不一致（demo 金鑰，不具證據力）
```

結束碼為 `1`。這就是整套機制的核心：原文改一個字，指紋就對不上。

## 5. 程式裡做了什麼 {#code}

`examples/quickstart/first-record.ts` 的重點如下，放進你自己的專案也是同樣寫法：

```ts
import { readFileSync } from 'node:fs';
import { LedgerClient } from '@adr-ledger/sdk';
import { fromB64url } from '@adr-ledger/core';

const cfg = JSON.parse(readFileSync('examples/adrl-dev.json', 'utf8'));
const client = await LedgerClient.open({
  baseUrl: cfg.baseUrl, apiToken: cfg.apiToken, tenantId: cfg.tenantId, agentId: cfg.agentId, homeRegion: cfg.homeRegion,
  signer: { keyId: cfg.keyId, secretKey: fromB64url(cfg.secretKey) },
  ledgerKeys: cfg.ledgerKeys,                       // 釘選日誌公鑰
  storePath: './adrl-store/agent.sqlite',           // 本機原文庫：完整紀錄與每筆主秘密只存在這裡
});

// 設定紀錄：第一筆動作之前記一次
await client.recordConfig({ model_provider: 'example', model_id: 'scripted-model',
  system_prompt: '你是網路商店的 AI 客服。', tool_manifest: [{ name: 'send_email' }], capture_policy: { record: 'all_tools' } });

// 動作前：同步拿到收據
const intent = await client.recordIntent({ action_class: 'send_message', risk_tier: 1, human_in_loop: 'none', approval_kind: 'none',
  tool_name: 'send_email', parameters: { to: 'customer-123', template: 'shipping_delay_apology' }, trace_id: 'trace-001' });

// 執行動作：把收據編號帶進對外請求
await sendEmail({ headers: client.attestHeaders(intent) });

// 動作後：自動指向動作前紀錄
const result = await client.recordResult(intent, { result_status: 'success', result: { message_id: 'msg-001' }, trace_id: 'trace-001' });

// 匯出給驗證器：原文包（完整紀錄＋鹽）＋證明包（收據、包含證明、簽章樹根）
const original = client.exportOriginal(intent.record_hash);
const bundle = await client.fetchProofBundle(intent.record_hash);
await client.close();
```

> [!warn] **動作前與動作後要帶同一個 `trace_id`**（建議用模型的 tool call id）。缺了它，驗證器的「設定／輸入／輸出串接」無法確認兩筆是同一件事，結論會是「無法驗證」（結束碼 2）。`recordedAction` 會自動把同一個 trace 帶到兩筆。

## 下一步 {#next}

- 接到你用的框架：[框架接入範例](examples.md)（OpenAI Agents SDK、Anthropic、LangGraph、MCP、純 HTTP、Python）
- 了解每個選項：[TypeScript SDK](sdk-typescript.md)、[Python SDK](sdk-python.md)
- 決定服務不可用時怎麼辦：[fail-closed 與 fail-open](failure-modes.md)

## 用打包好的套件安裝（選用） {#packages}

套件尚未發布到 npm／PyPI。要在 repo 以外的專案試用，先在 repo 打包：

```bash
npm pack -w @adr-ledger/core -w @adr-ledger/sdk -w @adr-ledger/mcp-interceptor --pack-destination ./adrl-packages
npm pack ./tools/verifier --pack-destination ./adrl-packages
# 在你的專案
npm install /path/to/adrl-packages/adr-ledger-core-0.1.0-preview.tgz /path/to/adrl-packages/adr-ledger-sdk-0.1.0-preview.tgz
```

Python wheel：`python -m build sdks/python --wheel --outdir ./adrl-packages`（需 `pip install build`），再 `pip install ./adrl-packages/adr_ledger_sdk-0.1.0rc0-py3-none-any.whl`。
