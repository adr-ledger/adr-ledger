# 純 HTTP（curl）

沒有官方 SDK 的語言照這個範例實作。送件與取證明全部用 `curl` 打 REST API；只有「本地」那一半——組紀錄、每筆主秘密 m 與鹽、`record_hash`、代理人簽章、組證明包——由 `adrl-http.ts`（約 150 行，只用 `@adr-ledger/core`）處理，每一步標了對應的規格章節。

```bash
bash examples/http-curl/run.sh examples/adrl-dev.json [輸出資料夾]
```

| 步驟 | 呼叫 |
|---|---|
| 組＋簽 | `npx tsx examples/http-curl/adrl-http.ts sign <adrl-dev.json> <資料夾> config\|intent\|result` → `<n>-<phase>.envelope.json`、`.original.json` |
| 送件 | `curl -X POST $BASE/v1/records -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' --data-binary @<n>-<phase>.envelope.json` → 201 收據（同一份重送 → 200 同一份收據） |
| 樹根 | `curl -H "authorization: Bearer $TOKEN" $BASE/v1/logs/$LOG/sth`（等 `tree_size` 涵蓋最後一筆；dev ledger 每 500 ms 簽一次） |
| 日誌項目 | `curl … $BASE/v1/logs/$LOG/entries/$SEQ` |
| 包含證明 | `curl … "$BASE/v1/logs/$LOG/proof/inclusion?seq=$SEQ"` |
| 日誌公鑰 | `curl $BASE/v1/keys`（快照；是否屬於 ADR Ledger 以指紋比對為準） |
| 組證明包 | `npx tsx examples/http-curl/adrl-http.ts bundle <adrl-dev.json> <資料夾> <n>-<phase>` |
| 驗證 | `node tools/verifier/dist/adr-verify.mjs <資料夾>/*.original.json <資料夾>/*.bundle.json --trust-key <指紋>` |

鏈頭存在輸出資料夾的 `state.json`；換一個新資料夾＝從頭開新鏈，ledger 會在收據標 `chain.fork`（同一代理人兩個起點）。真實環境請像 SDK 一樣，在送件**前**把完整紀錄與 m 原子寫入自己的資料庫（m 遺失＝該筆無法驗證）。本範例使用 `adrl-dev.json` 的 `httpAgent` 身分，與 SDK 範例的原文庫分開。

**English.** Plain HTTP with curl: `adrl-http.ts` does only the local half (record assembly, per-record secret and salt, `record_hash`, Ed25519 submission signature, proof-bundle assembly), and `run.sh` posts envelopes to `POST /v1/records`, fetches the STH, log entry and inclusion proof with curl, then verifies offline. Use it as the reference for languages without an SDK.
