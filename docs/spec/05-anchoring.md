# 05 時戳與錨定（L2 RFC 3161、L3 OpenTimestamps、公開樹根鏡像）v0.1 附錄

> 錨定元件增補（2026-12-08）；§2.2 租戶後台增補（v0.1.1）；§4 keys.json 與推送遠端（v0.1.7，2026-12-10 鏡像批）。依 03-log.md §7「細節於錨定元件增補為 v0.2 前之附錄，不改本檔既有定義」。本檔不改 01–04 任何既有定義，只補錨定元件產出之格式。
> 實作：`packages/anchor-verify`（純函式驗證，瀏覽器可用）、ADR Ledger 錨定服務（不開源）。

## 1. L2：RFC 3161 時戳

### 1.1 送什麼

| 欄位 | 值 |
|---|---|
| 被蓋對象 | 租戶 STH（03-log §4）之 `root_hash`；區域總樹 STH（本檔 §2）之 `root_hash` |
| `messageImprint.hashAlgorithm` | SHA-256（OID 2.16.840.1.101.3.4.2.1，參數 NULL） |
| `messageImprint.hashedMessage` | `root_hash` 之 32 bytes（樹根本身已是 SHA-256 值，不再雜湊一次） |
| `nonce` | 每次 64 bits 隨機；回應之 nonce 必須相同 |
| `certReq` | TRUE（要求 TSA 附簽章憑證） |
| `reqPolicy` | 依供應商合約（設定檔 `policy`，選填） |

頻率：每 `sth_interval`（預設 10 秒）對每個成長過的租戶日誌之最新 STH 送一次；區域總樹每次發布（預設每小時）也送一次。

### 1.2 收到時必驗（服務端，驗不過＝該 TSA 失敗、換下一家）

1. PKIStatus 為 granted／grantedWithMods；
2. token 為 CMS SignedData、eContentType = id-ct-TSTInfo；
3. messageImprint 等於送出之樹根；
4. nonce 等於請求；
5. signedAttrs：content-type、message-digest（＝SHA-x(TSTInfo DER)）、ESS signing-certificate(-v2) 綁定簽章憑證；
6. 簽章（RSA PKCS#1 v1.5／PSS、ECDSA P-256/384/521）；
7. 簽章憑證 EKU 含 id-kp-timeStamping；
8. 憑證鏈連到該供應商設定之信任錨，**以 genTime 判斷效期**（符記在 TSA 憑證到期後仍有效，只要簽發時有效）；
9. |genTime − 本機時鐘| ≤ `max_clock_skew_ms`。
撤銷狀態（CRL／OCSP）離線不查，報告明示「未查撤銷狀態」。

### 1.3 備援與缺口

- 設定檔 `tsa.chains.<region>` 為有序清單：主 → 備援 → 第三道。依序嘗試，第一個成功即停，所有嘗試（供應商、錯誤碼、耗時）記在該筆紀錄 `attempts`。
- 錯誤碼：`timeout`、`network`、`http_status`、`rejected`、`bad_response`、`verify_failed`、`clock_skew`。
- 全部失敗 → 該 STH 記一次 `tsa_all_failed` 缺口事件（L2）；只要它仍是該日誌最新 STH，之後每個週期重試（不再重複記事件），以免不活躍日誌一直沒有時戳；被更大 STH 取代者不補蓋（大樹涵蓋之）。之後第一次成功記 `tsa_recovered`（`gap_started_at`；`missed`＝始終未取得時戳之 STH 數）。收件服務不受影響（錨定服務是獨立程序）。
- production 模式啟動條件（plan 待決 #7 裁決）：該地區主 TSA 必須有 `contract_ref` 且非公開免費端點；`dev_only`（FreeTSA）不得出現在鏈中；公開免費端點只能在第 3 位以後；每家須有信任錨；不得用記憶體儲存或 regtest。任一不符即拒絕啟動。
- 增補（v0.1.6，2026-12-10 部署批；不影響符記格式與驗證）：主 TSA 合約完成前，設定 `tsa.interim_public_primary`（`approved_by`、`approved_at` 皆須填）時，公開免費端點可為主與備援（鏈至少兩家；`dev_only` 仍禁止；非公開者仍須 `contract_ref`）。供應商可設 `min_interval_ms`：間隔內不送請求、該家不列入 `attempts`。

