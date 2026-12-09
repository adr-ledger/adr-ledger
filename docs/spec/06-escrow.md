# 06 原文加密託管（escrow）v0.1 增補（2026-12-08）

> 增補文件：只新增格式與路徑，不改 01–05 任何既有定義（openapi.yaml 開頭已預告「後續批次新增 escrow 路徑」）。依。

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
- 撤銷與上傳以同一把租戶＋金鑰之交易級 advisory lock 串行：撤銷提交後不會再有任何封在該鑰的上傳被收（服務端以並行上傳＋撤銷注入測試驗證）。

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
