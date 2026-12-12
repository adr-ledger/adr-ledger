---
title: 原文加密託管（已停用）
nav: 加密託管（已停用）
description: 舊版原文加密託管（adr-escrow/1、/2）自規格 v0.1.12（2026-12-12）起停用：不再收新的託管密文，SDK 的 escrow 選項拒絕啟動；先前存入的密文照舊可查詢、下載與解密。
group: integrate
order: 80
lede: 舊版原文加密託管（格式 adr-escrow/1、/2）自規格 v0.1.12（2026-12-12）起停用，不再收新的託管密文。本頁說明停用後各介面的行為、先前存入的密文怎麼取回解密，以及升級 SDK 時要改什麼。
---

> [!warn] **已停用，請勿再設定。**SDK 設定了 `escrow` 選項（TypeScript）或 `escrow=`（Python）時，`LedgerClient` 會直接拋 `RecordInputError`、拒絕啟動。

## 停用了什麼 {#retired}

| 介面 | v0.1.12 起 |
|---|---|
| `POST /v1/escrow`（上傳託管密文） | 一律回 410 `escrow_format_retired`，不寫入任何資料 |
| 收件人公鑰登記 | 同樣回 410 `escrow_format_retired`；先前登記的公鑰照舊列出，也仍可撤銷 |
| SDK `escrow` 選項 | 設定即拋 `RecordInputError`，`LedgerClient` 不啟動；背景封裝與上傳已移除 |
| `flushEscrow()`／`flush_escrow()`、`exportEscrow(h)`／`export_escrow(h)` | 拋 `RecordInputError` |
| `escrowPending()`／`escrow_pending()` | 一律回空清單 |
| `escrowRecipientKeyId`／`escrow_recipient_key_id` | 一律為 `null`／`None` |

指紋存證不受影響：`record*` 的送件、收據、證明包與驗證都和停用前相同。

## 先前存入的密文 {#existing}

v0.1.12 以前存入 ADR Ledger 的託管密文照舊保存，可以：

- 查詢與下載：`GET /v1/escrow`（列表）、`GET /v1/escrow/{record_hash}`（下載信封）、`GET /v1/escrow/reconciliation`（對帳）、`GET /v1/escrow/keys`（已登記的收件人公鑰）。每次下載都先寫入調閱紀錄。見 [REST API](api.md#api-escrow)。
- 用收件人私鑰在本機解開：

```bash
# Python
python -m adr_ledger.escrow open key.json envelope.json original.json

# 或 repo 內的 TypeScript CLI
npx tsx tools/escrow/cli.mts download <base_url> <api_token> <record_hash> envelope.json
npx tsx tools/escrow/cli.mts open key.json envelope.json original.json
```

驗證器也能直接吃信封：`adr-verify bundle.json --escrow envelope.json --escrow-key key.json`。私鑰只在本機記憶體使用。CLI 結束碼見[錯誤碼](errors.md#escrow-cli)。

> [!warn] **私鑰遺失＝託管密文永遠打不開。**ADR Ledger 沒有任何金鑰材料，無法幫你復原。

## 升級 SDK 時要改什麼 {#migrate}

1. 從 `LedgerClient` 設定拿掉 `escrow` 選項，否則無法啟動。
2. 程式裡若呼叫 `flushEscrow`／`exportEscrow`（或 Python 同名方法），一併移除。
3. 原文與主秘密 m 只在你自己的原文庫：請照[原文庫要怎麼備份？](faq.md#backup)定期備份，m 遺失的紀錄無法驗證。
