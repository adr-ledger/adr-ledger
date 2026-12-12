---
title: TypeScript SDK 參考
nav: TypeScript SDK
description: "@adr-ledger/sdk 參考：LedgerClient.open 設定、方法、輸入欄位、回傳的 RecordHandle、事件、錯誤類別與本機原文庫。"
group: integrate
order: 40
lede: "@adr-ledger/sdk 介面 v0.1 已凍結：下列名稱、參數、回傳形狀與錯誤類別不會改，只會新增選填項目。Python 版同名同義，見 Python SDK。"
---

## 安裝 {#install}

需求：Node.js ≥ 22.13（使用內建 `node:sqlite`，不需要原生模組）。ESM 與 CommonJS 皆可。

```bash
# 預覽版以 preview 標籤發布在 npm；會連 @adr-ledger/core 一起裝
npm install @adr-ledger/sdk@preview
```

## 開啟 client {#open}

```ts
import { LedgerClient } from '@adr-ledger/sdk';

const client = await LedgerClient.open({
  baseUrl: 'http://127.0.0.1:8791',
  apiToken: process.env.ADRL_API_TOKEN!,
  tenantId: 'tn_…',
  agentId: 'ag_…',
  homeRegion: 'tw',
  signer: { keyId: 'ak_…', secretKey },           // 32 bytes Ed25519 私鑰（Uint8Array）；正式環境建議改用 KMS／HSM 的 Signer
  storePath: '/var/lib/agent/adrl-originals.sqlite',
});
```

