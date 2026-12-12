---
title: REST API 參考
nav: REST API
description: ADR Ledger REST API 參考，由 docs/spec/openapi.yaml 產生：送件與收據、日誌與證明、兩路對帳、原文託管、客戶後台與營運管理端點。
group: reference
order: 100
generate: openapi
lede: 多數情況請用 SDK——送件需要正規化、加鹽、簽章與收據驗證，SDK 都做好了。本頁供自行實作、除錯或寫其他語言的用戶端參考。
---

## 基本約定 {#conventions}

- 基底網址：本機開發用 ledger 為 `http://127.0.0.1:8791`（見[快速上手](quickstart.md)）；正式服務採邀請制，網址於試辦時提供。
- 驗證：`Authorization: Bearer <token>`。三種 token：代理人送件用的**租戶 API token**、後台用的**後台憑證**（`adrl_c_…`）、ADR Ledger 營運端使用的**營運者 token**（開發與示範環境用來建立租戶；正式環境由營運端用於設定方案等營運作業，客戶不會拿到）。
- 格式：請求與回應皆為 JSON（UTF-8）。時間為 `YYYY-MM-DDTHH:mm:ss.sssZ`；雜湊為 64 位小寫十六進位。
- 錯誤：`{"error": "<代碼>", "message": "…", "details": …}`，代碼表見[錯誤碼](errors.md)。
- 送件結構：信封與五種紀錄的 JSON Schema（規格 v0.1.6）：[envelope](../../spec/schemas/0.1.6/envelope.schema.json)、[intent](../../spec/schemas/0.1.6/record.intent.schema.json)、[result](../../spec/schemas/0.1.6/record.result.schema.json)、[heartbeat](../../spec/schemas/0.1.6/record.heartbeat.schema.json)、[config](../../spec/schemas/0.1.6/record.config.schema.json)、[incident_notice](../../spec/schemas/0.1.6/record.incident_notice.schema.json)。每個檔案的 `$id` 就是它在官網的下載網址（`https://adrledger.com/spec/0.1.6/…`）。v0.1.6 之前的版本以 `https://adr-ledger.dev/spec/0.1/…` 為 `$id`，兩者只差 `$id`，格式定義相同，舊版存檔於官網 `/spec/0.1/`。
