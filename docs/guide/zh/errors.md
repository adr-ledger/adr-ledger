---
title: 錯誤碼
nav: 錯誤碼
description: ADR Ledger 錯誤碼總表：送件 API 的檢查順序與錯誤、後台 API 錯誤、SDK 例外、MCP 攔截器 -32050、驗證器結束碼，以及每一種該怎麼處理。
group: reference
order: 110
lede: 送件 API 依固定順序檢查，第一個失敗就回應、不寫入任何東西。錯誤一律是 JSON：{"error": "<代碼>", "message": "…", "details": …}。
---

## 送件 API（POST /v1/records） {#intake}

依下列順序檢查：

| 順序 | 檢查 | HTTP | `error` | 怎麼處理 |
|---|---|---|---|---|
| 1 | API token 有效 | 401 | `unauthorized` | 檢查 token 與環境變數 |
| 2 | 信封與紀錄符合規格（含 phase 專屬欄位、禁止鹽與保留欄位） | 422 | `schema_invalid` | 看 `details`；用 SDK 通常不會遇到 |
| 3 | `tenant_id` 等於 token 所屬租戶 | 403 | `tenant_mismatch` | 設定的租戶代碼錯 |
| 4 | `home_region` 等於服務所在地區 | 422 | `wrong_region` | 連到別區的服務了 |
| 5 | 選用明文欄位已由租戶開啟 | 422 | `optional_field_disabled` | 到後台「選用欄位」開啟，或不要送該欄位 |
| 6 | 代理人屬本租戶且未停用 | 403 | `unknown_agent` | 代理人代碼錯或已停用 |
| 7 | 簽章金鑰屬該代理人且有效 | 403 | `unknown_key`／`key_revoked` | 換成有效金鑰；被撤銷的金鑰不能再送 |
| 8 | Ed25519 簽章正確 | 422 | `bad_signature` | 金鑰與 key_id 不配對，或送件被改過 |
| 8a | `vendor_id`／`deployer_id` 與登記相符；代理人登記有服務對象時，帶了就必須是那個代碼（缺漏照收，回應標 `party_inferred: "agent_registration"`，即依代理人登記推定） | 422 | `party_tag_mismatch` | 看 `details.problems[]`；不能把紀錄標成未登記的對象 |
| 8b | 服務要求原文託管時，同一請求必須附上加密原文，且與這筆紀錄相符、封給現行的兩層金鑰（企業書面約定只存指紋者免附） | 422 | `escrow_required`／`escrow_hash_mismatch`／`escrow_mismatch`／`escrow_layer_key_unknown`／`escrow_wrap_unsupported` | 在 SDK 設定 `custody`（見[原文託管](escrow.md#sdk)）；`escrow_layer_key_unknown` 表示釘選的公鑰已退役，請和金鑰指紋公布頁重新比對 |
| 9 | 已有相同 `record_hash`：內容與簽章逐位元相同 → 200 回原收據；不同 → | 409 | `record_hash_conflict` | 同一指紋送了不同內容；SDK 會改以 GET 取回原收據比對 |
| 10 | 寫入失敗、資料庫不可用 | 503 | `unavailable`（附 `Retry-After`） | 用**同一份**送件重試，不要重新產生 |

成功：201 回收據。重送同一份：200 回同一張收據（同流水號、同時間、同簽章）。

**為什麼重試要用同一份？**每筆有自己的鹽，重新產生就會變成另一筆紀錄。SDK 永遠從原文庫取出同一份已簽送件重送。

## 其他 API 錯誤 {#other-api}

| `error` | HTTP | 出現在 | 意思 |
|---|---|---|---|
| `not_found` | 404 | 查詢類 | 找不到；後台 API 在沒有權限時也一律回 404，不揭露紀錄是否存在 |
| `bad_request` | 400 | 查詢參數 | 參數格式錯 |
| `escrow_format_retired` | 410 | `POST /v1/escrow`、收件人公鑰登記 | 舊版加密託管已於 v0.1.12 停用，不寫入任何資料；見[舊版加密託管（已停用）](escrow.md#legacy) |
| `deletion_not_permitted` | 403 | `POST /v1/escrow/sealed/deletions` | 租戶不能銷毀 ADR Ledger 保管的加密原文；保存期滿由 ADR Ledger 銷毀鑰匙，見[保存期間](escrow.md#retention) |
| `forbidden` | 403 | 後台 | 共同客戶（唯讀）呼叫了只有締約方能做的操作 |
| `conflict`／`idempotency_conflict` | 409 | 後台 | 狀態衝突；同一個 `Idempotency-Key` 送了不同內容 |
| `unavailable` | 503 | 全部 | 稍後重試 |

## SDK 例外 {#sdk}

| 例外 | 何時 | 動作有沒有執行 | 該怎麼做 |
|---|---|---|---|
| `FailClosedError` `reason: 'unavailable'` | fail-closed 類別，服務逾時、斷線、408／429／5xx | **沒有** | 告訴模型或使用者稍後再試；SDK 已自動補一筆 `not_executed` 並日後補送 |
| `FailClosedError` `reason: 'receipt_invalid'` | 收據簽章或內容驗不過 | **沒有** | 同上；若持續發生，檢查 `ledgerKeys` 釘選 |
| `LedgerRejectedError` `reason: 'rejected'` | fail-closed 類別被 4xx 拒收（409 除外） | **沒有** | 多為設定錯誤：金鑰撤銷、租戶未開選用欄位、代碼不符 |
| `StoreWriteError` | 本機原文庫寫入失敗 | **沒有**（任何類別） | 修磁碟、權限（目錄須 0700）；什麼都沒送出 |
| `RecordInputError` | 輸入不合規格 | **沒有** | 修正輸入 |
| `ReceiptInvalidError` | `fetchProofBundle` 取得的證明在本機驗不過 | — | 保留檔案，聯絡我們 |
| `ActionNotConfirmedError` | `requireConfirmation`／`require_confirmation`：使用者拒絕、逾時、確認回呼出錯，或確認內容與執行參數不符 | **沒有** | 動作前紀錄（含確認結果）與 `not_executed` 已照樣記錄；告訴使用者沒有執行 |

fail-open 類別遇到服務不可用不會拋例外，而是回傳 `status: 'queued'` 的 handle；被拒收回傳 `status: 'rejected'` 並發 `rejected` 事件。

## MCP 攔截器 {#mcp}

| 代碼 | 意思 |
|---|---|
| JSON-RPC `-32050`，`data.adr_ledger = "blocked"` | fail-closed 類別（或判斷不出類別的工具）在服務不可用、收據無效或被拒收時擋下；工具**沒有**被呼叫 |

## 驗證器結束碼 {#verifier}

| 結束碼 | 結論 |
|---|---|
| `0` | 一致 |
| `1` | 不一致 |
| `2` | 無法驗證 |
| `64` | 用法或讀檔錯誤 |

## 加密託管 CLI 結束碼 {#escrow-cli}

用於解開 v0.1.12 以前存入的託管密文。`0` 成功、`2` 解密或檢查失敗、`64` 用法錯誤。
