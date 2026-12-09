---
title: 原文加密託管
nav: 加密託管
description: 原文加密託管：SDK 用網路商店／企業的公鑰在本機加密原文與主秘密後交 ADR Ledger 保管；ADR Ledger 只存密文、沒有鑰匙。設定、上傳模式、未託管清單、解密與錯誤處理。
group: integrate
order: 80
lede: 原文只在 AI 廠商手上時，AI 廠商不交出來，企業就只剩一串指紋。加密託管讓 SDK 用企業的鎖把原文鎖好交 ADR Ledger 保管：AI 廠商鎖得上、ADR Ledger 保管得到，只有企業打得開。
---

## 怎麼運作 {#how}

1. 企業產生一組 X25519 金鑰對，把**公鑰**交給 AI 廠商設定進 SDK（並在 ADR Ledger 登記）；**私鑰**只留在企業手上。
2. SDK 每記一筆，在背景把「完整紀錄＋該筆主秘密 m」以 HPKE（RFC 9180，X25519／HKDF-SHA256／AES-128-GCM）加密成一個信封。
3. 該筆指紋被 ADR Ledger 收件**之後**，SDK 上傳信封。ADR Ledger 只存密文，也記下上傳時這筆是否已在日誌中。
4. 出事時，企業下載信封、用私鑰解開，得到原文包，再交給驗證器——不需要 AI 廠商配合。

信封的附加驗證資料綁定租戶、代理人、`record_hash` 與收件人金鑰，換到別筆或別人名下都會解密失敗。

## 啟用 {#enable}

```ts
const client = await LedgerClient.open({
  ...,
  escrow: {
    recipientPublicKey: '<企業的 X25519 公鑰 base64url>',   // 由企業以 ADR Ledger 以外的管道提供
    recipientKeyId: '<hex64>',                              // 選填：交叉核對
    mode: 'upload',                                         // 'upload'（預設）｜'file'｜'both'
    outDir: '/path',                                        // file／both 模式必填：寫出 <record_hash>.escrow.json
    retryIntervalMs: 10000,                                 // 0＝不開背景計時器，自行呼叫 flushEscrow()
  },
});
```

```python
LedgerClient(..., escrow={"recipient_public_key": "...", "mode": "upload", "out_dir": None, "retry_interval": 10.0})
```

| 模式 | 作用 |
|---|---|
| `upload` | 上傳給 ADR Ledger 保管 |
| `file` | 不上傳，寫到 `outDir`，由你直接交付企業 |
| `both` | 兩者都做 |

## 規則 {#rules}

| 規則 | 說明 |
|---|---|
| 不阻擋主流程 | 封裝與上傳都在背景；託管失敗只發 `escrow_failed` 事件，`record*` 結果不變。付款類是否 fail-closed 只看指紋是否已被收件 |
| 只封一次 | 封好的信封存進原文庫，重試送同一份位元組，重複上傳安全 |
| 先指紋後託管 | 服務不可用時，未託管清單顯示 `waiting_for: record_submission`，恢復補送後自動上傳 |
| 涵蓋範圍 | 自該原文庫第一次啟用託管起的所有紀錄（含心跳、設定），被拒收的紀錄除外 |
| 設定錯誤立刻報 | 公鑰格式錯、key_id 不符、file 模式缺 `outDir` → `open` 時就拋 `RecordInputError` |
| 服務端未登記此公鑰 | 每筆留在未託管清單，`last_error: unknown_recipient_key` |
| 已有不同的密文 | 服務回 409 `escrow_conflict` 時 SDK 比對兩邊信封的 SHA-256；不同即發**高嚴重度**事件 `escrow_conflict_mismatch`、標記該筆且不再自動重傳。請改用 `exportEscrow` 或 file 模式直接交付企業 |

## 查看與補送 {#status}

```ts
client.escrowPending();       // [{record_hash, local_id, phase, waiting_for, recipient_key_id, attempts, last_error, anomaly}]
await client.flushEscrow();   // {sealed, uploaded, written, failed, remaining, stopped_reason}
await client.exportEscrow(h); // 該筆信封（需要時當場封裝），供直接交付
client.escrowRecipientKeyId;  // 釘選公鑰的 key_id
```

## 企業端：產生金鑰、下載、解密 {#recipient}

```bash
# Python
python -m adr_ledger.escrow keygen key.json                  # 私鑰檔 0600，請離線保存
python -m adr_ledger.escrow open key.json envelope.json original.json

# 或 repo 內的 TypeScript CLI
npx tsx tools/escrow/cli.mts keygen key.json
npx tsx tools/escrow/cli.mts download <base_url> <api_token> <record_hash> envelope.json
npx tsx tools/escrow/cli.mts open key.json envelope.json original.json
```

驗證器也能直接吃信封：`adr-verify bundle.json --escrow envelope.json --escrow-key key.json`。私鑰只在本機記憶體使用。

> [!warn] **私鑰遺失＝託管密文永遠打不開。**ADR Ledger 沒有任何金鑰材料，無法幫你復原。反過來說，要讓某些紀錄永久無法還原（例如個資刪除請求），刪掉私鑰即可。

## 對應的 API {#api}

`GET /v1/escrow/keys`（查已登記的收件人公鑰；技術預覽中由營運者以 `POST /v1/admin/tenants/{tenant_id}/escrow-keys` 登記）、`POST /v1/escrow`（上傳）、`GET /v1/escrow`、`GET /v1/escrow/{record_hash}`、`GET /v1/escrow/reconciliation`。見 [REST API](api.md#api-escrow)。