### 1.4 證明包 `timestamps[]`（04 §2，格式不變）

`{ "sth_tree_size", "tsa": "<設定檔供應商 id>", "token": "<base64url DER TimeStampToken>", "chain": ["<base64url DER 憑證>", …] }`
`chain` 為 token 內附之憑證；驗證器以**自己的**信任錨判斷（不得信任證明包自帶之根）。

## 2. 區域總樹（總樹）

- 葉：03-log §7 之 `log_head`（`spec`、`type`、`log_id`、`tree_size`、`root_hash`、`sth_timestamp`），雜湊規則同 03 §2。
- 每次發布前，把「自上次併入後又成長」的各租戶最新 STH 加為新葉（依 `log_id` 排序），只增不改。
- 區域總樹 STH：

```json
{
  "payload": { "spec": "adr-ledger/0.1", "type": "region_sth", "region": "tw", "tree_size": 3, "root_hash": "<hex>", "timestamp": "<ADR Ledger 時間>" },
  "signature": { "key_id": "adrl-tw-anchor", "alg": "Ed25519", "value": "<base64url>" }
}
```

  簽章 = Ed25519(`signing_input("log_head", payload)`)（`SignatureKind` 之 `log_head`，與租戶 `sth` 分域；`payload.type` 另為 `region_sth`）。
- 相鄰兩版區域 STH 附 consistency proof（03 §5 演算法）。

### 2.1 證明包 `anchors[].region_head`（與驗證器協定之格式）

```json
{
  "leaf_input": { "spec": "adr-ledger/0.1", "type": "log_head", "log_id": "lg_…", "tree_size": 42, "root_hash": "<hex>", "sth_timestamp": "<ADR Ledger 時間>" },
  "leaf_hash": "<hex>",
  "inclusion": { "index": 1, "tree_size": 3, "audit_path": ["<hex>"] },
  "region_root": "<hex，OTS 承諾此值>",
  "region_sth": { 上列簽章區域 STH（驗證器可另驗 ADR Ledger 簽章；驗證器 v0.1 未用） }
}
```

只有「本身被併入總樹」的租戶樹大小才有 region_head；較小的 STH 以證明包 `consistency` 連到被併入的那一版。

### 2.2 保管紀錄鏈頭葉 `custody_head`（v0.1.1）

租戶後台之保管紀錄（05-console §2，調閱、爭議保全通知、證明書申請、託管下載等事件之雜湊鏈）其鏈頭也併入區域總樹，使調閱歷程與紀錄日誌一樣取得外部時戳（L2）與比特幣錨定（L3）：

```json
{ "spec": "adr-ledger/0.1", "type": "custody_head", "log_id": "lg_…", "size": 12, "head_hash": "<hex，最後一筆事件之 event_hash>", "recorded_at": "<最後一筆事件之 ADR Ledger 時間>" }
```

- 葉雜湊同 03 §2（`SHA-256(0x00 ‖ JCS(葉))`）；與 `log_head` 葉以 `type` 區分，`log_head` 之查找（`regionHeadProof`、`anchoredHeads`）只取 `type = log_head`。
- 每次區域總樹發布：先依 §2 加入成長過的 `log_head`，再依 `log_id` 排序加入「自上次併入後又成長」的 `custody_head`（`size` 只增）。來源介面 `CustodyHeadSource.latestCustodyHeads()`；接 ADR Ledger 服務資料庫用 `PgCustodyHeadSource`（讀 `ledger.custody_heads` 與最後一筆 `ledger.custody_events`，唯讀）。
- v0.1.2：**ADR Ledger 停機紀錄**與**託管存取事件**改以保管事件寫入租戶保管鏈（`a_outage_recorded`、`escrow_access`／`escrow_downloaded`，05-console §2），由本葉涵蓋，不另設葉型。選擇理由：停機雖屬地區層級，但影響的是各租戶之連續性報表與證明書；寫入每個租戶鏈即由既有 `custody_head` 錨定，驗證器與錨定服務不需新增葉型（`log_head`／`custody_head` 兩型不變）。代價為每次登錄停機寫入 N 個租戶鏈（同一交易，依 `log_id` 排序加鎖）。
- 公開鏡像仍只有區域層資料（不含 `log_id`、鏈頭）。證明書於 `custody.anchored_head` 附該葉之區域包含證明、區域根時戳與 OTS（06-certificate §6）；驗證方式同 §2.1（`verifyInclusionHex` → `region_root` → TSA／OTS）；`adr-verify` 自 v0.1.2 起於證明書輸入內建此項（檢查組「調閱歷程鏈頭錨定」：`custody.head`、`custody.tsa[i]`、`custody.ots`；另核對鏈頭與 `head_after_issuance`、調閱歷程中同序號事件之 `event_hash`）。
- 唯讀查詢（ADR Ledger 錨定服務內部介面）：`RegionReader`（自儲存重建總樹並核對每一版區域 STH）`.logHeadProof`／`.custodyHeadProof`／`.anchoredLogSizes`／`.anchoredCustodyHeads`、`anchorsForLogHead`、`stampedLogSizes`、`regionTimestamps`、`regionOts`、`gapsForLog`。

