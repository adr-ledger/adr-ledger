# 04 證明包（proof bundle）v0.1

驗證器之輸入。證明包本身**不含原文與鹽**；原文與鹽由持有人另以「原文包」提出（§7.2）。

## 1. 原文包（持有人提出）

```json
{ "spec": "adr-ledger/0.1", "type": "original", "record": { 完整紀錄 }, "salt": "<base64url，= deriveSalt(m)；不交出 m>" }
```

## 2. 證明包（ADR Ledger 或租戶產出）

```json
{
  "spec": "adr-ledger/0.1",
  "type": "proof_bundle",
  "created_at": "<ADR Ledger 時間>",
  "region": "us",
  "entry": {
    "leaf_input": { 日誌項目（03-log.md §2.1）},
    "leaf_hash": "<hex>"
  },
  "receipt": { 收據（03-log.md §3）},
  "inclusion": { "seq": 41, "tree_size": 1000, "audit_path": ["<hex>", "..."] },
  "sth": { 涵蓋該葉之 STH（03-log.md §4）},
  "consistency": [ { "first": 1000, "second": 5000, "proof": ["<hex>"], "sth": { 較大樹之 STH } } ],
  "timestamps": [ { "sth_tree_size": 1000, "tsa": "<供應商代碼>", "token": "<base64url DER TimeStampToken>", "chain": ["<base64url DER 憑證>"] } ],
  "anchors": [ { "kind": "opentimestamps", "region_head": { 總樹葉與 inclusion }, "ots": "<base64url .ots>", "bitcoin_block_height": 0 } ],
  "keys": {
    "a_log_keys": [ { "key_id": "…", "alg": "Ed25519", "public_key": "…", "not_before": "…", "not_after": "…" } ],
    "agent_key": { "key_id": "ak_…", "alg": "Ed25519", "public_key": "…" }
  },
  "neighbors": { "prev": { 選：前一筆日誌項目與 inclusion }, "next": { 選 } }
}
```

- `timestamps`、`anchors` 於錨定上線前可為空陣列；驗證器此時須報「L2／L3 未提供」而非「通過」。
- `keys` 為快照：ADR Ledger 停業後仍可驗簽。

## 3. 驗證器必須檢查（全部獨立、不經 ADR Ledger）

0. **第一步：比對 ADR Ledger 金鑰指紋**（v0.1.2 增補）。`keys.a_log_keys` 只是快照（ADR Ledger 停業後仍可驗簽），**本身不證明金鑰屬於 ADR Ledger**：任何人都能自產金鑰、自建樹、自簽收據與 STH。驗證器必須內建各地區已知 ADR Ledger 日誌金鑰指紋（SHA-256(原始公鑰) hex）清單；簽章所用金鑰不在清單（正式、非示範者）且使用者未另指定信任指紋（`--trust-key`，指定前須與 ADR Ledger 公開之指紋比對：官網、公開鏡像、證明書）時，「ADR Ledger 金鑰與公開指紋相符」為**必要項之未驗**，結論「無法驗證」，ADR Ledger 簽發一組不得顯示通過。示範（demo）金鑰列於清單只供辨識、不自動信任；明示信任時報告開頭與結論標示「demo 金鑰，不具證據力」。使用者自行指定之指紋，報告必須列出並提醒與 ADR Ledger 公開者比對。
1. 原文包：`jcs-1/nfc` 正規化完整紀錄（完整紀錄本身不含 `record_hash`、`late_submission`）→ 串鹽 → SHA-256 ＝ `entry.leaf_input.record.record_hash`；送件紀錄中除 `record_hash`、`late_submission` 外之每個欄位，必須在完整紀錄中以相同值出現。
2. 代理人簽章：`submission_sig` 以 `keys.agent_key` 驗 `signing_input("submission", record)`。
3. 葉：`SHA-256(0x00 || JCS(leaf_input)) = entry.leaf_hash = receipt.payload.leaf_hash`；收據簽章以 `a_log_keys` 驗。
4. inclusion：`audit_path` 由 `leaf_hash` 算至 `sth.payload.root_hash`；STH 簽章有效；`inclusion.tree_size = sth.payload.tree_size`。
5. consistency（若有）：每段一致性證明成立，串到最大樹。
6. L2：TSA token 之 message imprint ＝ 對應 STH 根；CMS 簽章與憑證鏈有效；時間＝「不晚於」。
7. L3：OTS 證明對比特幣區塊頭成立；6 確認區塊時間＝「不晚於」。

