# 06 存證證明書（certificate）v0.1.1 增補（2026-12-08；v0.1.4 §9、v0.1.5 金鑰保護等級、v0.1.8 逐筆確認）

> 增補文件：只新增格式、簽章網域與路徑，不改 01–05、06-escrow 任何既有定義。依（主張六元組、裁決三態、覆蓋聲明三欄、「ADR Ledger 不證明的事實」固定條款）、§7.2、§7.3（保管鏈）、§12（一視同仁）、§14.8（法域範本：台灣版先行，美國 902 三合一只留欄位）。
> 實作：`packages/core/src/certificate.ts`（簽章／驗章、content_hash、固定條款）、ADR Ledger 服務端（組裝、路由、HTML／PDF；不開源）。

## 1. 文件結構與簽章

```json
{
  "payload": {
    "spec": "adr-ledger/0.1", "type": "certificate", "template": "tw/0.1",
    "certificate_id": "ct_<16 base32>",
    "content_hash": "<hex>",
    "content":  { … §2，與申請人無關 … },
    "issuance": { "issued_at", "applicant": {party_id, display_name, kind, role}, "custody_event": {seq, event_hash},
                  "signer": {key_id, alg, fingerprint, signature_domain, key_protection}, "relationship_disclosure" },
    "custody":  { … §6 調閱歷程，依申請時點與申請人可見範圍 … }
  },
  "signature": { "key_id": "adrl-<region>-…", "alg": "Ed25519", "value": "<base64url>" }
}
```

| 項目 | 定義 |
|---|---|
| 簽章金鑰 | ADR Ledger 日誌金鑰（與收據、STH 同一把；HSM／KMS 以同一 `Signer` 介面替換；試辦期為 Cloud KMS 軟體保護 Ed25519，見下方「金鑰保護等級」） |
| 簽章輸入 | UTF-8(`"adr-ledger/0.1/certificate\n"`) ‖ JCS(NFC(payload))（新網域；與 `receipt`／`sth`／`custody_event` 分域，互不可挪用） |
| `content_hash` | SHA-256(JCS(NFC(content)))，小寫 hex |
| 數值 | 依 01 §2 只用安全整數；比率、分鐘數等以十進位字串表示 |
| 驗證 | core `verifyCertificate(publicKey, cert)` → `problems ⊆ {shape, content_hash, signature}` |

**金鑰保護等級（`issuance.signer.key_protection`；v0.1.5 增補， 2026-12-09，只新增）**：

| 欄位 | 值 |
|---|---|
| `level` | `SOFTWARE`（雲端金鑰管理服務之軟體保護）／`HSM`（硬體安全模組）／`FILE`（主機上之金鑰檔：開發、示範或經作者書面同意之暫用） |
| `module` | 保護等級之驗證標準，例：`FIPS 140-2 Level 1`（`SOFTWARE`）、`FIPS 140-2 Level 3`（`HSM`）；`FILE` 為 `null` |
| `provider` | 例：`Google Cloud KMS`；`FILE` 為 `file` |
| `key_version` | 金鑰版本完整資源名（`projects/…/locations/…/keyRings/…/cryptoKeys/…/cryptoKeyVersions/N`）；`FILE` 為 `file` |

- 本欄為 ADR Ledger 之自述，在簽章範圍內（`issuance`），但驗證器**不以密碼學檢查**、**不影響驗證結論**，只照列（存證作業基準第 6.1 節：證明效力來自數位簽章與外部時戳、公開錨定之相互印證，不來自金鑰之保護等級；保護等級係供評估金鑰遭冒用之風險）。
- 同一欄位亦見於 `GET /v1/keys` 每把金鑰、公開鏡像 `keys.json`（區域總樹金鑰）、官網 `/keys/` 與 `/keys/keys.json`（驗證器內建清單之 `key_protection`）。
- 試辦期（作者 12-09 定案）：`{level: "SOFTWARE", module: "FIPS 140-2 Level 1", provider: "Google Cloud KMS", key_version: <資源名>}`。
- v0.1.5 以前出具之證明書無此欄；人可讀版顯示「未載明」，不推定。
- `content.legal_basis.statements` 同版調整：「正式出證時**另以**許可憑證簽署」（原「改以」；存證作業基準第 4.2 節：PDF 另加一層許可憑證簽章、JSON 仍以日誌金鑰簽署），並新增一句證明效力來源（同上）。`content` 之其他定義不變。