## 3. L3：OpenTimestamps

- 提交：對區域總樹根 `d`（32 bytes）比照官方 `ots stamp`：`append(16 bytes 隨機 nonce) → sha256` 得 `m`，`POST <calendar>/digest`（body = `m`），把各日曆回傳之 timestamp 合併於 `m` 之下；`.ots` 檔頭之檔案雜湊 = `d`（SHA-256）。至少 `min_successful_submissions` 家成功，否則記 `ots_submit_failed`（L3 缺口），之後每次 `tickOts` 重試，成功記 `ots_submit_recovered`。
- 升級：對每個 pending 證明 `GET <calendar>/timestamp/<hex(commitment)>`；**只連設定檔列出的日曆**（遭竄改之 `.ots` 不能讓服務去連任意網址）。每次升級為新版本列，不覆寫。
- 確認：出現比特幣證明（高度 H）後，向區塊頭來源取 H…H+5 共 6 個區塊頭，離線驗證通過才標 `confirmed`，並把 6 個區塊頭快照存下。逾 `otsOverdueMs`（預設 12 小時）仍 pending 記一次 `ots_upgrade_overdue`。
- **「不晚於」時間**：第 6 個確認區塊（H+5）之區塊時間；報告同時列出含證明之區塊（H）時間。
- 證明包 `anchors[]` 增補欄位（選用）：`"bitcoin_headers": { "<高度>": "<80 bytes 區塊頭 hex>" }`、`"status"`。驗證器可採用使用者自備的區塊頭取代快照。

### 3.1 離線驗證 `.ots`

1. 解析（魔術字頭、版本 1、檔案雜湊運算）；檔案雜湊 ＝ 預期摘要。
2. 沿運算樹（sha1／ripemd160／sha256／keccak256／append／prepend／reverse／hexlify）算到每個證明。
3. 比特幣證明：該處訊息 ＝ 區塊頭第 36–68 bytes（merkle root，內部位元組序）；區塊頭 PoW 合格（主網上限 0x1d00ffff）。
4. 確認數：自 H 起以 prev-hash 相連且 PoW 合格之區塊頭數；≥ 6 才算通過（或呼叫端提供可信之鏈頂高度）。
5. 區塊頭來源（驗證函式本身不連網）：自有 Bitcoin Core（`bitcoin-cli getblockhash H`、`getblockheader <hash> false`），或公開 API（Blockstream Esplora：`GET /api/block-height/H`→hash、`GET /api/block/<hash>/header`），建議兩來源交叉比對；或證明包內附快照。單一區塊頭的 PoW 只是基本檢查，不能取代可信來源。

## 4. 公開樹根鏡像（`adrl-mirror/1`）

靜態目錄，可直接放任何物件儲存、網頁伺服器或 Git 倉庫（`mirror.git_commit: true` 時每次發布一個 commit）。**只放區域層資料**：不含租戶 `log_id`、租戶樹大小或樹根。

