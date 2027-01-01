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
| 脈絡 | `trace_id` `session_id` `parent_action_seq` `input_summary_hash` `error_correction_detail`；v0.1.8 增補：`provider_request_id` `provider_response_id`（上游請求編號，見 §8） |
| 確認（v0.1.8；**不屬授權**） | `confirmation_outcome` `confirmation_method` `confirmation_requested_at` `confirmation_time` `confirmer_id` ◇ `confirmation_content` `confirmation_content_hash` `confirmation_binding_hash` `confirmation_error`（高風險動作逐筆確認，見 §7） |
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
| 逐筆確認、上游請求編號（v0.1.8，2026-12-11；只新增雜湊欄位，`schema_version` 仍為 `"0.1"`，送件 schema、明文列舉、`record_hash` 公式不變） | 高風險動作執行前之使用者逐筆確認須可事後證明（防誤操作、保險核保）；上游模型／平台 API 之請求編號供與上游紀錄交叉比對。兩者都含客戶自有之識別與內容，依 §2.1「明文不收自由文字」只放雜湊欄位；ADR Ledger 端以既有明文列舉（`approval_kind` 等）申報即可。見 §7、§8 |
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


## 7. 高風險動作逐筆確認（v0.1.8 增補）

付款、訂購、刪除等高風險動作，代理人執行前取得使用者逐筆確認（介面對話框、聊天回覆、推播等），確認紀錄寫入該筆 intent 之完整紀錄。只新增雜湊欄位（§2.2「確認」群組）；送件紀錄、schema、明文列舉、`record_hash` 公式皆不變。實作：core `confirmation.ts`（`confirmationBinding`、`confirmationContentProblems`、`confirmationDeclaredProblems`、`declaresConfirmation`、`canonicalHash`）；SDK `requireConfirmation`／`require_confirmation`（sdks/README.md §11）；驗證器組「6. 逐筆確認」；證明書主張 `S<seq>-confirmation`（06 §3）。TS／Python 逐位元一致：`sdks/testdata/cross-lang.json`（`confirm` 操作與 `confirmation_bindings`）。

**確認不是授權**（IETF draft-ietf-wimse-aims-00 §10.7：「the agent MUST NOT treat local UI confirmation alone as sufficient authorization」）。確認紀錄一律放「確認」群組，**不得**寫入「授權」群組（`approver_id`、`approval_method`、`approval_time`、`approval_token_hash`、`grant_ref` …）；授權伺服器另核發 grant 者，grant 照舊記於授權群組。

### 7.1 明文申報（既有列舉，語意不變）

| 確認結果 | `human_in_loop` | `approval_kind` | `error_correction_offered` |
|---|---|---|---|
| `approved` | `approved_this_action` | `ui_confirmation`（另有授權伺服器 grant 時 `authz_grant`） | `confirm_step` |
| `rejected`、`mismatch` | `human_present` | `none`（另有 grant 時 `authz_grant`） | `confirm_step` |
| `timeout`、`error` | `none` | `none`（另有 grant 時 `authz_grant`） | `confirm_step` |

既有列舉已區分「使用者介面逐筆確認」（`ui_confirmation`）與「授權伺服器核發」（`authz_grant`），本版不改列舉。限制：同一筆兼有 grant 與逐筆確認時明文只能申報 `authz_grant`，逐筆確認只能由 `human_in_loop = approved_this_action`、`error_correction_offered = confirm_step` 與原文看出；未確認之原因（拒絕、逾時、出錯、內容不符）在明文上只能粗分為 `human_present`／`none`，細項只見於原文 `confirmation_outcome`。如需於 ADR Ledger 端分辨，須下一個 `spec` 版本新增明文列舉值（列為待決）。

### 7.2 雜湊欄位

| 欄位 | 型別 | 說明 |
|---|---|---|
| `confirmation_outcome` | enum | `approved` / `rejected` / `timeout` / `error` / `mismatch`；只有 `approved` 執行動作，其餘一律不執行，並另記 result（`result_status: "not_executed"`、`error: "confirmation_<outcome>"`） |
| `confirmation_method` | string | 確認方式（客戶自訂，例 `in_app_dialog`、`chat_reply`、`sms_otp`；預設 `callback`） |
| `confirmation_requested_at`、`confirmation_time` | RFC 3339 | 送出確認請求、得到結果之時間（客戶端時鐘） |
| `confirmer_id` ◇ | string | 確認者識別（客戶自有代碼；選填） |
| `confirmation_content` | object | 實際顯示給使用者的內容（金額、幣別、對象、工具、摘要等；數字依 §3 轉換） |
| `confirmation_content_hash` | hex64 | `canonicalHash(confirmation_content)` |
| `confirmation_binding_hash` | hex64 | `canonicalHash(confirmationBinding(動作欄位))`，確認當下以**實際要執行的參數**計算 |
| `confirmation_error` | string | 未確認之說明（逾時、例外訊息、不符之欄位） |

### 7.3 綁定（防「確認的和執行的不同」）

```
canonicalHash(v)        = SHA-256( JCS( NFC(v) ) )                  # 小寫 hex；v 須已符合 jcs-1/nfc
confirmationBinding(r)  = { action_class, tool_name, endpoint?, amount?, currency?, counterparty?, parameters_hash? }
                          # 各值為字串：字串照原樣，其他取其 JCS 文字；null／缺者略過
                          # parameters_hash = canonicalHash(r.parameters)
```

