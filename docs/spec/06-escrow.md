# 06 原文加密託管（escrow）v0.1 增補（2026-12-08）

> 增補文件：只新增格式與路徑，不改 01–05 任何既有定義（openapi.yaml 開頭已預告「後續批次新增 escrow 路徑」）。依。

> **v0.1.12 起停用（§7.13.1）**：本文件 §1–§6 之原文加密託管格式 `adr-escrow/1`、`/2`（背景上傳、收件人為企業／部署者或客戶金鑰、直送檔案）不再收件——`POST /v1/escrow` 與收件人金鑰登記一律 410 `escrow_format_retired`，SDK 之 `escrow` 選項拒絕啟動。§1–§6 之格式定義保留，供讀取與驗證 v0.1.12 以前存入之資料。原文託管只剩 §7 `adr-escrow/3`。

## 1. 託管什麼、誰持金鑰

- 託管物＝該筆**完整紀錄原文＋主秘密 m**（01 §1）。以**收件人公鑰**（V+D 為部署者；D-only 為客戶）在客戶端加密。
- ADR Ledger 只存密文、永不持有解密金鑰；ADR Ledger 端可檢查格式、租戶、代理人、收件人金鑰是否已登記，無法檢查內容。
- 出證時：收件人解密 → 得完整紀錄＋m → 自行算 `salt = deriveSalt(m)` → 交驗證器的仍是 04 §1 原文包（只含 salt，不含 m）。m 留在收件人手上（日後部分揭露用）。

## 2. 加密方案 `adr-escrow/1`

HPKE（RFC 9180）base mode、single-shot：

| 項目 | 值 |
|---|---|
| KEM | DHKEM(X25519, HKDF-SHA256)，`0x0020` |
| KDF | HKDF-SHA256，`0x0001` |
| AEAD | AES-128-GCM，`0x0001` |
| info | UTF-8 `"adr-ledger/escrow/1"` |
| AAD | UTF-8 `"adr-ledger/0.1/escrow\n"` ‖ JCS(header) |
| 明文 | JCS(`{"record": 完整紀錄, "record_hash": "<hex>", "record_secret": "<base64url m>"}`) |

**選擇理由**：X25519／HKDF 用 core 既有相依 `@noble`（已稽核、純 JS、瀏覽器可跑）；AES-GCM 由 WebCrypto（所有瀏覽器與 Node ≥19 內建）與 Python `cryptography` 提供——驗證器網頁不需新增任何相依即可解密，Python 端同格式互通。ChaCha20-Poly1305／XChaCha 不在 WebCrypto 內，需新增 JS 相依（離線環境亦無法安裝）。此套件即 RFC 9180 附錄 ADR Ledger.1，兩語言實作皆以 RFC 公布之向量（DeriveKeyPair、key、base_nonce、enc、ciphertext）逐位測試。128-bit AES 與 X25519 安全強度相當。

### 2.1 長度填充 `adr-escrow/2`（v0.1.4 增補，2026-12-09；只新增）

`adr-escrow/1` 的密文長度＝明文長度＋16，等於把每筆完整紀錄的位元組數告訴 ADR Ledger（例：金額欄多一位、參數多一段，長度就不同），足以按長度推測內容類型。`adr-escrow/2` 只改一處：加密前把明文填充到固定區塊大小的整數倍。

| 項目 | 值 |
|---|---|
| 區塊大小 | **4096 bytes**（`ESCROW_PAD_BLOCK`；固定值，所有租戶相同） |
| 填充 | 明文 ‖ `0x80` ‖ `0x00`…，補到「≥ 明文長度＋1 的最小 4096 倍數」（ISO/IEC 7816-4 式；至少補 1 byte） |
| 解填充 | 長度必須是 4096 的倍數；去掉結尾 `0x00` 後最後一 byte 必須是 `0x80`，且填充長度 ≤ 4096（不得多補一整塊）；否則 `bad_format` |
| 其餘 | 套件、info、AAD 公式、明文內容、前像檢查與 `adr-escrow/1` 完全相同；`escrow_format` 在 AAD 內，把 /2 改標 /1（或反之）即解密失敗 |
| ADR Ledger 端檢查 | `/2` 信封之 `ct` 長度 − 16 必須是 4096 的倍數，否則 422 `schema_invalid`（`problems: ["ct_padding"]`）——ADR Ledger 不需任何金鑰即可檢查填充是否完整 |

- 效果：ADR Ledger（以及能讀託管庫的人）只看得到「幾個 4 KiB 區塊」；一般紀錄（< 4 KiB）全部同長。超過一塊者仍透露約略大小級距（每 4 KiB 一級），這是固定區塊的已知代價；要完全隱藏須改為固定上限長度，會讓大紀錄無法託管，不採用。
- 相容：SDK（TS `sealEscrowPadded`、Python `seal_escrow_padded`）自 起一律封 `/2`；core `sealEscrow`／Python `seal_escrow` 仍產 `/1`（既有匯出語意不變）。ADR Ledger 與兩語言 `openEscrow`／`open_escrow`、驗證器網頁同時收兩種格式；已存之 `/1` 密文不重封。
- 實作：core `escrowPad`／`escrowUnpad`、`ESCROW_FORMAT_PADDED`、`ESCROW_PAD_BLOCK`；測試 `packages/core/test/escrow-padding.test.ts`、`sdks/python/tests/test_escrow.py`（兩語言互封互解）。

## 3. 信封（envelope）

```json
{
  "spec": "adr-ledger/0.1", "type": "escrow", "escrow_format": "adr-escrow/1",
  "suite": "hpke-base/x25519-hkdf-sha256/hkdf-sha256/aes-128-gcm",
  "tenant_id": "tn_…", "agent_id": "ag_…", "record_hash": "<hex64>",
  "recipient_key_id": "<hex64>",
  "enc": "<base64url 32 bytes>", "ct": "<base64url 密文＋16 bytes tag>"
}
```

- header＝信封去掉 `enc`、`ct` 的 8 個欄位；整個 header 進 AAD。改任一欄（換 `record_hash`、換租戶、換代理人、換收件人）→ 解密失敗；把密文搬到別筆列上 → 解密失敗。
- 解密後另驗：明文 `record_hash` ＝ header；`SHA-256(JCS(record) ‖ deriveSalt(m))` ＝ `record_hash`。故即使加密方作假，也無法把 X 筆的原像冒充 Y 筆。
- **不綁 `log_id`**：fail-open 的紀錄可能在取得收據前就封裝（尚無 `log_id`）；租戶的日誌由 `tenant_id`（＋年度分片）決定。
- 封裝端在加密前先驗 `record + m` 可重現 `record_hash`，不符拒絕封裝。

## 4. 收件人金鑰

- `recipient_key_id = SHA-256("adr-ledger/escrow-key/X25519\n" ‖ public_key)`，小寫 hex；任何人可由公鑰自算，ADR Ledger 無法偽造對應。
- 登記：營運者 `POST /v1/admin/tenants/{tenant_id}/escrow-keys`（`holder: deployer | customer`）。ADR Ledger 端只增；**最新登記者為 active**；舊金鑰保留，以便舊密文（含輪替前已封裝、尚在離線佇列者）仍可上傳與解密。
- SDK **釘選**收件人公鑰（設定檔，由金鑰持有人以 ADR Ledger 以外管道提供，可另附 key_id 交叉核對），從不以 ADR Ledger 回傳的金鑰決定加密對象；`GET /v1/escrow/keys` 只供比對。
- 輪替：收件人產新金鑰 → 營運者登記 → 廠商 SDK 改釘新公鑰。之後新紀錄以新金鑰封裝，舊紀錄仍以舊私鑰解。

### 4.1 金鑰撤銷（v0.1.4 增補，2026-12-09；只新增）

用於私鑰外洩（`compromised`）、遺失（`lost`）、汰換（`rotated`）或其他（`other`）。輪替只是「之後改用新鑰」，撤銷則是「從此不得再用舊鑰」。

**流程**
1. 金鑰持有人（部署者；D-only 為客戶）以 ADR Ledger 以外管道向營運者提出撤銷，載明 `key_id` 與理由；營運者依登記時同樣方式核對身分（撤銷與登記同為營運者動作，ADR Ledger 不開放租戶自行撤銷，避免廠商端憑 API token 撤掉部署者的鑰）。
2. 營運者 `POST /v1/admin/tenants/{tenant_id}/escrow-keys/{key_id}/revoke`，本文 `{reason, requested_by}`（`requested_by ∈ deployer / customer / operator`）。新撤銷 201、重複撤銷 200（`status: already_revoked`，以第一次為準）、無此鑰 404。撤銷寫入 `escrow.key_revocations`（只增，觸發器禁止 UPDATE／DELETE／TRUNCATE），並記存取事件 `key_revoke`（附 ADR Ledger 簽章之保管事件，同 §5）。
3. 撤銷**不可回復**；同一把鑰再登記回 422 `escrow_key_revoked`。持有人產新金鑰 → 營運者登記 → 廠商 SDK 改釘新公鑰。
4. `GET /v1/escrow/keys` 之每把鑰多 `revoked: null | {revoked_at, reason, requested_by}`；`active` 改為「最新登記且未撤銷者」。

