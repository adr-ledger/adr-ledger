# ADR Ledger 規格 v0.1.10（v0.1 凍結＋增補）

- 狀態：**凍結**（2026-12-08）。凍結＝任何改動須升版號（v0.2…），舊版紀錄永遠以其 `schema_version`／`canonicalization` 所指規則驗證。
- 規範用語：「必須」「不得」「應」「得」分別對應 RFC 2119 MUST／MUST NOT／SHOULD／MAY。
- 機器可讀正本：`schemas/*.json`（由 `packages/core` 程式產生，`npm run spec:gen`；測試會檢查本目錄與程式一致，不得手改）、`openapi.yaml`、`test-vectors/*.json`。
- Schema 版本目錄（v0.1.9 另立 `schemas/0.1.9/envelope.schema.json`：送件信封加選用之 `escrow`／`escrow_sha256`；紀錄 schema 不變，仍為 `schemas/0.1.6/`）：`schemas/*.json` 為 v0.1～v0.1.5 凍結檔（`$id` `https://adr-ledger.dev/spec/0.1/…`，不再改動）；`schemas/0.1.6/*.json` 為 v0.1.6 起之現行檔（`$id` `https://adrledger.com/spec/0.1.6/…`，官網同一網址可下載）。兩組除 `$id` 外內容相同。

| 檔 | 內容 |
|---|---|
| `01-record.md` | 紀錄欄位（明文／雜湊）、各 phase 必填、正規化 `jcs-1/nfc`、鹽、`record_hash` |
| `02-submission.md` | 送件信封、代理人簽章、收件驗證與錯誤碼、去重、鏈狀態 |
| `03-log.md` | Merkle 葉／節點雜湊、日誌項目、收據、STH、inclusion／consistency proof、ADR Ledger 簽章 |
| `04-proof-bundle.md` | 證明包格式（驗證器輸入） |
| `05-console.md` | 租戶後台：調閱權、保管紀錄、連續性報表、爭議保全通知（不改 01–04） |
| `06-escrow.md` | 原文加密託管（原文加密託管增補：HPKE 信封、收件人金鑰、託管 API、SDK 行為；v0.1.9 §7：原文強制加密託管 `adr-escrow/3`、雙層包裝、釋出、公開釋出鏈、刪除登記、移交；v0.1.10 §7.10 密文分層到不可改寫物件儲存、§7.11 驗證器解密 `/3`） |
| `06-certificate.md` | 存證證明書（租戶後台增補：簽章網域、主張六元組、裁決三態、覆蓋聲明、證明包組裝、調閱歷程、API） |
| `openapi.yaml` | HTTP API |
| `test-vectors/` | 正規化、雜湊、Merkle、簽章之測試向量（SDK 與驗證器必須逐筆通過） |

## 共通編碼

| 項目 | 編碼 |
|---|---|
| 雜湊值 | 小寫 hex，SHA-256 為 64 字元 |
| 鹽、簽章、公鑰 | base64url（RFC 4648 §5），**不加** `=` 填充 |
| 時間 | RFC 3339 UTC，固定格式 `YYYY-MM-DDTHH:MM:SS.sssZ`（毫秒三位、`Z` 結尾）。ADR Ledger 產生之時間一律此格式；`client_time` 接受任何 RFC 3339 但只記不採 |
| 識別碼 | ADR Ledger 配發之不透明代碼：`<前綴>_<16 字元 base32 小寫 a-z2-7>`。前綴：`tn` 租戶、`ag` 代理人、`vd` 廠商、`dp` 部署者、`ak` 代理人金鑰、`cp` 對象代碼、`lg` 日誌 |
| 規格識別 | `spec: "adr-ledger/0.1"` |

## 名詞

- **完整紀錄（record）**：客戶端持有的整筆 JSON，含明文欄位與雜湊欄位；`record_hash` 的原像（連同鹽）。
- **送件紀錄（submission record）**：完整紀錄中「明文欄位」的子集，加上 `record_hash`；ADR Ledger 只收到這個。
- **日誌項目（log entry）**：ADR Ledger 收件後組成的 JSON（送件紀錄＋代理人簽章＋`seq`＋`received_at`），其 JCS 位元組即 Merkle 葉輸入。
- **收據（receipt）**：ADR Ledger 對單一日誌項目之簽章承諾。
- **STH（signed tree head）**：ADR Ledger 對某租戶日誌在某 `tree_size` 之根的簽章。

