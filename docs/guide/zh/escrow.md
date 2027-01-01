---
title: 原文託管
nav: 原文託管
description: 每筆紀錄的原文在你的系統裡先加密，連同指紋一起交 ADR Ledger 保管；只在你（持有原文的一方）同意、你投保的保險公司依理賠申請調閱，或依法院命令、仲裁判斷時開啟，開啟前先公開記錄。說明 SDK 的 custody 設定、怎麼取回自己那份、開啟程序、過渡期與保存期間。
group: integrate
order: 80
lede: 每筆紀錄送出時，SDK 會把原文加密成一包密文，和指紋放在同一個請求送出。ADR Ledger 存下密文，平常打不開也不開。本頁說明怎麼設定、怎麼取回自己那份，以及什麼情況下會被開啟。
---

> [!note] **過渡期說明（2026 年 12 月 13 日公告）。**目前「保管方」（持有內層鑰匙的一方）由 ADR Ledger 自己擔任，一人核准即可開啟，所以技術上 ADR Ledger 開得起來。每次開啟前都必須先寫入公開開啟紀錄，沒有這筆紀錄就無法解開。接下來改為兩人核准，再交由外部保管機構持有內層鑰匙；每次換手都先公告，已送出的密文不必重送。

## 為什麼要託管原文 {#why}

