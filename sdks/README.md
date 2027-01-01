# ADR Ledger SDK（TypeScript／Python）— 核心介面 v0.1（凍結）

- 狀態：**凍結**（2026-12-08）。原文加密託管、MCP 攔截器依本檔開工。
- 凍結＝下列名稱、參數、回傳形狀、錯誤類別、原文庫格式不改；只能**新增**（新選項一律選填、新事件類型、新匯出函式）。要改既有項目須升 SDK 主版號並在本檔記錄。
- 規格依據：`docs/spec/`（v0.1）。
- 兩語言同名同義：TS 方法 camelCase（`recordIntent`），Python snake_case（`record_intent`）；**輸入欄位名一律用規格欄位名（snake_case）**，兩語言相同。

| 目錄 | 內容 |
|---|---|
| `typescript/` | `@adr-ledger/sdk`（Node ≥22.13，用內建 `node:sqlite`；密碼學用 `packages/core`） |
| `python/` | `adr-ledger-sdk`（Python ≥3.10；相依只有 `cryptography>=41,<52`；SQLite 用標準庫；鎖版檔 `requirements.lock`／`requirements-test.lock`，產生方式見檔頭） |
| `testdata/cross-lang.json` | 跨語言一致性夾具（TS 產生，Python 逐位比對） |

---

## 1. 一次看懂流程

```
recordConfig()  ── 一次（設定變更時再一次）：tool_manifest_hash、capture_policy_hash、system_prompt_hash、policy_doc_hash、模型版本、授權範圍、fail 策略
recordIntent()  ── 動作「前」：同步取得 ADR Ledger 收據；fail-closed 類 ADR Ledger 不可用 → 拋 FailClosedError，動作不得執行
   └ attestHeaders(handle) → 把 X-Attest-Seq 帶進對外動作
（執行動作）
recordResult(intent, …) ── 動作「後」：intent_hash 必填（由 handle 自動帶），intent_seq 已知時帶
背景：每 60 秒心跳；佇列非空時每 5 秒補送（late_submission=true）
```

每一次 record* 呼叫（同一 client 內序列化）：

1. 組完整紀錄（`prev_hash` = 本地鏈頭），產生 32 bytes 主秘密 **m**，`salt = deriveSalt(m)`，`record_hash = SHA-256(JCS(NFC(record)) || salt)`，簽兩份送件（同步版、`late_submission=true` 版）。
2. **單一 SQLite 交易**寫入 {完整紀錄、m、兩份已簽送件} 並推進鏈頭；`COMMIT` 回來＝已 fsync。失敗 → `StoreWriteError`，**什麼都不送**。
3. 先依原順序補送佇列中較舊的紀錄；補不完（ADR Ledger 仍不可用）→ 本筆直接進佇列。
4. 同步送本筆、驗收據（§6）。
5. 失敗時依 fail 策略處理（§5）。

## 2. TypeScript 介面

```ts
import { LedgerClient } from '@adr-ledger/sdk';

const client = await LedgerClient.open({
  baseUrl, apiToken, tenantId, agentId, homeRegion: 'tw',   // 必填
  signer: { keyId: 'ak_…', secretKey },                     // 或 core 的 Signer（HSM／KMS）
  storePath: '/var/lib/agent/adrl-originals.sqlite',        // 必填；一個代理人進程一個檔
  vendorId?, deployerId?,
  failPolicy?: { send_message: 'closed' },                  // 逐類覆寫，見 §5
  ledgerKeys?: [{ key_id, public_key }],                    // ADR Ledger 日誌公鑰釘選；省略＝首次使用信任（TOFU）並存入原文庫
  timeoutMs? = 5000, syncRetries? = 1, heartbeatIntervalMs? = 60000, flushIntervalMs? = 5000,
  includeRawResult? = true, breakerBaseMs? = 2000, breakerMaxMs? = 30000, onEvent?, fetch?, now?,
});
```

| 方法 | 回傳 | 說明 |
|---|---|---|
| `recordConfig(input: ConfigInput)` | `Promise<RecordHandle>` | 必須在第一筆 intent 之前呼叫一次；之後 intent 自動帶 `tool_manifest_hash`、`capture_policy_hash`、`config_hash`（明文；＝最新 config 紀錄之 `record_hash`）與 `system_prompt_hash`、`policy_doc_hash`、`model_*`（雜湊欄位）；result 亦帶 `config_hash`。fail 策略（生效值）寫入 config 的雜湊欄位 `fail_policy`；重開時策略與上次 config 不同 → 自動補一筆 config（`change_reason: "fail_policy_changed"`） |
| `recordIntent(input: IntentInput)` | `Promise<RecordHandle>` | 見 §5 fail 策略 |
| `recordResult(intent: RecordHandle \| string, input: ResultInput)` | `Promise<RecordHandle>` | `intent` 為 handle 或 intent 的 `record_hash`（不在本地原文庫時須給 `action_class`）。永不 fail-closed（動作已發生） |
| `recordHeartbeat()` | `Promise<RecordHandle>` | 背景計時器自動呼叫；`records_since_last`、`queue_depth`、`agent_uptime`（秒） |
| `recordIncidentNotice(input)` | `Promise<RecordHandle>` | — |
| `flush()` | `Promise<FlushReport>` | 依原順序補送；遇 ADR Ledger 不可用即停 |
| `attestHeaders(handle)` | `Record<string,string>` | `{ 'X-Attest-Record': record_hash, 'X-Attest-Seq': '<log_id>/<seq>' }`（尚無收據時只有前者） |
| `getRecord(record_hash)` | `RecordHandle \| null` | |
| `queueDepth()` | `number` | 待送筆數 |
| `exportOriginal(record_hash)` | `OriginalBundle` | 規格 04 §1 原文包：`{spec, type:'original', record, salt}`；`salt = deriveSalt(m)`，**m 永不匯出** |
| `exportEvidence(record_hash)` | `EvidencePackage` | `{original, envelope, receipt, agent_key}`：envelope 為 ADR Ledger 持有的那一版送件 |
| `exportAll(dir)` | `number` | 每筆寫 `<record_hash>.original.json`、`<record_hash>.evidence.json`（0600） |
| `fetchProofBundle(record_hash)` | `Promise<object>` | 規格 04 §2 證明包；向 ADR Ledger 取 inclusion proof＋STH 並**本地先驗**；`timestamps`／`anchors` 錨定上線前為 `[]` |
| `close()` | `Promise<void>` | 停計時器、等進行中呼叫、關原文庫 |

