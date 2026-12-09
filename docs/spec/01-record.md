# 01 紀錄欄位、正規化與 record_hash（v0.1）


## 1. record_hash

```
canonical_bytes = JCS( NFC(record) )          # 正規化設定檔 "jcs-1/nfc"，見 §3
record_hash     = SHA-256( canonical_bytes || salt )   # salt 為原始位元組，非其 base64url 字串
```

- `record` 為**完整紀錄**，但**不含**送件階段才決定的兩個欄位：`record_hash` 本身、`late_submission`（是否走離線佇列在算雜湊之後才知道；它由代理人簽章涵蓋，不由 `record_hash` 涵蓋）。完整紀錄中其餘明文欄位之值必須與送件紀錄完全相同（驗證器會比對），送件紀錄不得有完整紀錄沒有的明文欄位（上述兩欄除外）。
- **每筆主秘密 m**（2026-12-08 定案）：每筆紀錄獨立以 CSPRNG 產生 **32 bytes** 主秘密 `m`；鹽與欄位金鑰皆由 m 衍生：
  ```
  salt      = HKDF-SHA256(ikm = m, salt = 空, info = "adr/record",              L = 32)
  field_key = HKDF-SHA256(ikm = m, salt = 空, info = "adr/field/" + NFC(name), L = 32)
  ```
  `record_hash` 公式不變（串接的是衍生出的 `salt`，32 bytes ≥ 128 bits）。驗證 `record_hash` 時只交出 `salt`，不交出 m，因此交出鹽不會洩漏任何欄位金鑰（欄位級部分揭露排 demo 後，見 §2.2）。函式：`newRecordSecret()`、`deriveSalt(m)`、`deriveFieldKey(m, name)`；向量：`test-vectors/record-secret.json`。
- 客戶端保存的是 **m**。m 與完整紀錄必須原子寫入客戶端原文庫（同一交易或同一檔案），寫入成功才可送件。同一 m 不得重用。
- ADR Ledger 永不取得 m 或鹽：送件 schema 無此類欄位，且任何名稱含 `salt`、`secret` 之鍵出現在送件紀錄即拒收。
- 出證時持有人提出完整紀錄＋`salt`（即 `deriveSalt(m)`）；需部分揭露時另交選定欄位之 `field_key`。
- m 遺失＝該筆無法驗證。

## 2. 欄位

### 2.1 明文欄位（送件紀錄；ADR Ledger 看得到）

只收列舉值、ADR Ledger 配發代碼、雜湊、整數、布林；**不收自由文字**。`additionalProperties: false`。

