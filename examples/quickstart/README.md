# 快速上手：第一筆紀錄＋驗證

```bash
# 終端機 1（repo 根目錄）
npm install && npm run build:all
npm run dev-ledger --prefix examples
# 終端機 2（repo 根目錄）
npx tsx examples/quickstart/first-record.ts examples/adrl-dev.json
node tools/verifier/dist/adr-verify.mjs examples/adrl-quickstart-out/*.json --trust-key <adrl-dev.json 的 ledgerKeyFingerprint>
```

`first-record.ts` 依序：

1. `LedgerClient.open(...)`：原文庫（SQLite）放在 `examples/.adrl-stores/<agent_id>.sqlite`——完整紀錄與每筆主秘密只存在這裡
2. `recordConfig(...)`：模型、提示詞、工具清單、捕捉政策（只送雜湊）
3. `recordIntent(...)`：動作前，同步拿到收據 `seq`
4. `attestHeaders(intent)`：`X-Attest-Record`、`X-Attest-Seq`，帶進對外動作
5. `recordResult(intent, ...)`：動作後
6. 匯出 `*.original.json`（完整紀錄＋鹽，不含主秘密）與 `*.bundle.json`（收據、包含證明、簽章樹根）

驗證器結論：`一致（demo 金鑰，不具證據力）`，exit 0。intent 與 result 要帶同一個 `trace_id`，否則「設定／輸入／輸出串接」的「同一 trace」為必要項未驗，結論會是「無法驗證」。

**English.** Start the dev ledger, run `first-record.ts` (config → intent with a synchronous receipt → attest headers → result), then verify the exported originals and proof bundles offline with `adr-verify --trust-key <demo fingerprint>`; expected verdict: consistent (demo key, not evidence). Give the intent and its result the same `trace_id`, otherwise the verdict is "unverifiable".