出事時，原文通常由裝 SDK 的一方（例如 AI 廠商）依雙方契約交付，交付期限寫在契約裡（三方契約為十四日）。託管的那份是備用：裝 SDK 的一方交不出來、或雙方對交出來的原文有爭執時，才請 ADR Ledger 開啟它保管的那份（情形見[什麼情況會被開啟](#release)）。

所有方案都要交加密原文，免費方案也一樣；只有企業方案可以書面約定只存指紋（見[只存指紋](#hash-only)）。

## 怎麼運作 {#how}

- 每筆原文（完整紀錄與該筆主秘密 m）用一把隨機產生的內容鑰匙加密（AES-256-GCM），長度補齊到 4096 位元組的倍數，從大小也看不出內容長短。
- 這把內容鑰匙再分別上鎖兩份：一份給你自己（用你的公鑰，你隨時能取回打開）；一份上兩道鎖給「開啟用」：外層是 ADR Ledger 營運方的鑰匙，內層是保管方的鑰匙，兩把都要才打得開。
- 密文和指紋在同一個請求、同一筆資料庫交易寫入，少一樣就拒收。收據裡帶有密文的雜湊值（`escrow_sha256`），日後任何人都能核對 ADR Ledger 保管的就是當時收到的那份。
- 兩把開啟用的私鑰都只以雲端金鑰管理服務（KMS）的金鑰加密後保存；處理網站與 API 的主機沒有解密權限，每次使用都留雲端稽核紀錄。

## SDK 設定 {#sdk}

TypeScript：

```ts
const client = new LedgerClient({
  // …原有設定…
  custody: {
    ownerPublicKey,      // 你自己的公鑰；私鑰只在你手上
    operatorPublicKey,   // 外層（ADR Ledger 營運方）公鑰
    custodianPublicKey,  // 內層（保管方）公鑰
    operatorKeyId,       // 外層公鑰的指紋，和金鑰指紋公布頁比對
    custodianKeyId,      // 內層公鑰的指紋
  },
});
```

Python 同名 snake_case：`custody={"owner_public_key": …, "operator_public_key": …, "custodian_public_key": …, "operator_key_id": …, "custodian_key_id": …}`。

- 你自己的金鑰對用 `python -m adr_ledger.escrow keygen owner-key.json` 產生（或 repo 內 `npx tsx tools/escrow/cli.mts keygen owner-key.json`）：私鑰檔留在你手上，螢幕印出的 `public_key` 填進 `ownerPublicKey`。
- 外層、內層公鑰請和[金鑰指紋公布](https://adrledger.com/keys/)頁（金鑰儀式完成後列出）及 `GET /v1/public/escrow-layer-keys` 比對後**寫死在設定裡**；`operatorKeyId`／`custodianKeyId` 填指紋，和公鑰對不上時 SDK 拒絕啟動。
- `includeRawInput`／`include_raw_input`（預設 `true`）：使用者輸入的原話（`input_summary`）也寫進完整紀錄，所以一併加密託管。設 `false` 時這段原話不寫入紀錄，本地與託管都沒有。
- 服務要求託管而你沒設 `custody` 時，送件會被拒（422 `escrow_required`）；付款、刪除這類預設先擋下的動作不會執行。
- MCP 攔截器（第二條記錄管道）用同樣的 `custody` 欄位，見 [MCP 攔截器](mcp.md)。

## 取回自己那份 {#owner}

`GET /v1/escrow/sealed/{record_hash}`（租戶 API token）取回信封，用你自己的私鑰在本機解開：

```bash
adr-verify bundle.json --escrow envelope.json --escrow-key owner-key.json
```

驗證器解開後會重算指紋，和收據、證明包比對。每次取回都會記入你的調閱紀錄。

## 什麼情況會被開啟 {#release}

只有三種情形，都不用電子憑證或公證人認證：

| 情形 | 誰提出 | 誰決定、怎麼確認 |
|---|---|---|
| **AI 廠商同意** | 紀錄所涉的消費者、交易的另一方或其代理人，在官網[申請開啟原文](/request-originals/)頁提出（電子郵件一次性登入；在自己瀏覽器產生一次性金鑰） | 持有原文的一方（託管帳戶的擁有者，通常是 AI 廠商）在後台「原文開啟請求」頁決定：全部同意、部分同意、拒絕，或自己交付。同意要兩道確認：當場輸入二階段驗證碼，再到寄給本人的確認信、在後台頁面按「確認開啟」。**14 天內不回覆就視為不同意**（可延長 7 天一次）。ADR Ledger 不判斷申請人是不是當事人 |
| **保險理賠** | 與你連結保單的保險公司，以保險公司帳號和理賠案號提出；建立申請的人和按送出的人必須是兩位不同的理賠人員 | 你投保時已依保單約定預先同意，並在後台確認過這份保單連結，所以不能拒絕。系統依保險公司填的事故期間、AI 代理人和動作類別選出紀錄（沒有人看內容），只限與該次理賠有關的紀錄，同時寄信通知你。你可以在 5 個營業日內，就與這次理賠無關的個別紀錄提出範圍異議，由 ADR Ledger 做形式審查後剔除或維持 |
| **法院命令、仲裁判斷** | 法院或仲裁庭以公函、裁定正本、仲裁判斷書通知 ADR Ledger，或當事人提出正本 | ADR Ledger 的核准人人工核對真偽：只打司法院官網公布的法院電話向書記處查證、查司法院裁判書系統，或向仲裁機構查證；核對後登記並以核准人金鑰簽章 |

自己把原文交給對方永遠是最快的：裝 SDK 的一方隨時能用自己的鑰匙取回原文（見[取回自己那份](#owner)），在「原文開啟請求」頁選「由本公司自行交付」即可，不經 ADR Ledger 開啟、不收費、也不寫公開開啟紀錄。

ADR Ledger 開啟的程序：

1. 取得上面其中一種授權（AI 廠商的同意、保險理賠的異議期屆滿且異議都已處理，或核准人對法院、仲裁文書的核對），確認每一筆都有託管、鑰匙未銷毀；
2. 核准人核准（過渡期一人；之後兩人）；
3. **先**寫入[公開開啟紀錄](#log)；
4. 外層、內層各自確認這筆紀錄存在才解；內容立刻再加密給申請人提供的一次性公鑰，ADR Ledger 不留打開後的內容；
5. 你們的保管紀錄記下請求、同意（或來函）與開啟時間；之後出的證明書標示「原文已依授權釋出」與核准人數。法院要求保密的來函，依其要求不通知、不寫入你們的保管紀錄，但公開開啟紀錄照寫。

申請人拿到的釋出包，用自己的一次性私鑰在驗證器裡解開，並重算指紋比對。由 ADR Ledger 開啟的，費用依案件報價，與存證證明書相同（NT$ 15,000–30,000），由申請的一方支付；保險理賠依保險公司的合作契約計費；AI 廠商自行交付不收費。

## 公開開啟紀錄 {#log}

`GET /v1/public/escrow-releases`（不需登入）與公開鏡像 `regions/<地區>/escrow-releases.json`。每筆只有：紀錄指紋、授權文件的雜湊值、依據類型（`owner_consent` AI 廠商同意、`insurer_claim` 保險理賠、`court_letter` 法院、`arbitral_letter` 仲裁）、來源文件指紋（法院、仲裁為紙本掃描檔的指紋，持有紙本者可自行重算比對）、核准人代碼與人數、時間；沒有內容、客戶代碼、案號，也沒有申請人的電子郵件或理由。2026-12-13 以前的舊版依據類型（法院、仲裁、雙方同意）只出現在當時的紀錄。單人核准期間寫入的紀錄帶 `approvals_required: 1` 與揭露日期 `single_approver_disclosed: "2026-12-13"`。兩層金鑰的指紋、保護它們的 KMS 金鑰名稱與目前的開啟規則見 `GET /v1/public/escrow-layer-keys`（`policy`）與[金鑰指紋公布](https://adrledger.com/keys/)。

## 保存期間 {#retention}

依契約，最短五年，自收件日起算。期滿後銷毀開啟用的鑰匙，密文從此無法開啟。你在自己這邊刪除原文（`destroyOriginals`／`destroy_originals`）只刪本地那份，不影響 ADR Ledger 保管的那份；租戶也不能要求 ADR Ledger 提前銷毀（`POST /v1/escrow/sealed/deletions` 一律回 403 `deletion_not_permitted`）。

## 只存指紋 {#hash-only}

企業方案可書面約定只存指紋、不交原文；由 ADR Ledger 營運端依契約設定，`GET /v1/escrow/sealed-mode` 可查目前模式（`required` 或 `hash_only`）。只存指紋的紀錄，證明書逐筆標示「原文未託管」，出事時只能由裝 SDK 的一方交付原文。

## 舊版加密託管（已停用） {#legacy}

以下是 v0.1.12 以前另一套加密託管（格式 adr-escrow/1、/2，由企業自己的收件人公鑰加密）的說明。它和本頁上方的原文託管是兩回事，已於規格 v0.1.12（2026-12-12）停用。

> [!warn] **已停用，請勿再設定。**SDK 設定了 `escrow` 選項（TypeScript）或 `escrow=`（Python）時，`LedgerClient` 會直接拋 `RecordInputError`、拒絕啟動。

### 停用了什麼 {#retired}

| 介面 | v0.1.12 起 |
|---|---|
| `POST /v1/escrow`（上傳託管密文） | 一律回 410 `escrow_format_retired`，不寫入任何資料 |
| 收件人公鑰登記 | 同樣回 410 `escrow_format_retired`；先前登記的公鑰照舊列出，也仍可撤銷 |
| SDK `escrow` 選項 | 設定即拋 `RecordInputError`，`LedgerClient` 不啟動；背景封裝與上傳已移除 |
| `flushEscrow()`／`flush_escrow()`、`exportEscrow(h)`／`export_escrow(h)` | 拋 `RecordInputError` |
| `escrowPending()`／`escrow_pending()` | 一律回空清單 |
| `escrowRecipientKeyId`／`escrow_recipient_key_id` | 一律為 `null`／`None` |

指紋存證不受影響：`record*` 的送件、收據、證明包與驗證都和停用前相同。

### 先前存入的密文 {#existing}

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

### 升級 SDK 時要改什麼 {#migrate}

1. 從 `LedgerClient` 設定拿掉 `escrow` 選項，否則無法啟動。
2. 程式裡若呼叫 `flushEscrow`／`exportEscrow`（或 Python 同名方法），一併移除。
3. 原文與主秘密 m 只在你自己的原文庫：請照[原文庫要怎麼備份？](faq.md#backup)定期備份，m 遺失的紀錄無法驗證。