**一視同仁**：`content` 只由「所列紀錄＋證據狀態（日誌、時戳、錨定、缺口事件、停機紀錄）＋申請期間」決定，不含申請人或申請時間。兩方於相同證據狀態下申請同一組紀錄，`content` 逐位元相同（`content_hash` 相同）；申請人、簽發時間只在 `issuance`，調閱歷程只在 `custody`。證據狀態改變（例：OTS 自 pending 升為 confirmed、期間內新增停機紀錄）時內容隨之改變，屬不同版本，各自可驗。

## 2. content

| 欄位 | 內容 |
|---|---|
| `subject` | `tenant_id`、`log_id`、`records[]`（`seq`、`record_hash`、`phase`、`action_class`、`agent_id`、`agent_label`、`writer_kind`、`received_at`、`vendor_id`、`deployer_id`、`late_submission`、`chain`；v0.1.3 增補選填 `settings`：該筆明文之 `config_hash`／`tool_manifest_hash`／`capture_policy_hash`，供不需原文即跨證明書比對設定版本；v0.1.8 增補 intent 之 `human_oversight`：明文 `human_in_loop`／`approval_kind`／`error_correction_offered`，HTML 於申報逐筆確認者標「經使用者逐筆確認（介面確認，不等於授權）」或「設確認步驟、未經使用者確認」） |
| `as_of` | 證據狀態基準時點（ADR Ledger 時間）＝所用材料（STH、時戳 genTime、區域 STH、OTS 紀錄）與覆蓋期間迄日之最晚者；附件證明包之 `created_at` 亦為此值 |
| `entitled_parties` | 得申請者：租戶締約人（owner）＋紀錄上之 `vendor_id`／`deployer_id`（`relation`） |
| `equal_issuance_note` | 固定文字 `EQUAL_ISSUANCE_NOTE_ZH`，列出紀錄所載各方「亦得向 ADR Ledger 申請，於相同證據狀態下取得內容相同之證明書」 |
| `claims[]` | §3 主張六元組 |
| `verdict_summary` | 三態各幾項 |
| `coverage` | §4 覆蓋聲明三欄 |
| `second_write_path` | 所列紀錄有 `writer_kind = mcp_interceptor` 者：`{statement, seqs}`；`statement` 為 MCP 攔截器固定文字（＝`ext.adr_recorder.statement_zh`） |
| `escrow[]` | 所列紀錄有加密託管者：`{seq, record_hash, recipients[{recipient_key_id, holder}], note}`；`note`＝「原文可由部署者以其私鑰自 ADR Ledger 託管取回（ADR Ledger 僅存密文、不持有解密金鑰）。」 |
| `not_proven[]` | 固定條款 `NOT_PROVEN_CLAUSES_ZH`（六條），至少含：不證明紀錄內容當初為真、不證明未送交之動作不存在、不認定責任歸屬 |
| `legal_basis` | 台灣版法律定位（私文書、電子簽章法 §6、民訴 §358 I、「不晚於」措辭、只交鹽不交 m） |
| `us_902_template` | `status: "reserved"`＋美國 FRE 902(11)/(13)/(14) 三合一欄位（值皆 `null`），demo 後實作 |
| `verification` | 驗證器名稱版本、證明包檔名、指令、ADR Ledger 金鑰指紋、信任輸入說明（`--trust-key`、`--tsa-root`、`--block-headers`／regtest、`--record`） |
| `bundles[]` | `{seq, file: "seq-<n>.bundle.json", bundle}`：04 證明包，§5 |

## 3. 主張六元組與裁決三態

每項主張：

