# 02 送件、代理人簽章、收件驗證（v0.1）


## 1. 信封

`POST /v1/records`，`Authorization: Bearer <tenant api token>`（開發期；正式環境另加 mTLS）。

```json
{
  "record": { "...送件紀錄（01-record.md §2.1）..." },
  "signature": { "key_id": "ak_…", "alg": "Ed25519", "value": "<base64url 64 bytes>" }
}
```

信封 `additionalProperties: false`。

## 2. 簽章輸入（所有簽章共用的網域分隔）

```
signing_input(kind, obj) = UTF-8("adr-ledger/0.1/" + kind + "\n") || JCS(NFC(obj))
```

| kind | 簽署者 | obj |
|---|---|---|
| `submission` | 代理人金鑰（客戶持有） | 送件紀錄 |
| `receipt` | ADR Ledger 日誌金鑰 | 收據 payload |
| `sth` | ADR Ledger 日誌金鑰 | STH payload |

演算法 v0.1 只有 `Ed25519`（RFC 8032，純 Ed25519，非 prehash）。公鑰為 32 bytes 原始值。

## 3. 收件驗證順序與錯誤碼

ADR Ledger 依下列順序檢查，第一個失敗即回應，**不寫入任何東西**：

| # | 檢查 | HTTP | `error` |
|---|---|---|---|
| 1 | Bearer token 有效 | 401 | `unauthorized` |
| 2 | 信封與送件紀錄符合 schema（含 phase 專屬欄位、禁止鹽與保留欄位） | 422 | `schema_invalid`（附 `details`） |
| 3 | `tenant_id` 等於 token 所屬租戶 | 403 | `tenant_mismatch` |
| 4 | `home_region` 等於本服務地區 | 422 | `wrong_region` |
| 5 | 選用明文欄位已由租戶開啟 | 422 | `optional_field_disabled` |
| 6 | `agent_id` 屬本租戶且未停用 | 403 | `unknown_agent` |
| 7 | `signature.key_id` 屬該代理人且狀態 active | 403 | `unknown_key` / `key_revoked` |
| 8 | Ed25519 簽章驗證通過 | 422 | `bad_signature` |
| 8a | （v0.1.2；v0.1.4 定稿修訂）當事人標籤與登記相符：`vendor_id` 若有，必須等於租戶登記之 `vendor_id`（租戶未登記廠商者不收任何 `vendor_id`）；代理人登記有 `serves_party_id` 者，對應欄位（`dp_…`→`deployer_id`、`vd_…`→`vendor_id`）**若有，必須為同一代碼**；**缺漏者照收**，並由 ADR Ledger 依代理人登記推定（見下「推定」），不改動簽章紀錄；代理人未登記服務對象而租戶登記有 `deployer_id` 者，`deployer_id` 若有必須等於之 | 422 | `party_tag_mismatch`（只在標了**不符**之代碼時；附 `details.problems[]`） |
| 8b | （v0.1.9，E1 原文強制加密託管；06-escrow §7.3）信封可另帶 `escrow`（`adr-escrow/3`）與 `escrow_sha256`，兩者同進同出。服務 `ADRL_ESCROW_CUSTODY=required` 且租戶非 `hash_only` 而未帶 → `escrow_required`；只帶一個或形狀不符 → `schema_invalid`；`escrow_sha256` ≠ SHA-256(JCS(escrow)) → `escrow_hash_mismatch`；header 之租戶／代理人／`record_hash` 與紀錄不同 → `escrow_mismatch`；`release*` 包裝不是封給現行登記之 ADR Ledger 層／保管方層金鑰 → `escrow_layer_key_unknown`。通過者與日誌項目同一交易寫入 | 422 | 如左 |
| 8c | （v0.1.19，免費開發者層；06-escrow §7.17.3，只適用 `basis = free_developer_tier` 之 `hash_only` 租戶）已停收 → `intake_suspended`（403）；帶 `escrow`／`escrow_sha256` → `escrow_not_offered`（422，不寫入）；每分鐘超過 `ADRL_FREE_TIER_RATE_PER_MIN` → `rate_limited`（429，`Retry-After`） | 403／422／429 | 如左 |
| 9 | 同租戶日誌已有相同 `record_hash`：送件紀錄與簽章逐位元相同→**回原收據**（HTTP 200）；不同→ | 409 | `record_hash_conflict` |
| 10 | 寫入（交易）失敗、資料庫不可用 | 503 | `unavailable`（附 `Retry-After`） |

