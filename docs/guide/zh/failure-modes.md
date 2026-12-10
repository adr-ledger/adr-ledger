---
title: fail-closed 與 fail-open
nav: fail-closed／fail-open
description: ADR Ledger 服務不可用時 SDK 怎麼做：付款與刪除預設擋下（fail-closed），其他動作排隊補送（fail-open）；如何覆寫、斷路器、補送與各種故障的預期行為。
group: reference
order: 120
lede: 記錄服務連不上時，AI 該不該照樣動作？預設答案：付款與刪除先擋下，其他動作照做、紀錄排隊，恢復後補送並標示「補送」。你可以逐類改。
---

## 預設策略 {#defaults}

| 動作類別 | 預設 | 服務不可用時 |
|---|---|---|
| `payment`、`delete` | **fail-closed** | `recordIntent` 拋 `FailClosedError`，**呼叫端不得執行動作**。動作前紀錄已在原文庫與佇列，SDK 自動追加一筆動作後紀錄（`result_status: "not_executed"`，`error: "ledger_<原因>_fail_closed"`），兩筆日後補送並標示補送 |
| 其他 7 類 | **fail-open** | 回傳 `status: 'queued'` 的 handle，動作照常執行；背景補送，ADR Ledger 收到的版本帶 `late_submission: true` |

「服務不可用」包括：逾時、連線失敗、HTTP 408／429／5xx、收據驗證失敗。

只有**動作前紀錄**套用 fail 策略。動作後紀錄、心跳、設定、事故通知一律 fail-open——動作已經發生了，擋下紀錄沒有意義。

> [!note] **fail-closed 不是審查。**ADR Ledger 只記錄與證明，不決定 AI 能不能做某件事：不對 AI 的動作做放行或拒絕的判斷，也不提供 AI 行為政策。SDK 只在 ADR Ledger 無法寫入紀錄時，讓付款、刪除這類動作先不執行，目的是避免出現「沒有存證的動作」，不評斷動作本身該不該做；這件事仍由你的系統與設定決定。

## 覆寫 {#override}

```ts
LedgerClient.open({ ..., failPolicy: { send_message: 'closed', delete: 'open' } });
```

```python
LedgerClient(..., fail_policy={"send_message": "closed", "delete": "open"})
```

生效的策略會寫進設定紀錄（`fail_policy`）。重開時策略和上次不同，SDK 自動補一筆設定紀錄（`change_reason: "fail_policy_changed"`），事後看得出哪段時間用的是哪套規則。

> 什麼時候把「對外發送」改成 fail-closed？當「寄出去卻沒紀錄」的風險高於「暫時寄不出去」時，例如寄出具法律效果的通知、對外報價。

## 斷路器 {#breaker}

服務一次不可用後，fail-open 的紀錄在退避窗內（2 秒起、連續失敗倍增、上限 30 秒）不做同步嘗試、直接排隊，避免停機期間每個動作都多等一次逾時。

- fail-closed 的動作前紀錄**一律實際嘗試**，不受斷路器影響。
- `flush()`（手動或背景）不受斷路器限制，任何一次成功就關閉斷路器。
- `breakerBaseMs: 0`／`breaker_base=0` 關閉斷路器。

## 補送 {#flush}

- 佇列非空時每 5 秒背景補送，依原本順序；遇服務不可用即停，下一輪再試。
- 補送一律用原文庫裡**同一份**已簽送件，不重新產生鹽。
- 如果先前那次其實已經收件、只是回應遺失，補送會得到 409，SDK 改以 `GET /v1/records/{record_hash}` 取回原收據並比對，記錄服務實際持有的是哪一版（此時 `late_submission` 為 false，因為當時確實已收到）。

## 拒收不等於不可用 {#rejected}

服務明確拒收（4xx，409 除外）時，紀錄標為 `rejected`、不再重送，也不阻塞佇列：

- fail-closed 類別拋 `LedgerRejectedError`；
- fail-open 類別回 `status: 'rejected'` 並發 `rejected` 事件。

拒收多半是設定錯誤（金鑰撤銷、租戶未開選用欄位）。請監看 `rejected` 事件，它不會自己好。

## 本機寫不進去，一律擋 {#store-failure}

原文庫寫入失敗時，不論 fail 策略一律拋 `StoreWriteError`，**不送指紋**、鏈頭不前進。fail-open 只涵蓋「ADR Ledger 不可用」，不涵蓋「本地證據寫不進去」——沒有原文的指紋事後無法驗證，送了也沒用。

## 各種故障的預期行為 {#faults}

以下每一列在 SDK 都有故障注入測試。

| 故障 | 預期行為 |
|---|---|
| 服務逾時（未收件） | 付款／刪除：拋 `FailClosedError`＋自動 `not_executed`；寄信：排隊，恢復後補送並標示補送 |
| 服務回 5xx | 同上 |
| 網路斷線 | 同上；恢復後依原順序補送，鏈不斷 |
| 已收件但回應遺失 | 同上；補送得 409 → 取回原收據，服務端只有一筆 |
| 重複送同一份 | 回 200 與原收據（同流水號、同簽章） |
| 程序崩潰：原文已寫、未送 | 重啟後補送，鏈不斷 |
| 程序崩潰：已送、收據未記 | 重啟後補送 → 200 或 409 → 取回原收據，不重複 |
| 原文庫寫入失敗 | `StoreWriteError`；服務收到 0 筆；下一筆接回原鏈頭 |
| 收據被竄改、葉雜湊不符、未知的服務金鑰 | 拒收收據；依 fail 策略處理，日後補送取回正確收據 |
| 停機期間連續多筆寄信 | 第一筆等一個逾時後排隊；之後退避窗內各筆立即排隊、不發請求；付款仍實際嘗試 |
| 金鑰撤銷等 4xx | 標 `rejected`、不阻塞佇列；付款類拋 `LedgerRejectedError` |

## 停機在證明書上怎麼呈現 {#outages}

補送的紀錄在證明包與證明書上標示 `late_submission`。ADR Ledger 自己的停機時段寫入日誌並公開，連續性報表會扣除這些時段，不算在你的漏記裡。