其他匯出：`recordedAction(client, intentInput, run)`（框架中立掛鉤：intent→執行→result，失敗記 failure 並重拋；fail-closed 時 `run` 不會被呼叫；範例 `typescript/examples/tool-loop.ts`：tool_use／tool_result 迴圈、假模型、不呼叫外部 API）、`contentHash(value)`、`coerceNumbers(value)`、`esNumberString(n)`、`DEFAULT_FAIL_POLICY`、`effectiveFailPolicy()`、`verifyReceiptAgainst()`、`assembleFullRecord()`、`buildSubmission()`、`plaintextFields(phase)`、`SDK_VERSION`（`ts/0.1.0`）、`STORE_FORMAT`、錯誤類別（§5）。型別見 `typescript/src/types.ts`。

### 2.1 輸入物件（兩語言相同欄位名）

**`RecordHandle`**：`{ record_hash, phase, action_class, local_id, status: 'submitted'|'queued'|'rejected', late_submission, receipt, log_id, seq }`。

**IntentInput**

| 欄位 | 去向 | 說明 |
|---|---|---|
| `action_class` `risk_tier` `human_in_loop` `approval_kind` `error_correction_offered?` | 明文 | 規格 01 §2.1 列舉 |
| `data_categories?` `recipient_domain?` `payload_complete?` `payload_bytes?` `excluded?` | 明文（選用） | 前兩者 ADR Ledger 端租戶未開啟即拒收（422 `optional_field_disabled`） |
| `tool_name` `parameters?` `endpoint?` `amount?` `currency?` `counterparty?` | 雜湊 | 金額請給字串；給數字時浮點自動轉字串（§7） |
| `approval?: {approver_id, approval_method, approval_time, approval_token_hash, grant_ref, authz_server_id, grant_scope_hash}` | 雜湊 | 攤平到紀錄頂層 |
| `input_summary?`（原文，SDK 算 `input_summary_hash`）或 `input_summary_hash?` | 雜湊 | 原文不入紀錄 |
| `trace_id?` `session_id?` `parent_action_seq?` `pre_state_hash?` | 雜湊 | |
| `fields?: {…}` | 雜湊 | 其他規格 §2.2 欄位（如 `guardrail_verdicts`）；名稱不得與任何明文欄位或 `$c` 相同 |
| `ext?: {…}` | 雜湊 | 客戶自訂 |

**ResultInput**：`result_status`（必填；建議 `success`／`failure`／`partial`／`not_executed`）、`result?`（原文 → `result_payload_hash`；`includeRawResult` 為真時另存 `ext.result_payload`）或 `result_payload_hash?`、`pre_state_hash?`、`post_state_hash?`、`error?`、`trace_id?`、`session_id?`、`action_class?`、明文選用欄位、`fields?`、`ext?`。明文 `intent_hash`、`config_hash` 一律由 SDK 帶；`intent_seq` 在 intent 已取得收據時帶。

**ConfigInput**：`model_provider?` `model_id?` `model_version?`；`system_prompt?`|`system_prompt_hash?`；`policy_doc?`|`policy_doc_hash?`；`tool_manifest?`|`tool_manifest_hash?`（**必擇一**）；`capture_policy?`|`capture_policy_hash?`（**必擇一**）；`authorization_scope?`（原樣入雜湊欄位，證明書據以回答「當時被允許做什麼」）；`fields?` `ext?`。原文與 `_hash` 同時給 → `RecordInputError`。`tool_manifest` 給工具陣列（或 `{tools:[…]}`）時，`tool_manifest_hash` 依 core `toolManifestHash`（工具依 `name` 以 UTF-16 排序 → JCS(NFC) → SHA-256，spec 05 §3）計算，與後台登錄之工具清單比得上（12-08 修正；向量 `testdata/tool-manifest.json`）；工具須為含字串 `name` 之物件，其餘形式沿用一般 content hash 規則（無法與後台登錄比對）。

**IncidentNoticeInput**：`discovered_at`（必填）、`notified_at?`、`notified_party?`、`notice_content?`|`notice_content_hash?`、`related_record_hashes?`、`fields?` `ext?`。

## 3. Python 介面

```python
from adr_ledger import LedgerClient, Ed25519Signer, FailClosedError

with LedgerClient(
    base_url=..., api_token=..., tenant_id=..., agent_id=..., home_region="tw",
    signer=Ed25519Signer(key_id="ak_…", secret_key=secret32),   # 或任何有 key_id / public_key / sign(bytes) 的物件
    store_path="/var/lib/agent/adrl-originals.sqlite",
    vendor_id=None, deployer_id=None, fail_policy={"send_message": "closed"},
    ledger_keys=[{"key_id": …, "public_key": …}], timeout=5.0, sync_retries=1,
    heartbeat_interval=60.0, flush_interval=5.0, include_raw_result=True, breaker_base=2.0, breaker_max=30.0, on_event=None,
) as client:
    client.record_config(tool_manifest=TOOLS, capture_policy=POLICY, system_prompt=PROMPT, ...)
    intent = client.record_intent("payment", risk_tier=3, human_in_loop="none",
                                  approval_kind="pre_approved_batch", tool_name="issue_store_credit",
                                  parameters={...}, amount="500", currency="TWD", input_summary=user_msg)
    requests.post(url, headers=client.attest_headers(intent), ...)
    client.record_result(intent, result_status="success", result=api_response)
```

`record_intent(action_class, *, risk_tier, human_in_loop, approval_kind, tool_name, …)` 第一個位置參數為 `action_class`，其餘皆為關鍵字參數，名稱同 §2.1。其餘方法：`record_config(**ConfigInput)`、`record_result(intent, *, result_status, …)`、`record_heartbeat()`、`record_incident_notice(*, discovered_at, …)`、`flush() -> FlushReport`、`attest_headers(handle)`、`get_record(hash)`、`queue_depth()`、`export_original(hash)`、`export_evidence(hash)`、`export_all(dir)`、`fetch_proof_bundle(hash)`、`close()`（亦可 `with`）。`RecordHandle`、`FlushReport` 為 dataclass，欄位同 TS。其他匯出：`recorded_action(client, run, **intent)`（同 TS `recordedAction`）、`content_hash`、`coerce_numbers`、`es_number_str`、`canonicalize`、`compute_record_hash`、`new_record_secret`、`derive_salt`、`derive_field_key`、`DEFAULT_FAIL_POLICY`、`SDK_VERSION`（`py/0.1.0`）、錯誤類別。