| 欄位 | 意義 |
|---|---|
| `claim` | 主張（「不晚於」措辭） |
| `basis_records[]` | 依據紀錄 `{log_id, seq, record_hash}` |
| `method` | 驗證方法：`{tool: "adr-verify", command, checks[{check, expect, expect_with_holder_input?}], expected_output}`；`check` 為驗證器檢查代號或前綴（`4.tsa` 涵蓋 `4.tsa[0]`…） |
| `result` | 結果：`{verdict, label, detail, missing?[{item, holder}]}` |
| `limitations[]` | 限制（含第二寫入路徑、`late_submission`、regtest 示範等標示） |
| `as_of` | 出具時點＝本主張所依證據狀態之基準時點（實際簽發時間見 `issuance.issued_at`） |

裁決三態：`supported`（紀錄支持）、`contradicted`（紀錄矛盾）、`undeterminable`（不可判定）。**紀錄缺失一律為不可判定**，並以 `missing` 指名缺少之紀錄與持有人；不得寫成「無紀錄即未發生」。

每筆紀錄 `S<seq>-…`：

| 代號 | 主張 | 驗證器檢查（無原文時 → 提出原文包後） | 裁決 |
|---|---|---|---|
| `received` | ADR Ledger 於 `received_at` 收到 H、驗代理人簽章後簽發收據；收據所載鏈狀態 | `0.bundle` `1.agent_sig` `2.leaf` `3.receipt` ✓ | 支持 |
| `included` | H 位於大小 n、樹根 R 之樹（ADR Ledger 簽 STH），其後之樹以一致性證明延續 | `2.path` `2.consistency` `3.sth` ✓ | 支持 |
| `tsa` | R 不晚於 genTime（RFC 3161） | 有符記：`4.tsa` ✓；無（L2 缺口或尚未蓋）：`4.tsa` 未驗 | 支持／不可判定（缺符記，持有人：無） |
| `anchor` | R 併入區域總樹根 R′，R′ 錨定於比特幣區塊 #B（以第 6 確認區塊時間為「不晚於」） | confirmed：`5.region` `5.ots` ✓；pending：`5.region` ✓、`5.ots` 未驗；無：`5.ots` 未驗 | 支持／不可判定 |
| `confirmation`（v0.1.8；僅 intent 明文申報逐筆確認者：`approval_kind = ui_confirmation` 或 `error_correction_offered = confirm_step`） | 明文申報已（或未）經使用者逐筆確認；持有人提出原文時，原文確認紀錄與申報相符，且確認畫面所列金額、幣別、對象與執行參數一致（01 §7） | `confirm.declared` `confirm.binding`：未驗 → ✓（原文矛盾時 ✗） | 不可判定（確認細節為雜湊欄位；缺原文包，持有人：送件方）。限制固定列 `CONFIRMATION_LIMITATIONS_ZH`：介面確認不等於授權；不證明使用者確實看過畫面、確認者身分屬實；不證明畫面實際樣貌 |
| `original` | 持有人提出之原文＋鹽重算等於 H 時，該原文即 ADR Ledger 收到者 | `1.hash` `1.fields`：未驗 → ✓ | 不可判定（ADR Ledger 不持原文；缺原文包，持有人：送件方；有託管者另註部署者可自託管取回）。v0.1.8：intent／result 之限制另列 `UPSTREAM_ID_NOTE_ZH`（原文如載上游請求編號，驗證器列出供向上游調閱；ADR Ledger 不向上游查證，只固定此編號不晚於收件時間已被記錄） |

紀錄間 `L<seq>-…`（所列紀錄含相關各筆時）：

| 代號 | 主張 | 驗證器檢查 | 裁決 |
|---|---|---|---|
| `intent` | result 之 `intent_hash` 指向所列 intent、同代理人、同 `action_class`、先後與時間差 | `chain.intent[result#b]` ✓（不符 ✗） | 支持／矛盾 |
| `trace` | intent 與 result 同一 `trace_id` | `chain.trace[result#b]`：未驗 → ✓ | 不可判定（trace_id 為雜湊欄位） |
| `config` | intent 當下有效之設定為所列 config：明文 `tool_manifest_hash`、`capture_policy_hash`、`config_hash` 一致 | 明文已不符：`chain.config[intent#a]` ✗；否則：未驗 → ✓ | 矛盾／不可判定 |

