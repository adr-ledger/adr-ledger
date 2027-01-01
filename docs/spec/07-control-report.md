# 07 保戶 AI 控制報告（control report）v0.1.16 增補（2027-01-01）

> 增補文件：只新增格式、簽章網域、保管事件與路徑，不改 01–06 任何既有定義（紀錄、送件、收據、STH、證明包、證明書、保管事件格式與驗證規則皆不變；schema 檔與跨語言向量不變）。
> 依據：作者 2027-01-01 定案（事實報表、不評分、客戶主動分享；可信動作計數）：只能由客戶主動分享給已連結保險人，每次留保管事件。
> 實作：`packages/core/src/control-report.ts`（簽章／驗章、content_hash、固定聲明）、服務端（彙總、路由、HTML／PDF；服務端實作，未開源）、`tools/verifier/src/control-report.ts`（驗章）。
> 服務旗標 `ADRL_CONTROL_REPORT`（`on`／`off`，預設 `off`）：關閉時本文件之端點照常登記（openapi 一致）但一律 404，後台不顯示。正式開啟前須完成法律文字審定。

## 1. 定位

控制報告是「客戶已送交 ADR Ledger 之紀錄」之**明文分類欄位**在一段期間、一組代理人上的事實彙總：筆數、比率、時間線、連續性。

- **不評分、不評等**，不就承保、續保、費率、保險金額或理賠提出建議或意見（固定條款 `CONTROL_REPORT_NOT_CLAIMS_*`）。
- 只用 ADR Ledger 看得到的明文欄位（01 §2.1）；不開啟、不讀取任何加密原文。
- 由客戶申請出具；是否分享給保險人由客戶決定。分享與保單之理賠調閱（06-escrow §7.16）是不同管道：不擴大調閱範圍、不開啟原文。

## 2. 文件結構與簽章

```json
{
  "payload": {
    "spec": "adr-ledger/0.1", "type": "control_report", "template": "control/0.1",
    "report_id": "cr_<16 base32>",
    "content_hash": "<hex>",
    "content":  { … §3 … },
    "issuance": { "issued_at", "issuer": {party_id, display_name, kind},
                  "custody_event": {log_id, seq, event_hash},
                  "signer": {key_id, alg, fingerprint, public_key, signature_domain, key_protection} }
  },
  "signature": { "key_id": "adrl-<region>-…", "alg": "Ed25519", "value": "<base64url>" }
}
```

| 項目 | 定義 |
|---|---|
| 簽章金鑰 | ADR Ledger 日誌金鑰（與收據、STH、證明書同一把） |
| 簽章輸入 | UTF-8(`"adr-ledger/0.1/control_report\n"`) ‖ JCS(NFC(payload))（新網域；與 `receipt`／`sth`／`custody_event`／`certificate` 分域，互不可挪用） |
| `content_hash` | SHA-256(JCS(NFC(content)))，小寫 hex |
| `issuance.signer.public_key` | 簽章公鑰（base64url）。報表不附證明包，故自帶公鑰；**是否為 ADR Ledger 之金鑰以指紋釘選判定**（驗證器內建清單或 `--trust-key`），同收據、STH |
| 數值 | 筆數為安全整數；比率、分鐘數、連續率以十進位字串表示（例 `"0.8750"`，分母為 0 時 `null`；core `ratioString`） |
| 驗證 | core `verifyControlReport(report, publicKey?)` → `problems ⊆ {shape, content_hash, signature, signer_key}`＋`fingerprint` |

`content` 只由「租戶、代理人範圍、期間＋證據狀態（日誌、工具清單登錄、停機紀錄、選用欄位設定歷程）」決定，不含申請人或出具時間（兩者在 `issuance`）。證據狀態改變（例如期間內新增停機登錄）時重新出具之報表內容不同，各自可驗。

## 3. content