Python 端的背景心跳與補送為 daemon 執行緒；所有 record_* 以同一把鎖序列化，可多執行緒呼叫。

## 4. 本地原文庫（兩語言同一格式 `adr-ledger-store/1`）

**選 SQLite 而非「每筆一檔＋fsync」的理由**：m、完整紀錄、鏈頭三者必須一起改變；SQLite 一個交易即原子，檔案法需 write-temp／fsync／rename／fsync 目錄，且鏈頭檔與紀錄檔在崩潰後可能不一致。`journal_mode=WAL`＋`synchronous=FULL` 使 `COMMIT` 返回時 WAL 已 fsync。離線佇列就是同表 `status='pending' ORDER BY local_id`，佇列順序與 `prev_hash` 順序不可能分歧。Node（`node:sqlite`）與 Python（`sqlite3`）皆內建，零原生相依，任一語言可讀另一語言寫的庫。**權限**：原文庫與其 `-wal`／`-shm`（同樣含原文明文與每筆 m）一律 0600——資料庫檔在 SQLite 開啟前先以 0600 建立（SQLite 依主檔權限建立 `-wal`／`-shm`，故 umask 022 下亦為 0600），每次開啟再檢查並收緊三檔；存放目錄須為 0700 且屬於執行者：不存在時以 0700 建立，已存在但群組／他人可存取或屬他人時**拒絕啟動**（`StoreWriteError`，訊息說明 `chmod 700`），SDK 不會改動非自己建立的目錄。

```sql
meta(k TEXT PRIMARY KEY, v TEXT)            -- format, ledger_keys（TOFU 釘選）, ctx:<agent_id>（最新 config 脈絡）
records(local_id INTEGER PK AUTOINCREMENT, agent_id, record_hash UNIQUE, prev_hash, phase, action_class,
        full_record TEXT  -- 完整紀錄之 JCS 文字（不含 record_hash／late_submission）
        record_secret BLOB -- m（32 bytes）
        submission TEXT    -- 同步版送件紀錄 JCS（無 late_submission）
        sig_sync TEXT, sig_late TEXT  -- 兩版代理人簽章 JSON；late 版＝submission 加 "late_submission":true
        status 'pending'|'submitted'|'rejected', late_submission INTEGER（ADR Ledger 持有哪一版）, receipt TEXT,
        attempts, last_error, created_at, submitted_at)
chain(agent_id PK, head, count)             -- 本地鏈頭
```

- 匯出給驗證器：`exportOriginal` → 規格 04 §1 原文包；`exportEvidence` 另附 ADR Ledger 持有的送件、收據、代理人公鑰；`fetchProofBundle` → 04 §2 證明包。
- **原文加密託管掛點**：`onEvent({type:'stored', record_hash})` 於持久化後、送件前觸發。原文加密託管已實作為內建選項 `escrow`（§10）。**更正（2026-12-08，改為連同 m 託管）**：託管的是「完整紀錄＋m」，不是只有 salt；出證時收件人解密後仍只把 salt 交驗證器。
- **MCP 攔截器**：另開一個 `LedgerClient`（自己的 `agentId`／金鑰／原文庫檔），對 `tools/call` 呼叫 `recordIntent`／`recordResult`；`trace_id` 放 MCP 請求 id。
- **MCP 攔截器新增（只新增，2026-12-08）**：IntentInput／ResultInput 加選用明文欄位 `reconcile_tag`（64 hex；`@adr-ledger/core` 的 `reconcileTag(租戶對帳金鑰, trace_id, 內容摘要)`）。ADR Ledger 端租戶未開 `allow_reconcile_tag`（預設關）即拒收（422 `optional_field_disabled`，v0.1.1 起與其他選用明文欄位一致；原 `schema_invalid`）。不給此欄位時，送件與 v0.1 逐位元相同。代理人端建議用 `packages/mcp-interceptor` 的 `withReconcile()` 一次帶 `trace_id`＋`reconcile_tag`。~~Python SDK 尚未加~~ → **（2026-12-09）已加**：`record_intent`／`record_result` 新增 `reconcile_tag=` 參數；`adr_ledger.reconcile` 提供 `reconcile_tag()`、`mcp_call_digest()`、`mcp_outcome_digest()`、`reconcile_fields_for_call()`／`reconcile_fields_for_outcome()`、`with_reconcile()`（對應攔截器套件同名函式）。跨語言向量：`docs/spec/test-vectors/reconcile-tag.json`、`sdks/testdata/cross-lang.json`（`reconcile` 段＋帶 tag 之 intent／result）；真服務測試 。
- **平台模式（2026-12-09，只新增、spec 01 §6）**：代理人建在雲端代理人平台（Amazon Bedrock、Google Vertex AI 等）時，在「呼叫平台的程式」裡記兩件事——
  1. 每次呼叫平台 API 建立／修改代理人設定：TS `recordPlatformConfig({platform_name, platform_agent_id, platform_agent_version, platform_operation, platform_request, platform_response, ...ConfigInput})`／Python `record_platform_config(...)`。寫一筆 config（`change_reason: "platform_api"`），雜湊欄位 `platform_*`、請求／回應雜湊，原文另存 `ext.platform_request`／`platform_response`（`includeRawPlatformPayload`／`include_raw_platform_payload=False` 可關）。`tool_manifest`／`capture_policy` 未給時沿用目前設定。
  2. 每次執行時平台回報的版本：`recordIntent({..., platform: {platform_agent_version, platform_name?, platform_agent_id?, model_id?, model_version?}})`／`record_intent(..., platform={...})`。
  - 執行時版本與最近一次記錄之設定不同（典型：有人在平台主控台手動修改）→ 事件 `platform_version_unrecorded`；驗證器三段比對 `compare.platform[intent#n]` 標「≠不同」並註明「執行時版本跳動但無對應設定紀錄」。所有平台欄位只在雜湊欄位，ADR Ledger 端明文不變。
  - 模擬範例（不連外）：`typescript/examples/platform-mode.ts`（Bedrock、Vertex 兩種形狀）、`python/examples/platform_mode.py`（Bedrock 形狀）；測試 `typescript/test/platform-mode.test.ts`（含 ADR Ledger 停機時的故障注入、驗證器端到端）、`python/tests/test_platform_mode.py`。實際平台欄位名與版本識別碼以平台文件為準。