成功：HTTP 201，回收據（03-log.md §3）。

第 8a 項之推定（v0.1.4，收尾後續版本 -12-09）：合作對象接受邀請後，共享代理人送件缺對方代碼時，ADR Ledger 照收並記一筆推定（`ledger.party_inferences`：`seq`、`field`、`party_id`、`basis: "agent_registration"`；只增不改）。推定只依**收件當時**之代理人登記；紀錄本身（客戶簽章之內容）不補寫代碼。各處標示方式：

| 位置 | 標示 |
|---|---|
| `POST /v1/records` 回應（201／200 重送）、`GET /v1/records/{record_hash}` | 收據旁另附 `party_inferred: "agent_registration"`、`inferred_party: {field, party_id, label: "推定（依代理人登記）"}`；**收據本身（簽章物件）格式不變** |
| 後台紀錄列表、調閱結果（05-console §1） | 同上兩欄；`vendor_id`／`deployer_id` 仍照紀錄原文（缺漏者為 `null`） |
| 連續性報表（05-console §3） | 每個代理人 `party_inferred: {label, count, seqs[], note?}`；報表聲明載明「推定」之意義 |
| 存證證明書（06-certificate） | `subject.records[]` 該筆附上兩欄、HTML／PDF 標「推定」；`entitled_parties[].relation` 加 `deployer_id_inferred`／`vendor_id_inferred`；覆蓋聲明母體以推定之代碼比對（與同代碼之標記紀錄同一母體），`exclusions` 列「當事人代碼為推定之紀錄」 |

寫入推定失敗（資料庫不可用）時回 `503 unavailable`；客戶以同一份送件重送取得原收據，ADR Ledger 於重送時補寫推定（冪等）。

第 8a 項之效果（v0.1.2）：紀錄上之 `vendor_id`／`deployer_id` 只能是 ADR Ledger 已登記之當事人，不能由送件方單方標成他人；後台 co_client 可見範圍改以代理人登記之服務對象判定（05-console §1），標籤只作顯示。v0.1.1 以前已收之紀錄不受影響（不重驗）。

## 4. 去重與重送

- 去重鍵：(`log_id`, `record_hash`)。因每筆有獨立鹽，相同 `record_hash` 必為同一筆之重送。
- 重送一律安全：ADR Ledger 回傳**同一份**收據（同 `seq`、同 `received_at`、同簽章位元組）。
- 交易未提交前斷線：不配發 `seq`，客戶重送取得新 `seq`。交易已提交但回應遺失：重送取回原收據。SDK 必須以同一份送件重試，不得重新產生鹽。

## 5. 鏈狀態（不拒收，只標示）

ADR Ledger 對每筆檢查 `prev_hash`，結果寫入收據 `chain`：

| `chain.prev` | 意義 |
|---|---|
| `genesis` | `prev_hash` 為 64 個 `0` |
| `found` | 本日誌已有該 `record_hash`，且屬同一 `agent_id` |
| `foreign` | 本日誌已有該 `record_hash`，但屬其他代理人 |
| `not_yet_seen` | 收件時尚未收到前一筆（亂序、離線補送、或前一筆從未送達） |

`chain.fork = true`：收件時已有其他紀錄宣稱同一前一筆（同代理人兩筆 `prev_hash` 相同，或兩筆 genesis）。

## 6. 時間

- `received_at` 由 ADR Ledger 於寫入交易內產生，且**同一日誌內隨 `seq` 單調不減**（若系統時鐘倒退，取前一筆之 `received_at`）。
- 毫秒精度；資料庫存放之值與收據簽章字串必須逐字一致（實作以字串為正本，另存 `timestamptz` 供查詢）。

## 7. v0.1.9 增補：送件信封之託管欄（E1）

- 信封除 `record`、`signature` 外，可另帶 `escrow`、`escrow_sha256`（`schemas/0.1.9/envelope.schema.json`，`dependentRequired` 兩者同進同出；`schemas/envelope.schema.json`、`schemas/0.1.6/` 凍結檔不變）。代理人簽章仍只簽送件紀錄；密文由收據與日誌項目之 `escrow_sha256` 承諾（03 §2、§3）。
- 送件本體上限：信封（`record`＋`signature`）仍為 64 KiB；含密文之整個請求上限 1 MiB。
- 去重（§4）：重送必須連 `escrow_sha256` 一併相同（無↔無或同值），否則 409 `record_hash_conflict`。