**可重現性**（服務端測試涵蓋）：把證明書所附證明包交給 `tools/verifier`（`--strict`、使用者自信任之 TSA 根、regtest 示範時加 `--bitcoin-network regtest`、區塊頭採證明包快照），每項主張每個 `check` 之結果必須等於 `expect`；附上持有人原文包時等於 `expect_with_holder_input ?? expect`。

## 4. 覆蓋聲明三欄

| 欄 | 內容 |
|---|---|
| 涵蓋期間 `period` | `{from, to, basis}`；預設為所列紀錄 ADR Ledger 收件時間前後各 1 小時（迄日不晚於該日誌最新 STH 時間）；申請時可指定 `period`（≤31 天） |
| 連續性與缺口 `continuity` | `population`：所列紀錄之代理人，且 `vendor_id`／`deployer_id` 與所列紀錄相同之紀錄（兩方皆可見之母體；他方紀錄不計入、不揭露）；`agents[]`：05-console §3 之心跳連續率與缺口、`prev_hash` 斷點／分叉／外來、無 intent 之 result、`late_submission`、`payload_incomplete`；`observation`：`payload_complete=false` 筆數與比率；`a_outages`：期間內及時登錄之 ADR Ledger 停機（自連續率扣除；v0.1.2 起各項附 `recorded_at`）；`a_outages_claimed_late`（v0.1.2）：`{label:"ADR Ledger 主張之停機（事後登錄）", note, items[]}`，事後補登者，**不扣除**，`exclusions` 另列同名一項、PDF／HTML 標「事後補登」；`l2_gaps`／`l3_gaps`：05-anchoring §5 缺口事件（期間內者，及期間開始時仍未恢復者） |
| 排除項目 `exclusions` | ADR Ledger 停機（自心跳分母扣除）、補送紀錄、內容不完整紀錄、母體以外紀錄 |

另附 `statement`：「本覆蓋聲明之結論只及於上列期間、母體實際觀測之部分；未送交 ADR Ledger 之動作不在其內。缺口與停機期間之紀錄，其外部時間證明可能缺漏或較晚。」

## 5. 附件證明包（04 格式，確定性組裝）

對每筆 `seq`：

1. `sth` ＝ 涵蓋該筆之**最小**已簽 STH（`inclusion` 對其）。
2. 依序以 `consistency` 串到：大小 ≥ 基準之最小「有 RFC 3161 符記」STH、大小 ≥ 基準之最小「已併入區域總樹且有 OTS 紀錄」STH（04 §3 第 5 項）。
3. `timestamps[]` ＝ 上列各 STH 之全部符記；`anchors[]` ＝ 一筆（最早已確認者，否則最早者），`region_head` 依 05-anchoring §2.1（含 `region_sth`）、確認者附 6 個區塊頭快照。
4. `keys.a_log_keys` ＝ ADR Ledger 日誌金鑰快照；`keys.agent_key` ＝ 該筆簽章之代理人金鑰。

組裝函式與 `tools/verifier/src/assemble.ts` `assembleBundle` 逐位元相同（服務端另存一份，測試比對）。

## 6. 調閱歷程（`payload.custody`）

- 申請時，同一交易內先寫保管紀錄 `certificate_issued`（`body: {certificate_id, records[{seq, record_hash}], content_hash, applicant}`；`parties` ＝ 得申請者中已登錄為 co_client 者＋申請人），再寫證明書列；任何一步失敗全部回滾。
- `custody.events[]`：保管紀錄中與所列紀錄相關之事件（調閱 `record_accessed`、爭議保全、託管下載 `escrow_downloaded`、證明書申請），截至本次申請事件；只列申請人可見者。
- `custody.head_after_issuance`：本次申請後之鏈頭 `{size, head_hash}`。
- `custody.anchored_head`：最近一次已外部錨定之保管鏈頭（05-anchoring §2.2 `custody_head` 葉）之區域總樹包含證明、區域根時戳與 OTS；尚未併入者為 `null`（下次總樹發布時併入）。

## 7. API（openapi.yaml）

