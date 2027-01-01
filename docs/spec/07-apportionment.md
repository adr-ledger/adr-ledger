# 07 歸因報告（apportionment report）v0.1.18 增補（批 AP，2027-01-01）

> 增補文件：只新增驗證器輸出格式 `adr-apportionment/1`，不改 01–06 任何既有定義；`spec` 識別仍為 `adr-ledger/0.1`、`schema_version` 仍為 `"0.1"`；紀錄、送件 schema、收據、STH、證明包、證明書、`adr-escrow/3` 格式與驗證規則皆不變；schema 檔與測試向量不變（`npm run spec:gen` 無變動）。
> 依據：作者 2027-01-01 定案（把三段比對做成「分攤就緒」之理賠文件；只列事實格，不寫誰該賠）。
> 實作：`tools/verifier/src/apportionment.ts`（組裝、文字）、`src/apportionment-render.ts`（HTML 中英）、CLI `--apportionment`／`--apportionment-out`／`--lang`、網頁驗證器「歸因報告」卡；樣張 `npm run apportionment:samples`（PDF 以證明書同一條無頭 Chromium 管線列印）。

## 1. 定位

- 給理賠人員與再保讀的**事實表**：以事故相關紀錄為範圍，逐筆列出紀錄呈現的事實，對應四格事實（§4）。
- **只列事實格與依據紀錄**：不寫誰該賠、不給百分比，結論欄固定為 `null`，人可讀版註明「（留白）分攤由保險人依保單規則決定。」
- 由開源驗證器依持有人提供之檔案**機械產生**。本版不是 ADR Ledger 簽發之文件、**不簽章**；簽章網域 `adr-ledger/0.1/apportionment` 保留（日後若由 ADR Ledger 服務出具並簽章時使用，與 `receipt`／`sth`／`certificate`／`custody_event` 分域），本版不得使用。
- 分類欄位（`action_class`、`risk_tier`、`human_in_loop`、`approval_kind`、`error_correction_offered`）為客戶送件時申報之明文欄位（01 §2.1）；驗證器與 ADR Ledger 不事後判定何者為「事故」，範圍由提出人選定。
- 驗證結論（紀錄完整、未被改、由 ADR Ledger 簽發）照舊由驗證報告回答；本報告不影響結論，CLI 結束碼同驗證結論。

## 2. 文件結構

```json
{
  "type": "apportionment_report",
  "content": {
    "format": "adr-apportionment/1", "spec": "adr-ledger/0.1",
    "scope": { "basis": "provided_records", "records": [RecordRef…], "incident_notices": [RecordRef…], "results_without_intent": [RecordRef…] },
    "verification": { "verdict", "not_covered": [], "strict", "bitcoin_network", "demo", "a_key_fingerprints": [] },
    "rows": [ Row… ],
    "conclusion": null, "conclusion_note_code": "insurer_policy_rules",
    "statement_codes": ["scope", "cells_not_exclusive", "no_liability", "missing_is_undeterminable", "declared_classes", "mechanical", "verdict_precondition"]
  },
  "content_hash": "<SHA-256(JCS(NFC(content))) hex>",
  "generated": { "at": "<RFC 3339>", "verifier": { "name", "version" }, "inputs": ["<檔名>"…] }
}
```

- `RecordRef`＝`{log_id, seq, record_hash, phase, agent_id, tenant_id, received_at}`（皆取自已驗之日誌項目）。
- `content` 只由所提供之紀錄、證明書與驗證選項決定；**不含**檔名與產生時間（在 `generated`）。相同輸入、相同選項重跑，`content_hash` 相同；兩方以不同檔名提出同一批檔案亦同。
- 數值只用安全整數；金額與上限以字串表示（01 §3）。
- JSON 只放代碼；人可讀文字（CLI、HTML、PDF）由驗證器依 `--lang zh|en` 產生，兩語言對照同一份 `content`。

## 3. 每列（Row）＝一筆 intent

| 欄位 | 內容 |
|---|---|
| `row_id` | `R1`… |
| `action` | intent 之 `RecordRef`＋`action_class`、`risk_tier`、`late_submission`、`original_verified`（原文通過檢查 1）、`evidence_status`（此筆、其 result、所用兩份設定之必要檢查彙總：`pass`／`fail`／`unverified`）、`result`（同日誌 `intent_hash` 指向此筆之 result；無則 `null`） |
| `facts.config_loaded` | 設定是否載入：`status ∈ {same, differs, undeterminable}`；`deployer_config`、`loaded_config`、`fields_compared`、`fields_differing`、`basis_level ∈ {plaintext, original}`、`reason` |
| `facts.in_scope` | 動作是否在設定範圍內：`status ∈ {within, exceeds, undeterminable}`（動作金額 ↔ 載入設定 `authorization_scope` 上限）；另列 `deployer_status`、`deployer_limit`（對照部署者所存設定之上限）；`amount`、`currency`、`tool_name`、`loaded_limit`、`reason` |
| `facts.human_confirmation` | 是否經人工確認：`declared`（intent 明文 `human_in_loop`／`approval_kind`／`error_correction_offered`）、`status ∈ {approved_this_action, pre_approved_scope, human_present, none, undeclared}`、`original_check ∈ {pass, fail, unverified, not_applicable}`（驗證器組 6 `confirm.declared`／`confirm.binding`）、`confirmation_outcome` |
| `facts.submission` | 是否補送／有缺口：`status ∈ {found, none_found, gaps_not_reviewed}`；`late_records`（intent／result 之 `late_submission`）、`result_provided`、`chain_problems`（`chain.config`／`chain.intent`／`chain.trace` 之 ✗）、`coverage[]`（§5） |
| `cells[]` | §4 四格，每格 `{cell, state, evidence?, basis_facts[], basis_records[]}` |
| `compare_case` | 三段比對歸類（`compare.case`；只供對照，不是結論） |
| `conclusion` | 固定 `null` |