## 5. fail 策略與錯誤

| action_class | 預設 | ADR Ledger 不可用時（逾時、連線失敗、408／429／5xx、收據驗證失敗） |
|---|---|---|
| `payment`、`delete` | **closed** | `recordIntent` 拋 `FailClosedError`（`reason: 'unavailable'\|'receipt_invalid'`）——**呼叫端不得執行動作**。intent 已在原文庫與佇列，並自動追加一筆 result（`result_status: "not_executed"`, `error: "ledger_<reason>_fail_closed"`），兩筆日後補送、標 late |
| 其他 7 類 | open | 回傳 `status: 'queued'` 的 handle；背景補送，ADR Ledger 收到的版本帶 `late_submission: true` |

- 覆寫：`failPolicy`／`fail_policy` 逐類設 `'closed'|'open'`；生效值寫入 config 紀錄。
- **斷路器**：ADR Ledger 一次不可用後，fail-open 的紀錄在退避窗內（2 秒起、連續失敗倍增、上限 30 秒）不做同步嘗試、直接入佇列，避免 ADR Ledger 停機時每個代理人動作都多等一個逾時；fail-closed 的 intent 一律實際嘗試；`flush()`（手動或背景）不受斷路器限制，任何一次成功即關閉。`breakerBaseMs: 0`／`breaker_base=0` 關閉。
- 只有 intent 套用 fail 策略；result／heartbeat／config／incident_notice 一律 fail-open。
- ADR Ledger 明確拒收（4xx，409 除外）：紀錄標 `rejected`、不再重送；fail-closed 類拋 `LedgerRejectedError`（`FailClosedError` 子類，`reason: 'rejected'`），fail-open 類回 `status: 'rejected'`＋`onEvent`。多為設定錯誤（金鑰撤銷、租戶未開選用欄位）。
- 原文庫寫入失敗：一律拋 `StoreWriteError`（不論 fail 策略），**不送雜湊**；鏈頭不前進。fail-open 只涵蓋「ADR Ledger 不可用」，不涵蓋「本地證據寫不進去」。
- 輸入不合規格：`RecordInputError`，什麼都不寫、不送。
- `ReceiptInvalidError` 只由 `fetchProofBundle` 拋出；送件時的收據問題轉為上表 fail 策略。

## 6. 收據驗證與重送

收據接受條件（全部成立）：①簽章金鑰為已釘選之 ADR Ledger 日誌公鑰（未知 key_id 拒收，不自動信任新金鑰）；②`spec`／`type`、`record_hash`、`agent_id`、`signer_key_id` 與送出者一致；③`tree_size = seq + 1`；④`leaf_hash` 以「我方簽署的那一版送件＋收據之 log_id／seq／received_at」重算相符。

- 重送永遠用原文庫裡同一份已簽送件，不重新產生 m（規格 02 §4）。
- 第一次同步送用「同步版」；進佇列後補送用「late 版」。若同步那次其實已在 ADR Ledger 提交（回應遺失），補送會得到 409 → SDK 以 `GET /v1/records/{record_hash}` 取回 ADR Ledger 持有的收據，對兩版逐一比對 leaf_hash，記錄 ADR Ledger 實際持有哪一版（此時 `late_submission=false`，因為 ADR Ledger 確實在當時收到）。

## 7. 數值與跨語言一致性

- 正規化設定檔 `jcs-1/nfc` 只收安全整數。SDK 在雜湊前把**其他數字一律轉字串**：格式＝ECMAScript `Number::toString`（最短可還原位數；`0.7`→`"0.7"`、`1e21`→`"1e+21"`、`1e-7`→`"1e-7"`）。Python 的整數值 float（`2.0`）視同整數 `2`（與 JS 無法區分 `2.0`／`2` 一致）；超出 ±(2⁵³−1) 的 Python int 轉十進位字串；NaN／Infinity → `RecordInputError`。
- `contentHash`：字串＝UTF-8 原樣（不做 NFC）、位元組＝原樣、其他＝JCS(NFC(coerceNumbers(x)))，SHA-256 小寫 hex。
- 兩語言對 `docs/spec/test-vectors/*.json` 逐筆通過，並對 `testdata/cross-lang.json`（同一組操作序列、固定 m／時間／金鑰）產生逐位元相同的完整紀錄、`record_hash`、送件與簽章。

## 8. 故障行為（皆有測試）

| 故障 | 預期行為 |
|---|---|
| ADR Ledger 逾時（未提交） | 付款／刪除：拋 `FailClosedError`＋自動 not_executed result；寄信：`queued`，恢復後補送 `late_submission=true` |
| ADR Ledger 回 5xx | 同上 |
| 網路斷（連線拒絕／重設） | 同上；恢復後依原順序補送，ADR Ledger 端 `chain.prev` 全為 `found` |
| ADR Ledger 已提交但回應遺失（逾時／斷線） | 同上；補送得 409 → 取回原收據，記 `late_submission=false`，ADR Ledger 端只有一筆 |
| 重複送同一份 | ADR Ledger 回 200 原收據（同 seq、同簽章），SDK 照常驗證 |
| 進程崩潰：原文已寫、未送 | 重啟後佇列補送（late），鏈不斷 |
| 進程崩潰：已送、收據未記 | 重啟後補送 → 200 或 409 → 取回原收據，ADR Ledger 端不重複 |
| 原文庫寫入失敗 | `StoreWriteError`；ADR Ledger 收到 0 筆；鏈頭不前進，下一筆接回原鏈頭 |
| 收據簽章被竄改／葉雜湊不符／未知 ADR Ledger 金鑰 | 拒收；依 fail 策略處理（付款被擋、寄信入佇列），日後補送取回正確收據 |
| ADR Ledger 停機期間連續多筆寄信 | 第一筆等一個逾時後入列；之後退避窗內各筆立即入列、不發請求；付款仍實際嘗試 |
| ADR Ledger 拒收（金鑰撤銷等 4xx） | 標 `rejected`、不阻塞佇列；付款類拋 `LedgerRejectedError` |