| 欄位 | 型別 | 必填 | 說明 |
|---|---|---|---|
| `schema_version` | `"0.1"` | 全部 | |
| `canonicalization` | `"jcs-1/nfc"` | 全部 | |
| `tenant_id` | id(`tn`) | 全部 | 必須等於送件憑證所屬租戶 |
| `vendor_id` | id(`vd`) | 選 | |
| `deployer_id` | id(`dp`) | 選 | |
| `agent_id` | id(`ag`) | 全部 | |
| `phase` | enum | 全部 | `intent` / `result` / `heartbeat` / `config` / `incident_notice` |
| `home_region` | enum | 全部 | `tw` / `us` / `eu`；必須等於收件服務所在地區 |
| `client_time` | RFC 3339 | 全部 | 只記不採 |
| `prev_hash` | hex64 | 全部 | 同代理人前一筆 `record_hash`；該代理人第一筆為 64 個 `0` |
| `record_hash` | hex64 | 全部 | §1 |
| `sdk_version` | `^[a-z0-9-]+/\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$` | 全部 | 例 `py/0.1.0` |
| `late_submission` | bool | 選，預設 false | SDK 自離線佇列補送時為 true |
| `payload_complete` | bool | 選，預設 true | declared scope |
| `payload_bytes` | int ≥0 | 選 | |
| `excluded` | list<{`field`: `^[a-z0-9_.\[\]]{1,128}$`, `reason`: enum}> | 選 | reason：`size_limit` / `binary_content` / `secret` / `personal_data_policy` / `capture_policy` |
| `tool_manifest_hash` | hex64 | intent、config 必填 | |
| `capture_policy_hash` | hex64 | config 必填；其餘選 | |
| `action_class` | enum | intent、result 必填 | `payment` / `order` / `send_message` / `delete` / `modify_record` / `external_api` / `file_write` / `read_personal_data` / `other` |
| `risk_tier` | int 1–3 | intent 必填 | 客戶自訂 |
| `human_in_loop` | enum | intent 必填 | `none` / `pre_approved_scope` / `approved_this_action` / `human_present` |
| `approval_kind` | enum | intent 必填 | `none` / `ui_confirmation` / `authz_grant` / `pre_approved_batch` |
| `error_correction_offered` | enum | 選 | `none` / `confirm_step` / `cancel_window` / `review_hold` |
| `intent_hash` | hex64 | result 必填 | 所對應 intent 之 `record_hash`（增補，見 §5） |
| `intent_seq` | int ≥0 | 選（result） | 所對應 intent 之 `seq`（已知時） |
| `config_hash` | hex64 | 選（intent、result） | 動作當下生效之 `config` 紀錄的 `record_hash`（增補，見 §5；SDK 一律帶） |
| `records_since_last` | int ≥0 | heartbeat 必填 | |
| `queue_depth` | int ≥0 | heartbeat 必填 | |
| `agent_uptime` | int ≥0（秒） | heartbeat 必填 | |
| `data_categories` | list<enum>，不重複 | 選，**租戶未開啟即拒收** | `name` / `phone` / `email` / `address` / `national_id` / `birthdate` / `payment_card` / `bank_account` / `health` / `other_personal` / `none` |
| `recipient_domain` | 主機名（小寫、≤253）或 id(`cp`) | 選，**租戶未開啟即拒收** | |
| `reconcile_tag` | hex64 | 選（intent、result），**租戶未開啟即拒收**（`allow_reconcile_tag`，預設 false；未開啟時 422 `optional_field_disabled`，同已裁決 #6；v0.1.1） | MCP 攔截器啟用：`HMAC(租戶對帳金鑰, trace_id)` 前 16 bytes ‖ `HMAC(同金鑰, trace_id‖內容摘要)` 前 16 bytes，見 §5 末 |

phase 對應之必填欄位以外，與該 phase 無關之欄位**不得**出現（例：heartbeat 不得帶 `action_class`），以免在 ADR Ledger 端留下無意義的明文。允許表：

| phase | 允許之 phase 專屬欄位 |
|---|---|
| intent | `action_class` `risk_tier` `human_in_loop` `approval_kind` `error_correction_offered` `tool_manifest_hash` `capture_policy_hash` `data_categories` `recipient_domain` `config_hash` |
| result | `action_class` `intent_hash` `intent_seq` `capture_policy_hash` `data_categories` `recipient_domain` `config_hash` |
| heartbeat | `records_since_last` `queue_depth` `agent_uptime` |
| config | `tool_manifest_hash` `capture_policy_hash` |
| incident_notice | （無） |

共通欄位（任何 phase 皆可）：`schema_version` `canonicalization` `tenant_id` `vendor_id` `deployer_id` `agent_id` `phase` `home_region` `client_time` `prev_hash` `record_hash` `sdk_version` `late_submission` `payload_complete` `payload_bytes` `excluded`。

### 2.2 雜湊欄位（只在完整紀錄；ADR Ledger 拿不到）

完整紀錄 = 明文欄位（不含 `record_hash`）＋下列欄位。v0.1 對雜湊欄位**只規定名稱與建議型別，不做 schema 強制**（客戶可加自訂欄位，置於 `ext` 物件下）。名稱依