## 變更紀錄

| 版本 | 日期 | 性質 | 內容 |
|---|---|---|---|
| v0.1 | 2026-12-08 | 凍結 | 01–04、openapi、schemas、test-vectors |
| v0.1.1 | 2026-12-08 | **純增補**（`spec` 識別仍為 `adr-ledger/0.1`、`schema_version` 仍為 `"0.1"`；v0.1 之紀錄、收據、STH、證明包定義與驗證結果不變） | 05-anchoring（§2.2 `custody_head` 葉）、05-console（租戶後台：調閱權、保管紀錄、連續性報表、爭議保全；新增事件類型 `certificate_issued`／`escrow_downloaded`／`agent_writer_kind_changed`；託管下載併入調閱權矩陣；連續性報表分列第二寫入路徑）、06-escrow、06-certificate（簽章網域 `adr-ledger/0.1/certificate`）；`reconcile_tag`：intent／result 選用明文欄位，租戶未開啟 422 **`optional_field_disabled`**（原 `schema_invalid`），`schemas/record.intent／result.schema.json` 列出此欄；SDK `tool_manifest_hash` 依 core `toolManifestHash` 計算（SDK 行為修正，非格式變更） |
| v0.1.2 | 2026-12-08 | 審查修正（`spec` 識別仍為 `adr-ledger/0.1`、`schema_version` 仍為 `"0.1"`；紀錄、收據、STH、證明包、保管事件格式不變；**收件規則收緊**：v0.1.1 可收之部分送件改回 422） | 02 §3 第 8a 項：`vendor_id`／`deployer_id` 須與租戶、代理人登記相符，否則 **`422 party_tag_mismatch`**；05-console §1：co_client 可見範圍改依代理人 `serves_party_id`（標籤只作顯示），`access-matrix` scope 改 `agents_serving_self`；05-console §2／§3：停機紀錄簽入 `recorded_at`／`late_registered`，事後登錄列「ADR Ledger 主張之停機（事後登錄）」不扣除，新增保管事件 `a_outage_recorded`、`escrow_access`，`custody/verify` 比對已錨定鏈頭與託管存取列；05-anchoring §2.2：停機與託管存取由 `custody_head` 涵蓋；06-escrow §5：更正 `access_events` 雜湊鏈之宣稱；06-certificate §4：覆蓋聲明分列事後補登停機 |
| v0.1.2 | 2026-12-08 | **純增補**（`spec` 識別、`schema_version` 不變；既有紀錄、收據、STH、證明包格式不變；驗證規則加嚴） | 01 §3：原文 JSON 不得含重複鍵（解析前檢查）；04 §3：第 0 項比對 ADR Ledger 金鑰指紋（內建清單／`--trust-key`，未釘選＝無法驗證）、第 8 項跨證明包 STH 與公開鏡像比對、第 9 項主網區塊頭不以快照為唯一來源；05-anchoring §2.2：驗證器內建保管鏈頭檢查 |
| v0.1.3 | 2026-12-08 | **純增補**（`spec` 識別、`schema_version`、紀錄、收據、STH、證明包格式皆不變） | 06-certificate §2：`subject.records[]` 選填 `settings`（明文設定指紋），台灣版 HTML／PDF「所列紀錄」加「設定指紋」欄；05-console §3：連續性報表新增 `chain.prev_missing_now` 與 `log_sequence`（刪除跡象），紀錄列表每筆附 `writer_kind`（sdk／mcp_interceptor）；驗證器報告新增「三段比對」（部署者所存設定 ↔ 載入設定 ↔ 動作，只呈現異同、不影響結論） |
| v0.1.4 | 2026-12-09 | 定稿（`spec` 識別、`schema_version`、紀錄、收據、STH、證明包格式皆不變；**收件規則放寬**：v0.1.2 起 422 之「共享代理人缺對方代碼」改為照收） | 02 §3 第 8a 項：缺代碼者照收並標 `party_inferred: "agent_registration"`（推定），標了不符之代碼仍 `422 party_tag_mismatch`；調閱、連續性報表、證明書標示「推定」（02 §3 推定表） |
| v0.1.5 | 2026-12-09 | **純增補**（`spec` 識別、`schema_version`、紀錄、收據、STH、證明包、保管事件格式與驗證規則皆不變） | 06-certificate §1：`issuance.signer.key_protection`（`level`／`module`／`provider`／`key_version`；ADR Ledger 自述、驗證器照列不影響結論），HTML／PDF 封面與印章區加「金鑰保護等級」；`legal_basis` 文字「改以許可憑證」→「另以許可憑證」並加證明效力來源一句（`content` 其餘不變）；`GET /v1/keys` 每把金鑰、公開鏡像 `keys.json`、官網 `/keys/keys.json` 加同名欄位（新增欄位，既有欄位不變）。實作：ADR Ledger 日誌金鑰與區域總樹金鑰可改由 Cloud KMS（`EC_SIGN_ED25519`、SOFTWARE）簽章，簽章位元組與同一金鑰之軟體簽章相同（Ed25519 決定性） |
| v0.1.6 | 2026-12-10 | **純增補**（第三階段部署批；`spec` 識別、`schema_version`、紀錄、收據、STH、證明包、時戳符記格式與驗證規則皆不變；只放寬錨定服務正式模式啟動條件） | 05-anchoring §1.3：主 TSA 合約完成前，`tsa.interim_public_primary`（`approved_by`、`approved_at` 必填）允許公開免費 RFC 3161 端點擔任主、備援（鏈至少兩家，FreeTSA 等 `dev_only` 仍禁止）；供應商選用 `min_interval_ms`（間隔內不送請求、不列入 `attempts`） |
| （預告，未生效） | 2026-12-09 | 記錄事項，**本次不改凍結規格** | `schemas/*.schema.json` 的 `$id` 目前為 `https://adr-ledger.dev/spec/0.1/…`，但 adr-ledger.dev 網域並非 ADR Ledger 所有（營運網域為 adrledger.com）。`$id` 只是識別字串，驗證器與 SDK 不會連線取用，v0.1 系列維持原值以免改動凍結規格與測試向量；**下一個規格版本**（`spec` 識別升版時）改為 `https://adrledger.com/spec/<版本>/…`，並由 `npm run spec:gen` 重產。 |
| v0.1.6 | 2026-12-10 | **純增補**（`spec` 識別仍為 `adr-ledger/0.1`、`schema_version` 仍為 `"0.1"`；紀錄、收據、STH、證明包、保管事件、證明書格式與驗證規則皆不變；凍結檔不改） | 執行上列預告：另立 `schemas/0.1.6/*.schema.json`，`$id` 改為 `https://adrledger.com/spec/0.1.6/<檔名>`（adrledger.com 為營運網域），官網公開模式於同一網址提供下載（`/spec/0.1.6/`；凍結檔另以 `/spec/0.1/` 存檔供下載）。`schemas/*.schema.json`（`$id` `https://adr-ledger.dev/spec/0.1/…`）維持原樣不改。`$id` 只是識別字串、不進入任何簽章或雜湊；`packages/core` 新增 `SCHEMA_ID_BASE`、`LEGACY_SCHEMA_ID_BASES`、`parseSchemaId`、`isAcceptedSchemaId`、`currentPhaseSchema`、`currentEnvelopeSchema`，SDK、驗證器、服務共用之 core 對新舊兩種 `$id` 皆辨識（`phaseSchema`／`envelopeSchema` 既有匯出不變，仍為凍結版 `$id`）；驗證器收到 schema 檔時辨識為規格檔並略過，不影響結論。v0.1.6 之前出具之證明包與證明書照舊驗證。 |
| v0.1.7 | 2026-12-10 | **純增補**（鏡像批；`spec` 識別、`schema_version`、紀錄、收據、STH、證明包、證明書格式皆不變；schema 檔不變，仍為 `schemas/0.1.6/`） | 05-anchoring §4：公開鏡像 `keys.json` 每列另載 `fingerprint`，並列出日誌金鑰（`purpose: "log"`），鏡像成為 ADR Ledger 金鑰指紋公布處之一；驗證器只以 `region_sth` 金鑰驗區域 STH（缺 `purpose` 視為 `region_sth`），所載 `fingerprint` 與公鑰不符之檔不採用；推送遠端之規則（只推已 commit 內容、git 不 force、HTTP 依 keys → 資料 → latest → index 順序、失敗記缺口不影響錨定）。 |
| v0.1.8 | 2026-12-11 | **純增補**（`spec` 識別仍為 `adr-ledger/0.1`、`schema_version` 仍為 `"0.1"`；`record_hash` 公式、送件 schema（明文欄位與列舉）、收據、STH、證明包、證明書簽章網域皆不變；schema 檔不變，仍為 `schemas/0.1.6/`；v0.1.8 之前之證明包與證明書照舊驗證） | ① 高風險動作逐筆確認（01 §7）：雜湊欄位「確認」群組 `confirmation_*`（**不屬授權**群組；IETF draft-ietf-wimse-aims-00 §10.7），明文以既有列舉申報（`approval_kind = ui_confirmation`、`human_in_loop = approved_this_action`、`error_correction_offered = confirm_step`）；確認內容以 `confirmation_binding_hash` 綁定實際執行參數（core `confirmationBinding`）；SDK `requireConfirmation`／`require_confirmation`（預設 payment、order、delete；拒絕、逾時、回呼例外、內容不符一律不執行且照樣記錄）；驗證器新增檢查組「6. 逐筆確認」（`confirm.declared`、`confirm.binding`；需原文，未提出時未驗、不列必要項）；證明書 `subject.records[]` 增 `human_oversight`（intent 之明文申報），主張增 `S<seq>-confirmation`（06 §3）。② 上游請求編號（01 §8）：雜湊欄位 `provider_request_id`／`provider_response_id`（「脈絡」群組）；SDK 自框架回應擷取（`providerRequestIds`）；驗證器報告 `upstream_ids`（不影響結論）；證明書 intent／result 之 `S<seq>-original` 限制增列「ADR Ledger 不向上游查證，只固定此編號不晚於收件時間已被記錄」。④ 保留名稱（**未啟用**，01 §7.4）：v2 使用者端收據（確認按鈕移入 ADR Ledger iframe，將隨 `schema_version` 0.2 定義）之 `approval_kind` 值 `adr_widget_confirmation`、`phase` 值 `user_confirm`、雜湊欄位 `user_confirm_hash`；現行 schema 與列舉不改，送件出現即拒收，SDK 不允許 `user_confirm_hash` 出現於完整紀錄；v2 之 `user_confirm_hash` 預定沿用本版 `confirmation_content_hash` 之算法與確認內容鍵名。③ 證明書固定條款 `NOT_PROVEN_CLAUSES_ZH` 第 6 條措辭（與法律範本 07 同步）：完整性對照之「閘道日誌」限非由被稽核方營運者；被稽核方自架之閘道須經可信執行環境（TEE）遠端證明未被繞過或改動，始足當之（新出具之證明書適用；已出具者不變、照舊可驗）。跨語言向量：`sdks/testdata/cross-lang.json` 附加列（既有列逐位元不變）。 |
| v0.1.9 | 2026-12-11 | **純增補**（E1 原文強制加密託管，過渡期版；`spec` 識別仍為 `adr-ledger/0.1`、`schema_version` 仍為 `"0.1"`；`record_hash` 公式、紀錄 schema（明文欄位與列舉）、STH、證明包、證明書簽章網域皆不變；未託管之日誌項目與收據逐位元不變；v0.1.9 之前之紀錄、證明包與證明書照舊驗證） | ① 06-escrow §7：`adr-escrow/3`（內容 AES-256-GCM＋`owner`／`release`（ADR Ledger 層∘保管方層雙層 HPKE）／選用 `release_backup`、`deployer` 包裝；不採 Shamir），送件同一請求帶 `escrow`＋`escrow_sha256`、同一交易寫入、缺一拒收（02 §3 第 8b 項，新錯誤碼 `escrow_required`／`escrow_hash_mismatch`／`escrow_mismatch`／`escrow_layer_key_unknown`；服務開關 `ADRL_ESCROW_CUSTODY` 預設 off）；`hash_only` 租戶設定（預設關、管理端設定）。② 03 §8：日誌項目與收據於有託管時另帶 `escrow_sha256`（無則不出現）。③ 釋出：授權書 `adr-release-authorization/1`（法院／仲裁＝公證人、雙方同意＝雙方或公證人；許可憑證鏈到釘選根），兩位核准人簽章，**先**寫公開釋出鏈（每區系統保管鏈 `escrowReleaseLogId(region)`，免驗證 `GET /v1/public/escrow-releases`、公開鏡像 `escrow-releases.json`、隨 `custody_head` 錨定）**後**才可解；ADR Ledger 層與保管方層各自驗票（程式強制）；過渡期保管方層金鑰在獨立 GCP 專案、PAM 兩人核准、ADR 服務帳號無權（（服務端實作，未開源），未 apply）。不做契約預設釋出（T4）。④ 刪除登記＋加密銷毀（刪 ADR Ledger 持有之全部包裝；爭議保全中 409 `legal_hold`；備份屆期才宣告完成）、限期提出請求（05 §7）、保管方移交（§7.8）。⑤ 06-certificate：`subject.records[].original_custody`。⑥ SDK：`custody` 選項、`includeRawInput` 預設 true、`destroyOriginals`；跨語言向量 `sdks/testdata/escrow-custody.json`＋`cross-lang.json` 之 `custody` 區（既有列逐位元不變）。**啟用前提**：正式對客戶開啟前，官網「ADR 只收指紋、看不到內容」與條款須先改（服務正式模式缺 `ADRL_ESCROW_DISCLOSURE_PUBLISHED` 拒啟；preflight `escrow_disclosure`）。 |
| v0.1.10 | 2026-12-11 | **純增補**（E2；`spec` 識別仍為 `adr-ledger/0.1`、`schema_version` 仍為 `"0.1"`；`record_hash` 公式、紀錄與送件 schema、收據、日誌項目、STH、證明包、證明書簽章網域、`adr-escrow/3` 格式皆不變；schema 檔不變（仍為 `schemas/0.1.6/`、`schemas/0.1.9/`）；跨語言向量不變；v0.1.10 之前之紀錄、證明包與證明書照舊驗證） | ① 05-console §8：爭議保全結案登記 `POST …/disputes/{notice_id}/closure`（三方協議第 7 條第 2 項：終結後六十日解除；民法第 120、121 條計算，第 61 日 00:00（台北）起解除；登記晚於終結日自登記日起算；保管事件 `dispute_closure_registered`／`dispute_hold_released`；延長＝另提通知）。② 06-escrow §7.10：密文每日分層到不可改寫物件儲存（`adr-escrow-tier/1` 物件、按年分區、讀回比對後才清資料庫 `ct`／`envelope_json`、保管事件 `escrow_tiered`／`escrow_tier_expired`、十年到期整段刪除；讀取透明並以收件時包裝重算 `escrow_sha256`；新錯誤 410 `content_expired`／500 `content_corrupt`／503 `content_unavailable`）。③ 06-escrow §7.3 第 6 項：取回回應增 `storage`、`received_wraps`（移交後仍可重算收據承諾）。④ §7.7 修正：刪除登記一併清除 `escrow.sealed.envelope_json`（內含原始包裝；v0.1.9 漏清）。⑤ §7.4.1 MCP 攔截器之託管（設定同 SDK、`_meta["dev.adr-ledger/input_summary"]`、422 之 fail-closed 與 `record_error`）。⑥ §7.11 驗證器網頁與 CLI 解密 `/3`（自鑰／部署者鑰／釋出包＋申請人私鑰），core 純新增 `checkEscrowCustodyContentShape`、`openEscrowCustodyContentOnly`。官網開發者文件：託管相關錯誤碼、收據 `escrow_sha256`、結案登記端點於正式啟用前隱藏（`x-site-hidden`／`x-site-description`；建置檢查 `SITE_HIDDEN_TERMS`）；`/spec/0.1.9/` schema 下載補上。 |