8. 跨證明包（v0.1.2 增補）：同時提供多份證明包時，依 `log_id` 彙整所有簽章已驗之 STH（含 `consistency[].sth`）：同 `tree_size` 不同 `root_hash` → fail（ADR Ledger 分叉證據）；不同大小之間無可驗之一致性證明相連 → 必要項未驗。提供公開鏡像（05-anchoring §4）時，鏡像中 ADR Ledger 簽區域 STH（金鑰須同第 0 項釘選）與證明包之 `region_head.region_root` 同大小不同根 → fail。
9. L3 區塊頭來源（v0.1.2 增補）：比特幣**主網**不得以證明包所附 `bitcoin_headers` 快照為唯一來源（單塊工作量只證明花了多少雜湊）；未自備區塊頭時 L3 為未驗。自備區塊頭須通過主網最低工作量下限，並於內建難度期檢查點表非空時，每塊 nBits 符合所屬期、自檢查點以 prev-hash 連續相連。regtest 僅示範，不具證據力。

每一項輸出 `pass` / `fail` / `not_provided`，總結不得把 `not_provided` 算成 `pass`。

## v0.1.9 增補（E1）

- 證明包格式不變；`entry.leaf_input` 可能多 `escrow_sha256`（03 §8），驗證器照舊以整個日誌項目重算葉雜湊。
- 原文包（§1）仍為 `{record, salt}`：託管密文經代理商自鑰（`owner` 包裝）或依 06-escrow §7.6 釋出取得 `ck` 後，以 core `openEscrowCustodyContent` 解得 `{record, m}`，其 `original` 即本格式。驗證器網頁內建 `/3` 解密為後續工作（本批未做）。

## 4. v0.1.17 增補：客戶端證明包補齊（紀錄永續第一層，2027-01-01）

**純增補**：證明包格式（§2）、驗證規則（§3）、原文包（§1）皆不變；`spec` 識別仍為 `adr-ledger/0.1`。

### 4.1 目的

公開鏡像只放區域層資料（05-anchoring §4），不含租戶樹根。客戶若只持有收據，ADR Ledger 無預警中斷後即無法再取得「該筆 → 租戶 STH → 區域根 → 時戳／比特幣」之證明。本節規定 SDK 於平時把證明包補齊存在客戶本地，使證明鏈不依賴 ADR Ledger 存續。

### 4.2 服務端：`GET /v1/logs/{log_id}/proof/bundle?seq=<n>`（租戶權杖、唯讀）

- 回 `{ bundle, summary }`。`bundle` 為 §2 證明包，組裝方式與證明書所附者相同（06-certificate §3）：以涵蓋該葉之**最小** STH 為基準、附 inclusion；再以 consistency 接到「第一個已蓋 RFC 3161 時戳之 STH」與「第一個併入區域總樹且有 OTS 紀錄之 STH」；`timestamps[]` 為該鏈上所有時戳；`anchors[]` 至多一筆（已確認者優先），含 `region_head`（05-anchoring §2.1）、`.ots`、`bitcoin_headers` 快照與 `status`。
- `summary`：`{ seq, sth_tree_size, timestamped, anchor_status }`（`anchor_status`：`null`｜`pending`｜`bitcoin_unconfirmed`｜`confirmed`），僅供客戶端排程參考，不屬證明包。
- 葉尚未被任何 STH 涵蓋（MMD 內）或查無此葉 → 404 `not_found`；缺 `seq` → 400；非本租戶之 `log_id` → 404。錨定未設定時 `timestamps`、`anchors` 為空陣列（驗證器照 §2 報「未提供」）。
- 同一證據狀態下回應內容相同；錨定成熟（時戳、OTS 確認）後再取得者較完整。

### 4.3 SDK 行為（TS `proofBackfill`／Python `proof_backfill`，預設開）