| 選項 | 必填 | 預設 | 說明 |
|---|---|---|---|
| `baseUrl` `apiToken` `tenantId` `agentId` `homeRegion` | ✓ | | 連線與身分。`homeRegion` 為 `tw`／`us`／`eu`，必須等於服務所在地區 |
| `signer` | ✓ | | `{ keyId, secretKey }`，或實作 `@adr-ledger/core` `Signer` 介面（`keyId`、`alg: 'Ed25519'`、`publicKey`、`async sign(bytes)`）的物件，例如接 KMS／HSM |
| `storePath` | ✓ | | 本機原文庫檔。一個代理人程序一個檔；所在目錄須為 0700 |
| `vendorId` `deployerId` | | | AI 廠商／企業代碼（`vd_…`／`dp_…`），須與 ADR Ledger 端登記相符 |
| `failPolicy` | | 見 [fail 策略](failure-modes.md) | 逐類覆寫，例如 `{ send_message: 'closed' }` |
| `ledgerKeys` | | 首次使用時信任並記住 | 釘選 ADR Ledger 日誌公鑰 `[{ key_id, public_key }]`；建議正式環境明確設定 |
| `timeoutMs` | | `5000` | 單次送件逾時 |
| `syncRetries` | | `1` | 同步送件重試次數 |
| `heartbeatIntervalMs` | | `60000` | 心跳間隔 |
| `flushIntervalMs` | | `5000` | 佇列非空時的背景補送間隔 |
| `includeRawResult` | | `true` | 動作後紀錄是否在雜湊欄位另存原始結果 |
| `breakerBaseMs` `breakerMaxMs` | | `2000`／`30000` | 斷路器退避；`0` 關閉 |
| `custody` | 服務要求託管時 | | 原文託管：`{ ownerPublicKey, operatorPublicKey, custodianPublicKey, operatorKeyId, custodianKeyId }`；公鑰寫死在設定，與[金鑰指紋公布](https://adrledger.com/keys/)比對，對不上拒絕啟動。見[原文託管](escrow.md#sdk) |
| `includeRawInput` | | `true` | 使用者輸入的原話是否寫進完整紀錄（因此一併加密託管）；`false` 時本地與託管都沒有 |
| `escrow` | | | v0.1.12 起停用：設定即拋 `RecordInputError`、拒絕啟動，見[舊版加密託管（已停用）](escrow.md#legacy) |
| `onEvent` | | | 事件回呼，見[事件](#events) |
| `fetch` `now` | | 全域 | 測試用注入 |

## 方法 {#methods}

| 方法 | 回傳 | 說明 |
|---|---|---|
| `recordConfig(input)` | `Promise<RecordHandle>` | **第一筆動作前紀錄之前必須呼叫一次**；設定變更時再呼叫。之後的紀錄自動帶 `config_hash` 等欄位 |
| `recordIntent(input)` | `Promise<RecordHandle>` | 動作前呼叫。fail-closed 類別在服務不可用時拋 `FailClosedError`，**呼叫端不得執行動作** |
| `recordResult(intent, input)` | `Promise<RecordHandle>` | 動作後呼叫。`intent` 可給 handle 或其 `record_hash`。永不 fail-closed（動作已發生） |
| `recordHeartbeat()` | `Promise<RecordHandle>` | 背景計時器自動呼叫 |
| `recordIncidentNotice(input)` | `Promise<RecordHandle>` | 記錄發現事故與通知對象 |
| `attestHeaders(handle)` | `Record<string,string>` | `{ 'X-Attest-Record': record_hash, 'X-Attest-Seq': '<log_id>/<seq>' }`，放進對外請求 |
| `flush()` | `Promise<FlushReport>` | 依原順序補送佇列；遇服務不可用即停 |
| `queueDepth()` | `number` | 待送筆數 |
| `getRecord(record_hash)` | `RecordHandle \| null` | 查本機紀錄 |
| `exportOriginal(record_hash)` | `OriginalBundle` | 原文包 `{spec, type:'original', record, salt}`，交驗證器用；**m 永不匯出** |
| `exportEvidence(record_hash)` | `EvidencePackage` | 原文包＋ADR Ledger 持有的那一版送件＋收據＋代理人公鑰 |
| `exportAll(dir)` | `number` | 每筆寫出 `<record_hash>.original.json` 與 `.evidence.json`（權限 0600） |
| `fetchProofBundle(record_hash)` | `Promise<object>` | 向服務取包含證明與樹根，**先在本機驗過**再回傳證明包 |
| `custodyEnvelope(record_hash)` | `object \| null` | 這筆送出時附的加密原文信封（未託管或本地已刪時為 `null`） |
| `destroyOriginals(record_hashes)` | `Promise<{destroyed, scope:'local', adr_escrow:'kept'}>` | 只刪本地的原文與 m；指紋、收據保留，ADR Ledger 保管的加密原文不受影響。見[保存期間](escrow.md#retention) |
| `close()` | `Promise<void>` | 停計時器、等進行中的呼叫、關原文庫 |

### recordedAction：一次包好動作前後 {#recorded-action}

```ts
import { recordedAction, FailClosedError } from '@adr-ledger/sdk';

try {
  const { value, intent, result } = await recordedAction(client, intentInput, async (handle, attestHeaders) => {
    return fetch(url, { method: 'POST', headers: { ...attestHeaders, 'content-type': 'application/json' }, body });
  });
} catch (e) {
  if (e instanceof FailClosedError) {
    // 動作沒有執行；告訴模型或使用者「暫時無法處理」
  } else throw e;
}
```

`run` 拋例外時會先記一筆 `result_status: "failure"` 再重拋；fail-closed 時 `run` 根本不會被呼叫。

> [!note] fail-closed 只在 ADR Ledger 無法寫入紀錄時發生，目的是避免出現沒有存證的動作，不是審查動作內容：ADR Ledger 只記錄與證明，不決定 AI 能不能做某件事，不做放行／拒絕判斷，也不提供 AI 行為政策。詳見 [fail-closed 與 fail-open](failure-modes.md#defaults)。

### requireConfirmation：高風險動作先請使用者逐筆確認 {#confirmation}

付款、訂購、刪除等動作（預設 `payment`、`order`、`delete`，可改），AI 執行前先呼叫你提供的確認回呼；確認紀錄寫入動作前紀錄，驗證器與證明書據以呈現「是否經逐筆確認、怎麼確認、確認的內容和執行的參數是否一致」。

```ts
import { requireConfirmation, ActionNotConfirmedError, FailClosedError } from '@adr-ledger/sdk';

try {
  await requireConfirmation(
    client,
    { action_class: 'payment', risk_tier: 3, tool_name: 'book_ticket', parameters, amount: '1400', currency: 'TWD', counterparty: 'THSR', trace_id },
    async (handle, attestHeaders, confirmed) => api.book(confirmed.parameters, attestHeaders), // 用「已確認的參數」執行
    { confirm: async (req) => ({ approved: await ui.ask(req.content), confirmer_id: user.id, method: 'in_app_dialog' }) },
  );
} catch (e) {
  if (e instanceof ActionNotConfirmedError) { /* 使用者沒確認（拒絕、逾時、出錯、內容不符）：沒有執行，已照樣記錄 */ }
  else if (e instanceof FailClosedError) { /* 已確認，但 ADR Ledger 不可用：付款照樣擋下 */ }
  else throw e;
}
```

- SDK 依**實際要執行的參數**產生確認內容（`req.content`：金額、幣別、對象、工具、摘要）並以雜湊綁定；畫面另行排版時以 `shown` 回傳實際顯示內容。金額、幣別、對象必須顯示且相同；等候確認期間參數被改也算不符。不符就不執行。
- 確認通過：明文申報 `approval_kind: ui_confirmation`、`human_in_loop: approved_this_action`、`error_correction_offered: confirm_step`，確認細節（方式、時間、畫面內容、綁定雜湊）只在雜湊欄位 `confirmation_*`。
- **介面確認不等於授權**：確認紀錄不寫入授權欄位（`approval`），證明書也不會把它說成授權。另有授權伺服器核發的 grant 時給 `approval_kind: 'authz_grant'`，SDK 保留。
- 選項：`actionClasses`、`timeoutMs`（預設 120000）、`method`、`summary`、`providerResponse`。範例：`examples/confirm-booking/`。

### 上游請求編號 {#provider-request-id}

動作前／後紀錄可帶 `provider_request_id`、`provider_response_id`（雜湊欄位）：上游模型或平台 API 回傳的請求編號，出事時可與上游自己的紀錄交叉比對。`providerRequestIds(response)` 會從 Anthropic／OpenAI SDK 回應的 `_request_id`、AWS 的 `$metadata.requestId`、回應本文的 `id` 取出；`recordedAction` 與 `requireConfirmation` 給 `providerResponse: msg` 即自動記入。ADR Ledger 不向上游查證，只固定此編號不晚於收件時間已被記錄。

## 輸入欄位 {#inputs}

輸入欄位名一律用規格欄位名（snake_case），TypeScript 與 Python 相同。「去向」欄說明這個值送給 ADR Ledger（明文）或只進指紋（雜湊）。

### IntentInput（動作前）

| 欄位 | 去向 | 說明 |
|---|---|---|
| `action_class` | 明文，必填 | `payment` `order` `send_message` `delete` `modify_record` `external_api` `file_write` `read_personal_data` `other` |
| `risk_tier` | 明文，必填 | 1–3，由你定義 |
| `human_in_loop` | 明文，必填 | `none` `pre_approved_scope` `approved_this_action` `human_present` |
| `approval_kind` | 明文，必填 | `none` `ui_confirmation` `authz_grant` `pre_approved_batch` |
| `error_correction_offered` | 明文 | `none` `confirm_step` `cancel_window` `review_hold` |
| `data_categories` `recipient_domain` | 明文，選用 | 租戶未開啟時服務拒收（422 `optional_field_disabled`） |
| `payload_complete` `payload_bytes` `excluded` | 明文，選用 | 這筆紀錄是否完整、略過了哪些欄位與理由（理由只收列舉值） |
| `tool_name` `parameters` `endpoint` `amount` `currency` `counterparty` | 雜湊 | 金額請給字串；給浮點數會依規則轉字串 |
| `approval` | 雜湊 | `{approver_id, approval_method, approval_time, approval_token_hash, grant_ref, authz_server_id, grant_scope_hash}` |
| `input_summary` 或 `input_summary_hash` | 雜湊 | 給原文時 SDK 算雜湊，原文不入紀錄 |
| `trace_id` `session_id` `parent_action_seq` `pre_state_hash` | 雜湊 | 建議 `trace_id` 用模型的 tool call id |
| `provider_request_id` `provider_response_id` | 雜湊 | 上游請求編號（v0.1.8），見[上游請求編號](#provider-request-id) |
| `fields` | 雜湊 | 規格中其他雜湊欄位（例如 `guardrail_verdicts`） |
| `ext` | 雜湊 | 你自訂的任何資料 |

### ResultInput（動作後）

`result_status`（必填；建議 `success`／`failure`／`partial`／`not_executed`）、`result`（原文，SDK 算 `result_payload_hash`）或 `result_payload_hash`、`pre_state_hash`、`post_state_hash`、`error`、`trace_id`、`session_id`、`action_class`、明文選用欄位、`fields`、`ext`。`intent_hash`、`config_hash` 由 SDK 自動帶。**`trace_id` 不會自動沿用**：請與動作前紀錄給同一個值（`recordedAction` 會自動處理），否則驗證器無法確認兩筆屬同一動作，結論為「無法驗證」。

### ConfigInput（設定）

| 欄位 | 說明 |
|---|---|
| `tool_manifest` 或 `tool_manifest_hash` | **必擇一**。給工具陣列時，依名稱排序後計算，能與後台登錄的工具清單比對 |
| `capture_policy` 或 `capture_policy_hash` | **必擇一**。你決定記什麼、不記什麼的政策 |
| `system_prompt`／`system_prompt_hash` | 系統指示 |
| `policy_doc`／`policy_doc_hash` | 政策文件（例如購物金規則） |
| `authorization_scope` | 原樣入雜湊欄位；證明書據此回答「當時被允許做什麼」 |
| `model_provider` `model_id` `model_version` | 模型資訊 |
| `fields` `ext` | 其他 |

原文與 `_hash` 同時給會拋 `RecordInputError`。

### RecordHandle（回傳）

```ts
{ record_hash, phase, action_class, local_id,
  status: 'submitted' | 'queued' | 'rejected',
  late_submission, receipt, log_id, seq }
```

## 事件 {#events}

`onEvent(e)` 收到 `{ type, record_hash?, detail?, severity? }`：

| type | 何時 |
|---|---|
| `stored` | 原文已寫進原文庫（送件前） |
| `submitted` `late_submitted` | 收據驗證通過；後者為佇列補送 |
| `queued` | 服務不可用，fail-open 類別進佇列 |
| `fail_closed` | fail-closed 類別被擋 |
| `rejected` | 服務明確拒收（設定錯誤居多） |
| `receipt_invalid` | 收據驗不過 |
| `unavailable` | 服務不可用 |
| `recovered_receipt` | 補送時發現先前其實已收件，取回原收據 |
| `heartbeat_error` | 心跳失敗 |

## 錯誤類別 {#errors}

| 類別 | 何時 | 該怎麼做 |
|---|---|---|
| `FailClosedError`（`reason: 'unavailable' \| 'receipt_invalid' \| 'rejected'`） | fail-closed 類別的動作前紀錄沒能取得有效收據 | **不要執行動作**。SDK 已自動補一筆 `not_executed` 動作後紀錄，日後補送 |
| `LedgerRejectedError`（`FailClosedError` 子類） | 服務以 4xx 拒收 fail-closed 動作 | 檢查金鑰、代碼、選用欄位設定 |
| `StoreWriteError` | 本機原文庫寫不進去 | 什麼都沒送出；修好磁碟或權限再重試。不論 fail 策略都會拋 |
| `RecordInputError` | 輸入不合規格 | 修正輸入；什麼都沒寫、沒送 |
| `ReceiptInvalidError` | 只由 `fetchProofBundle` 拋出 | 證明不一致，保留檔案並聯絡我們 |
| `ActionNotConfirmedError`（`outcome: 'rejected' \| 'timeout' \| 'error' \| 'mismatch'`） | `requireConfirmation`：使用者沒有確認 | 動作**沒有執行**，紀錄已照樣寫入；告訴使用者沒有執行 |

詳見[錯誤碼](errors.md)與 [fail-closed 與 fail-open](failure-modes.md)。

## 本機原文庫 {#store}

- 格式 `adr-ledger-store/1`，SQLite（WAL、`synchronous=FULL`），TypeScript 與 Python 可互讀。
- 一筆紀錄的原文、主秘密 m、兩版已簽送件與鏈頭在**同一個交易**寫入；寫成功才送。
- 檔案與 `-wal`／`-shm` 一律 0600；目錄須為 0700 且屬於執行者，否則拒絕啟動。
- 離線佇列就是同一張表裡尚未送出的紀錄，補送順序與 `prev_hash` 順序不會分歧。
- **請備份**：m 遺失的紀錄無法驗證。

## 其他匯出 {#exports}

`contentHash(value)`、`coerceNumbers(value)`、`esNumberString(n)`、`DEFAULT_FAIL_POLICY`、`effectiveFailPolicy()`、`verifyReceiptAgainst()`、`assembleFullRecord()`、`buildSubmission()`、`plaintextFields(phase)`、`SDK_VERSION`、`STORE_FORMAT`，以及上列錯誤類別。型別定義隨套件附 `.d.ts`。