**撤銷後 ADR Ledger 的行為**
- 封在被撤銷金鑰的**新**上傳一律 422 `escrow_key_revoked`，`details: {recipient_key_id, revoked_at, reason}`；拒收亦記存取事件（`upload` / `key_revoked`）。
- 撤銷前已存之密文照存、持有人照樣可下載（ADR Ledger 只增不刪；外洩情形下這些密文本來就可能被解，刪除也無法回收已流出的副本）。撤銷前已存之信封**逐位元相同的重送**仍回 200（SDK 可能遺失第一次回應；冪等優先）。
- 撤銷與上傳以同一把租戶＋金鑰之交易級 advisory lock 串行：撤銷提交後不會再有任何封在該鑰的上傳被收（測試 （服務端實作，未開源） 以並行上傳＋撤銷注入驗證）。

**SDK 對撤銷的處理**（TS／Python 相同；sdks/README.md §10）
- 得知撤銷的兩個管道：上傳時收到 422 `escrow_key_revoked`；或每次啟動後第一輪向 `GET /v1/escrow/keys` 查詢（只用來得知撤銷，**不**用來決定加密對象，§4 釘選原則不變）。得知後寫入本地原文庫 meta `escrow_revoked_key:<key_id>`（兩語言同格式），並發一次高嚴重度事件 `escrow_key_revoked`。
- 釘選的鑰已撤銷：暫停託管——不再封裝、不寫檔、不上傳（封在被撤銷鑰的不交付，避免把新原文交給可能已外洩的鑰）；`flushEscrow()` 回 `stopped_reason: "recipient_key_revoked"`；`escrowPending()` 各項 `recipient_key_revoked: true`。紀錄（雜湊送件）完全不受影響。
- 改釘新鑰後重開：本代理人所有封在已撤銷鑰的信封（不論是否已上傳）以新鑰**重封**並重新交付（上傳與檔案），報表 `resealed` 計數；ADR Ledger 端舊密文保留，新密文以新 `recipient_key_id` 另存（不衝突）。

## 5. ADR Ledger 端 API（openapi.yaml）

| 路徑 | 說明 |
|---|---|
| `POST /v1/escrow` | 上傳信封。驗格式→租戶＝token→代理人屬本租戶→收件人金鑰已登記。同 (`tenant`, `record_hash`, `recipient_key_id`) 逐位元相同→200 回原中繼資料；不同→409 `escrow_conflict`（審查 新增回傳欄位：`details.envelope_sha256`＝ADR Ledger 所持信封 JCS 文字之 SHA-256、`details.uploaded_sha256`＝本次被拒者；SDK 據以比對，不同即發高嚴重度 `escrow_conflict_mismatch`，見 sdks/README.md §10）。DB 不可用→503。`record_hash` 尚未入日誌**照收**（記 `logged_at_upload=false`），由對帳報表呈現 |
| `GET /v1/escrow?after&limit` | 中繼資料清單（不含密文），`total`／`truncated`／`next_after` |
| `GET /v1/escrow/{record_hash}` | 下載信封；無權限與不存在同回 404（不洩漏存在與否），存取紀錄區分 `denied`／`not_found` |
| `GET /v1/escrow/reconciliation?limit` | 「有託管無雜湊」「有雜湊無託管」（自該租戶首把託管金鑰登記時起）；`count` 一律為真實總數，清單超過上限標 `truncated` |
| `GET /v1/escrow/keys` | 本租戶已登記收件人金鑰（`active` 旗標；v0.1.4 起另附 `revoked`，見 §4.1） |
| `POST /v1/admin/tenants/{tenant_id}/escrow-keys/{key_id}/revoke` | v0.1.4：營運者撤銷收件人金鑰，§4.1 |

- 下載權（暫行，租戶後台調閱權矩陣定案前）：上傳租戶本身；或「部署者端租戶」（有 `deployer_id`、無 `vendor_id`）且其 `deployer_id` 等於該託管上傳時租戶之 `deployer_id`（V+D，plan 已裁決 #8）。
- 儲存：PostgreSQL schema `escrow`（`recipient_keys`、`items`、`access_events`），三表皆以與 `ledger.*` 相同之觸發器禁止 UPDATE／DELETE／TRUNCATE。
- 存取紀錄：`escrow.access_events` 記錄每次上傳、下載（含被拒）、列出、對帳、金鑰登記之 who／when／which／outcome；以 `event_hash = SHA-256(prev_hash ‖ "\n" ‖ JCS(event))` 串鏈。**更正（v0.1.2）**：此鏈無金鑰，能繞過觸發器者可刪改一列後重算其後全部雜湊，故**不能**獨立偵測改寫，只供便利自檢（`auditAccessChain`）。防竄改改由保管鏈承擔：每一列於同一交易寫入 ADR Ledger 簽章之保管事件（`escrow_access`，`body.access_event_hash` ＝ 該列 `event_hash`；成功下載為 `escrow_downloaded`，先寫入再回傳），列上 `custody_log_id`／`custody_seq` 指回該事件；保管鏈頭隨 `custody_head` 錨定（05-anchoring §2.2）。查核：`EscrowStore.auditAgainstCustody(log_id)`（每個託管保管事件須有相符之列）＋`CustodyLog.verify(log_id, 已錨定鏈頭)`；後台 `GET …/custody/verify` 一併回報。

## 6. SDK 行為（sdks/README.md §10）

- 掛點：`onEvent('stored')` 觸發封裝；`submitted`／`late_submitted`／`recovered_receipt` 觸發上傳。皆為背景工作，**不阻擋也不改變任何 record* 呼叫的結果**。
- 每筆只封裝一次並存入本地原文庫 `escrow_items` 表（新增表，原文庫格式字串不變）；重試永遠送同一份位元組 → ADR Ledger 冪等。
- 上傳只在該筆雜湊已被 ADR Ledger 收件後進行（降低「有託管無雜湊」雜訊）；`file` 模式（直送部署者）不等 ADR Ledger。
- 未託管清單：`escrowPending()`／`escrow_pending()`，`waiting_for ∈ {seal, record_submission, upload, file}`，附 `attempts`、`last_error`。
- v0.1.4：SDK 一律封 `adr-escrow/2`（§2.1）；收件人金鑰撤銷之處理見 §4.1。

## 7. 原文強制加密託管 `adr-escrow/3`（v0.1.9 增補，E1 過渡期版，2026-12-11；只新增）

> **狀態：台灣區正式服務自 2026-12-13 起啟用（過渡期單一營運者：核准人 1 人、保管方層由 ADR Ledger 自管；每次開啟前先寫入公開開啟紀錄）。** 層金鑰指紋見 `GET /v1/public/escrow-layer-keys` 與官網金鑰頁。

> **v0.1.13**：過渡期單一營運者模式（核准人數可設為 1、保管方層由 ADR Ledger 以獨立 KMS 金鑰自管）見 §7.14；預設仍為兩人核准。

> 依據：研究報告 `2026-12-11-escrow-custody/report.md` §2、§4、§6、§7、§8（第 1 期「密封保管」範圍）＋使用者 12-11 決定（以本節為準）。
> 本節**只新增**：`adr-escrow/1`、`/2`、`POST /v1/escrow`（背景上傳、不阻擋送件）的格式與語意不變，舊密文照舊可開。
> **啟用前提（必讀）**：正式對客戶啟用強制託管前，官網「ADR Ledger 只收指紋、看不到內容」的說法與條款必須先調整為「過渡期 ADR Ledger 技術上可在兩人核准下開啟原文，且每次開啟都公開記錄」。程式以兩道閘門擋：服務正式模式 `ADRL_ESCROW_CUSTODY=required` 而未設 `ADRL_ESCROW_DISCLOSURE_PUBLISHED` 即拒啟；部署前 `infra:preflight` 之 `escrow_disclosure` 檢查不過即不得部署（§7.9）。

### 7.1 做法一覽