1. **觸發**：開啟後延遲一次（預設 60 秒）、之後每日一次（預設）；選用：每隔 `sthPollMs` 查租戶最新 STH，`tree_size` 變大即觸發；亦可手動呼叫 `backfillProofs()`／`backfill_proofs()`。
2. **對象**：本地原文庫中已送達（有驗過之收據）之紀錄，且 (a) 尚無補齊列；或 (b) 前次失敗、距上次檢查 ≥ 10 分鐘、失敗未達 30 次；或 (c) 已存證明包但錨定未 `confirmed`、距上次檢查 ≥ 10 分鐘、送達後未逾 `upgradeWindowDays`（預設 14 日）。每輪依本地 `local_id` 遞增分頁（每頁 `batchSize`，預設 100；同一輪每筆至多處理一次），至多 `maxPerPass`（預設 5000）筆，其餘留待下一輪。
3. **取得**：§4.2 端點；服務端回 404 時改取 inclusion proof＋最新 STH（`/v1/logs/{log_id}/proof/inclusion`，組成 `timestamps`／`anchors` 為空之證明包，`source: 'inclusion'`）；其亦 404 者視為「尚未涵蓋」，不記失敗。
4. **本地先驗（存入前，必須全過）**：① `entry.leaf_input` 與依本地所存簽署送件（送達之變體）及收據重建之日誌項目 JCS 相同；`entry.leaf_hash`＝收據 `leaf_hash`＝`SHA-256(0x00 ‖ JCS(leaf_input))`；`receipt` 與本地收據 JCS 相同。② `sth` 及每段 `consistency[].sth` 屬同一 `log_id`，以釘選之 ADR Ledger 日誌金鑰驗章；inclusion 算到 `sth.root_hash`；consistency 依大小遞增首尾相接且成立。③ `timestamps[].sth_tree_size` 必在上述 STH 鏈上。④ 每個 `anchors[].region_head.leaf_input` 為 `type: "log_head"`、同 `log_id`，其 `(tree_size, root_hash)` 等於鏈上某一 STH；`leaf_hash` 重算相符；區域 inclusion 算到 `region_root`。⑤ `keys.a_log_keys` 中與釘選金鑰同 `key_id` 者公鑰必須相同；`keys.agent_key` 與本代理人金鑰同 `key_id` 者公鑰必須相同。RFC 3161 符記與 OTS 證明本身不在 SDK 驗證（需信任錨與比特幣區塊頭），由驗證器依 §3 第 6、7、9 項驗。
5. **保存**：通過者以 JCS 文字存入原文庫表 `proof_bundles`；既有較完整者不覆寫（完整度：`bundle` 來源 ＞ `inclusion` 來源；錨定 `confirmed` ＞ `bitcoin_unconfirmed` ＞ `pending` ＞ 無；同錨定時有時戳者較完整）。未通過者不存，記 `attempts`、`last_error`，發事件 `proof_backfill_error`。
6. **隔離**：補齊只讀 ADR Ledger，不取記錄鎖、不影響送件與 fail-closed 判斷、不改斷路器；斷路器開啟、ADR Ledger 不可用或 401／403 時該輪停止。任何錯誤不拋入代理人程式（回報於 `ProofBackfillReport` 與事件）。不支援補齊之原文庫後端（未實作 `proofCandidates` 等方法）自動停用。

### 4.4 本地儲存欄位（原文庫表 `proof_bundles`，兩語言相同；原文庫格式字串仍為 `adr-ledger-store/1`）

| 欄位 | 型別 | 說明 |
|---|---|---|
| `record_hash` | TEXT PK | 紀錄指紋 |
| `log_id`、`seq` | TEXT、INTEGER | 收據所載 |
| `bundle` | TEXT／NULL | §2 證明包之 JCS 文字；尚無（每次皆失敗）為 NULL |
| `source` | TEXT／NULL | `bundle`（§4.2 端點）｜`inclusion`（舊服務，僅 inclusion＋STH） |
| `sth_tree_size` | INTEGER／NULL | 證明包基準 STH 大小 |
| `timestamped` | INTEGER | 1＝`timestamps[]` 非空 |
| `anchor_status` | TEXT／NULL | 最佳 `anchors[].status` |
| `fetched_at`、`checked_at` | TEXT | 最近一次存入／最近一次檢查（ISO 8601 UTC） |
| `attempts`、`last_error` | INTEGER、TEXT | 連續失敗次數與最後錯誤（成功存入後歸零） |

### 4.5 驗證器

本地補齊之證明包即 §2 格式，驗證器不需任何修改：`adr-verify <record>.original.json <record>.bundle.json`（SDK `exportAll` 另寫 `<record_hash>.bundle.json`；`exportEvidence` 另附 `proof_bundle`）。ADR Ledger 已不存在時，驗證器以內建指紋或使用者自公開鏡像、官網、證明書取得之指紋驗 ADR Ledger 金鑰（§3 第 0 項），以自備比特幣區塊頭驗 L3（§3 第 9 項）。