| 群組 | 欄位 |
|---|---|
| 主體 | `model_provider` `model_id` `model_version` `system_prompt_hash` `policy_doc_hash`；v0.1.4 增補：`platform_name` `platform_agent_id` `platform_agent_version`（雲端代理人平台，見 §6） |
| 授權 | `authorization_scope` `approver_id` `approval_method` `approval_time` `approval_token_hash` `grant_ref` `authz_server_id` `grant_scope_hash` |
| 政策評估 | `policy_id` `policy_version` `guardrail_verdicts` |
| 程式來源 | `agent_build_hash` `tool_wrapper_hashes` `skill_package_hashes` |
| 委派 | `requesting_agent_id` `parent_event_hash` `delegation_token_hash` `delegated_scope` |
| 動作 | `tool_name` `endpoint` `parameters` `amount` `currency` `counterparty` |
| 狀態 | `pre_state_hash` `post_state_hash` `result_status` `result_payload_hash` `error` |
| 脈絡 | `trace_id` `session_id` `parent_action_seq` `input_summary_hash` `error_correction_detail` |
| incident_notice | `discovered_at` `notified_at` `notified_party` `notice_content_hash` `related_record_hashes` |

- 金額、ID 必須為字串。
- 不收模型推理軌跡（思維鏈）。
- 欄位級部分揭露：金鑰衍生已於 v0.1 定案（§1 `field_key`）；承諾格式與揭露流程排 demo 後，屆時以 `$c` 為承諾物件鍵名。v0.1 中 `$c` 為保留字，不得作為任何物件之成員名稱。

## 3. 正規化設定檔 `jcs-1/nfc`

依序：

1. **型別限制**：值只能是 JSON 的 object、array、string、boolean、null、number；number **必須是整數且絕對值 ≤ 2⁵³−1**（非整數、`-0` 以外的負零表示、NaN、Infinity 一律錯誤；`-0` 視為 `0`）。浮點必須由 SDK 先轉字串。
2. **NFC**：所有字串值與物件成員名稱做 Unicode NFC 正規化。正規化後同一物件出現重複成員名稱→錯誤。含孤立代理字元（lone surrogate）之字串→錯誤。
3. **JCS**：RFC 8785。成員依 UTF-16 code unit 排序；字串依 ECMAScript `JSON.stringify` 規則跳脫；整數以十進位無前導零輸出；無空白。
4. 輸出 UTF-8 位元組。

保留鍵：成員名稱 `$c` 不得出現（v0.1 錯誤）。

**原文 JSON 不得含重複鍵**（v0.1.2 增補）：任何層級之物件，於**解析前**（以原始 JSON 文字檢查，鍵名以 JSON 字串解碼後比較）出現同名成員者，該檔為格式錯誤，不得作為證據輸入；驗證器報「格式錯誤」、結論「無法驗證」並指出鍵名。理由：多數 JSON 解析器遇重複鍵靜默取最後一個值、部分取第一個，同一份文字在不同工具會被讀成不同內容。本條適用於原文包、完整紀錄、證明包、證明書、鏡像與託管信封；不改變上列 NFC 後重複之規則。

## 4. 心跳、設定、事故通報

- `heartbeat`：每代理人每 60 秒一筆（SDK 預設）；與其他 phase 同在 `prev_hash` 鏈上。
- `config`：工具清單、授權範圍、模型版本、捕捉政策、fail-closed 覆寫設定變更時各一筆。
- `incident_notice`：部署者發現異常、通知相對人之時點與內容雜湊。

## 5. 相對初版設計之增補（v0.1）