| 欄位 | 內容 |
|---|---|
| `subject` | `tenant_id`、`log_id`、`region`、`agent_scope`（`all`＝紀錄帳戶全部代理人／`selected`）、`agents[]`（`agent_id`、`label`、`writer_kind`、`status`） |
| `period` | `{from, to, days}`；ADR Ledger 時間，`to` 不晚於出具時，長度 ≤ 92 日（`CONTROL_REPORT_MAX_DAYS`）；以 ADR Ledger 收件時間 `[from, to)` 篩選 |
| `records` | `total`、`by_phase`（intent／result／config／heartbeat／incident_notice）、`late_submission` |
| `human_oversight` | 依動作類別（`by_action_class[]`）與合計（`totals`，`action_class: "all"`）：`intents`、`results`、`risk_tier`（1–3 筆數）、`human_in_loop`、`approval_kind`、`error_correction_offered`（四值＋`not_declared`）各值筆數；`confirmed_this_action`＝`approval_kind = ui_confirmation` 且 `human_in_loop = approved_this_action` 之 intent 筆數（01 §7.1）；`confirmed_this_action_ratio`＝該數／intent 數 |
| `risk_tier` | `{by_tier, intents}`：全部 intent 之風險級分布 |
| `trusted_action_counts`（B2） | `by_action_class[]`：`intents`、`intents_on_time`（非補送）、`intents_late`、`results`、`results_with_intent`（result 之 `intent_hash` 在日誌中）；`by_agent_and_class[]`：同上另加 `writer_kind`、`agent_continuity_rate`（該代理人期間心跳連續率，字串）、`agent_heartbeat_gaps`，作為計數之可信度註記 |
| `changes` | `tool_manifest_versions_registered[]`（期間末以前登錄之版本，`in_period` 標期間內登錄者）；`tool_manifest_hashes_observed`（紀錄中出現之 `tool_manifest_hash`，首次／最後出現、筆數、`registered`）；`tool_manifest_changes_by_agent`（各代理人期間內出現之不同指紋數減一）；`config_records`（期間內 config 紀錄：`config_hash`＝其 `record_hash`、`tool_manifest_hash`、`capture_policy_hash`）；`config_hashes_observed`（intent／result 所帶 `config_hash`，`config_record_in_log`）；`config_changes_by_agent`；`actions_without_config_hash`。清單各以 200 項為上限，超過者標 `truncated: true`、`shown`，`count` 為實際數（不靜默截斷） |
| `continuity` | 每代理人沿用 05-console §3 連續性報表 SQL（`agentContinuitySql`）：`records`、`heartbeat`（`continuity_rate` 字串、`gaps` 數、`gap_minutes`、`gap_list`）、`chain`（斷點、刪除跡象、分叉、外來）、`results_without_intent`、`late_submission`、`party_inferred`、`tools`（工具清單比對）；`second_writer`（MCP 攔截器之代理人另列，附固定說明）；`a_outages`（及時登錄、已扣除）、`a_outages_claimed_late`（事後登錄、未扣除）；`log_sequence`（刪除跡象） |
| `data_categories` | 租戶未啟用 `allow_data_categories` 且期間內無此欄位、亦無開啟紀錄 → `{status: "not_enabled"}`（**不得解讀為零**）；否則 `{status: "enabled", enabled_now, actions, actions_with_field, actions_without_field, by_category, setting_changes[]}` |
| `statements` | `{zh[], en[]}`：固定聲明 `CONTROL_REPORT_STATEMENTS_ZH／EN`（只反映已送交紀錄；分類欄位由客戶 SDK 設定申報、ADR Ledger 不驗證真實性；工具清單分母由客戶登錄；時間以 ADR Ledger 收件時間計；選用欄位未啟用不得視為零） |
| `not_claims` | `{zh[], en[]}`：固定條款 `CONTROL_REPORT_NOT_CLAIMS_ZH／EN`（不評分、不建議承保或費率；不證明合法或授權；與理賠調閱為不同管道） |

## 4. 出具與分享（後台；cookie 工作階段）