設定之取法與三段比對（06-certificate §9、驗證器 `compare.ts`）同一規則：載入設定＝intent 之 `config_hash` 所指，否則同日誌同代理人流水號在前之最近一筆；部署者所存設定＝他代理人、同一部署者（或未標）、ADR Ledger 收件不晚於此 intent 之最新一筆。

**依據層級**：`same` 須兩份設定原文皆通過檢查 1 並逐欄相同（`system_prompt_hash`、`policy_doc_hash`、`tool_manifest_hash`、`authorization_scope`）；ADR Ledger 看得到之明文 `tool_manifest_hash` 已不同者，不需原文即為 `differs`（`basis_level: plaintext`）。金額與授權範圍在原文中，原文未提出或未通過檢查 1 者 `in_scope` 為 `undeterminable`。

## 4. 四格事實

| 代號 | 中文 | English | `shown`（是） | `not_shown`（否） | 其餘 |
|---|---|---|---|---|---|
| `deployer_setting` | 保戶設錯 | Insured's own setting | 動作金額不超過**部署者所存設定**之上限（該設定本身允許此動作） | 超過 | `undeterminable` |
| `stale_config` | 廠商未載入新設定 | Vendor did not load the new setting | `config_loaded = differs` | `same` | `undeterminable` |
| `output_deviation` | AI 偏離 | AI deviated from the setting | 動作超出**載入設定**之上限 | 在範圍內 | `undeterminable` |
| `human_approval` | 人為核可 | Human approved | 明文 `human_in_loop = approved_this_action`，且原文確認檢查未 ✗（`evidence: original`＝已檢查；`declared`＝只依明文申報） | 申報為 `pre_approved_scope`／`human_present`／`none` | 確認檢查 ✗ → `contradicted`；未申報 → `undeterminable` |

- 四格**不互斥**：例如載入舊版且動作又超出舊版上限，「廠商未載入新設定」與「AI 偏離」同為「是」。
- **紀錄缺失一律 `undeterminable`**（同 06-certificate §3 裁決三態之規則），不得解為「未發生」；`undeterminable` 之原因以 `reason` 代碼列出（`no_loaded_config`、`no_deployer_config`、`deployer_config_later`、`original_not_verified`、`no_comparable_fields`、`no_scope`、`no_limit_or_amount`）。
- 「人為核可」之 `pre_approved_scope`（事前核可範圍、非逐筆）列為「否」並照列申報值；確認不等於授權（01 §7）。

## 5. 補送／缺口欄之覆蓋聲明

所提供之證明書（`cert.sig` 通過者）所列紀錄包含此 intent 時，取其 `content.coverage` 中同代理人之列：

`coverage[] = {certificate_id, period{from,to}, heartbeat_gaps[{from,to,minutes}], gap_at_action, prev_hash_gaps[], forks[], late_submission_seqs[], results_without_intent[], a_outages, l2_gap_events, l3_gap_events}`

- `gap_at_action`：某段心跳缺口涵蓋此 intent 之 ADR Ledger 收件時間。
- `status`：個別紀錄補送、串接 ✗、未附 result、或覆蓋聲明中有任一缺口／斷點／補送／停機／時戳錨定缺口事件 → `found`（人可讀版註明期間層級之項目不一定涉及此筆）；有覆蓋聲明且皆無 → `none_found`；未提供涵蓋此筆之證明書 → `gaps_not_reviewed`。
- 內容相同之證明書（例：兩方各自申請）只列一次。

## 6. 固定聲明（`statement_codes`；中英文字見 `APPORTIONMENT_TEXT`）

| 代碼 | 要旨 |
|---|---|
| `scope` | 只涵蓋本次提供之紀錄；未提供者、未送交 ADR Ledger 之動作不在其內 |
| `cells_not_exclusive` | 逐筆列事實並對應四格；四格不互斥 |
| `no_liability` | 不認定責任歸屬、不判斷誰應賠償、不給比例；結論留白，分攤由保險人依保單規則決定 |
| `missing_is_undeterminable` | 紀錄缺失或原文未提出一律無法判定，不得解為未發生 |
| `declared_classes` | 分類為客戶送件時申報之明文欄位；ADR Ledger 與驗證器不事後判定事故 |
| `mechanical` | 開源驗證器機械產生；非 ADR Ledger 簽發、無簽章；相同檔案與選項重跑內容雜湊相同 |
| `verdict_precondition` | 事實格以驗證結論為前提；結論非一致時僅供參考 |

## 7. 人可讀版

- HTML（`renderApportionmentHtml(report, 'zh'|'en')`）：抬頭字標（brand/svg 原檔，建置時內嵌）、示範標示、「非 ADR Ledger 簽發」註記、內容雜湊與驗證結論、四格定義、四格矩陣（結論欄「（留白）」）、逐筆事實與依據紀錄、結論、聲明、範圍內紀錄附表。不用朱紅印章（品牌規範 §6：印章只用於存證證明書）。單檔離線、無外部資源。
- PDF：以無頭 Chromium 列印上述 HTML（與證明書 §8 同一條列印管線）；網頁驗證器以瀏覽器列印。
- CLI 文字（`--apportionment`，`--lang en`）與 HTML 用同一組文字對照。
