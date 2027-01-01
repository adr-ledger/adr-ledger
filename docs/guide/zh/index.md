---
title: 開發者文件
nav: 總覽
description: ADR Ledger 開發者文件：快速上手、概念、TypeScript／Python SDK、MCP 攔截器、驗證器、REST API、錯誤碼與資料清單。
group: start
order: 10
lede: 在 AI 代理人執行每個動作的前後各記一筆，只把指紋交給 ADR Ledger，換回一張簽章收據；出事時任何人都能用開源驗證器離線比對。本區給要接入的工程師。
---

> [!warn] **邀請制試辦中。**正式服務採邀請制，套件尚未發布到 npm／PyPI。本區所有指令都在你自己的電腦上執行：本機開發用 ledger 使用公開的示範金鑰與本機模擬時戳，產生的紀錄**不具證據力**。

## 從哪裡開始

<div class="doc-cards">
<a href="/docs/quickstart/"><b>快速上手（約 10 分鐘）</b><span>啟動本機 ledger、送出第一筆紀錄、用驗證器驗出「一致」。</span></a>
<a href="/docs/concepts/"><b>概念</b><span>四層存證、三段紀錄、誰手上有什麼。先讀這頁，後面的名詞都看得懂。</span></a>
<a href="/docs/sdk-typescript/"><b>TypeScript SDK</b><span>@adr-ledger/sdk：設定、方法、輸入欄位、事件。</span></a>
<a href="/docs/sdk-python/"><b>Python SDK</b><span>adr-ledger-sdk：與 TypeScript 同名同義的介面。</span></a>
<a href="/docs/examples/"><b>框架接入範例</b><span>OpenAI Agents SDK、Anthropic tool use、LangGraph、MCP、純 HTTP。</span></a>
<a href="/docs/verifier/"><b>驗證器</b><span>開源、離線、不必相信 ADR Ledger：CLI 與單檔網頁。</span></a>
</div>

## 接入的樣子

一個會發購物金的 AI 客服，接入後的程式長這樣（TypeScript；Python 版見 [Python SDK](sdk-python.md)）：

```ts
import { LedgerClient, recordedAction } from '@adr-ledger/sdk';

const ledger = await LedgerClient.open({ baseUrl, apiToken, tenantId, agentId, homeRegion: 'tw',
  signer: { keyId, secretKey }, storePath: './adrl-originals.sqlite' });

// 1. 設定紀錄：AI 這次用的是哪一版指示、工具清單、授權範圍
await ledger.recordConfig({ system_prompt, tool_manifest: tools, capture_policy: { version: 1 },
  authorization_scope: { issue_store_credit: { max_amount: '1000' } } });

// 2. 動作前紀錄 → 執行 → 3. 動作後紀錄（recordedAction 一次做完）
const { value } = await recordedAction(ledger,
  { action_class: 'payment', risk_tier: 2, human_in_loop: 'none', approval_kind: 'pre_approved_batch',
    tool_name: 'issue_store_credit', parameters: { order: 'A-1024', amount: '500' }, amount: '500', currency: 'TWD',
    trace_id: toolCall.id },
  (_handle, attestHeaders) => issueCredit({ order: 'A-1024', amount: 500 }, attestHeaders));
```

ADR Ledger 收到的明文只有指紋與幾個列舉值（例如「這是付款類」「風險等級 2」）。指示原文、金額、訂單編號留在你的本機原文庫；另有一份在你這邊加密後交 ADR Ledger 保管，平常打不開也不開（見[原文託管](escrow.md)）。

## 有哪些元件

| 元件 | 套件／位置 | 授權 | 用途 |
|---|---|---|---|
| TypeScript SDK | `@adr-ledger/sdk`（相依 `@adr-ledger/core`） | Apache-2.0 | 代理人程序內記錄 |
| Python SDK | `adr-ledger-sdk`（匯入名 `adr_ledger`） | Apache-2.0 | 同上 |
| MCP 攔截器 | `@adr-ledger/mcp-interceptor`（含 `adrl-mcp-proxy`） | Apache-2.0 | 在 MCP 工具呼叫處另記一份（第二條記錄管道） |
| 驗證器 | `@adr-ledger/verifier`（指令 `adr-verify`）＋單檔網頁 | MIT | 離線驗證原文、收據、證明、時戳、錨定 |
| REST API | `docs/spec/openapi.yaml` | — | 不用 SDK 時的送件與查詢介面 |

## 這份文件不做的事

- 不教你判斷責任：ADR Ledger 確保紀錄事後若被修改，一定會被發現，不判斷誰對誰錯，也不保證任何訴訟結果。
- 不處理 AI 本身的品質：它記錄 AI 做了什麼，不阻止 AI 做錯（付款、刪除類在服務不可用時預設擋下是唯一例外，見 [fail-closed 與 fail-open](failure-modes.md)）。
- 不談價格細節：方案見[官網方案](https://adrledger.com/#pricing)；現階段為早期合作，非正式報價。