| 增補 | 理由 |
|---|---|
| `intent_hash`（result 必填），`intent_seq` 改選填 | fail-open 時 intent 尚無 seq |
| `config_hash`（intent、result 選填明文；2026-12-08 定案，只新增） | 證明書須回答「動作當下有效的邊界設定版本」；以 config 紀錄之 `record_hash`（ADR Ledger 本來就持有）串接，ADR Ledger 端連續性報表不需原文即可對上設定版本。驗證器另暫接受舊名 `config_record_hash`（雜湊欄位），SDK 只產 `config_hash` |
| `late_submission` 列為送件欄位 | 已提，§5.2 表漏列 |
| 心跳三欄列為明文 | 已列為 ADR Ledger 持有之明文，§5.2 表漏列 |
| `incident_notice` 列入 `phase` | — |
| `reconcile_tag` 保留、拒收 | — |
| `reconcile_tag` 啟用（2026-12-08；只新增，`schema_version` 仍為 `"0.1"`） | 公式：`pair = HMAC-SHA256(K, "adr/reconcile/pair\n" ‖ NFC(trace_id))[0..16)`、`content = HMAC-SHA256(K, "adr/reconcile/content\n" ‖ NFC(trace_id) ‖ "\n" ‖ 內容摘要hex)[0..16)`、`reconcile_tag = hex(pair ‖ content)`；K＝租戶持有之對帳金鑰（≥32 bytes，ADR Ledger 不持有）。core `reconcileTag()`。只限 intent／result；未開啟之租戶送來一律 422 `optional_field_disabled`（v0.1.1 統一為與 `data_categories` 等選用欄位相同；原 `schema_invalid`）。`schemas/record.intent／result.schema.json` 自 v0.1.1 列出此欄（產生器增列；收件端仍先檢查格式後剝除再以 v0.1 schema 驗證）。開啟後 ADR Ledger 多持有一列明文：ADR Ledger 只能據以判斷「兩筆屬同一呼叫、內容是否相同」，無法回推 trace_id 或參數 |
| 數值只收安全整數 | — |
| phase 專屬欄位限制 | 依 §5.4「表外資料一律不收」之精神，避免無意義明文 |
| 平台模式雜湊欄位（v0.1.4，2026-12-09；只新增，`schema_version` 仍為 `"0.1"`，送件 schema 不變） | 代理人建在雲端代理人平台時，入口須記「平台 API 設定變更」與「執行時平台回報之版本」；平台代理人識別碼、alias、版本號屬客戶在平台上的自有識別，依 §2.1「明文不收自由文字」只放雜湊欄位，ADR Ledger 不收明文，平台持有資料清單無須補列。見 §6 |

## 6. 平台模式（v0.1.4 增補）

只新增雜湊欄位（§2.2），送件紀錄、schema、`record_hash` 公式皆不變。向量：`test-vectors/record-hash.json` 第 4 筆（platform-mode intent）；TS／Python SDK 逐位元一致：`sdks/testdata/cross-lang.json`（ops `platform_config` 與帶 `platform` 之 intent）。

| 欄位 | phase | 說明 |
|---|---|---|
| `platform_name` | config、intent | 平台名稱（自由字串，例 `aws-bedrock-agents`、`gcp-vertex-agent-engine`） |
| `platform_agent_id` ◇ | config、intent | 平台配發之代理人識別碼 |
| `platform_agent_version` ◇ | config、intent | config：平台 API 回應所載之代理人版本／alias／revision；intent：執行時平台回報之版本（例 Bedrock InvokeAgent trace 之 `agentVersion`；平台無版本號者可用其 `updateTime`） |
| `platform_operation` | config | 所記之平台 API 名稱（例 `CreateAgent`、`CreateAgentAlias`、`reasoningEngines.patch`） |
| `platform_request_hash`／`platform_response_hash` | config | 該次 API 請求、回應本文之 `contentHash`（字串依 UTF-8 原樣；物件依 JCS(NFC(數字轉字串後))）。原文另存 `ext.platform_request`／`ext.platform_response`（SDK 選項可關），只在客戶端原文庫 |
| `change_reason` = `"platform_api"` | config | 平台模式之 config 一律帶此值（既有雜湊欄位之新值） |

- intent 之 `model_id`／`model_version`：平台有回報時記執行時之值（取代 config 所載），記「實際跑的」。
- **版本跳動但無對應設定紀錄**：intent 之 `platform_agent_id`／`platform_agent_version` 與該筆 `config_hash` 所指 config 不同，即表示代理人當下跑的設定版本未經 SDK 記錄（典型：有人在平台主控台手動修改；主控台修改沒有 API 請求可記）。ADR Ledger 看不到這些欄位，故由持有原文者判讀：SDK 於記錄當下發 `platform_version_unrecorded` 事件；驗證器三段比對以 `compare.platform[intent#n]` 標示「≠不同」並附固定說明（不影響驗證結論，結論只回答紀錄是否完整、未被改）；證明書之設定串接主張附同一說明（spec 06-certificate）。
- 欄位級部分揭露（◇）照 §2.2 既有規則，排 demo 後。