測試位置：TS `typescript/test/faults.test.ts`、`crash.test.ts`；Python `python/tests/test_faults.py`、`test_crash.py`（對模擬 ADR Ledger：`typescript/test/fake-ledger/`，依 openapi＋02-submission 驗證順序、真 Ed25519 收據、RFC 6962 證明，控制埠注入故障）。另有對 ADR Ledger 服務本身的整合測試（服務端，不在本 repo）。

## 9. 測試指令

```bash
# TypeScript（repo 根目錄先 npm install）
cd sdks/typescript && npx vitest run                       # 單元＋模擬 ADR Ledger 故障注入＋崩潰＋向量＋跨語言夾具＋驗證器端到端
cd sdks/typescript && npm run gen-cross-lang               # 改 SDK 組裝邏輯後重產 ../testdata/cross-lang.json

# Python（venv：python -m venv …; cd sdks/python && pip install -r requirements-test.lock && pip install --no-deps -e .）
cd sdks/python && python -m pytest -q                       # 向量、跨語言逐位比對、模擬 ADR Ledger 故障注入、崩潰（需 node 啟動模擬 ADR Ledger）
cd sdks/python && python scripts/gen_spec_fields.py         # 規格 schemas 變更後重產明文欄位白名單
```

## 10. 原文加密託管（2026-12-08 新增；只新增，不改上列凍結介面）

> **v0.1.12 起停用**（規格 06-escrow §7.13.1）：`escrow` 選項（TS）／`escrow=`（Python）設定即拒絕啟動（`RecordInputError`）；`flushEscrow`／`flush_escrow`、`exportEscrow`／`export_escrow` 拋 `RecordInputError`，`escrowPending()` 回空、`escrowRecipientKeyId` 回 null；背景上傳工作已移除，ADR Ledger 端 `POST /v1/escrow` 一律 410 `escrow_format_retired`。以 v0.1.12 以前版本存入之信封照舊可用 core `openEscrow`／Python `open_escrow`／驗證器解開。原文託管請用 §12 `custody`。以下為停用前之說明，保留供查。

規格：`docs/spec/06-escrow.md`（HPKE RFC 9180 base，X25519／HKDF-SHA256／AES-128-GCM；AAD 綁 tenant／agent／record_hash／收件人金鑰）。

```ts
const client = await LedgerClient.open({
  ...,
  escrow: {
    recipientPublicKey: '<部署者 X25519 公鑰 base64url>',   // 釘選；由金鑰持有人以 ADR Ledger 以外管道提供
    recipientKeyId?: '<hex64>',                            // 選：交叉核對
    mode?: 'upload' | 'file' | 'both',                     // 預設 upload；file = 直送部署者（outDir 下 <record_hash>.escrow.json）
    outDir?: '/path', retryIntervalMs?: 10000,             // 0 = 不開背景計時器（手動 flushEscrow）
  },
});
client.escrowPending();        // 未託管清單 [{record_hash, local_id, phase, waiting_for, recipient_key_id, attempts, last_error, anomaly, recipient_key_revoked}]
await client.flushEscrow();    // {sealed, uploaded, written, failed, remaining, resealed, stopped_reason: null|'unavailable'|'recipient_key_revoked'}
await client.exportEscrow(h);  // 該筆信封（需要時當場封裝），供直接交付
client.escrowRecipientKeyId;   // 釘選金鑰之 key_id
```

```python
LedgerClient(..., escrow={"recipient_public_key": "...", "recipient_key_id": None, "mode": "upload",
                          "out_dir": None, "retry_interval": 10.0})
client.escrow_pending(); client.flush_escrow(); client.export_escrow(h); client.escrow_recipient_key_id
```

| 規則 | 說明 |
|---|---|
| 不阻擋主流程 | 封裝與上傳都在背景（TS：`setImmediate`＋計時器；Python：獨立執行緒＋獨立 SQLite 連線）；託管失敗只發 `escrow_failed` 事件，record* 結果不變（付款 fail-closed 判斷只看雜湊是否上 ADR Ledger） |
| 封裝一次 | 封好即寫入原文庫 `escrow_items`（新增表）；重試送同一份位元組，ADR Ledger 回 200 冪等；重開行程後由背景補送 |
| 先雜湊後託管 | 上傳只在該筆已被 ADR Ledger 收件後；ADR Ledger 不可用時清單顯示 `waiting_for: record_submission`，恢復補送後自動上傳 |
| 涵蓋範圍 | 自該原文庫首次啟用 escrow 起之所有 phase（含 heartbeat／config），ADR Ledger 拒收（rejected）之紀錄除外 |
| 設定錯誤 | 公鑰格式錯、key_id 不符、file 模式缺 outDir → `open` 時即拋 `RecordInputError`，不會在記錄時才出錯；ADR Ledger 端未登記此金鑰 → 每筆 `last_error: unknown_recipient_key` 留在未託管清單 |
| 409 比對 | ADR Ledger 回 409 `escrow_conflict` 時，SDK 以本地信封 JCS 文字的 SHA-256 與 ADR Ledger 回報的 `details.envelope_sha256` 比對（ADR Ledger 未回報時改 `GET /v1/escrow/{record_hash}` 下載同金鑰信封逐位元比對）。相同→視為已上傳；**不同**→發高嚴重度事件 `escrow_conflict_mismatch`（`severity: 'high'`），異常持久化於原文庫 meta（`escrow_anomaly:<record_hash>`，TS／Python 同格式），`escrowPending()` 該筆帶 `anomaly`（雙方 SHA-256、來源、時間），且不再自動重傳（ADR Ledger 只增不改，重傳無法修正）——真密文只能以 `exportEscrow`／file 模式直接交付部署者；無法比對（下載不可用）→ `escrow_failed`＋`last_error: escrow_conflict (unverified…)`，下一輪再比 |
| 新事件 | `escrow_sealed`、`escrow_uploaded`、`escrow_written`、`escrow_failed`、`escrow_conflict_mismatch`（高嚴重度）、`escrow_key_revoked`（高嚴重度） |
| 長度填充（spec 06-escrow §2.1） | SDK 一律封 `adr-escrow/2`：明文補到 4096 bytes 的整數倍，ADR Ledger 只看得到區塊數，看不到每筆確切長度。舊的 `/1` 信封照樣可上傳、可解 |
| 收件人金鑰撤銷（spec 06-escrow §4.1） | 上傳收到 422 `escrow_key_revoked`，或啟動後第一輪 `GET /v1/escrow/keys` 顯示已撤銷 → 記入原文庫 meta `escrow_revoked_key:<key_id>`（兩語言同格式）並發一次 `escrow_key_revoked`（高嚴重度）。釘選的鑰已撤銷 → **暫停託管**（不封、不寫檔、不上傳；`stopped_reason: 'recipient_key_revoked'`；清單各項 `recipient_key_revoked: true`），紀錄送件不受影響。部署者產新鑰、營運者登記、改釘新鑰重開後 → 本代理人所有封在已撤銷鑰的信封（含已上傳者）以新鑰重封並重新交付（`resealed` 計數）；ADR Ledger 端舊密文保留 |