| 項目 | 規則 |
|---|---|
| 送件 | 送件信封另帶 `escrow`（`/3` 信封）與 `escrow_sha256`＝SHA-256(JCS(escrow))；**同一請求送達、同一交易寫入，缺一拒收**（02 §3 第 8b 項） |
| 收據與日誌項目 | 有託管者，日誌項目（Merkle 葉）與收據 payload 另帶 `escrow_sha256`（03 §2、§3）；ADR Ledger 對密文的承諾因此同時在 ADR Ledger 簽章之收據與已錨定之樹內 |
| ADR Ledger 看得到什麼 | 只有密文、包裝與金鑰代號；內容金鑰 `ck` 的每一份包裝 ADR Ledger 都打不開（ADR Ledger 層解開後仍是保管方層密文） |
| 「只存指紋」限縮方案 | 租戶層級設定 `hash_only`，**預設關閉**，只能由管理端（營運者）依企業書面契約設定（`POST /v1/admin/tenants/{id}/escrow-mode`，需 `reason`、`contract_ref`；保管鏈事件 `escrow_mode_changed` 只記雜湊）；證明書逐筆標「原文未託管」 |
| 釋出觸發 | 只有**法院**、**仲裁**、**雙方同意**三種；**不做**契約預設釋出（T4）。授權文件格式見 §7.5 |
| 雙層包裝 | 每筆 `ck` 先以保管方層金鑰包裝、再以 ADR Ledger 層金鑰包裝；另包代理商自鑰一份（自己可讀回）。不採 Shamir 分持。v0.1.11 起不再接受部署者（企業客戶）包裝，原文統一由第三方保管（§7.12.4） |
| 過渡期保管方 | 保管方層也由 ADR Ledger 自管，但金鑰在**獨立 GCP 專案**、ADR 服務帳號**無**解包裝權限、每次解包裝須**兩人核准**（§7.6） |
| 公開透明 | 每次解包裝**之前**，釋出事件必須先寫入公開釋出鏈並取得 ADR Ledger 簽章之事件（收據）；兩層各自驗證，未記錄不能解（程式強制，§7.6） |
| 刪除 | 合法刪除登記＝刪 ADR Ledger 持有之該筆全部包裝＋代理商刪本地；密文留在不可改寫儲存但不可回復；備份屆期才宣告完成（§7.7）。**v0.1.11 起**代理商不得觸發 ADR Ledger 端之銷毀，只剩保存期滿（最短 5 年，營運者排程執行）與當事人本人之刪除請求（驗身分＋30 日公開等待期）兩條路徑（§7.12） |
| 不做 | 前一稿之保管抽查（`adr-por/1`）、原文庫類別偵測、`escrow_only`、`store_class`、契約預設釋出 T4 |

### 7.2 信封

```json
{
  "spec": "adr-ledger/0.1", "type": "escrow", "escrow_format": "adr-escrow/3",
  "suite": "aes-256-gcm+hpke-base/x25519-hkdf-sha256/hkdf-sha256/aes-128-gcm",
  "tenant_id": "tn_…", "agent_id": "ag_…", "record_hash": "<hex64>",
  "nonce": "<base64url 12 bytes>", "ct": "<base64url，長度−16 為 4096 之倍數>",
  "wraps": [
    { "holder": "owner", "key_id": "<hex64>", "enc": "<32 bytes>", "ct": "<48 bytes>" },
    { "holder": "release", "operator_key_id": "<hex64>", "custodian_key_id": "<hex64>", "enc": "<32 bytes>", "ct": "<96 bytes>" }
  ]
}
```

| 層 | 定義 |
|---|---|
| 內容層 | `ck`＝每筆 32 bytes 隨機；`ct = AES-256-GCM(ck, nonce, AAD, pad4096(JCS({record, record_hash, record_secret})))`；`AAD = "adr-ledger/0.1/escrow\n" ‖ JCS(content_header)`，`content_header`＝前 7 欄（`spec`…`record_hash`）。填充同 §2.1 |
| 包裝 AAD | `"adr-ledger/0.1/escrow-wrap\n" ‖ JCS({…content_header, wrap: {holder, 各金鑰代號}})`：包裝綁定該筆與其收件金鑰；搬到別筆即解不開 |
| `owner`（必有） | HPKE（§2 套件）封 `ck` 給代理商自鑰，info `adr-ledger/escrow/3/owner` |
| `release`（必有） | 內層 `inner = HPKE(保管方層公鑰, ck)`（info `…/custodian`，80 bytes＝enc‖ct）；外層 `HPKE(ADR Ledger 層公鑰, inner)`（info `…/operator`） |
| `release_backup`（選用） | 同 `release`，以備援保管方層公鑰為內層（預留第二家保管方） |
| `deployer`（選用；**v0.1.11 起新送件不接受**） | 三方模式部署者公鑰，info `…/deployer`。格式定義不變、舊資料照舊可驗可開（§7.11）；v0.1.11 起收件出現即 422 `escrow_wrap_unsupported`（§7.12.4） |
| 順序與白名單 | `wraps` 依 owner、release、release_backup、deployer 排序；多一欄、缺 owner／release、長度不對 → 422 `schema_invalid`（`problems[]`），core `checkEscrowCustodyEnvelopeShape` |
| 金鑰代號 | 同 §4 `escrowKeyId`（任何人可由公鑰自算） |

內容層不綁收件人清單，所以換保管方、輪替金鑰只需新增包裝，不必動不可改寫儲存中的密文；只有知道 `ck` 的人能新增包裝，ADR Ledger 無法把自己加成收件人。實作：core `sealEscrowCustody`、`openEscrowCustodyWithKey`、`unwrapOperatorLayer`、`unwrapCustodianLayer`、`sealForRequester`／`openForRequester`、`buildReleaseWrap`、`escrowSha256`；Python `adr_ledger.escrow_custody`。跨語言向量 `sdks/testdata/escrow-custody.json`（逐位元相同；core 與 Python 測試皆重建）。

### 7.3 收件（ADR Ledger 端）

1. 收件第 8b 項（02 §3）：無 `escrow` 且服務 `required`、租戶非 `hash_only` → 422 `escrow_required`；`escrow`／`escrow_sha256` 只來一個 → 422 `schema_invalid`；形狀不符 → 422 `schema_invalid`；雜湊不符 → 422 `escrow_hash_mismatch`；header 之 `tenant_id`／`agent_id`／`record_hash` 與紀錄不同 → 422 `escrow_mismatch`；`release*` 包裝之 ADR Ledger 層／保管方層金鑰代號不是**現行登記**者 → 422 `escrow_layer_key_unknown`。
2. 通過者與日誌項目**同一交易**寫入 `escrow.sealed`（內容層，只增、不可改刪）與 `escrow.sealed_wraps`（包裝；只能在有刪除登記後刪除，觸發器強制）；交易回滾則兩者皆無。
3. 重送：同一紀錄＋同一簽章＋同一 `escrow_sha256` → 200 原收據；同一紀錄配不同密文（或有／無託管不同）→ 409。
4. ADR Ledger 層／保管方層公鑰之登記與退役為公開事件（§7.6），`GET /v1/public/escrow-layer-keys` 供 SDK 比對（SDK 仍釘選自己的設定）。
5. 代理商以 `GET /v1/escrow/sealed/{record_hash}` 取回自己那筆（內容＋ADR Ledger 仍持有之包裝），以自鑰開啟；先寫保管鏈 `escrow_downloaded` 再回傳。
6. （v0.1.10 增補）回應另帶 `storage`（`database`／`object_storage`，§7.10）；現行包裝與收件時不同者（例：保管方移交後 `version+1`）另帶 `received_wraps`（收件時之 version 1 包裝，依 owner、release、release_backup、deployer 排序）：`SHA-256(JCS({…envelope, wraps: received_wraps}))` 必等於 `escrow_sha256`，任何人可重算與收據比對。取不到內容者不寫 `escrow_downloaded`：410 `content_expired`、500 `content_corrupt`、503 `content_unavailable`。

### 7.4 SDK（sdks/README.md §12）

`custody` 選項（TS `{ownerPublicKey, operatorPublicKey, custodianPublicKey, custodianBackupPublicKey?, deployerPublicKey?, operatorKeyId?, custodianKeyId?}`；Python 同名 snake_case）：每筆紀錄在寫入本地原文庫的同一 SQLite 交易內封裝 `/3`（新增表 `custody_envelopes`，原文庫格式字串不變），隨送件同一請求送出，重試永遠送同一份位元組；收據未承諾 `escrow_sha256` → `receipt_invalid`（`escrow_not_committed`）。ADR Ledger 不可用時之 fail-closed／fail-open 規則不變（付款、刪除照樣擋下；佇列中之紀錄連同密文稍後補送）。`includeRawInput`／`include_raw_input` 新增、**預設 true**：使用者輸入原文存入完整紀錄 `ext.input_summary`（雜湊欄位，隨原文託管；ADR Ledger 收不到明文）。`destroyOriginals`／`destroy_originals`：先請 ADR Ledger 刪包裝（保全中 409 `legal_hold`），成功後覆寫本地原文與 m，指紋與收據保留。**v0.1.11 起**：`destroyOriginals` 只刪本地那份、不向 ADR Ledger 請求（ADR Ledger 端副本不受影響）；`deployerPublicKey`／`deployer_public_key` 拒絕啟動（§7.12.5）。

#### 7.4.1 第二寫入路徑（MCP 攔截器；v0.1.10 增補）

攔截器以自己的 LedgerClient 送件，`custody`／`includeRawInput` 之設定名稱、檢查與 `/3` 格式與 §7.4 相同（proxy 設定檔 `ledger.custody`、`ledger.includeRawInput`，欄位不在白名單或金鑰不符即拒啟）。呼叫端得以 MCP `_meta["dev.adr-ledger/input_summary"]`（或 `CallInfo.input_summary`）帶使用者輸入原文，攔截器當作 intent 之 `input_summary` 交 SDK 處理（規則同 SDK：一律入 `input_summary_hash`，`includeRawInput` 為 true 時原文入 `ext.input_summary` 隨託管加密）。託管相關 422（`escrow_required`、`escrow_hash_mismatch`、`escrow_mismatch`、`escrow_layer_key_unknown`、`schema_invalid`）時：付款、刪除與無法分類之工具 fail-closed（JSON-RPC `-32050`，`data.ledger_error`）；其他工具照常執行，但該筆標 `rejected` 並發出 `record_error`，**不視為已記錄**；啟動時設定紀錄即被拒（例：未設 `custody` 而服務 `required`）立即發出 `record_error`。對帳（03 reconcile、`reconcileStores`）不受影響。

