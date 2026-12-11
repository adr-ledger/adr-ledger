# 03 透明日誌、收據、STH、證明（v0.1）


## 1. 日誌

- 一租戶一**邏輯日誌**（`log_id`，`lg_` 前綴），預留年度分片：同租戶同時只有一個 `active` 日誌，凍結者 `frozen`。
- 只增不改：ADR Ledger 對日誌資料表只有「讀」「追加」權限；資料庫層以觸發器拒絕 UPDATE／DELETE／TRUNCATE。
- `seq`：日誌內 0 起算之葉索引，連續無洞。`(log_id, seq)` 為紀錄之 ADR Ledger 端識別。

## 2. 雜湊

```
leaf_hash = SHA-256( 0x00 || leaf_input )
node_hash = SHA-256( 0x01 || left || right )
MTH({})   = SHA-256( "" )                      # 空樹
MTH(D[n]) = RFC 6962 §2.1 定義（k = 小於 n 之最大 2 的冪，左子樹 D[0:k]、右子樹 D[k:n]）
```

### 2.1 leaf_input（日誌項目）

```
leaf_input = JCS(NFC({
  "spec": "adr-ledger/0.1",
  "log_id": "lg_…",
  "seq": <int>,
  "received_at": "<ADR Ledger 時間>",
  "record": { 送件紀錄，原樣 },
  "submission_sig": { "key_id": "ak_…", "alg": "Ed25519", "value": "…" }
}))
```

`record` 中 ADR Ledger 補上之預設值（`late_submission`、`payload_complete`）**不補**：日誌項目保存的是客戶簽署的原樣，預設值只在報表層套用。

## 3. 收據

```json
{
  "payload": {
    "spec": "adr-ledger/0.1",
    "type": "receipt",
    "log_id": "lg_…",
    "seq": 41,
    "tree_size": 42,
    "leaf_hash": "<hex>",
    "record_hash": "<hex>",
    "agent_id": "ag_…",
    "signer_key_id": "ak_…",
    "received_at": "2026-12-08T03:04:05.678Z",
    "mmd_seconds": 10,
    "chain": { "prev": "found", "fork": false },
    "mirrors": []
  },
  "signature": { "key_id": "adrl-<region>-<label>", "alg": "Ed25519", "value": "<base64url>" }
}
```

- 簽章 = Ed25519(ADR Ledger 日誌金鑰, `signing_input("receipt", payload)`)。
- `tree_size = seq + 1`：ADR Ledger 承諾此葉位於任何 `tree_size ≥ seq+1` 之樹的索引 `seq`。v0.1 實作為同步併入（收據發出時已在樹中），但對外承諾仍是 MMD：收據發出後 `mmd_seconds` 內必有涵蓋此葉之 STH。
- `mirrors`：公開鏡像 URL 清單（錨定元件起填入）。

## 4. STH

```json
{
  "payload": {
    "spec": "adr-ledger/0.1",
    "type": "sth",
    "log_id": "lg_…",
    "tree_size": 42,
    "root_hash": "<hex>",
    "timestamp": "2026-12-08T03:04:06.000Z"
  },
  "signature": { "key_id": "…", "alg": "Ed25519", "value": "…" }
}
```

- 發布頻率：日誌有新葉時每 `sth_interval`（預設 1 秒）至多一次；同日誌 STH 之 `tree_size` 與 `timestamp` 皆單調不減。
- 同一 `(log_id, tree_size)` 只簽一次；STH 只增不改。

## 5. 證明

- **inclusion proof**：RFC 6962 §2.1.1 `PATH(m, D[n])`，回傳 `audit_path`（hex 陣列，由葉往根）。驗證演算法採 RFC 9162 §2.1.3.2。
- **consistency proof**：RFC 6962 §2.1.2 `PROOF(m, D[n])`；驗證演算法採 RFC 9162 §2.1.4.2。

## 6. ADR Ledger 簽章金鑰

- `key_id` 格式：`adrl-<region>-<label>`（地區前綴）。
- 公鑰清單：`GET /v1/keys`（`key_id`、`alg`、`public_key`、`not_before`、`not_after`、`fingerprint` = SHA-256(原始公鑰) hex）。
- 開發期為軟體金鑰；正式環境以 HSM／KMS 實作同一 `Signer` 介面，並附許可或 WebTrust CA 簽發之憑證鏈（錨定元件／部署階段）。

## 7. 總樹（此處先定格式）

- 區域總樹之葉 `leaf_input = JCS({"spec":"adr-ledger/0.1","type":"log_head","log_id":…,"tree_size":…,"root_hash":…,"sth_timestamp":…})`，雜湊規則同 §2。
- 總樹根以 RFC 3161 時戳及 OpenTimestamps 錨定；細節於錨定元件增補為 v0.2 前之附錄，不改本檔既有定義。

## 8. v0.1.9 增補：`escrow_sha256`（E1 原文強制加密託管）

- 送件同時帶託管密文且被收下者（02 §3 第 8b 項），日誌項目另帶 `escrow_sha256`（`{spec, log_id, seq, received_at, record, submission_sig, escrow_sha256}`；葉雜湊規則不變，仍為 `SHA-256(0x00 ‖ JCS(日誌項目))`），收據 payload 另帶同值 `escrow_sha256`。
- 未帶託管者兩處皆**不出現**此欄：v0.1.8 以前之日誌項目、收據逐位元不變、照舊驗證。既有驗證器以整個日誌項目重算葉雜湊、以整個 payload 驗收據簽章，無須修改即可驗含此欄者（（服務端實作，未開源） 以 `tools/verifier` 驗證）。
