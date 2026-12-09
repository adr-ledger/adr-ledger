---
title: 常見問題
nav: 常見問題
description: 開發者常見問題：延遲、離線、原文庫備份、金鑰管理、多代理人、Python 與 TypeScript 混用、不用 SDK 自己實作、示範金鑰、費用與正式上線。
group: policy
order: 140
lede: 接入前最常被問到的問題。找不到答案時，寫信到 hello@adrledger.com。
---

## 會拖慢 AI 的回應嗎？ {#latency}

動作前紀錄要同步等收據，正常情況是一次 HTTP 往返（設計目標 50–150 毫秒）；算指紋與寫原文庫在 5 毫秒內。只有「動作」需要等，模型思考與對話不受影響。服務不可用時，fail-open 類別在斷路器窗口內直接排隊、不等待，見 [fail-closed 與 fail-open](failure-modes.md#breaker)。

## 每個動作都要記嗎？讀資料也要？ {#what-to-record}

建議記所有**對外有影響的動作**：付款、下單、寄信、刪除、修改資料、呼叫外部 API、寫檔，以及讀取個資（`read_personal_data`）。純查詢、不涉個資的讀取可以不記。用 `capture_policy` 寫下你的選擇，它會進設定紀錄，事後說得清楚「我們本來就決定不記哪些」。

## 原文庫要怎麼備份？ {#backup}

原文庫是一個 SQLite 檔（加上 `-wal`、`-shm`）。用 SQLite 的線上備份或在程序停止後複製三個檔，權限保持 0600。主秘密 m 遺失的紀錄無法驗證；不想自己管，就啟用[加密託管](escrow.md)。

## 一台機器跑好幾個代理人？ {#multi-agent}

每個代理人程序用自己的 `agentId`、自己的金鑰、自己的 `storePath`。同一個原文庫檔不要給兩個程序同時開。

## 代理人金鑰放哪裡？ {#keys}

開發時可用 32 bytes 的軟體金鑰；正式環境建議放客戶自己的 KMS／HSM，實作 `Signer` 介面即可（TypeScript：`keyId`、`publicKey`、`async sign(bytes)`；Python：`key_id`、`public_key`、`sign(bytes)`）。金鑰外洩時到後台撤銷，撤銷後用該金鑰的送件一律 403 `key_revoked`。

## 為什麼要我設定日誌公鑰（ledgerKeys）？ {#ledger-keys}

SDK 用它檢查每張收據真的是 ADR Ledger 簽的。不設定時第一次連線會記住服務給的公鑰（首次使用信任），之後不接受陌生金鑰。正式環境請明確設定，並與 ADR Ledger 公布的指紋比對。

## TypeScript 與 Python 可以混用嗎？ {#mixed}

可以。兩種 SDK 的紀錄格式、指紋演算法與原文庫格式完全相同，對同一組輸入產生逐位元相同的紀錄；任一語言都能讀另一語言寫的原文庫。

## 不用 SDK，自己實作可以嗎？ {#no-sdk}

可以，但要自己做對：JCS 正規化、每筆主秘密與鹽、原文與 m 的原子寫入、Ed25519 簽章、收據驗證、重送用同一份送件。規格在 `docs/spec/`，測試向量在 `docs/spec/test-vectors/`。[純 HTTP 範例](examples.md#http)示範了送件與查證明的 HTTP 呼叫。多數情況直接用 SDK 比較省事。

## 用了 SDK，就能證明 AI 沒有說謊嗎？ {#limits}

不能。ADR Ledger 證明的是「紀錄在某個時間之前就存在、之後沒被改過」，不證明紀錄忠實反映 AI 實際行為。若裝 SDK 的一方在源頭就記假的，需要第二條管道（[MCP 攔截器](mcp.md)、企業另存自己的設定指紋）交叉比對。

## 示範金鑰的紀錄能拿去用嗎？ {#demo-key}

不能。技術預覽與本機開發環境使用公開的示範金鑰（私鑰由公開字串衍生，任何人都能簽）與本機模擬的時戳、比特幣測試網路。驗證器會標示「demo 金鑰，不具證據力」。

## 收費怎麼算？ {#pricing}

免費方案每月 100,000 筆紀錄以內、最多 5 個 AI 代理人；指紋永久保存，隨時下載證明包，驗證器永遠免費。超量另計，洽談。企業方案（三方模式、加密託管、單一登入等）與存證證明書按件收費，見[官網方案](https://adrledger.com/#pricing)。目前為早期合作，非正式報價。

## 什麼時候可以正式使用？ {#ga}

服務尚未正式提供。想參與早期合作或試辦，請寫信到 hello@adrledger.com。