| 路徑 | 說明 |
|---|---|
| `POST /v1/console/tenants/{tenant_id}/certificates` | `Idempotency-Key` 必填；本文 `{seqs[1..20], period?}`。申請人須能看見每一筆（owner：全部；V+D co_client：標記自己者），否則 404（不揭露哪一筆）。同 key 同請求 → 200 原件；同 key 不同請求 → 409。紀錄尚未被任何 STH 涵蓋 → 409 `conflict`（MMD 內重試） |
| `GET …/certificates` | 列出呼叫者可見紀錄上之證明書（兩方互見對方之申請，與保管紀錄一致） |
| `GET …/certificates/{id}` | JSON（`?download` 加 `Content-Disposition`） |
| `GET …/certificates/{id}/bundles/{seq}` | 單一證明包檔（交驗證器） |
| `GET …/certificates/{id}/html` | 人可讀版（台灣版、繁體中文） |
| `GET …/certificates/{id}/pdf` | 伺服器端以無頭 Chromium 列印 HTML；無 Chromium 時 501 |

V-only 部署者（無後台角色）不得申請；其受通知、取得證明書之途徑同爭議保全通知（由提出人另以書面送達，ADR Ledger 不代寄）。共同委託人只能由 ADR Ledger 營運者登錄（05-console §1）。

## 8. 人可讀版（PDF）

台灣版 A4：封面資訊（編號、申請人、關係揭露、證明對象、證據狀態基準時點、內容雜湊、簽章金鑰、金鑰保護等級〔v0.1.5〕、裁決摘要）、一視同仁註記、所列紀錄、第一部分主張六元組、覆蓋聲明三欄、第二部分不證明條款、第三部分驗證方法與證明包清單、調閱歷程、法律定位、簽章值。頁面註明「以 JSON 證明書之 ADR Ledger 簽章為準」。示範環境（regtest）於頁首標示「不具證據力」。美化排 demo 後。

## 9. 版本關聯（`supersedes`；v0.1.4 增補，2026-12-09，只新增）

證據狀態改變後（例：比特幣錨定自 pending 轉為 confirmed、期間內新增停機紀錄）同一批紀錄可**重新出具**。新版以 `supersedes` 指名它取代的前版；前版**不作廢**、ADR Ledger 簽章仍可驗證，但標示「已被取代」，以新版為準。

| 項目 | 定義 |
|---|---|
| 申請 | `POST …/certificates` 本文增選填 `supersedes: "ct_…"`。前版須：同一租戶、申請人看得見（規則同 `GET`，否則 404，不揭露存在與否）、所列紀錄（`seqs` 集合）與本次相同（否則 400 `bad_request`）、尚未被取代（否則 409 `conflict`，`details.superseded_by` 指名已存在之新版；版本只能單線延伸，須從最新版再重新出具）。`supersedes` 計入冪等之請求雜湊。任何一方（得申請者）皆可重新出具，不限前版申請人 |
| 簽章範圍內 | 新版 `payload.issuance.supersedes = {certificate_id, content_hash, issued_at}`（前版之編號、內容雜湊、出具時間）。放在 `issuance` 而非 `content`：`content` 仍只由所列紀錄與證據狀態決定（§1 一視同仁） |
| 保管鏈 | `certificate_issued` 事件 `body` 增 `supersedes`（前版編號） |
| 儲存 | `accounts.certificates.supersedes`（migration 014），`UNIQUE`：同一前版只能有一個新版；兩個並行重新出具只有一個成功，另一個 409 且不留保管事件。表仍禁止 UPDATE／DELETE |
| 舊版標示 | 簽章 JSON 出具後永不改變；ADR Ledger 以下列方式標示：`GET …/certificates` 每筆增 `supersedes`、`superseded_by`；`GET …/certificates/{id}` 回應標頭 `X-ADRL-Superseded-By: ct_…`；HTML／PDF 頁首橫幅「本證明書已被 ct_… 取代（新版於 … 出具）；以新版為準，舊版簽章仍可驗證」；新版頁首「本證明書取代 ct_…」 |
| 驗證器 | 多份證明書同時提供時列出「證明書版本（舊 → 新）」（報告欄位 `certificate_versions[]`：`certificate_id`、`file`、`issued_at`、`content_hash`、`supersedes`、`superseded_by`、`status ∈ {current, superseded}`、`predecessor_provided`）。宣稱取代前版之證明書另有檢查 `cert.supersedes`：前版有提供 → 比對編號、內容雜湊、出具時間、同一租戶同一日誌同一批紀錄、前版較早，不符為 ✗（兩份證明書宣稱取代同一前版亦為 ✗）；兩份 ADR Ledger 簽章須都通過才為 ✓；前版未提供 → 未驗、**不影響結論**。驗證器只看得到提供之檔案：`current` 只表示其中沒有更新的版本，是否另有新版須向 ADR Ledger 查詢 |

