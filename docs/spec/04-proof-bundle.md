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
