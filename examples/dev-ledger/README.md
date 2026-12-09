# 本機開發用 ADR Ledger（dev ledger）

給快速上手與範例用的本機伺服器：記憶體內的**假服務**（模擬 ADR Ledger，`sdks/typescript/test/fake-ledger/`），免資料庫、免帳戶。依 API 規格收件與驗證順序、真 Ed25519 收據與樹根簽章（STH）、RFC 6962 包含／一致性證明、兩條寫入路徑對帳報表（簡化版）。連線資訊格式 `adrl-dev/1`。

日誌以公開的 demo 金鑰簽章——任何人都能用它簽，**不具證據力**；驗證器必須以 `--trust-key` 明示才會採信，結論會標「demo 金鑰，不具證據力」。不錨定（沒有時戳與比特幣），驗證器的「4. 時間點」「5. 連 ADR Ledger 都改不了」會是「未驗」，不影響「一致」結論。要對正式服務送件，請改用 ADR Ledger 帳戶的 API token 與服務網址（`LedgerClient.open({ baseUrl, apiToken, … })`），不必改程式其他地方。

```bash
# repo 根目錄（先 npm install && npm run build:all）
npm run dev-ledger --prefix examples                       # 預設 http://127.0.0.1:8791，寫出 examples/adrl-dev.json
npm run dev-ledger --prefix examples -- --port 8795 --out /path/adrl-dev.json
```

- 只綁 127.0.0.1；8790 保留給互動示範，指定 8790 會拒絕啟動。
- 啟動時以 admin API 建：一個租戶（已開 `allow_reconcile_tag`）、一個代理人、一個 MCP 攔截器代理人（`writer_kind=mcp_interceptor`）、一個純 HTTP 範例用代理人，各自一把新產生的 Ed25519 金鑰。
- 樹根（STH）：假服務於每次查詢時即時簽目前大小；真服務背景每 500 ms 簽一次。
- Ctrl-C／SIGTERM：關閉服務（假服務的資料只在記憶體，隨之消失）、刪 `adrl-dev.json` 與 `.adrl-stores/`。

## adrl-dev.json（格式 `adrl-dev/1`，權限 0600，含代理人私鑰）

| 欄位 | 內容 | 用在 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8791` | `LedgerClient.open({ baseUrl })` |
| `apiToken` | 租戶送件 token（`adrl_t_…`） | `apiToken`；REST `Authorization: Bearer` |
| `tenantId` | `tn_…` | `tenantId` |
| `logId` | 租戶日誌 `lg_…` | REST `/v1/logs/{log_id}/…` |
| `homeRegion` | `tw` | `homeRegion` |
| `agentId`、`keyId`、`secretKey` | 代理人 `ag_…`、金鑰 `ak_…`、Ed25519 私鑰（32 bytes，base64url） | `agentId`、`signer: { keyId, secretKey: fromB64url(secretKey) }` |
| `ledgerKeys` | `[{ key_id: "adrl-tw-demo", public_key }]` | `ledgerKeys`（釘選日誌公鑰） |
| `ledgerKeyFingerprint` | demo 日誌公鑰 SHA-256 指紋 | `adr-verify … --trust-key <指紋>` |
| `interceptor` | `{ agentId, keyId, secretKey }`：MCP 攔截器的第二身分 | `examples/mcp` |
| `httpAgent` | `{ agentId, keyId, secretKey }`：純 HTTP 範例自己維護鏈頭用的身分 | `examples/http-curl` |
| `reconcileKey` | 租戶對帳金鑰（32 bytes，base64url；ADR Ledger 不持有） | `McpLedgerInterceptor.create({ reconcileKey })` |
| `format`、`note` | `adrl-dev/1`、「本機開發用，不具證據力」 | |

程式內使用：`import { startDevLedger } from './dev-ledger/dev-ledger.js'` → `{ config, baseUrl, port, backend, publishSth(), newAgent(label, writerKind?), stop() }`（範例測試 `examples/test/run.ts` 用它；`startDevLedger({ backend: 'fake' })` 可指定後端）。

**English.** `npm run dev-ledger --prefix examples` starts a local development ledger at `http://127.0.0.1:8791`. In the open-source tree it is an in-memory fake of the ADR Ledger API (`sdks/typescript/test/fake-ledger/`: spec validation order, real Ed25519 receipts and STHs, RFC 6962 proofs, a simplified two-writer reconciliation report) — no database needed. The log is signed with the public demo key (not evidence; the verifier requires `--trust-key` and labels the verdict as demo). It provisions a tenant, an agent, an MCP-interceptor agent and an HTTP-example agent, and writes their credentials to `adrl-dev.json` (mode 0600). Ctrl-C stops it and deletes `adrl-dev.json` and `.adrl-stores/`. To send records to the hosted service instead, use your ADR Ledger account's API token and base URL.
