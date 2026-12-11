# 高風險動作逐筆確認：AI 訂票代理人

付款、訂購、刪除等高風險動作，AI 執行前先請使用者逐筆確認；確認紀錄寫入 ADR Ledger，驗證器與證明書據以呈現「這筆是否經逐筆確認、怎麼確認、確認的內容和實際執行的參數是否一致」。用的是 SDK 的 `requireConfirmation`（Python：`require_confirmation`）。

```bash
npx tsx examples/confirm-booking/agent.ts examples/adrl-dev.json [輸出資料夾] --answer yes      # 確認 → 訂票
npx tsx examples/confirm-booking/agent.ts examples/adrl-dev.json --answer no                   # 拒絕 → 不訂票、照樣記錄
npx tsx examples/confirm-booking/agent.ts examples/adrl-dev.json --answer edited               # 畫面金額與實付不同 → 不訂票
npx tsx examples/confirm-booking/agent.ts examples/adrl-dev.json --answer timeout              # 沒回應 → 逾時、不訂票
```

流程：

1. 模型（照腳本）提出 `book_ticket` 工具呼叫；回應物件帶請求編號（模擬 Anthropic SDK 的 `_request_id`）。
2. SDK 依**實際要執行的參數**產生確認內容（金額、幣別、對象、工具、摘要）並算出綁定雜湊，呼叫確認回呼（範例以 `--answer` 模擬使用者）。
3. 確認通過且畫面內容與參數相符 → 記 intent（明文 `approval_kind: ui_confirmation`、`human_in_loop: approved_this_action`、`error_correction_offered: confirm_step`；確認紀錄在雜湊欄位 `confirmation_*`）→ 以 `confirmed.parameters` 訂票 → 記 result。
4. 拒絕、逾時、回呼出錯、畫面內容與參數不符 → **不訂票**，照樣記 intent（確認結果）與 `not_executed`。ADR Ledger 連不到時，確認過的付款仍依 fail-closed 擋下。

驗證器報告多一組「6. 逐筆確認」（明文申報與確認紀錄相符、確認畫面內容與執行參數相符）與「上游請求編號」清單。介面確認不等於授權：確認紀錄不寫入授權欄位（`approver_id`、`grant_ref`…），證明書也不會把它說成授權。

測試（`node examples/run-tests.mjs`）：確認 → 執行一次、驗證器「一致」且逐筆確認兩項 ✓、上游請求編號列出；拒絕、畫面金額不符 → 訂票 API 0 次、紀錄齊全；ledger 連不到 → 確認過的付款仍被擋。

**English.** Per-action confirmation for a booking agent: before paying, the SDK (`requireConfirmation`) builds the confirmation content from the parameters that will actually run, binds it with a hash, and calls your confirmation callback. Approved and matching → record intent (plaintext `ui_confirmation`, details in the hashed `confirmation_*` fields) → book with `confirmed.parameters` → record result. Rejected, timed out, callback error, or shown content ≠ executed parameters → not executed, still recorded. A UI confirmation is not an authorization and is never recorded as one. The verifier adds group "6. per-action confirmation" and lists upstream request ids.
