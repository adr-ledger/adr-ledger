---
title: MCP 攔截器
nav: MCP 攔截器
description: "@adr-ledger/mcp-interceptor：在 MCP 工具呼叫處用另一把金鑰另記一份紀錄（第二條記錄管道），三種掛法、工具分類、被擋時的錯誤碼與兩路對帳。"
group: integrate
order: 70
lede: SDK 記的是代理人「說」它做了什麼；攔截器在 MCP 工具真正被呼叫的地方另記一份。兩份對得上，代表兩條管道看到同一件事；只出現在攔截器的，就是繞過 SDK 的呼叫。
---

> [!note] **攔截器的獨立性有限。**它和 SDK 分開金鑰、分開代理人身分、分開原文庫，但仍在被稽核方自己的環境裡執行。兩路對帳一致只表示兩條寫入路徑看到同一件事，不證明所有動作都有紀錄：不走 MCP 的動作、兩路都被關掉的情形，對帳看不到。證明書與驗證器會照此標示。

## 安裝 {#install}

```bash
# 技術預覽：以 repo 打包出的檔案安裝（相依 @adr-ledger/sdk、@adr-ledger/core）
npm install ./adr-ledger-core-0.1.0-preview.tgz ./adr-ledger-sdk-0.1.0-preview.tgz ./adr-ledger-mcp-interceptor-0.1.0-preview.tgz
# 正式發布後
npm install @adr-ledger/mcp-interceptor@preview @adr-ledger/sdk@preview
```

## 三種掛法 {#modes}

| 掛法 | 函式／指令 | 看得到 JSON-RPC id | 適用 |
|---|---|---|---|
| client 端 | `interceptClient(client, ic)`：包住 `client.callTool` | 否，trace 改用 `_meta` 或自動產生 | 代理人程序內 |
| server 端 | `interceptServer(server, ic)`：包住 `tools/call` 處理函式（註冊前後皆可） | 是 | 工具伺服器方 |
| stdio proxy | `adrl-mcp-proxy --config proxy.json -- <server 指令>` | 是 | 兩邊程式都不改，夾在中間 |

每次 `tools/call`：

1. 轉送**前**用攔截器自己的 `LedgerClient` 記動作前紀錄（工具名、參數、trace、session）。
2. `payment`、`delete` 類（以及預設下判斷不出類別的工具）在服務不可用、收據無效或被拒收時**擋下**：不轉送，回 JSON-RPC 錯誤 `-32050`，`data.adr_ledger = "blocked"`；其他類別照常轉送，紀錄進佇列。
3. 回應**後**記動作後紀錄：一般結果記 `success`；`isError: true` 與 JSON-RPC 錯誤記 `failure`。動作後紀錄永不阻擋回應。

## 程式寫法 {#usage}

```ts
import { LedgerClient } from '@adr-ledger/sdk';
import { McpLedgerInterceptor, interceptServer } from '@adr-ledger/mcp-interceptor';

// 攔截器自己的身分：另一個代理人、另一把金鑰、另一個原文庫
const icLedger = await LedgerClient.open({ baseUrl, apiToken, tenantId, agentId: 'ag_攔截器', homeRegion: 'tw',
  signer: { keyId: 'ak_攔截器', secretKey }, storePath: '/var/lib/agent/adrl-mcp-interceptor.sqlite' });

const ic = await McpLedgerInterceptor.create({
  ledger: icLedger,
  position: 'server',
  reconcileKey,                                   // 租戶對帳金鑰（≥32 bytes，ADR Ledger 不持有）；省略＝不送對帳標記
  tools: { issue_coupon: 'payment', send_email: 'send_message' },
});
interceptServer(mcpServer, ic);                   // 或 interceptClient(client, ic)
```

### stdio proxy 設定檔

```json proxy.json
{ "ledger": { "baseUrl": "http://127.0.0.1:8791", "apiToken": "…", "tenantId": "tn_…", "agentId": "ag_…",
              "homeRegion": "tw", "keyId": "ak_…", "secretKeyFile": "/etc/adrl/agent.key",
              "storePath": "/var/lib/adrl/proxy.sqlite" },
  "reconcileKeyFile": "/etc/adrl/reconcile.key",
  "tools": { "issue_coupon": "payment", "get_weather": "other" },
  "unclassifiedPolicy": "closed" }
```