```
index.json                          { format, region, latest_tree_size, latest: <路徑>, keys: "keys.json", updated_at }
keys.json                           { format, keys: [ { key_id, alg, public_key(base64url), fingerprint, purpose: "region_sth" | "log", key_protection } ] }
regions/<region>/latest.json        同最新之 sth 檔
regions/<region>/sth/<12 位補零 tree_size>.json
    { format, region_sth, consistency: {first, second, proof[]} | null,
      timestamps: [ { tsa, token, chain[], gen_time } ], ots: { path, meta } | null }
regions/<region>/ots/<12 位>.ots    .ots 原始位元組（升級時就地更新；歷史在 Git）
regions/<region>/ots/<12 位>.json   { format, region, tree_size, root_hash, status, calendars_ok, bitcoin, version, updated_at }
regions/<region>/gaps/<YYYY-MM>.jsonl  區域層缺口事件（L2 區域根時戳失敗、L3 提交失敗／恢復／逾時）
```

- 檔案以「寫暫存檔→rename」原子寫入。
- **keys.json（v0.1.7 增補，只新增）**：每列另載 `fingerprint`（原始 32 位元組公鑰之 SHA-256，小寫十六進位，同 core `keyFingerprint`）；除區域總樹金鑰（`purpose: "region_sth"`）外，另列該地區之日誌金鑰（`purpose: "log"`，即收據、租戶 STH、證明書所用之 ADR Ledger 金鑰），使鏡像成為 ADR Ledger 金鑰指紋三個公布處之一（官網 `/keys/`、公開鏡像、證明書）。驗證器：區域 STH 只以 `region_sth` 金鑰驗章（缺 `purpose` 視為 `region_sth`，相容 v0.1.6 以前之鏡像）；`fingerprint` 與公鑰重算不符 → 該檔不採用並列為問題。`key_protection` 同 06-certificate §1（v0.1.5），只供閱讀。
- 推送遠端（v0.1.7 起實作）：只推已 commit 之內容（同一 commit 推到每個遠端）；git 遠端一律不 force（遠端歷史分岔＝事故，拒推並告警）；靜態檔遠端（HTTP PUT）依序上傳 `keys.json` → 資料檔 → `regions/<region>/latest.json` → `index.json`，讀者依 `index.json` 取檔不會遇到尚未上傳之檔。推送失敗不影響錨定，記於推送器之 `events.jsonl`（`mirror_publish_failed`／`mirror_publish_recovered`，含 `gap_started_at`、`missed`）。至少兩個不同營運者之位置；台灣區之位置公布於官網 `/keys/`（https://adrledger.com/keys/）。

## 5. 缺口事件（連續性報表讀取）

```json
{ "event_id": "<uuid>", "layer": "L2|L3", "type": "tsa_all_failed|tsa_recovered|ots_submit_failed|ots_submit_recovered|ots_upgrade_overdue",
  "region": "tw", "subject": { "type": "log_sth", "log_id", "tree_size", "root_hash" } | { "type": "region_sth", "region", "tree_size", "root_hash" },
  "occurred_at": "<ADR Ledger 時間>", "gap_started_at"?, "missed"?, "attempts"?: [ { tsa, ok, error_code, message, started_at, duration_ms } ], "detail"? }
```

讀取介面：`AnchorStore.listGaps({from, to, layer, log_id})`；彙總：`gapReport(store, filter)` → 每層 `failures`、`recoveries`、`overdue`、`missed_subjects`、`longest_gap_ms`、`open_since`。

## 6. 給驗證器的函式

`@adr-ledger/anchor-verify`（純 TypeScript，無 Node 內建模組，同步，可打包進網頁）：

- `verifyTimestampToken(token, expectedDigest, { trustAnchors?, extraCerts?, expectedNonce?, hashAlg? })` → `{ status: pass|fail|indeterminate, checks{…}, genTime, serialHex, tsaSubject, chainSubjects, errors[], warnings[] }`；沒有信任錨或鏈止於非信任根 → `indeterminate`（不得當通過）。
- `verifyOts(ots, digest, headers?, { minConfirmations=6, tipHeight?, network='mainnet' })` → `{ status: pass|fail|pending|indeterminate, attestations[…], earliestBlockTime, earliestFinalityTime, errors[], warnings[] }`。
- 驗證器介面轉接器：`Rfc3161TimestampVerifier`（實作 `TimestampVerifier`，內建信任錨 DigiCert Trusted Root G4、FreeTSA；可加 `extraTrustAnchors`）、`OtsAnchorVerifier`（實作 `AnchorVerifier`；`network: 'regtest'` 僅供示範，報告標示不具證據力）。
