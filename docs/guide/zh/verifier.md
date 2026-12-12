---
title: 驗證器 CLI
nav: 驗證器
description: adr-verify 開源驗證器（MIT）：完全離線驗證原文、包含證明、ADR Ledger 簽章、時戳與比特幣錨定；指令、選項、結束碼、檢查項目與三種結論。
group: verify
order: 90
lede: 驗證不必聯絡 ADR Ledger，也不必相信它。驗證器在你自己的電腦上執行、不發任何網路請求；命令列與單檔網頁用的是同一份驗證程式。
---

## 安裝 {#install}

```bash
# 試辦期間：以 repo 打包出的檔案安裝（單檔、無執行期相依）
npm install -g ./adr-ledger-verifier-0.1.0-preview.tgz
adr-verify --help
# 正式發布後
npm install -g @adr-ledger/verifier@preview      # 或 npx @adr-ledger/verifier@preview --help

# 或在 repo 內建置後直接執行
npm run build:all
node tools/verifier/dist/adr-verify.mjs --help
```

網頁版：用瀏覽器打開 `tools/verifier/dist/adr-verify.html`（`file://` 即可、斷網可用），把檔案拖進去。官網另提供同一份網頁 [/verifier/](https://adrledger.com/verifier/)（同樣在瀏覽器內執行、檔案不上傳）。

## 第一步：比對 ADR Ledger 金鑰指紋 {#trust-key}

證明包附帶的日誌公鑰只是快照，**不能證明那把金鑰屬於 ADR Ledger**——任何人都能自己產金鑰、自己建樹、自己簽收據。所以驗證器要求你指定「ADR Ledger 公布的金鑰指紋」：

- 金鑰在驗證器內建清單（正式金鑰）→ 自動信任；
- 不在清單 → 先把報告列出的指紋和 ADR Ledger 公布的指紋（官網[金鑰指紋公布頁](https://adrledger.com/keys/)、公開鏡像、證明書）比對，相符後以 `--trust-key <指紋>` 指定；沒指定時結論是**無法驗證**；
- 示範金鑰（`adrl-tw-demo`，私鑰由公開字串衍生）只供辨識、**不自動信任**。用 `--trust-key` 指定後，報告開頭與結論都標示「demo 金鑰，不具證據力」。

> [!warn] 拿偽造者給你的指紋去釘選，偽造的證明包也會驗出「一致」。指紋一定要從 ADR Ledger 自己公布的管道取得。台灣區正式金鑰自 2026-12-10 生效（清單同時保留示範金鑰並標示）；目前生效的指紋、清單版本與輪替撤銷紀錄見[金鑰指紋公布](https://adrledger.com/keys/)。

## 常用指令 {#usage}

```bash
adr-verify intent.bundle.json --record intent.original.json --trust-key <指紋>   # 單筆
adr-verify *.json --trust-key <指紋>                    # 設定／動作前／動作後一次驗，自動配對
adr-verify ... --json                                   # 機器可讀報告
adr-verify ... --strict                                 # 時間點與錨定沒驗到也算「無法驗證」
adr-verify bundle.json -r record.json --m <主秘密 m>     # 原文檔沒附鹽時改給 m
adr-verify bundle.json --escrow env.json --escrow-key key.json   # 用託管私鑰解密信封取得原文
adr-verify certificate.json --record ...                # 存證證明書
```

| 選項 | 說明 |
|---|---|
| `--trust-key <指紋>` | 釘選 ADR Ledger 日誌金鑰（可重複） |
| `--record`／`-r <檔>` | 原文包或完整紀錄 |
| `--salt`／`--m` | 原文檔沒附鹽時提供 |
| `--strict` | 時戳、錨定列為必要項 |
| `--tsa-root <憑證>` | 另外信任的時戳機構根憑證（PEM 或 DER，可重複）；預設只信內建根 |
| `--block-headers <json>` | 自備比特幣區塊頭 `{"<高度>": "<80 bytes hex>"}` |
| `--bitcoin-network regtest` | 僅示範：報告標示「regtest 示範，不具證據力」 |
| `--mirror <目錄或檔>` | 公開樹根鏡像，參與跨證明包比對（可重複） |
| `--escrow`／`--escrow-key` | 解密託管信封 |
| `--json` | JSON 報告 |

## 結束碼與三種結論 {#exit-codes}

| 結束碼 | 結論 | 意思 |
|---|---|---|
| `0` | 一致 | 所有必要檢查通過 |
| `1` | 不一致 | 任一檢查失敗（例如原文被改、簽章不符、時間順序不合理） |
| `2` | 無法驗證 | 沒有失敗，但有必要項沒驗到（例如沒釘選金鑰、缺檔） |
| `64` | — | 用法錯誤或讀檔錯誤 |

「未驗」永遠不算通過。時戳與錨定預設不是必要項；沒驗到時結論會寫明「不及於時間點與錨定」，加 `--strict` 則改判無法驗證。

## 檢查項目 {#checks}

| # | 名稱 | 證明 | 不證明 |
|---|---|---|---|
| 0 | 檔案格式與版本 | 欄位齊全、版本為 adr-ledger/0.1；任何輸入檔有重複鍵即判格式錯誤 | — |
| 1 | 原文沒被改 | 原文＋鹽重算的指紋與 ADR Ledger 收到的相同；送件明文欄位與原文雙向一致；代理人簽章有效 | 內容為真、動作合法；送出前就造假 |
| 2 | 紀錄在當批總指紋內 | 包含證明可算到簽章樹根；一致性證明（若附） | 沒送來的紀錄不存在 |
| 3 | ADR Ledger 簽發 | 樹根與收據的簽章；金鑰在內建清單或 `--trust-key` | 金鑰是否真屬 ADR Ledger（取決於你釘的指紋） |
| 4 | 時間點 | RFC 3161 時戳：紀錄「不晚於」某時間 | 事件的實際發生時間 |
| 5 | 連 ADR Ledger 都改不了 | 日誌樹根併入區域總樹，並以 OpenTimestamps 錨定在比特幣 | 內容為真 |
| 6 | 逐筆確認（v0.1.8；只在動作前紀錄申報逐筆確認時出現） | 明文申報與原文中的確認紀錄相符；確認畫面所列金額、幣別、對象與實際執行的參數相同（參數另以雜湊綁定） | 使用者確實看過畫面、確認者身分；**介面確認不等於授權**。需原文，未提出時「未驗」且不計入結論 |
| ＋ | 跨證明包與公開鏡像 | 同一日誌各版樹根彼此一致；同大小不同根即判「分叉證據」 | 本次檔案以外的分叉 |
| ＋ | 三段串接 | 動作後紀錄指向動作前紀錄、同一 trace；動作前紀錄引用的設定與設定紀錄一致 | 中間沒有未送交的步驟 |

原文載有上游請求編號（`provider_request_id`／`provider_response_id`）時，報告另列「上游請求編號」（JSON `upstream_ids`），供向模型或平台供應商調閱比對；ADR Ledger 與驗證器都不向上游查證，只表示此編號不晚於收件時間已被記錄，不影響結論。

時戳時間早於所蓋樹根逾 2 分鐘，或比特幣區塊時間早於被錨定紀錄逾 2 小時，判「錨定時間早於被錨定紀錄，不合邏輯」。

## 比特幣區塊頭從哪裡來 {#block-headers}

主網驗證**不採用**證明包附的區塊頭快照當唯一來源（難度低的假區塊頭在筆電上就挖得出來）。請用 `--block-headers` 自備：取自自己的 Bitcoin Core 節點，或兩個公開 API 交叉比對。未自備時錨定項為「未驗」。示範用的 regtest 區塊頭任何人都能產生，報告一律標示不具證據力。

## 輸入檔種類 {#inputs}

| 檔案 | 判別 | 來源 |
|---|---|---|
| 證明包 | `type: "proof_bundle"` | SDK `fetchProofBundle`、後台下載 |
| 原文包 | `type: "original"` | SDK `exportOriginal`（完整紀錄＋鹽） |
| 完整紀錄 | 有 `phase`、`schema_version` | 須另給 `--salt`／`--m` |
| 證明書 | `payload.type: "certificate"` | 後台申請；內含證明包會逐筆驗 |
| 公開鏡像 | `format: "adrl-mirror/1"` | 公開鏡像下載 |
| 託管信封 | `type: "escrow"` | 須 `--escrow-key` |

規格：`docs/spec/04-proof-bundle.md`、`docs/spec/06-certificate.md`。