### 7.5 釋出授權書 `adr-release-authorization/1`

```json
{ "document": { "format": "adr-release-authorization/1", "trigger": "court | arbitration | mutual_consent", "region": "tw",
                "case_ref": "…（不公開）", "source_document_sha256": "<裁定／判斷／同意書之雜湊>",
                "records": [{ "tenant_id": "tn_…", "record_hash": "<hex64>" }],
                "requester_public_key": "<base64url X25519 一次性金鑰>", "issued_at": "…" },
  "signatures": [{ "role": "notary | party", "cert_chain_pem": ["葉憑證", "中繼…"], "alg": "RSA-PKCS1-SHA256 | ECDSA-SHA256", "value": "<base64url>" }] }
```

- 簽章輸入 `"adr-ledger/0.1/release_authorization\n" ‖ JCS(document)`；憑證鏈須接到**釘選之根憑證**（正式：許可憑證機構根憑證，`ADRL_ESCROW_AUTH_ROOTS_FILE`；測試：測試時臨時產生之 TEST 根，不入版控）、效期內、中繼為 CA。
- 法院、仲裁：至少一個 `notary`（公證人認證後以許可憑證簽章，報告 §3.3）；雙方同意：兩個不同主體之 `party`，或一個 `notary`。
- `records` 1–50 筆、不得重複；`authorization_sha256`＝SHA-256(JCS(整份))，公開事件只記此雜湊。
- 介面 `AuthorizationVerifier`（（服務端實作，未開源）），預設 `PinnedRootAuthorizationVerifier`；CRL／OCSP、司法院文件驗章等日後換實作不改格式。

### 7.6 釋出流程、兩人核准與公開釋出鏈

| 步 | 誰 | 做什麼 |
|---|---|---|
| 步驟 1 | 營運者 | `POST /v1/admin/escrow/releases {authorization}`：驗授權書、確認每筆有託管且未銷毀；各租戶保管鏈記 `escrow_release_requested`；回傳 `core`＝`{release_id, kind:"release", trigger, authorization_sha256, record_hashes, target_key_id}` |
| 步驟 2 | 兩位核准人（各持自己的 Ed25519 鑰，`POST /v1/admin/escrow/approvers` 登記為公開事件） | 各以 `signing_input("escrow_release_approval", core)` 簽章後送 `…/approvals`；同一人兩次只算一次 |
| 步驟 3 | 營運者 | `…/log`：至少兩位不同核准人 → 在**公開釋出鏈**寫 `escrow_release_logged`（`body = {core, approvers[], region}`），ADR Ledger 簽章之保管事件即收據 |
| 步驟 4 | ADR Ledger 層（release runner） | 驗「票」（`ReleaseTicket`＝core＋公開事件＋核准）：事件在本區公開釋出鏈、ADR Ledger 簽章與雜湊正確、內容等於 core、核准數 ≥2 且為事件所列之不同核准人；通過才以 ADR Ledger 層私鑰解外層 → 80 bytes 保管方層密文 |
| 步驟 5 | 保管方層 | **自己**再驗同一張票（自己釘選之 ADR Ledger 公鑰與核准人公鑰；可選 `confirmPublished` 向公開端點確認事件已可見），解內層得 `ck`，立即以申請人一次性公鑰重封（AAD 綁 `release_id`），`ck` 歸零 |
| 步驟 6 | ADR Ledger | 各租戶保管鏈記 `escrow_released`（含公開事件之 seq／雜湊），交付釋出包 `{items[{record_hash, escrow_sha256, content, rewrap}]}`；申請人以一次性私鑰開 `ck`、解內容、重算指紋比對 |

- **公開釋出鏈**：每區一條系統保管鏈，`log_id = escrowReleaseLogId(region)`（`lg_`＋SHA-256("adr-ledger/escrow-release-log/<region>") 前 16 個 base32 字元），掛在一筆 `status = frozen`、不收紀錄的 `ledger.logs` 列上；與租戶保管鏈同一格式、同一 ADR Ledger 簽章、同樣以 `custody_head` 葉錨定（05-anchoring §2.2）。`GET /v1/public/escrow-releases`（免驗證）與公開鏡像 `regions/<r>/escrow-releases.json`（錨定服務每次區域 tick 寫入）提供全部事件：`escrow_layer_key_registered`／`_retired`、`escrow_release_approver_registered`、`escrow_release_logged`、`escrow_custodian_handover_logged`。**只含** record_hash（加鹽雜湊）、授權書雜湊、核准人代碼、時間；不含內容、租戶代碼、案號。
- **程式強制「先記錄才可解」**：ADR Ledger 層與保管方層的實作（`GatedOperatorLayer`、`GatedCustodianLayer`）都只接受通過 `verifyTicket` 的票，票的必要條件就是公開釋出鏈上的 ADR Ledger 簽章事件；服務端 `ticket()` 在事件寫入前直接 409 `not_logged`。
- **兩人核准（過渡期保管方層）＝ GCP Privileged Access Manager（PAM）**：保管方層 X25519 私鑰只以**獨立專案**之 HSM 對稱金鑰加密後的密文存在；平時沒有任何主體有解密權。每次需要時，一人在 PAM 申請、**另一人核准**（PAM 不允許核准自己的申請），授權限時 1 小時、只授該把金鑰之 `cryptoKeyDecrypter`；ADR 專案之 VM 與 release runner 服務帳號另以 IAM deny policy 明文拒絕；KMS 資料存取稽核全開（（服務端實作，未開源））。選 PAM 的理由：(1) 不改資料格式（「兩把各由一人持有之金鑰串接」需多一層包裝、改 `/3`）；(2) 申請、核准、理由、時限全進 Cloud Audit Logs，可對外說明；(3) Access Approval 只管 Google 員工對客戶資料之存取，不適用客戶自己人員；(4) Cloud KMS 沒有 X25519／ECDH，私鑰必須以密文保存、用時在 release runner 記憶體解出——PAM 把「用時」限縮為兩人同意的那一小時。程式端另有第二道兩人閘門（兩位核准人 Ed25519 簽章）。殘餘風險（誠實揭露）：過渡期兩層都在 ADR 的組織內，兩位內部人共謀＋偽造公開事件以外之流程仍可開啟；每次開啟必留公開事件與 KMS 稽核紀錄。
- **介面抽象**：`OperatorLayer`／`CustodianLayer`／`SecretKeySource`（`StaticSecretKeySource` 開發用、`KmsSealedSecretKeySource`＋`GcpKmsDecryptClient` 正式用）。日後外部保管方（報告首選 Fortanix DSM＋Escrow4all）直接實作 `CustodianLayer`（其 HSM 內 AgreeKey＋quorum 核准），**資料格式不變**。

### 7.7 刪除登記＋加密銷毀；爭議保全；限期提出請求

- （v0.1.9–v0.1.10；**v0.1.11 起此端點一律 403 `deletion_not_permitted`**，銷毀改依 §7.12）`POST /v1/escrow/sealed/deletions {record_hashes[1..50], basis}`（`basis ∈ data_subject_request / retention_expiry / contract_end / other`）：任一筆被爭議保全通知（05 §4）涵蓋 → 409 `legal_hold`；否則同一交易寫 `escrow.wrap_destructions`、刪除該筆**全部**包裝、租戶保管鏈記 `escrow_wraps_destroyed {record_hashes, basis, backup_expires_at}`。內容密文、指紋、收據、保管鏈不動。`backup_expires_at`＝銷毀時點＋`ADRL_ESCROW_BACKUP_RETENTION_DAYS`（預設 35 日）；在此之前查詢與證明書一律標「備份屆期前不宣告完成」。
- 代理商端：SDK `destroyOriginals` 在 ADR Ledger 成功後覆寫本地原文與 m（`exportOriginal` 改為拋出「已依刪除登記銷毀」）。v0.1.11 起只覆寫本地、不經 ADR Ledger（§7.12.5）。
- （v0.1.10 修正）`escrow.sealed.envelope_json` 保存收件時之完整信封（含原始包裝）；刪除登記之同一交易一併清為 NULL，否則 ADR Ledger 仍持有包裝、加密銷毀不完整（v0.1.9 實作漏清；migration 070 對既有已銷毀列補清）。
- （v0.1.10）爭議保全於結案登記後六十日解除（05-console §8）；解除事件 `dispute_hold_released` 先寫入保管紀錄，才判斷可否刪除。
- 爭議保全通知沿用 05 §4；**限期提出請求**（05 §7）沿用、不做前稿其餘補救機制。

### 7.8 保管方移交（重新包裝、銷毀舊鑰）