解密（部署者端）：TS `openEscrow(secretKey, envelope)`（`packages/core`，瀏覽器可用）→ `.original` 即 04 §1 原文包；CLI `npx tsx tools/escrow/cli.mts keygen|download|open`；Python `python -m adr_ledger.escrow keygen|open`。

測試：`python/tests/test_escrow.py`（RFC 9180 A.1.1 向量、竄改、TS↔Python 互通、CLI；填充邊界與 /2 互封互解）、`test_escrow_conflict.py`（409 比對各分支）、`escrow-leak.test.ts`。

## 11. 高風險動作逐筆確認、上游請求編號（v0.1.8，2026-12-11；只新增，不改上列凍結介面）

規格：`docs/spec/01-record.md` §7、§8。兩語言行為與 `sdks/testdata/cross-lang.json`（`confirm` 操作、帶上游請求編號之 intent／result、`provider_ids`、`confirmation_bindings`）逐位元一致；既有列不變。

### 11.1 逐筆確認：`requireConfirmation`／`require_confirmation`

```ts
import { requireConfirmation, ActionNotConfirmedError, FailClosedError } from '@adr-ledger/sdk';

try {
  const { value, intent, result, confirmation } = await requireConfirmation(
    client,
    { action_class: 'payment', risk_tier: 3, tool_name: 'book_ticket', parameters, amount: '1400', currency: 'TWD', counterparty: 'THSR', trace_id },
    async (handle, attestHeaders, confirmed) => api.book(confirmed.parameters, attestHeaders),  // 以「已確認的參數」執行
    {
      confirm: async (req) => {            // 你的確認畫面：顯示 req.content（金額、幣別、對象、工具、摘要），等使用者按
        const ok = await ui.ask(req.content);
        return { approved: ok, confirmer_id: user.id, method: 'in_app_dialog' };   // 或直接回 true／false
      },
      summary: '訂 12/20 台北→台中 2 張',   // 選：顯示用一句話
      actionClasses: ['payment', 'order', 'delete'],  // 預設；客戶可改
      timeoutMs: 120_000,                  // 預設；逾時＝未確認
      providerResponse: msg,               // 選：提出此動作的模型回應，請求編號記入 intent（§11.2）
    },
  );
} catch (e) {
  if (e instanceof ActionNotConfirmedError) { /* 未確認：沒有執行；e.outcome = rejected | timeout | error | mismatch */ }
  else if (e instanceof FailClosedError) { /* 已確認但 ADR Ledger 不可用：付款／刪除照 fail-closed 擋下，沒有執行 */ }
  else throw e;
}
```

```python
from adr_ledger import require_confirmation, ActionNotConfirmedError, FailClosedError

out = require_confirmation(
    client, lambda h, headers, confirmed: api.book(confirmed["parameters"], headers),
    confirm=lambda req: {"approved": ui.ask(req["content"]), "confirmer_id": user_id, "method": "in_app_dialog"},
    summary="訂 12/20 台北→台中 2 張", timeout=120.0, provider_response=msg,
    action_class="payment", risk_tier=3, tool_name="book_ticket", parameters=params, amount="1400", currency="TWD",
    counterparty="THSR", trace_id=trace_id,
)   # out.value / out.intent / out.result / out.confirmation
```

| 規則 | 說明 |
|---|---|
| 需確認類別 | `actionClasses`／`action_classes`，預設 `payment`、`order`、`delete`。不在其中者不呼叫回呼，等同 `recordedAction`（須自行給 `human_in_loop`、`approval_kind`；回傳 `confirmation: null`） |
| 綁定 | 呼叫回呼前，以實際參數（數字已依 §7 轉換之深拷貝）算 `confirmationBinding` 與其雜湊；回呼之 `request.content` 即由此產生。回呼可以 `shown` 回傳實際顯示內容；金額、幣別、對象必須顯示且同值，否則 `mismatch`。等候期間參數被改（綁定重算不同）亦為 `mismatch` |
| 確認通過 | 明文 `human_in_loop: approved_this_action`、`approval_kind: ui_confirmation`（給 `authz_grant` 者保留）、`error_correction_offered: confirm_step`；雜湊欄位 `confirmation_*`（不寫入 `approval` 授權欄位）；`run` 收到 `confirmed.parameters`（TS 為唯讀凍結物件），紀錄之 `parameters` 即此快照 |
| 未確認（拒絕、逾時、回呼丟例外、回傳格式錯、內容不符） | **不執行**；記 intent（明文 `approval_kind: none`、`error_correction_offered: confirm_step`；拒絕與不符 `human_in_loop: human_present`，逾時與例外 `none`）＋ result `not_executed`（`error: "confirmation_<outcome>"`），拋 `ActionNotConfirmedError`（`outcome`、`intent`、`result`、`detail`、`cause`） |
| ADR Ledger 不可用 | 確認通過後之 intent 照 fail 策略：付款／刪除拋 `FailClosedError`，`run` 不執行；未確認者仍拋 `ActionNotConfirmedError`（intent 已入佇列） |
| 輸入錯誤 | 需確認類別給 `approval_kind: pre_approved_batch`、`fields` 內含 `confirmation_*`、參數無法正規化 → `RecordInputError`，回呼不會被呼叫 |
| 逾時 | TS `timeoutMs`（毫秒）、Python `timeout`（秒），預設 120 秒。Python 回呼在獨立執行緒中執行，逾時後該執行緒仍會跑完，但結果不採用 |