**雲端代理人平台之版本跳動（本版只新增一條限制文字，不新增主張或檢查）**：每項 `L<seq>-config` 主張之 `limitations` 增列固定文字 `PLATFORM_VERSION_NOTE_ZH`——代理人建於雲端代理人平台時，動作當下平台回報之代理人版本記在原文（雜湊欄位 `platform_agent_version`），ADR Ledger 看不到；持有人提出原文後，驗證器三段比對之 `compare.platform` 標示「執行時版本跳動但無對應設定紀錄」（該版本設定未經 SDK 記錄，例如於平台主控台手動修改）。三段比對不影響驗證結論。

## v0.1.9 增補：原文託管狀態（E1）

`subject.records[]` 每筆選填 `original_custody`（只在該筆曾託管或租戶當時為 `hash_only` 時出現；v0.1.8 以前之證明書與未託管紀錄不變）：

| `state` | 固定文字（`label`） | 其他欄 |
|---|---|---|
| `escrowed` | 原文已密封託管（密文與指紋同時送達、同一交易寫入） | `escrow_sha256`、`escrowed_at` |
| `released` | 原文已依授權釋出（釋出事件已公開記錄） | 同上＋`releases[{release_id, trigger, executed_at}]` |
| `wraps_destroyed` | 原文已依刪除登記銷毀金鑰包裝（內容不可回復；指紋與收據保留） | 同上＋`destruction{destroyed_at, backup_expires_at, complete}` |
| `hash_only` | 原文未託管（企業方案書面約定只存指紋） | — |

HTML／PDF 於「所列紀錄」該筆標示同一固定文字；`wraps_destroyed` 另列銷毀日與備份屆期日，屆期前註明「前不宣告完成」。證明書簽章網域與驗證規則不變。

**v0.1.13 增補（06-escrow §7.14）**：`released` 之 `releases[]` 每項另帶 `approver_count`（該次實際核准人數）與 `approvals_required`（寫入公開釋出鏈當時之最低核准數；v0.1.13 以前之釋出固定為兩人規則，呈現為 2）。HTML／PDF 於該筆另列「（釋出時間 釋出，N 人核准）」；N＝1 者加註「過渡期單人核准」。證明書簽章網域與驗證規則不變。

**v0.1.15 增補（06-escrow §7.15、§7.16）**：`releases[].trigger`（開啟依據）取值為 `owner_consent`（AI 廠商同意）、`insurer_claim`（保險理賠）、`court_letter`（法院命令）、`arbitral_letter`（仲裁判斷）；`court`／`arbitration`／`mutual_consent` 只出現在 v0.1.13 以前之釋出（標「舊格式」）。HTML／PDF 於該筆之釋出說明改為「（釋出時間 依〈開啟依據〉釋出，N 人核准）」，固定中文見 `RELEASE_TRIGGER_LABELS_ZH`（`certificate/render.ts`）；對應法律聲明 ¶4.6。證明書簽章網域與驗證規則不變。

**v0.1.19 增補（06-escrow §7.17，免費開發者層）**：租戶於收件時為開發者層（`tenant_modes.basis = free_developer_tier`）之紀錄，`original_custody` 另帶 `basis: "free_developer_tier"` 與 `held: "none"`（ADR Ledger 未持有原文或其加密副本），`label` 改為「原文未託管（免費開發者層只存指紋；ADR Ledger 未持有原文或其加密副本，原文須由持有人提出）」；證明書含此類紀錄時，`not_proven` 末尾另加固定文字 `DEVELOPER_TIER_LIMITATION_ZH`（`certificate/service.ts`）。企業契約之 `hash_only` 與其他狀態輸出不變。證明書簽章網域與驗證規則不變。