- SDK 於呼叫確認回呼前以實際參數計算綁定；確認後：①顯示內容中出現之綁定欄位須同值，金額、幣別、對象若存在則**必須顯示**；②等候確認期間參數被改（綁定重算不同）→ `mismatch`。不符即不執行。動作以確認當時之參數快照執行，紀錄之 `parameters` 即該快照。
- 驗證器（持有原文、檢查 1 通過時）：`confirm.declared`——明文申報依 §7.1 與 `confirmation_outcome` 相符；`confirm.binding`——`confirmation_content_hash`、`confirmation_binding_hash` 重算相符且內容與綁定一致。`approved` 而不符為 ✗（紀錄內部矛盾：申報已確認，確認內容卻與執行參數不同）；未確認者照實列出比對結果、不判 ✗。兩項無原文時「未驗」、不列入必要項。

### 7.4 保留名稱（v2 使用者端收據預留；**未啟用**）

使用者端收據初版設計規劃 v2 將確認按鈕移入 ADR Ledger 提供之 iframe 元件，屆時需下列名稱；將隨 `schema_version` 0.2 一併定義，**不屬本版**。本版只保留名稱：

| 名稱 | 種類 | 本版處置 |
|---|---|---|
| `adr_widget_confirmation` | `approval_kind` 之列舉值 | 不在現行列舉；送件出現即依 schema 拒收（422 `schema_invalid`） |
| `user_confirm` | `phase` 之列舉值 | 不在現行列舉；送件出現即拒收（同上） |
| `user_confirm_hash` | 雜湊欄位名 | 不得出現於完整紀錄（SDK 組紀錄時 `RecordInputError`）；作為明文欄位亦不在白名單，送件出現即拒收 |

相容設計：v2 之 `user_confirm_hash` 計算方式預定與本版 `confirmation_content_hash` 相同（`canonicalHash(確認內容)`，§7.3），確認內容之鍵名沿用本版（`action_class`、`tool_name`、`endpoint`、`amount`、`currency`、`counterparty`、`summary`；綁定另含 `parameters_hash`），使同一確認畫面在 v0.1.8（客戶自建畫面）與 v2（ADR Ledger 元件）得出相同雜湊。core 以 `RESERVED_CONFIRMATION_NAMES` 列出這三個名稱。

## 8. 上游請求編號（v0.1.8 增補）

`provider_request_id`：上游模型或平台 API 之請求層級編號（Anthropic `request-id`、OpenAI `x-request-id` 標頭，兩家 SDK 掛在回應之 `_request_id`；AWS `$metadata.requestId`／boto3 `ResponseMetadata.RequestId`，例 Bedrock）。`provider_response_id`：回應本文之 `id`（`msg_…`、`chatcmpl-…`、`resp_…`）。皆為字串（1–512 字元），放「脈絡」群組——屬單次呼叫之識別（同 `trace_id`），不是設定層級之「主體」欄位；供應商名稱沿用 `model_provider`。intent 記提出此動作之模型回應；result 可記動作本身所呼叫之上游 API（例：金流、訂票平台）。

- ADR Ledger 不收明文。驗證器於原文通過檢查 1 時列出（報告 `upstream_ids`，不影響結論）。
- **ADR Ledger 不向上游查證**此編號，只固定「此編號不晚於收件時間（及其後之時戳／錨定時間）已被記錄、事後無法替換」；出事時持有人持編號向上游調閱其紀錄交叉比對。
- SDK：`providerRequestIds(response)`／`provider_request_ids(response)` 擷取；`recordedAction`／`requireConfirmation` 之 `providerResponse`／`provider_response` 選項自動記入 intent（intent 已自行給值者不覆蓋）。

## 9. 送件前遮蔽清單（v0.1.19 增補，A7；SDK 選項，預設關閉）

建議用於只存指紋之免費開發者層（06-escrow §7.17）：ADR Ledger 不託管原文、原文由客戶自行保存；遮蔽讓本地原文在算指紋前就不含指定之個資，之後交出原文也不含。與託管互不干擾（可保層亦可使用，被遮蔽之原值不進託管）。

- 選項：TS `redaction: {rules, replacement?}`、Python `redaction={"rules": [...], "replacement": ...}`。只作用於 intent／result／incident_notice 之**雜湊欄位**（明文分類欄位不動）。
- 規則：以點分隔之路徑；`*` 配對物件任一鍵或陣列任一元素；鍵含點者不支援；不得指向 `redaction_manifest*`。配對到之值（任何型別）整個換成 `replacement`（預設 `"[REDACTED]"`）；已換掉之父節點下之子路徑不重複列。
- 摘要雜湊以遮蔽後之值重算：`ext.input_summary` 被遮蔽（含其下任一路徑）→ `input_summary_hash`；`ext.result_payload` → `result_payload_hash`。
- 新雜湊欄位（雜湊欄位不受 schema 強制，ADR Ledger 看不到）：`redaction_manifest = {format: "adr-redaction/1", replacement, rules, redacted}`（`redacted` 為實際被換掉之路徑，每條為字串陣列，依其 JCS 之 UTF-8 位元組排序）；`redaction_manifest_hash = SHA-256(JCS(redaction_manifest))`（小寫 hex）。有設定即寫入（未配對到任何欄位時 `redacted` 為空陣列，仍載明所用規則）。
- 驗證器：對通過檢查 1 之原文照列遮蔽清單與清單雜湊是否相符（`redactions[]`；CLI「■ 遮蔽清單」、網頁同名卡片）；不是檢查、不影響結論。
- 跨語言向量：`sdks/testdata/redaction.json`（TS 產生，Python 逐位元一致）。
- `record_hash` 公式、紀錄 schema、送件信封皆不變；未設定者之紀錄逐位元不變。