1. 新保管方之公鑰登記為 `custodian` 層金鑰（公開事件）。
2. `handover-plan`：列出現行 `release` 包裝封給舊保管方金鑰之紀錄，產生 `core`（`kind:"handover"`, `trigger:"custodian_handover"`, `target_key_id`＝新保管方金鑰代號）。
3. 兩位核准人簽 `core` → `handover-execute`：先在公開釋出鏈寫 `escrow_custodian_handover_logged`（同 §7.6 規則），ADR Ledger 層解外層 → 舊保管方（PAM 授權中）解內層得 `ck`、封給新保管方（AAD 綁移交代號）→ 新保管方在自己環境開出 `ck`、建立新 `release` 包裝（ADR Ledger 層∘新保管方）→ ADR Ledger 以 `version+1` 存入、各租戶保管鏈記 `escrow_release_wraps_rewrapped`，舊保管方層金鑰退役（公開事件）。
4. 銷毀舊鑰：由保管方專案擁有者銷毀舊 KMS 金鑰版本（（服務端實作，未開源） §4）；此後舊版本包裝永遠無法開啟。內容密文全程未動。
- 實作：（服務端實作，未開源）、CLI （服務端實作，未開源）（`approve`／`release`／`handover-plan`／`handover-execute`，雛形），測試 （服務端實作，未開源）。

### 7.9 設定與部署閘門

| 設定 | 說明 |
|---|---|
| `ADRL_ESCROW_CUSTODY=off｜required` | 預設 `off`（有送託管照收，不強制）。`required` = 缺一拒收 |
| `ADRL_ESCROW_DISCLOSURE_PUBLISHED=YYYY-MM-DD` | 官網／條款已改為過渡期說法之日期；正式模式 `required` 缺此值拒啟 |
| `ADRL_ESCROW_BACKUP_RETENTION_DAYS` | 預設 35 |
| `ADRL_ESCROW_AUTH_ROOTS_FILE` | 授權書釘選根憑證（PEM bundle） |
| `ADRL_ESCROW_RELEASE_MIN_APPROVERS`、`ADRL_ESCROW_SINGLE_APPROVER_DISCLOSED`、`ADRL_ESCROW_CUSTODIAN_MODE` | v0.1.13，見 §7.14 |
| 部署清單 `escrow_custody{mode, disclosure_published_at, custodian_project_id}` | `infra:preflight`：`mode=required` 而 `disclosure_published_at` 未設 → `escrow_disclosure` 失敗；`custodian_project_id` 須填且不得等於 `gcp.project_id` |
| 部署清單（v0.1.13 增）`custodian_mode`、`operator_seal_kms_key`、`custodian_seal_kms_key`、`release_min_approvers`、`single_approver_disclosed_at` | `release_min_approvers=1` 而 `single_approver_disclosed_at` 未設 → `escrow_single_approver` 失敗；`custodian_mode=adr_managed_kms` 時改查兩把封存金鑰皆填、不同、在資料落地區域（不要求獨立專案）；未填 `custodian_mode` 視為 `pam_project`（上列規則照舊） |

### 7.10 密文分層到不可改寫物件儲存（v0.1.10 增補，E2）

> 依據：研究報告 §2.5（每日分層、GCS Bucket Lock、按年分區、十年到期整段刪）、§8.1（加密銷毀之條件）。

| 項目 | 規則 |
|---|---|
| 對象 | `escrow.sealed` 之內容層（header、nonce、ct）；收件日（`received_at` 之 UTC 日曆日）早於「今日 − `ADRL_ESCROW_TIER_HOT_DAYS`（預設 30）」者。**包裝永遠留在資料庫**（刪除登記＝刪包裝） |
| 物件 | 每（日誌, 收件日）一組，依 seq 排序、每物件至多 5000 筆：`<log_id>/<YYYY-MM-DD>/part-<nnnn>.json`；內容＝JCS `{spec, type:"escrow_tier_object", format:"adr-escrow-tier/1", region, log_id, day, part, items[{record_hash, seq, escrow_sha256, header, nonce, ct}]}`（決定性：同一組重建之位元組相同） |
| 分區 | 每收件年度一個分區 `<region>-<YYYY>`；正式為 GCS 桶 `<prefix>-<region>-<YYYY>`（Bucket Lock，保留期十年、鎖定不可逆；（服務端實作，未開源），未 apply）。設定 `ADRL_ESCROW_TIER_STORE=gcs:<prefix>`（開發／演練可 `file:<dir>`，正式模式拒用） |
| 搬移順序 | ① 先驗資料庫副本：`SHA-256(envelope_json) = escrow_sha256` 且其 ct／nonce 等於欄位值；② 寫入（只建立、永不覆寫；同鍵已存在者讀回比對）；③ **讀回**：物件 SHA-256 等於寫入前算出之值、逐筆 record_hash／nonce／ct 與資料庫相同；④ 同一交易：登記 `escrow.tier_objects`／`tier_items`、租戶保管鏈 `escrow_tiered`（`{format, store, partition, day, retain_until, objects[{object_key, object_sha256, size_bytes, item_count, first_seq, last_seq}]}`，隨 `custody_head` 錨定取得時戳）、清除 `ct` 與 `envelope_json`。任一步不符即停止該組、資料庫副本保留，回報異常（`db_integrity`／`store_error`／`readback_mismatch`／`object_conflict`）；中斷於 ② 與 ④ 之間者，下次重跑以讀回比對接續，不遺失 |
| 資料庫閘門 | `escrow.sealed` 觸發器 `sealed_guard`：只允許兩種更新——`ct → NULL`（須有 `tier_items`）、`envelope_json → NULL`（須有 `tier_items` 或 `wrap_destructions`）；改寫其他欄位、改回非 NULL、DELETE 一律拒絕。執行期角色僅有 `UPDATE (ct, envelope_json)` 權限 |
| 讀取 | 代理商讀回、釋出、移交透明地自資料庫或物件儲存擇一；物件來源者再驗：物件 SHA-256 等於登記值、項目屬於該筆，並以 version 1 包裝重組收件時之信封，`escrowSha256` 必等於 `escrow_sha256`（包裝已銷毀者無從重組，但也已無法開啟）。不符 → 500 `content_corrupt`（不交付、不寫下載事件）；儲存不可用 → 503 `content_unavailable` |
| 十年到期 | `escrow-tier.ts expire-partition`：分區內每一物件之 `retain_until` 皆已屆滿才執行；刪除整個分區（桶）、登記 `escrow.tier_partition_expiries`、各受影響租戶鏈 `escrow_tier_expired`；此後讀取 410 `content_expired`。不設桶 lifecycle 自動刪除（刪除須留保管紀錄） |
| 稽核 | `escrow-tier.ts audit`：重讀每一登記物件比對 SHA-256 |
| 實作 | （服務端實作，未開源）（`WormObjectStore`：`MemoryWormStore` 測試、`FileWormStore` 檔案系統模擬（暫存檔＋hard link 不覆寫、0444、保留期檔）、`GcsWormStore`（`ifGenerationMatch=0`））；CLI `src/cli/escrow-tier.ts run｜audit｜expire-partition`；測試 （服務端實作，未開源） |

### 7.11 驗證器解密 `/3`（v0.1.10 增補）

驗證器（CLI `--escrow`／`--escrow-key`／`--escrow-export`，網頁「解密託管」）在本機解密，不上傳任何資料。可用組合：(1) `/3` 信封，或 `GET /v1/escrow/sealed/{record_hash}` 之回應，配代理商自鑰（owner 包裝）或部署者鑰（deployer 包裝）；(2) 釋出包 `escrow_release_package`，配申請人一次性私鑰（`openForRequester`，AAD 綁 `release_id`），內容層以 core `openEscrowCustodyContentOnly` 開啟。解出後以 `record_secret` 衍生鹽、重算 `record_hash` 必須等於標頭，並可匯出 04 §1 原文包（含鹽、不含 m）供一般驗證。`escrow.commitment`：同時提供該筆之證明包或證明書時比對 `escrow_sha256`（日誌項目與收據 03 §8，或證明書 `original_custody.escrow_sha256`）；信封之值由 `escrowSha256` 重算（取回回應帶 `received_wraps` 者以收件時包裝重組後重算，§7.3 第 6 項），釋出包無收件時包裝、只比對所載值。不符 ✗（結束碼 1）；未提供證明包或證明書為「未驗」；解不開結束碼 64。core 新增（純新增）：`checkEscrowCustodyContentShape`、`openEscrowCustodyContentOnly`。

### 7.12 刪除規則收緊（v0.1.11 增補，2026-12-12）

> 問題：v0.1.9 之刪除登記由租戶（代理商）呼叫，只要當下沒有爭議保全通知就立即銷毀 ADR Ledger 持有之全部包裝。代理商可在對造提出通知前，以 `other` 或 `retention_expiry` 搶先刪除，使原文永遠打不開——與「原文改由第三方保管、代理商無法毀證」之目的相反。本節為純增補：`adr-escrow/3`、紀錄、收據、日誌項目、STH、證明包、證明書格式皆不變；v0.1.11 之前已登記之刪除（含 `contract_end`／`other`）照舊有效、照舊呈現。