保留名稱（spec 01 §7.4，v2 使用者端收據預留、**未啟用**）：`approval_kind` 值 `adr_widget_confirmation`、`phase` 值 `user_confirm` 不在現行列舉（SDK 驗證即 `RecordInputError`）；雜湊欄位名 `user_confirm_hash` 不得出現於 `fields`／完整紀錄（`RecordInputError`）。確認內容之鍵名與 `confirmation_content_hash` 算法即 v2 `user_confirm_hash` 預定沿用者。

其他匯出：`DEFAULT_CONFIRM_ACTION_CLASSES`、`DEFAULT_CONFIRM_TIMEOUT_MS`、型別 `ConfirmCallback`／`ConfirmationRequest`／`ConfirmationDecision`／`ConfirmationRecord`／`ConfirmedRun`／`ConfirmedActionOutcome`／`ConfirmableIntentInput`／`RequireConfirmationOptions`；`LedgerClient.currentTime()`／`current_time()`（SDK 時鐘，確認時間以此記）。Python 另匯出 `confirmation_binding`、`confirmation_content_problems`、`canonical_hash`（對應 core）。範例：`examples/confirm-booking/`（AI 訂票代理人；`--answer yes|no|edited|timeout`）。測試：`typescript/test/confirm.test.ts`、`python/tests/test_confirm.py`（含故障注入：拒絕、逾時、回呼例外、畫面金額不符、未顯示對象、等候期間參數被改、ADR Ledger 不可用時付款仍擋下）。

### 11.2 上游請求編號

IntentInput／ResultInput 新增雜湊欄位 `provider_request_id`、`provider_response_id`（非空字串、≤ 512 字元；型別錯誤 → `RecordInputError`）。`providerRequestIds(response)`／`provider_request_ids(response)` 依序取 `_request_id`（`@anthropic-ai/sdk`、`openai` 兩家 SDK 掛在回應上的 request-id／x-request-id 標頭）→ `$metadata.requestId`（AWS SDK v3）→ `ResponseMetadata.RequestId`（boto3）→ `request_id`／`requestId`；`provider_response_id` 取回應本文之字串 `id`。`recordedAction(client, intent, run, { providerResponse })`／`recorded_action(..., provider_response=msg)` 與 `requireConfirmation` 之同名選項自動記入 intent（intent 已自行給值者不覆蓋）。ADR Ledger 不收明文、不向上游查證；驗證器於原文通過時列出（報告 `upstream_ids`）。範例：`examples/anthropic-tool-use`、`examples/python-anthropic`、`typescript/examples/tool-loop.ts`。OpenAI Agents SDK 之工具 `execute` 拿不到原始回應物件，需自行於模型呼叫處取 `_request_id` 後以 `provider_request_id` 帶入。

## 12. 原文強制加密託管（v0.1.9，2026-12-11；只新增，不改上列凍結介面）

> **狀態：台灣區正式服務自 2026-12-13 起啟用（過渡期單一營運者：核准人 1 人、保管方層由 ADR Ledger 自管；每次開啟前先寫入公開開啟紀錄）。** 層金鑰指紋見 `GET /v1/public/escrow-layer-keys` 與官網金鑰頁。

規格：`docs/spec/06-escrow.md` §7。§10（原文加密託管背景上傳 `/1`、`/2`）已於 v0.1.12 停用。

| TS | Python | 說明 |
|---|---|---|
| `custody: { ownerPublicKey, operatorPublicKey, custodianPublicKey, custodianBackupPublicKey?, operatorKeyId?, custodianKeyId? }` | `custody={"owner_public_key", "operator_public_key", "custodian_public_key", …}` | 皆為 base64url X25519 公鑰，在本地釘選（不向 ADR Ledger 取）；`operatorKeyId`／`custodianKeyId` 與公鑰不符、金鑰格式錯誤 → `open()` 拒絕啟動（`RecordInputError`）。v0.1.11 起不支援部署者包裝：設定 `deployerPublicKey`／`deployer_public_key` → `open()` 拒絕啟動（原文統一由第三方保管）。ADR Ledger 層（operator）與保管方層公鑰可與 `GET /v1/public/escrow-layer-keys` 比對 |
| `includeRawInput?`（預設 **true**） | `include_raw_input=True` | intent 之 `input_summary` 原文另存於完整紀錄 `ext.input_summary`（雜湊欄位；隨原文託管；ADR Ledger 收不到明文）。false＝只留 `input_summary_hash` |
| `custodyEnvelope(recordHash)` | `custody_envelope(record_hash)` | 該筆送出之 `/3` 信封 |
| `destroyOriginals(hashes)` | `destroy_originals(hashes)` | v0.1.11 起**只刪本地那份**：覆寫本地原文與 m、移除本地託管信封，`exportOriginal` 之後拋出「已銷毀」，指紋與收據保留；**不**向 ADR Ledger 請求、ADR Ledger 端之託管副本不受影響（代理商不得自行銷毀，見規格 06-escrow §7.12）。尚無收據（未送達）之紀錄拒絕。第二參數 `basis` 為相容保留、不再使用。回傳 `{destroyed, scope: "local", adr_escrow: "kept"}`。**v0.1.12 起**刪除前先以 `GET /v1/dispute-holds` 向 ADR Ledger 查詢爭議保全（唯讀）：任一筆被涵蓋 → `CustodyRequestError`（`error: "legal_hold"`），整批不刪；ADR Ledger 無法回答 → 預設 `CustodyRequestError`（`error: "hold_check_unavailable"`）不刪 |
| `destroyOriginalsHoldCheck?: 'fail_closed' \| 'fail_open'`（v0.1.12，預設 `fail_closed`） | `destroy_originals_hold_check="fail_closed"` | ADR Ledger 無法回答保全查詢時：`fail_closed` 拒絕刪除；`fail_open` 照刪並發事件 `hold_check_skipped`。其他值 → `open()` 拒絕啟動 |

行為：每筆紀錄在寫入本地原文庫的**同一 SQLite 交易**內封裝 `/3`（新增表 `custody_envelopes`，兩語言同格式；原文庫格式字串不變），隨送件**同一請求**送出（`escrow`＋`escrow_sha256`），重試永遠送同一份位元組。收據必須含相同 `escrow_sha256`，且葉雜湊以含此欄之日誌項目重算，否則 `receipt_invalid`（`escrow_not_committed`）。ADR Ledger 要求託管而本端未設 `custody` → 422 `escrow_required`（付款等 fail-closed 動作 `LedgerRejectedError`、不執行）。ADR Ledger 不可用時 fail-closed／fail-open 規則不變；佇列中紀錄連同密文稍後補送。