| 步 | 誰 | 做什麼 |
|---|---|---|
| 出具 | 紀錄帳戶之擁有者組織之擁有者／管理者（保險人組織、唯讀成員、共同接入之他方不得） | `POST /v1/account/orgs/{org_id}/control-reports {tenant_id, period_from, period_to, agent_ids?}`。同一交易：先寫租戶保管鏈 `control_report_issued {report_id, content_hash, period, agent_ids, issued_by_user_hash}`（`parties`＝共同接入之他方）→ 簽章 → 寫 `accounts.control_reports`（只增）。寫不進保管鏈就不出具 |
| 檢視 | 出具組織之任一成員 | `GET …/control-reports`（列表，含每筆分享與可分享之連結）、`…/{report_id}`（JSON）、`…/html?lang=zh|en`、`…/pdf?lang=zh|en`（無 Chromium 時 501） |
| 分享 | 同出具者；**當場二階段驗證** | `POST …/control-reports/{report_id}/shares {link_id, step_up_token}`。連結須為本組織、**同一紀錄帳戶**、已確認之保險人連結（否則 404）；已終止 → 409；報表之代理人須全部在連結涵蓋範圍內，否則 409 `details.agents_not_covered`。同一交易寫租戶保管鏈 `control_report_shared {report_id, content_hash, share_id, link_id, insurer_party_id, shared_by_user_hash, mfa_verified: true}`＋`accounts.control_report_shares`（只增；同一報表對同一連結只一列，重送 200 `replayed`） |
| 保險人檢視 | 保險人組織之任一成員 | `GET /v1/account/orgs/{org_id}/insurer/control-reports`（分享給本組織之報表：保戶、保單號碼、期間、分享時間）、`…/{report_id}`、`…/html`、`…/pdf`；未分享給本組織者 404。**每次取得報表（JSON／HTML／PDF）皆先寫租戶保管鏈 `control_report_downloaded {report_id, content_hash, share_id, link_id, insurer_party_id, downloaded_by_user_hash, format}`（`actor`＝保險人），寫不進去就不回資料**（同調閱留痕，05 §2）；被拒（404）或伺服器無 Chromium（PDF 501）者不寫。列表不寫 |

- 保險人**不能**自行拉取或訂閱報表（D3 第 4 項 (b) 未採）。
- **分享後不得撤回**（作者 2027-01-01 定案）；已分享之報表由保險人依特約條款保存。客戶可終止連結，使之後無法再分享；已分享者照舊可由保險人檢視（每次檢視皆留保管事件）。
- `GET /v1/account/features` → `{control_report: boolean}`，後台據以顯示或隱藏頁面。

## 5. 新增保管事件（05-console §2 增補）

| `event_type` | 何時 | `parties` |
|---|---|---|
| `control_report_issued` | 出具控制報告；先寫入再出具 | 共同接入之他方 |
| `control_report_shared` | 客戶分享給已連結保險人 | 共同接入之他方 |
| `control_report_downloaded` | 保險人取得分享給它之報表（JSON／HTML／PDF 每次一筆）；先寫入再回傳 | 共同接入之他方（擁有者另可見全部） |

兩者於 core `CUSTODY_EVENT_TYPES` 凍結清單之外以同一格式寫入；`verifyCustodyChain` 不檢查類型，舊驗證程式照常驗鏈。

## 6. 資料表（migration 160，只增）

`accounts.control_reports`（`report_id`、`tenant_id`、`log_id`、`org_id`、期間、代理人、`content_hash`、`report_json`、出具人、時間、保管序號與事件雜湊）、`accounts.control_report_shares`（`share_id`、`report_id`、`link_id`、`insurer_org_id`、分享人、時間、保管序號與事件雜湊；`UNIQUE(report_id, link_id)`）。兩表以觸發器禁止 UPDATE／DELETE／TRUNCATE；執行角色只有 SELECT、INSERT。

## 7. 驗證器

`adr-verify <報表>.json --trust-key <指紋>`：辨識 `payload.type = control_report`，以報表所載公鑰驗簽章與 `content_hash`，並依指紋釘選判定金鑰是否為 ADR Ledger 之金鑰：簽章或內容雜湊不符 → 不一致（結束碼 1）；簽章正確但金鑰未釘選 → 無法驗證（2）；正確且已釘選 → 一致（0）。報表只證明「ADR Ledger 於出具時依其資料庫彙總出這些數字並簽章」；數字之正確性須以同期之證明包、連續性報表另行核對。

## 8. AIUC-1／EU AI Act

對應參考表見 `docs/spec/control-report-crosswalk.md`（靜態文件，只寫「對應參考」，不寫符合或認證）。