#### 7.12.1 代理商不得觸發 ADR Ledger 端之銷毀

| 項目 | 規則 |
|---|---|
| 舊端點 | `POST /v1/escrow/sealed/deletions` 對任何租戶、任何 `basis`（含缺漏）一律 **403 `deletion_not_permitted`**，不寫任何資料、不寫保管事件 |
| 剩下的路徑 | 只有兩條，皆由營運者側執行：保存期滿（§7.12.2，`basis = retention_expiry`）、當事人本人之刪除請求（§7.12.3，`basis = data_subject_request`）。`contract_end`、`other` 不再接受 |
| 資料庫閘門 | `escrow.wrap_destructions` 新增 INSERT 觸發器（防線之二，正確日期由服務端計算）：`basis` 只能是上述兩者；`retention_expiry` 須銷毀時點 ≥ 收件時點＋5 年；`data_subject_request` 之 `requested_by` 須為已驗身分、未被拒絕、列有該筆、且等待期已滿之請求。直接寫入不符者拒絕 |
| 代理商本地 | 代理商仍得以 SDK `destroyOriginals` 刪自己本地那份（§7.12.5），不影響 ADR Ledger 端 |

#### 7.12.2 保存期滿自動銷毀

| 項目 | 規則 |
|---|---|
| 年限 | 每租戶一個契約保存年限，**最短 5 年**、預設 5 年、得設更長（≤ 100）。只有營運者依書面契約設定：`POST /v1/admin/tenants/{tenant_id}/escrow-retention {years, reason, contract_ref}`；低於 5 年 → 422 `retention_below_minimum`；每次變更寫租戶保管事件 `escrow_retention_changed`（`{before, after, minimum_years, reason_sha256, contract_ref_sha256}`）。`GET` 同路徑回傳現值與歷史 |
| 適用年限 | 一筆紀錄適用 max(收件時有效之設定, 現行設定)：事後縮短不影響已收件之紀錄，延長則及於既有紀錄 |
| 起算與屆滿 | 自收件日起算，以 Asia/Taipei 日曆日為準；民法第 120 條第 2 項始日不算入、第 121 條第 2 項以末年與起算日相當日之前一日為末日（無相當日者以該月末日為末日）。例：2026-12-12 收件、5 年 → 末日 2031-12-12 → **2031-12-13 00:00（台北）起**可銷毀 |
| 執行 | 營運者排程（每日），不是租戶 API：CLI `escrow-retention run [--dry-run]`。每輪先寫入已屆期之爭議保全解除事件，再逐租戶處理已屆滿之紀錄：被爭議保全通知涵蓋者**跳過**並寫 `escrow_retention_skipped`（`{run_id, reason: "legal_hold", items[{record_hash, notice_id}]}`，同一（紀錄, 通知）只寫一次），保全解除後之下一輪再處理；其餘以 `basis = retention_expiry` 銷毀（同 §7.7：刪全部包裝與 `envelope_json`，保管事件 `escrow_wraps_destroyed` 另帶 `run_id`、`retention_years`，actor 為 operator）。每輪另留執行紀錄（筆數），乾跑不寫任何資料 |
| 完成之宣告 | 同 §7.7：備份屆期前查詢與證明書一律標「備份屆期前不宣告完成」 |

#### 7.12.3 個資當事人刪除請求（個資法第 3 條第 5 款、第 11 條第 3 項、第 4 項）

只能由**當事人本人**向 ADR Ledger 提出。ADR Ledger 收不到原文，無從自行判斷某筆紀錄與誰有關；請求以 record_hash 指明紀錄（當事人可向代理商或證明書取得）。

| 步 | 誰 | 做什麼 |
|---|---|---|
| 1 受理 | 營運者 | 當事人以營運者公告之管道提出請求並提供身分文件；營運者 `POST /v1/admin/escrow/data-subject-requests {tenant_id, record_hashes[1..50], ground, identity_evidence_sha256}`。`ground ∈ article_11_3`（特定目的消失或期限屆滿）／`article_11_4`（違法蒐集、處理或利用）。ADR Ledger 只存身分文件之 SHA-256，不存文件、姓名或聯絡方式。回傳 `core`；此時不公開、不通知、不可執行 |
| 2 驗身分 | 身分驗證人（營運者人員；Ed25519 公鑰以 `POST /v1/admin/escrow/dsr-verifiers` 登記，公開事件 `data_subject_verifier_registered`） | 人工核對身分文件後，以 `signing_input("escrow_dsr_identity", core)` 簽章送 `…/{request_id}/identity {verifier_id, signature}`。`core = {request_id, kind: "data_subject_erasure", tenant_id, record_hashes, ground, identity_evidence_sha256}`。**程式強制**：缺簽章、簽章不符、驗證人未登記、簽的是另一份 core → 409 `identity_not_verified`，請求停在 `identity_pending`，永遠不能執行 |
| 3 公開與通知 | ADR Ledger | 簽章通過（冪等）即：公開釋出鏈寫 `data_subject_erasure_requested`（**只含** `request_id`、`record_hashes`、`verifier_id`、`wait_until`、`waiting_days`；不含租戶代碼、請求依據、任何個資）；租戶保管鏈寫同名事件（另帶 `ground`、`identity_evidence_sha256`、公開事件 seq），`parties`＝租戶 owner ∪ 紀錄所載 `vendor_id`／`deployer_id` ∪ 代理人所服務之一方——即通知租戶與紀錄所載相關方（後台可見） |
| 4 公開等待期 | 任何看得見該紀錄之一方 | **30 日**：驗身分當日不算入，第 1 日為次日，第 30 日 24:00（台北）屆滿，`wait_until`＝第 31 日 00:00（台北）。期間內得依 05-console §4 提出爭議保全通知擋下 |
| 5 拒絕（得） | 營運者 | `…/{request_id}/refusal {reason_code, reason}`：`retention_necessary`（個資法第 11 條第 3 項但書「因執行職務或業務所必須」；**只適用 `ground = article_11_3`**，第 4 項無此但書）、`other_parties_interest`（v0.1.12，紀錄涉及他人權益，限制同前，§7.13.3）、`identity_not_established`、`not_requesters_data`、`other`。理由全文只存營運者資料庫；公開事件 `data_subject_erasure_refused` 只含 `reason_code`，租戶保管事件另帶 `reason_sha256`。被拒之請求永不執行 |
| 6 執行 | 營運者（每日排程同輪處理，或 `…/{request_id}/execute`） | 等待期未滿 → 409 `waiting_period`；未驗身分 → 409 `identity_not_verified`；已拒絕 → 409 `conflict`；任一筆被爭議保全涵蓋 → 409 `legal_hold`，租戶保管事件 `data_subject_erasure_held`（`{request_id, notice_ids, record_hashes}`，每一通知一次），保全解除後之下一輪再執行（v0.1.11 整份請求一起、不部分執行；**v0.1.12 起改為部分執行**，見 §7.13.2）；否則以 `basis = data_subject_request`、`requested_by = request_id` 銷毀（§7.7），再寫公開事件 `data_subject_erasure_executed`（`{request_id, record_hashes}`） |

- 查詢：`GET /v1/admin/escrow/data-subject-requests/{request_id}`：`status ∈ identity_pending / waiting / due / executed / refused`，附身分驗證、`wait_until`、受通知方、保全、拒絕、執行之紀錄。
- 公開釋出鏈（§7.6）因此另含：`data_subject_verifier_registered`、`data_subject_erasure_requested`／`_refused`／`_executed`；同樣隨 `custody_head` 錨定、寫入公開鏡像。

#### 7.12.4 不再接受部署者（企業客戶）包裝

- 原文統一由第三方保管，不區分企業客戶：`/3` 信封出現 `deployer` 包裝 → 422 **`escrow_wrap_unsupported`**（`details.holders`），不寫入。
- 格式不變：`deployer` 包裝之定義（§7.2）、core `sealEscrowCustody`／`openEscrowCustodyWithKey('deployer', …)`、跨語言向量 `sdks/testdata/escrow-custody.json` 全部保留；v0.1.11 之前收件之 `deployer` 包裝照舊取回、照舊可由驗證器以部署者鑰開啟（§7.11），收據之 `escrow_sha256` 照舊可重算。

#### 7.12.5 SDK

- `custody.deployerPublicKey`／`deployer_public_key`：設定即拒絕啟動（`RecordInputError`）。MCP 攔截器之 `ledger.custody` 同（經 SDK）。
- `destroyOriginals(hashes)`／`destroy_originals(hashes)`：**只刪本地**——覆寫本地原文與 m、移除本地託管信封，指紋與收據保留；不向 ADR Ledger 發任何請求；尚無收據（未送達）之紀錄拒絕，以免託管副本未送達前即滅失。第二參數 `basis` 為相容保留、不再使用。回傳 `{destroyed, scope: "local", adr_escrow: "kept"}`。

#### 7.12.6 錯誤碼與保管事件（新增）