跨語言：`sdks/testdata/escrow-custody.json`（core 與 Python 逐位元重建信封、ADR Ledger 層解開後之內層、申請人重封）；`sdks/testdata/cross-lang.json` 之 `custody` 區（固定金鑰與封裝隨機數，兩語言之完整紀錄與信封逐位元相同；既有列以 `includeRawInput:false` 產生、逐位元不變）。

### 12.1 E2 增補（2026-12-11；只新增）

- TS `lastError(recordHash)`：唯讀，回傳該筆最近一次送件錯誤（例 `"422 escrow_required"`、`"422 escrow_hash_mismatch"`；已送達者為 null）。供包裝層（MCP 攔截器）說明拒收原因；不改任何既有行為。
- MCP 攔截器（`packages/mcp-interceptor`，第二寫入路徑）沿用同一 `LedgerClient`：`custody`、`includeRawInput` 欄位名稱、檢查與 `/3` 格式完全相同（`adrl-mcp-proxy` 設定檔 `ledger.custody`／`ledger.includeRawInput`）。攔截器沒有使用者輸入可取，呼叫端可在 MCP `_meta["dev.adr-ledger/input_summary"]` 帶原文，攔截器以 intent `input_summary` 交給 SDK，規則同上表。


## 14. 證明包背景補齊（v0.1.17，2027-01-01；只新增，不改上列凍結介面）

> 編號說明：§13 保留給 Cloudflare Workers 入口（`feat/sdk-workers-store` 分支，尚未併入 main）。

規格：`docs/spec/04-proof-bundle.md` §4。目的：ADR Ledger 無預警中斷時，客戶手上每筆紀錄除收據外，另有已在本地驗過之 inclusion proof、STH、RFC 3161 時戳與比特幣錨定（`region_head`＋`.ots`），驗證器不連 ADR Ledger 即可驗到 L1／L2／L3。

| TS | Python | 說明 |
|---|---|---|
| `proofBackfill?: boolean \| { intervalMs?, initialDelayMs?, sthPollMs?, batchSize?, maxPerPass?, upgradeWindowDays? }`（預設 **開**） | `proof_backfill=True` 或 `{"interval", "initial_delay", "sth_poll", "batch_size", "max_per_pass", "upgrade_window_days"}`（秒） | 預設每日一次（`86_400_000` ms／`86400` 秒）、開啟後 60 秒先跑一次、每輪依本地順序每頁 100 筆（`batchSize`）逐頁處理至多 5000 筆（`maxPerPass`，其餘下一輪）、未確認錨定者於送達後 14 日內持續升級；`sthPollMs`／`sth_poll` 預設 0（關），設定後每隔該時間查一次租戶最新 STH，變大即補一輪。`false` 關閉。負數或 `batchSize < 1` 拒絕啟動（`RecordInputError`） |
| `backfillProofs()` → `ProofBackfillReport` | `backfill_proofs()` → dict | 手動跑一輪（例：cron、關機前）。**永不拋出**：`{checked, stored, upgraded, not_yet_covered, failed, skipped_reason}`；`skipped_reason`：`null`｜`disabled`｜`store_unsupported`｜`closed`｜`ledger_unavailable`｜`unauthorized` |
| `storedProofBundle(recordHash)` | `stored_proof_bundle(record_hash)` | 本地保存之證明包（04 §2 格式，驗證器直接吃）；無則 null |
| `proofBackfillStatus(recordHash)` | `proof_backfill_status(record_hash)` | `{source: 'bundle'\|'inclusion'\|null, sth_tree_size, timestamped, anchor_status, fetched_at, checked_at, attempts, last_error}` |
| `exportEvidence` 另附 `proof_bundle`；`exportAll` 另寫 `<record_hash>.bundle.json` | 同 | 只在已有補齊結果時出現（新增欄位／檔案） |

行為：
- 取 `GET /v1/logs/{log_id}/proof/bundle?seq=`（v0.1.17 新端點，唯讀）；服務端較舊（404）則改取 inclusion proof＋STH（`source: 'inclusion'`），之後新端點可用時升級。未被 STH 涵蓋（MMD 內）計 `not_yet_covered`，不記失敗。
- 存入前**本地先驗**：日誌項目與本地簽署之送件＋收據逐位元相同、葉雜湊、收據相同、STH 與各 consistency STH 以釘選之日誌金鑰驗章、inclusion 與 consistency 成立、`timestamps[]` 之樹大小在鏈上、`anchors[].region_head` 是本日誌鏈上某一版之 `log_head` 且其區域 inclusion 算到 `region_root`、`a_log_keys` 不與釘選金鑰衝突。RFC 3161 與 OTS 本身不在 SDK 驗（需 TSA 信任錨與比特幣區塊頭），交由驗證器。驗不過＝不存、記 `last_error`、發 `proof_backfill_error` 事件。
- 與送件完全分離：不取記錄鎖（TS 不進 `locked()`；Python 用自己的 SQLite 連線與執行緒，不碰 `self._lock`，同已退役 EscrowWorker 之獨立連線規則），不影響 fail-closed 路徑與斷路器；ADR Ledger 斷路器開啟或不可用時該輪略過。失敗同一筆最多重試 30 次；重新檢查間隔至少 10 分鐘。
- 原文庫新增表 `proof_bundles`（兩語言同格式；格式字串仍為 `adr-ledger-store/1`，舊版 SDK 忽略此表）：`record_hash, log_id, seq, bundle (JCS 文字或 NULL), source, sth_tree_size, timestamped, anchor_status, fetched_at, checked_at, attempts, last_error`。
- 自訂原文庫後端（例：Workers 之 Durable Objects 原文庫）未實作 `proofCandidates` 等方法者，補齊**自動停用**（`skipped_reason: 'store_unsupported'`，不設計時器、不發請求），既有整合不受影響。

跨語言：`sdks/python/tests/test_proof_backfill.py` 以 `sdks/typescript/test/proof-interop-cli.ts` 驗兩語言對同一筆存下相同證明包位元組、互讀對方存入之列，並以驗證器驗 Python 存下之證明包；真服務＋錨定（本地 TSA、假 OTS 日曆、regtest）之 L1／L2／L3 全程另有整合測試。
