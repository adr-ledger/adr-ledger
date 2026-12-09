---
title: REST API 參考
nav: REST API
description: ADR Ledger REST API 參考，由 docs/spec/openapi.yaml 產生：送件與收據、日誌與證明、兩路對帳、加密託管、客戶後台與營運管理端點。
group: reference
order: 100
generate: openapi
lede: 多數情況請用 SDK——送件需要正規化、加鹽、簽章與收據驗證，SDK 都做好了。本頁供自行實作、除錯或寫其他語言的用戶端參考。
---

## 基本約定 {#conventions}

- 基底網址：本機開發用 ledger 為 `http://127.0.0.1:8791`（見[快速上手](quickstart.md)）；正式服務網址於上線時公布。
- 驗證：`Authorization: Bearer <token>`。三種 token：代理人送件用的**租戶 API token**、後台用的**後台憑證**（`adrl_c_…`）、技術預覽期間建立租戶用的**營運者 token**（僅開發與示範）。正式環境另加 mTLS。
- 格式：請求與回應皆為 JSON（UTF-8）。時間為 `YYYY-MM-DDTHH:mm:ss.sssZ`；雜湊為 64 位小寫十六進位。
- 錯誤：`{"error": "<代碼>", "message": "…", "details": …}`，代碼表見[錯誤碼](errors.md)。
- 送件結構：信封與五種紀錄的 JSON Schema 在 `docs/spec/schemas/`。