| 錯誤碼 | HTTP | 何時 |
|---|---|---|
| `deletion_not_permitted` | 403 | 租戶呼叫 `POST /v1/escrow/sealed/deletions` |
| `retention_below_minimum` | 422 | 設定保存年限低於 5 年 |
| `identity_not_verified` | 409 | 當事人請求未經身分驗證人簽章（或簽章不符） |
| `waiting_period` | 409 | 30 日公開等待期未滿 |
| `escrow_wrap_unsupported` | 422 | 送件之 `/3` 信封含 `deployer` 包裝 |

| `event_type` | 鏈 | 何時 |
|---|---|---|
| `escrow_retention_changed` | 租戶 | 營運者變更保存年限 |
| `escrow_retention_skipped` | 租戶 | 保存期滿但爭議保全中而跳過 |
| `data_subject_erasure_requested`／`_held`／`_refused` | 租戶（`_held` 只在租戶鏈） | 當事人請求驗身分通過／執行時被保全擋下／被拒絕 |
| `data_subject_verifier_registered`、`data_subject_erasure_requested`／`_refused`／`_executed` | 公開釋出鏈 | 同上；不含租戶代碼與個資 |

### 7.13 停用舊版託管格式、當事人請求之部分執行與他人權益、本地刪除前檢查保全（v0.1.12 增補，2026-12-12）

> 依據：使用者 12-12 拍板「都用privacy@，1、3、4照建議做」。本節為純增補：`adr-escrow/1`／`/2`／`/3`、紀錄、收據、日誌項目、STH、證明包、證明書格式皆不變；schema 檔與跨語言向量不變；v0.1.12 以前存入之舊格式密文與證明包照舊可讀、可驗。**收件規則收緊**：舊格式新上傳與收件人金鑰新登記改為 410。

#### 7.13.1 停用 `adr-escrow/1`、`/2`

| 項目 | 規則 |
|---|---|
| 理由 | 原文統一由第三方保管（§7、`/3`），企業副本已於 v0.1.11 拿掉（§7.12.4）；原文加密託管收件人為企業／部署者金鑰之背景上傳與之相反。停用時無任何客戶使用 |
| 服務端 | `POST /v1/escrow` 對任何本文一律 **410 `escrow_format_retired`**，不寫任何資料、不寫存取事件；`POST /v1/admin/tenants/{tenant_id}/escrow-keys`（收件人金鑰登記）同樣 410。保留：`GET /v1/escrow`、`GET /v1/escrow/{record_hash}`、`GET /v1/escrow/reconciliation`、`GET /v1/escrow/keys`、金鑰撤銷（§4.1）、後台 `…/records/{seq}/escrow`——只服務已存之舊資料 |
| SDK | TS `escrow`、Python `escrow=` 選項：設定即拒絕啟動（`RecordInputError`，不靜默忽略）；`flushEscrow`／`flush_escrow`、`exportEscrow`／`export_escrow` 拋 `RecordInputError`；`escrowPending()` 回空、`escrowRecipientKeyId` 回 null。背景工作（`EscrowWorker`）移除；本地原文庫格式不變（`escrow_items` 表保留） |
| 讀舊資料 | core `openEscrow`、Python `open_escrow`、驗證器 CLI `--escrow`／網頁「解密託管」照舊接受 `/1`、`/2`；core `sealEscrow`／`sealEscrowPadded` 匯出不變（既有匯出不改語意，供測試與向量） |
| 錯誤碼 | `escrow_format_retired`（410） |

#### 7.13.2 當事人刪除請求之部分執行（修 §7.12.3 第 6 步）

一份請求含多筆而只有部分被爭議保全通知涵蓋時，不再整份一起等待：

1. 等待期滿之執行（排程或 `…/execute`）：先算出尚未銷毀之紀錄；其中被保全涵蓋者**保留**（租戶保管事件 `data_subject_erasure_held`，每一通知一次），其餘以 `basis = data_subject_request` **立即銷毀**（租戶保管事件 `escrow_wraps_destroyed`，另帶 `part`、`retained_record_hashes`）。
2. 每次有銷毀即為一「部分」（`part` 自 1 起），寫公開事件 `data_subject_erasure_executed`：`{request_id, record_hashes（本次已執行）, retained_record_hashes（仍保留中）, part, complete}`——仍只含請求編號與 record_hash，不含租戶代碼與個資。
3. 被保留者於保全解除（05-console §8）後之下一輪執行，成為下一部分；全部執行完畢時 `complete: true`，請求狀態 `executed`。期間狀態為 `partially_executed`；查詢回應另帶 `parts[]`（`{part, executed[], retained[], executed_at, custody_seq, public_seq}`）。
4. 本次無可執行者而仍有保留 → 409 `legal_hold`（`details.held`、`details.executed`＝先前已執行者）。期間另經保存期滿銷毀之紀錄視為已無待執行。
5. 已部分執行之請求仍得由營運者拒絕其餘部分（§7.12.3 第 5 步）；拒絕後其餘紀錄不再依本請求執行（照舊於保存期滿銷毀）。
6. 資料庫：migration 090 新增 `escrow.dsr_partial_executions`（只增）；`escrow.dsr_executions` 語意不變（＝整份請求執行完畢）。v0.1.11 之單次執行（無保留）即 `part: 1, complete: true`。

#### 7.13.3 紀錄涉及他人權益：拒絕理由 `other_parties_interest`

- 技術限制：每筆紀錄只有一把內容金鑰 `ck`，銷毀是刪掉整筆之包裝；無法只刪其中一人之資料，改寫內容則使指紋（`record_hash`）與收據不符。
- 營運者對「紀錄同時涉及他人權益」（例：交易相對人之指示、第三人之資料）之請求，得以 **`other_parties_interest`** 拒絕（`…/refusal`），或以既有 `retention_necessary` 拒絕；拒絕後該筆不依本請求銷毀，照舊於保存期滿（§7.12.2）由排程銷毀（＝「延至保存期滿」）。
- 限制同 `retention_necessary`：兩者皆以個資法第 11 條第 3 項但書（「因執行職務或業務所必須」）為依據，**只適用 `ground = article_11_3`**；依第 4 項（違反本法規定蒐集、處理或利用）提出之請求不得以此兩者拒絕（服務端 400；資料庫 `escrow.dsr_refusals` INSERT 觸發器再擋一次）。
- 公開事件 `data_subject_erasure_refused` 只含 `reason_code`；理由全文只存營運者資料庫，租戶保管事件帶 `reason_sha256`（同 §7.12.3）。
- 法律依據之最終措辭由營運者（法務）確認；程式只提供機制。

#### 7.13.4 SDK 刪除本地原文前檢查爭議保全

| 項目 | 規則 |
|---|---|
| 端點 | `GET /v1/dispute-holds?record_hashes=<h1>,<h2>…`（租戶 API token；1–50 筆）→ `{checked_at, items[{record_hash, held, notice_ids[]}]}`。**唯讀**：不寫任何資料或保管事件；只看本租戶之通知（他租戶之紀錄一律 `held: false`）；已過解除日（05-console §8）者視為未涵蓋。不論該筆有無託管皆可查 |
| SDK | `destroyOriginals`／`destroy_originals` 在覆寫本地原文前先查（超過 50 筆分批）；任一筆被涵蓋 → `CustodyRequestError`（`error: "legal_hold"`，`details.held`），**整批不刪** |
| ADR Ledger 不可用 | 預設 fail-closed：`CustodyRequestError`（`error: "hold_check_unavailable"`），不刪。可設定 `destroyOriginalsHoldCheck: 'fail_open'`／`destroy_originals_hold_check="fail_open"`：照刪並發事件 `hold_check_skipped`。其他值拒絕啟動 |
| 跨語言 | TS／Python 行為、錯誤代碼與事件名稱相同 |

#### 7.13.5 當事人與利害關係人之受理管道

當事人刪除請求（§7.12.3）與無 ADR Ledger 帳號之利害關係人之爭議保全請求，一律以電子郵件寄營運者公告之隱私權聯絡信箱，由人工受理後在系統登記（程式不另設對外申請頁）。作業程序見營運手冊。公開事件不得含任何個資。

#### 7.13.6 錯誤碼與事件（新增）

| 錯誤碼 | HTTP | 何時 |
|---|---|---|
| `escrow_format_retired` | 410 | `POST /v1/escrow`、收件人金鑰登記（v0.1.12 起一律） |

| 項目 | 變更 |
|---|---|
| `data_subject_erasure_executed`（公開釋出鏈） | 本文另帶 `retained_record_hashes`、`part`、`complete`（`record_hashes` 改為該部分已執行者） |
| `escrow_wraps_destroyed`（租戶鏈，當事人請求執行時） | 另帶 `part`、`retained_record_hashes` |
| 請求狀態 | 新增 `partially_executed`；拒絕理由新增 `other_parties_interest` |
| SDK 事件 | 新增 `hold_check_skipped` |

### 7.14 過渡期單一營運者模式：核准人數可設定、保管方層由 ADR Ledger 自管（v0.1.13 增補，2026-12-12）