金鑰檔內容為 base64url，權限必須是 0600，否則拒絕啟動。

## 工具怎麼分類 {#classify}

優先順序：`tools` 對照表 → 你提供的 `classify(name, args)` → 名稱規則 → `other`。

- 名稱規則先拆詞（底線、連字號、點、斜線、camelCase 與縮寫邊界），再比對付款與刪除關鍵字（pay、refund、charge、credit、coupon、transfer…／delete、remove、destroy、purge…），優先於 create、set、send 這類泛用動詞。例如 `createPayment`、`stripe_createRefund` → payment；`userDelete` → delete。
- **判斷不出類別的工具預設 fail-closed**（`unclassifiedPolicy: 'closed'`）。要讓某個工具 fail-open，把它明列進 `tools`，例如 `{ "get_weather": "other" }`。
- 啟動時每種掛法在 `tools/list` 回應經過時發一次 `tool_classification` 事件，列出每個工具被分到哪一類；stdio proxy 直接印到 stderr。上線前請看一次。

## 與 SDK 紀錄配對 {#pairing}

要讓攔截器的紀錄和 SDK 的紀錄配成一對，代理人必須把**同一個 trace**（建議用模型的 tool call id）同時放進 SDK 紀錄和 MCP 呼叫的 `_meta`：

```ts
import { reconcileFieldsForCall, reconcileFieldsForOutcome, withReconcile, TRACE_META_KEY } from '@adr-ledger/mcp-interceptor';

const ih = await sdk.recordIntent(withReconcile(
  { action_class: 'payment', risk_tier: 2, human_in_loop: 'none', approval_kind: 'pre_approved_batch', tool_name, parameters: args },
  reconcileFieldsForCall(reconcileKey, toolUse.id, tool_name, args)));
const res = await mcp.callTool({ name: tool_name, arguments: args, _meta: { [TRACE_META_KEY]: toolUse.id } });
await sdk.recordResult(ih, withReconcile(
  { result_status: res.isError ? 'failure' : 'success', result: res },
  reconcileFieldsForOutcome(reconcileKey, toolUse.id, { kind: 'result', result: res })));
```

trace 的決定順序：明示 → `_meta["dev.adr-ledger/trace_id"]` → `mcp:<session>:<JSON-RPC id>` → 自動產生。

## 兩路對帳 {#reconcile}

| 在哪裡 | 怎麼做 | 看得到 |
|---|---|---|
| 你這邊（持有雙方原文庫者） | `reconcileStores({ sdkStores, interceptorStores, reconcileKey? })` | 真實 trace、實際內容；哪一筆還在佇列 |
| ADR Ledger 端（租戶開啟對帳標記時） | `GET /v1/reconcile/report` | `paired`、`content_mismatch`、`sdk_only`、`interceptor_only`、`pending`；ADR Ledger 看不到 trace、工具名與參數 |

對帳標記 `reconcile_tag` 是以租戶對帳金鑰算出的 HMAC，前半用來配對、後半用來比對內容。這個明文欄位預設關閉，要由租戶在後台「選用欄位」開啟；未開啟時帶標記的紀錄會被拒收（422 `optional_field_disabled`），付款類因此被擋，請先開再送。

## 已知限制 {#limits}

- Python SDK 尚未支援 `reconcile_tag`；Python 代理人目前只能用客戶端對帳。
- client 端掛法看不到 JSON-RPC id；只有攔截器記到的呼叫，trace 是自動產生值。
- server 端掛法使用 MCP TypeScript SDK 1.x 的內部處理函式表；MCP SDK 改版時由測試把關，找不到會直接拋錯，不會靜默失效。
- 服務剛斷線後的斷路器窗口內（預設 2 秒起），判斷不出類別的工具不做同步嘗試即擋下（偏保守）。