> 依據：2026-12-12 決定先以現狀小規模開啟原文強制託管——過渡期保管方層也由 ADR Ledger 自己保管，同時準備下一階段（兩人核准、外部保管方）。本節為**純增補**：`adr-escrow/3` 信封、包裝、紀錄、收據、日誌項目、STH、證明包格式皆不變；schema 檔與跨語言向量不變；v0.1.13 以前寫入之公開事件與證明書照舊可驗。**預設行為不變**（核准人數預設 2、保管方層預設為 §7.6 之獨立專案＋PAM）；只有營運者明示設定且已公開揭露時才進入單一營運者模式。

#### 7.14.1 核准人數

| 項目 | 規則 |
|---|---|
| 設定 | `ADRL_ESCROW_RELEASE_MIN_APPROVERS`：1–5 之整數，預設 2。適用於釋出（§7.6 步驟 3）與保管方移交（§7.8 第 3 步）寫入公開釋出鏈前之核准數 |
| 揭露閘門 | 設為 1 時必須同時設 `ADRL_ESCROW_SINGLE_APPROVER_DISCLOSED=YYYY-MM-DD`（官網與條款開始說明「過渡期得由單一營運者核准開啟」之日期）；正式模式缺此值**拒絕啟動**；部署前檢查 `escrow_single_approver` 同樣把關（部署清單 `escrow_custody.release_min_approvers`、`single_approver_disclosed_at`） |
| 兩層各自驗票 | ADR Ledger 層與保管方層之實作以**自己釘選之設定**決定最低核准數（不採信票面或事件所載）；任何設定低於 1 一律拒絕。單一營運者期間兩層皆設 1；恢復兩人核准時兩層與服務一起改回 2，此後只有一人核准之票兩層皆拒（`approvals_insufficient`） |
| 不變 | 「先寫公開釋出鏈才能解」不因核准人數而改變：未寫入公開釋出鏈之票，兩層一律拒絕（`not_logged`／`bad_log_event`），服務端 `ticket()` 照舊 409 `not_logged` |

公開事件 `escrow_release_logged`、`escrow_custodian_handover_logged` 之本文自 v0.1.13 起另帶：

| 欄位 | 意義 |
|---|---|
| `approver_count` | 本次實際核准之不同核准人數（＝`approvers` 之長度） |
| `approvals_required` | 寫入當時之最低核准數 |
| `single_approver_disclosed` | 只在 `approvals_required = 1` 時出現：揭露日期。外界據此看出該次是在單人核准期間開啟 |

v0.1.13 以前之事件沒有上述欄位，當時規則固定為兩人核准，讀取端一律以 `approvals_required = 2` 呈現。`GET /v1/public/escrow-layer-keys` 另回 `policy`：`{approvals_required, single_approver_period, single_approver_disclosed, custodian_mode, log_before_unwrap: true}`。證明書 `original_custody.releases[]` 每次釋出另帶 `approver_count`、`approvals_required`（06-certificate v0.1.13 增補）。

#### 7.14.2 保管方層由 ADR Ledger 自管（`adr_managed_kms`）

| 項目 | 規則 |
|---|---|
| 設定 | `ADRL_ESCROW_CUSTODIAN_MODE`：`pam_project`（預設，§7.6 之獨立專案＋PAM）｜`adr_managed_kms`（本節）｜`external`（外部保管方以自己的 HSM 實作保管方層）。只是公開聲明（`policy.custodian_mode`），不改任何資料格式 |
| 金鑰保存 | 保管方層 X25519 私鑰只以**與 ADR Ledger 層不同之 Cloud KMS 對稱金鑰**加密後保存（AAD `adr-ledger/escrow-layer-key/<key_id>`，同 §7.6）；可與服務同一雲端專案，但須為獨立金鑰（建議獨立金鑰圈）、由獨立服務帳號持有解密權；兩層密文皆存於秘密管理服務，釘選版本號取用 |
| 權限 | 只有釋出執行程序（release runner）之兩個服務帳號各自能解密自己那一層；ADR Ledger 主服務（API）之服務帳號以拒絕政策（deny policy）明文拒絕任何 KMS 解密；金鑰儀式執行人只有加密與寫入密文之權限。每次解密、每次代為產生執行權杖皆入雲端稽核紀錄 |
| 登記 | 層金鑰登記（`POST /v1/admin/escrow/layer-keys`）新增選填 `seal_kms_key`（KMS 金鑰資源名，不是秘密），寫入公開事件 `escrow_layer_key_registered` 之本文並於 `GET /v1/public/escrow-layer-keys` 公開；ADR Ledger 層與任一現行保管方層不得填同一把 KMS 金鑰（409）。v0.1.13 以前登記之金鑰此欄為 `null` |
| PAM | 本模式不使用 PAM；日後改兩人核准時依 §7.14.6 改回 `pam_project` 或換外部保管方 |
| 誠實揭露（殘餘風險） | 兩層都由 ADR Ledger 同一組營運者控制。程式閘門（先寫公開釋出鏈、核准簽章、兩層各自驗票）擋得住程式錯誤、單一帳號被盜與「不留紀錄的開啟」，擋不住營運者本人刻意開啟——但任何開啟都必須先在公開釋出鏈留下 ADR Ledger 簽章之事件，事後無法抹除。正式啟用前官網與條款須如實說明（§7「啟用前提」） |

#### 7.14.3 金鑰儀式

1. 產生 X25519 金鑰對（記憶體內），以該層 KMS 金鑰加密私鑰（AAD 綁 key_id），立即歸零明文；密文寫入秘密管理服務新版本。輸出只含：`layer`、`key_id`（＝指紋，§4 `escrowKeyId`）、`public_key`、`seal_kms_key`、秘密版本名、登記本文。私鑰與 KMS 密文不輸出。
2. 以釋出執行程序之服務帳號身分解密一次、比對 key_id（只回 ok）；以 ADR Ledger 主服務帳號身分嘗試解密，必須被拒。
3. 登記公鑰（公開事件）；官網金鑰指紋頁另列兩層金鑰之指紋與 KMS 金鑰資源名（正式公開時）。
4. 乾跑：以假 KMS 與記憶體秘密庫完整跑過 1–2（不連任何雲端）。

#### 7.14.4 小規模：密文留在資料庫

未設 `ADRL_ESCROW_TIER_STORE`（§7.10）時，內容密文留在資料庫（`escrow.sealed`，只增、不可改刪之資料庫閘門照舊），由資料庫之時間點還原與每日備份保護；收件、取回、釋出、移交、刪除皆不受影響。每日分層工作於未設定儲存時不視為錯誤：只回報資料庫中密文之筆數與位元組數，並在達到啟用門檻時提醒建立不可改寫儲存。啟用分層後，既有密文依 §7.10 搬移，格式不變。

#### 7.14.5 釋出執行程序

不常駐。由營運者手動觸發之一次性程序（與服務同一映像、同一主機，但不在 API 程序內）：ADR Ledger 層與保管方層各以自己的一小時執行權杖解密（權杖由營運者代為產生、只寫入記憶體檔案系統）；寫保管紀錄所需之 ADR Ledger 簽章與服務相同。輸出之釋出包內容已封給申請人之一次性公鑰（§7.6 步驟 5）。

#### 7.14.6 升級路徑（資料格式不變）

| 階段 | 核准 | 保管方層 | 換手方式 |
|---|---|---|---|
| 1 過渡期單一營運者（本節） | 1 人（已揭露） | ADR Ledger 自管：獨立 KMS 金鑰 | — |
| 2 兩人核准 | 2 人：程式核准簽章＋雲端 PAM 一人申請、另一人核准 | ADR Ledger 獨立雲端專案（§7.6） | 新保管方層金鑰登記 → §7.8 移交（重新包裝、退役舊鑰、銷毀舊 KMS 版本）；核准人數改回 2 |
| 3 外部保管方（例：國內許可憑證機構、HSM 服務＋託管代理機構） | 依保管方合約（其 HSM 內之多人核准）＋本規格程式閘門 | 外部保管方自己的 HSM 實作保管方層 | 同上，§7.8 移交至外部保管方公鑰 |

每一階段換手都先寫公開事件（移交事件、舊鑰退役事件），內容密文不動；官網與條款於換手生效前更新。

#### 7.14.7 新增錯誤與事件欄位

| 項目 | 變更 |
|---|---|
| `escrow_release_logged`／`escrow_custodian_handover_logged`（公開釋出鏈） | 本文另帶 `approver_count`、`approvals_required`、（=1 時）`single_approver_disclosed` |
| `escrow_layer_key_registered`（公開釋出鏈） | 本文另帶選填 `seal_kms_key` |
| `POST /v1/admin/escrow/layer-keys` | 選填 `seal_kms_key`；格式不符 400；與另一層現行金鑰同一把 KMS 金鑰 409 |
| `GET /v1/public/escrow-layer-keys` | 另回 `policy`；`keys[]` 另帶 `seal_kms_key` |
| `…/approvals` 回應 | `required` 為現行設定值（不再固定 2） |
| 設定 | `ADRL_ESCROW_RELEASE_MIN_APPROVERS`、`ADRL_ESCROW_SINGLE_APPROVER_DISCLOSED`、`ADRL_ESCROW_CUSTODIAN_MODE` |
