# adr-verify：ADR Ledger 開源驗證器

MIT 授權（單檔版另含 `@adr-ledger/core`〔Apache-2.0〕與 `@noble/*`〔MIT〕，見 `THIRD_PARTY_NOTICES.md`）。完全離線：不連線 ADR Ledger 的任何服務。命令列與網頁使用同一份驗證程式碼（`src/verify.ts`，底層為 `packages/core`）。網頁版內嵌之 ADR Ledger 標誌（取自 `brand/svg/adr-ledger-mark-small.svg`）屬品牌識別，不在 MIT 授權範圍；另行散布或改作時請移除或依商標政策（repo 根目錄 `TRADEMARK.md`）使用。

## 安裝與建置

```bash
# repo 根目錄
npm ci
cd tools/verifier
npm run build      # 產出 dist/adr-verify.mjs（CLI 單檔）與 dist/adr-verify.html（網頁單檔）
```

## 第一步：比對 ADR Ledger 金鑰指紋

證明包所附的 ADR Ledger 金鑰（`keys.a_log_keys`）只是快照，**不證明金鑰屬於 ADR Ledger**——任何人都能自產金鑰、自建樹、自簽收據與 STH。驗證器內建各地區已知 ADR Ledger 日誌金鑰指紋清單（`src/trust.ts`，版本 `KNOWN_A_KEYS_VERSION`）：

- 簽章金鑰在清單（正式、非示範）→ 自動信任；
- 不在清單 → 先把報告列出的指紋與 ADR Ledger 公開的指紋（官網、公開鏡像、證明書）比對，相符後以 `--trust-key <指紋>` 指定；未指定時「ADR Ledger 金鑰與公開指紋相符」為必要項「未驗（未釘選 ADR Ledger 金鑰）」，**結論「無法驗證」**，「3. ADR Ledger 簽發」不顯示 ✓；
- 示範金鑰（`adrl-tw-demo`，私鑰由公開字串衍生）列在清單只供辨識、**不自動信任**；以 `--trust-key` 明示後，報告開頭與結論標示「demo 金鑰，不具證據力」；
- 以 `--trust-key` 指定的指紋，報告一律列出並提醒「須與 ADR Ledger 公開者相同」：拿偽造者給的指紋釘選，偽造包也會「一致」。

目前正式 ADR Ledger 金鑰尚未簽發，清單只有 demo 金鑰。

## 命令列

```bash
FP=$(cut -d' ' -f2 examples/demo/trusted-keys.txt)            # 示範 demo 金鑰指紋（不具證據力）
node dist/adr-verify.mjs examples/demo/*.json --trust-key $FP  # 設定／輸入／輸出三段，一次驗
node dist/adr-verify.mjs examples/demo/*.json                 # 未指定 → 無法驗證（未釘選 ADR Ledger 金鑰），exit 2
node dist/adr-verify.mjs bundle.json --record original.json --trust-key <ADR Ledger 公開之指紋>   # 單筆
node dist/adr-verify.mjs bundle.json -r record.json --m <主秘密 m>   # 原文檔未附鹽時
node dist/adr-verify.mjs ... --json                           # 機器可讀報告
node dist/adr-verify.mjs ... --trust-key <ADR Ledger 金鑰指紋>          # 與 ADR Ledger 公開之金鑰指紋比對
node dist/adr-verify.mjs ... --strict                         # 時間點／錨定未驗即「無法驗證」
node dist/adr-verify.mjs ... --tsa-root <根憑證.crt>           # 另信任之 TSA 根（PEM 或 DER，可重複）；預設只信內建根
node dist/adr-verify.mjs ... --block-headers <headers.json>    # 自備比特幣區塊頭 {"<高度>": "<80 bytes hex>"}
node dist/adr-verify.mjs ... --bitcoin-network regtest         # 僅示範：報告與結論旁標示「regtest 示範，不具證據力」
node dist/adr-verify.mjs ... --mirror <鏡像目錄或檔>            # 公開樹根鏡像（adrl-mirror/1），參與跨證明包比對（可重複）
node dist/adr-verify.mjs bundle.json --escrow env.json --escrow-key key.json   # 以託管收件人私鑰解密信封取得原文包
node dist/adr-verify.mjs bundle.json --escrow release-package.json --escrow-key requester-key.json --escrow-export out/
                                                               # 釋出包＋申請時之一次性私鑰；另存原文包（含鹽、不含主秘密）
node dist/adr-verify.mjs certificate.json --record ...         # 存證證明書：驗 ADR Ledger 簽章、內含證明包、保管鏈頭錨定
```

任何輸入 JSON（原文、證明包、證明書、鏡像、託管信封）在解析前檢查重複鍵；有則該檔格式錯誤、結論「無法驗證」並指出鍵名（spec 01 §3）。

未建置時可用 `npx tsx src/cli.ts …`。結束碼：`0` 一致、`1` 不一致、`2` 無法驗證、`64` 用法或讀檔錯誤。

以下示範指令皆需加 `--trust-key $FP`。試一次故障：把 `examples/demo/intent.original.json` 換成 `examples/tampered/intent.original.json`（金額 5000 被改成 500），結論變「不一致」。

### 時戳與比特幣錨定（檢查 4、5）

預設只信內建 TSA 根憑證（DigiCert Trusted Root G4、FreeTSA）、只認比特幣主網、須 6 個確認。TSA 憑證鏈另依 RFC 5280 檢查：簽發者須 `basicConstraints cA=TRUE`、`keyUsage` 含 `keyCertSign`、遵守 `pathLenConstraint`，任何憑證帶未知 critical 擴充即拒。示範檔的時戳由本地假 TSA 簽發、錨定在 regtest 區塊上，所以不加選項時兩項都是「未驗」（結論仍為「一致（demo 金鑰，不具證據力）」，但註明不及於時間點與錨定；`--strict` 則為「無法驗證」）。要走完全部檢查：

```bash
node dist/adr-verify.mjs examples/demo/*.json --trust-key $FP \
  --tsa-root examples/l2l3-demo/demo-tsa-root.crt \
  --block-headers examples/l2l3-demo/block-headers.regtest.json \
  --bitcoin-network regtest --strict
# 結論：一致（demo 金鑰，不具證據力；regtest 示範，不具證據力）  exit 0
```

試時戳竄改：把 `examples/demo/intent.bundle.json` 換成 `examples/tampered/intent.bundle.timestamp-tampered.json`（時戳 genTime 被往前改一週），檢查 4 ✗，結論「不一致」（exit 1）。

區塊頭來源：
內建**難度期檢查點表**（`packages/anchor-verify` `MAINNET_CHECKPOINTS`，版本 2026.12.09，142 期：高度 697536–977760 每期連續，另含 OTS 官方 hello-world 範例所在之 356832、358848；自 mempool.space 與 blockstream.info 兩來源逐位元交叉比對，並本機重算雜湊、prev-hash 與難度調整；更新程序見 `docs/checkpoints.md`）。
1. `--block-headers` 使用者自備（取自自有 Bitcoin Core 或兩個公開 API 交叉比對）。每個區塊頭須通過所選網路之工作量檢查；主網另對照檢查點表（寬鬆）：表涵蓋之期 nBits 須相同、檢查點高度雜湊須相同；最新檢查點之後 nBits 不得比難度調整規則（每期最多 4 倍）容許更容易；表未涵蓋之舊期退用**最低工作量下限**（`MAINNET_WORK_FLOORS`：高度 ≥32256 難度 >1、≥500000 ≥1e11、≥700000 ≥1e12、≥840000 ≥1e13，皆比實際最低值低約一個數量級）。不要求鏈回檢查點。不通過 → 整份不採用、本項報「未驗」。
2. 證明包 `anchors[i].bitcoin_headers` 快照（主網，嚴格）：單一區塊頭只證明花了多少雜湊，難度 1 的假主網區塊頭在筆電上即可挖出（審查重現：643 秒），因此快照須（a）每塊所屬期在表內且 nBits 相同、（b）以 prev-hash 一路連到檢查點（反向：第一塊之 prev-hash 為檢查點或自檢查點開始；正向：一路連到下一期起點之檢查點）、（c）含 H…H+5 共 6 個相連區塊頭。通過 → 採用，報告標示「區塊頭取自證明包，已對照內建檢查點（檢查點表版本…）」；否則「未驗（須自備區塊頭）」，並提示可鏈回之快照應涵蓋的高度範圍（`snapshotRangeFor`）。錨定在最新檢查點之後的期時無法鏈回，須自備區塊頭或更新驗證器。
3. regtest（示範）仍採證明包快照（須 H…H+5 共 6 個相連區塊頭），報告標示「區塊頭取自證明包」與「regtest 示範，不具證據力」。

`--bitcoin-network regtest` 只供示範：regtest 區塊頭任何人都能在本機產生，報告開頭、結論旁與錨定項目都標示「regtest 示範，不具證據力」。

## 網頁

直接用瀏覽器開 `dist/adr-verify.html`（file:// 即可，斷網可用），把原文檔與證明包（或證明書）拖進去。檔案只在本機計算，頁面不發任何網路請求。

拖放區下方即「第一步：比對 ADR Ledger 金鑰指紋」（`--trust-key`）；未釘選時頁面頂端以紅色醒目提示、結論「無法驗證」；以 demo 金鑰驗證時頂端與結論旁標示「demo 金鑰，不具證據力」。「進階選項」與 CLI 對應：TSA 根憑證（`--tsa-root`，可多個）、比特幣區塊頭 JSON（`--block-headers`）、公開鏡像檔（`--mirror`，可多個）、解密託管（`--escrow`／`--escrow-key`；私鑰只在本頁記憶體中使用，不上傳、不儲存，「清除」即歸零）、regtest 開關（`--bitcoin-network regtest`）、嚴格模式（`--strict`）。網頁與 CLI 共用同一驗證核心（含 `packages/anchor-verify`），單檔約 322 KiB。

## 輸入

| 檔案 | 判別 | 內容 |
|---|---|---|
| 證明包 | `type: "proof_bundle"` | `docs/spec/04-proof-bundle.md` §2 |
| 原文包 | `type: "original"` | 完整紀錄＋`salt`（規格：出證只交 salt）；持有人若交主秘密，以 `record_secret`（base64url）提供，驗證器先以 `deriveSalt` 衍生 |
| 完整紀錄 | 有 `phase`、`schema_version` | 須另以 `--salt`／`--m` 提供 |
| 證明書 | `payload.type: "certificate"` | `docs/spec/06-certificate.md`；內含證明包自動取出逐筆驗證 |
| 公開鏡像檔 | `format: "adrl-mirror/1"` | `keys.json`、`regions/<r>/sth/*.json`（`--mirror` 或直接混入） |
| 託管信封 | `type: "escrow"` | 須以 `--escrow-key` 解密（spec 06-escrow） |
| 託管取回回應 | `{"envelope": {type: "escrow", …}}` | `GET /v1/escrow/sealed/{record_hash}` 之回應；同上 |
| 釋出包 | `type: "escrow_release_package"` | 以申請時之一次性私鑰（`--escrow-key`）解密（spec 06-escrow §7.6） |

### 託管解密（adr-escrow/1、/2、/3；v0.1.10）

全程在本機（CLI 或網頁）解密，不上傳任何資料；私鑰用完即歸零。

| 輸入 | 私鑰 | 說明 |
|---|---|---|
| `/1`、`/2` 信封 | 收件人私鑰 | 背景上傳之舊格式；`escrow.commitment` 一律「未驗」（不在日誌項目承諾內） |
| `/3` 信封或託管取回回應 | 代理商自鑰（`owner` 包裝）或部署者鑰（`deployer` 包裝） | 由信封重算 `escrow_sha256` |
| 釋出包 | 申請時產生之一次性私鑰 | 內容金鑰重封綁定 `release_id`；釋出包不含收件時之包裝，只比對其所載 `escrow_sha256` |

逐筆檢查：`escrow.decrypt`（解密成功，且原文＋主秘密重算之指紋＝信封標頭）、`escrow.commitment`（同時提供該筆之證明包或證明書時，與 ADR Ledger 收件時承諾之 `escrow_sha256`——日誌項目與收據，或證明書 `original_custody`——比對；不符 ✗、結束碼 1；未提供則「未驗」）。解出之原文包（04 §1：完整紀錄＋鹽，不含主秘密）自動加入一般驗證，並可另存（`--escrow-export <目錄>`；網頁每筆有「下載原文包」）。保管方層曾移交時，ADR Ledger 回傳之信封包裝為新版，重算值會與收件時不同；應以收件時之原信封比對。解不開者（錯鑰、密文或 `release_id` 被改、填充錯誤、`/2` 誤標 `/3`）結束碼 64，並逐筆列出原因。

多筆時自動配對：先比對重算之 `record_hash`，再比對明文欄位（tenant、agent、phase、prev_hash、client_time）。

## 檢查項目

| # | 名稱 | 證明 | 不證明 |
|---|---|---|---|
| 0 | 檔案格式與版本 | 欄位齊全、版本為 adr-ledger/0.1 | — |
| 1 | 原文沒被改 | 原文＋鹽重算之 `record_hash` 與 ADR Ledger 收到者相同；送件明文欄位與原文一致；代理人簽章有效 | 內容為真、動作合法；送件前造假 |
| 2 | 紀錄在當批總指紋內 | 葉雜湊、inclusion proof 至 STH 根；consistency（若附） | 沒送來的不存在 |
| 3 | ADR Ledger 簽發 | STH、收據之 ADR Ledger 簽章；收據與日誌項目一致；**金鑰在內建清單或 `--trust-key`（必要項）** | 以使用者指定指紋釘選時，結論只在指紋確為 ADR Ledger 公開者時成立；ADR Ledger 自填時間 |
| 4 | 時間點 | RFC 3161 時戳：不晚於 | 事件實際時間 |
| 5 | 連 ADR Ledger 都改不了 | log_head 併入區域總樹（本工具自驗）＋ OTS 比特幣錨定 | 內容為真 |
| 6 | 逐筆確認（v0.1.8，`src/confirmation.ts`；只在 intent 申報 `approval_kind = ui_confirmation` 或 `error_correction_offered = confirm_step`，或原文有 `confirmation_*` 時） | `confirm.declared`：明文申報與原文確認結果相符；`confirm.binding`：`confirmation_content_hash`、`confirmation_binding_hash` 重算相符，確認畫面所列金額、幣別、對象與執行參數相同（申報已確認而不符 → ✗）。需原文；未提出時未驗、**不列必要項** | 使用者確實看過畫面、確認者身分；介面確認不等於授權 |
| ＋ | 跨證明包與公開鏡像比對 | 同 log 各證明包之 ADR Ledger 簽 STH 同大小同根、不同大小以一致性證明相連；鏡像之區域總樹根與證明包相同。同大小不同根 → ✗「ADR Ledger 分叉證據」；無一致性證明相連 → 必要項未驗 | 未出現在本次檔案中的分叉 |
| ＋ | 證明書 ADR Ledger 簽發／調閱歷程鏈頭錨定 | 證明書 ADR Ledger 簽章、`content_hash`、金鑰釘選；`custody.anchored_head` 之 custody_head 葉 → 區域總樹根 → 區域根時戳／OTS，並核對鏈頭與調閱歷程 | 鏈頭之後的事件 |
| ＋ | 設定／輸入／輸出串接 | result.`intent_hash` 指向 intent、同 `trace_id`、intent 引用之 `config_hash` 與設定雜湊欄位（`system_prompt_hash`、`policy_doc_hash`、`tool_manifest_hash`、`capture_policy_hash`）與 config 紀錄一致 | 中間無未送交步驟 |

**三段比對**（`src/compare.ts`；不影響結論）：同時提供「部署者所存設定」（他代理人之 config，多半在部署者自己的租戶）、代理人載入之 config、intent（與 result）三段原文時，報告末另列：兩份設定之 `system_prompt_hash`、`policy_doc_hash`、`tool_manifest_hash`、`authorization_scope` 異同（部署者設定取 ADR Ledger 收件不晚於該 intent 之最新一份）；intent `amount` 與載入設定授權範圍上限（鍵名含 `max`／上限）之比較；並歸入三種情形之一——①設定相同、動作在範圍內（結果源於設定本身）②設定不同（載入的不是部署者所存那一版）③設定相同、動作超出範圍（輸出偏離）。只採用通過檢查 1 之原文；只呈現紀錄異同，不判斷責任。同一份證明包出現多次（例：兩方各自申請、內容相同之兩張證明書）只驗一次。

**歸因報告**（v0.1.18，規格 `docs/spec/07-apportionment.md`，`src/apportionment.ts`；不影響結論）：`--apportionment` 改輸出給理賠、再保讀的逐筆事實表。範圍＝本次提供之紀錄（由提出人選定為與事故相關者）；每筆動作（intent）列四欄——設定是否載入（部署者所存設定 ↔ 載入設定）、動作是否在設定範圍內（金額 ↔ 載入設定上限，另列部署者所存設定之上限）、是否經人工確認（明文申報＋原文確認紀錄檢查）、是否補送／有缺口（`late_submission`、串接檢查、所附證明書之覆蓋聲明）——並對應四格事實：保戶設錯／廠商未載入新設定／AI 偏離／人為核可，每格「是／否／無法判定／矛盾」附依據紀錄。四格不互斥；缺紀錄一律「無法判定」。**只列事實，不寫誰該賠、不給比例，結論欄固定留白（分攤由保險人依保單規則決定）**；分類欄位為客戶送件時之申報，驗證器不事後判定事故。報告非 ADR Ledger 簽發、無簽章；`content` 不含檔名與產生時間，相同檔案與選項重跑 `content_hash` 相同。

```bash
adr-verify 共用/*.json 案例2/*.json --trust-key <指紋> --apportionment            # 文字（--lang en 英文）
adr-verify 共用/*.json 案例2/*.json --trust-key <指紋> --apportionment --json     # 報告 JSON（adr-apportionment/1）
adr-verify 共用/*.json 案例2/*.json --trust-key <指紋> --apportionment-out 歸因報告/ # 另寫 apportionment.json、.zh.html、.en.html
```

網頁版結果區另列「歸因報告」卡，可下載 JSON 與中英 HTML（瀏覽器列印即存 PDF）。示範三案例之樣張：`npm run apportionment:samples -- <輸出目錄>`（拋棄式 PG、demo 金鑰、regtest；中英 PDF 以證明書同一條無頭 Chromium 管線列印）。

**錨定時間不得早於被錨定紀錄**（12-08 增補）：時戳 genTime 早於所蓋 STH 之時間逾 2 分鐘（ADR Ledger 與 TSA 時鐘誤差），或含 OTS 證明之比特幣區塊（H）時間早於總樹葉所記 STH 時間逾 2 小時（比特幣共識規則允許之區塊時間誤差），該項判 ✗「錨定時間早於被錨定紀錄，不合邏輯」（`src/l2l3.ts` `anchorTimeOrderProblem`；CLI 與網頁同一核心）。

檢查 1 之明文欄位為雙向比對：送件之每欄須在原文同值，原文中該 phase 之每個明文欄位（`plaintextFieldsOf(phase)`）也須出現在送件。

結論三態：任一 ✗ → **不一致**；否則任一必要項未驗 → **無法驗證**；否則 **一致**。檢查 4、5 預設不列為必要（`--strict` 則必要），未驗時結論會寫明「不及於時間點與錨定」。「未驗」永不算通過。

**上游請求編號**（v0.1.8；不影響結論）：通過檢查 1 之原文載有 `provider_request_id`／`provider_response_id` 時，報告另列（JSON `upstream_ids`：紀錄、收件時間、`model_provider`、編號），供持有人向模型或平台供應商調閱比對。ADR Ledger 與本工具都不向上游查證，只表示此編號不晚於收件時間已被記錄。

## TSA／OTS 驗證介面（12-08 接上錨定元件）

見 `src/l2l3.ts`。`defaultExternalVerifiers({ extraTsaRoots, bitcoinNetwork })` 回傳 `packages/anchor-verify` 之 `Rfc3161TimestampVerifier`（內建根＋使用者指定根）與 `OtsAnchorVerifier`（預設主網、6 確認）；仍可於 `verifyFiles(…, { external })` 注入他種實作（例如 `UnverifiedTimestampVerifier` stub）。`TimestampVerifier.verify({ tsa, token, chain, imprint, imprintAlg })`，`imprint` ＝ `timestamps[i].sth_tree_size` 所指 STH 之 `root_hash`；`AnchorVerifier.verify({ kind, ots, digest, claimed_block_height, block_headers? })`，`digest` ＝ `anchors[i].region_head.region_root`。

`anchors[i].region_head`（驗證器提案格式）：

```json
{ "leaf_input": { "spec": "adr-ledger/0.1", "type": "log_head", "log_id": "lg_…", "tree_size": 9, "root_hash": "<hex>", "sth_timestamp": "<ADR Ledger 時間>" },
  "leaf_hash": "<hex>", "inclusion": { "index": 1, "tree_size": 3, "audit_path": ["<hex>"] }, "region_root": "<hex>" }
```

## 開發

```bash
npm test             # 規格向量逐筆、故障注入、CLI、examples 一致性
npm run examples     # 重產 examples/（確定性）
npm run test:web     # 建置＋Playwright 拖入流程（需另裝 playwright 與 chromium）
```

`examples/` 之時戳符記與 .ots 取自 ADR Ledger 錨定服務的示範產物（副本在 `test/l2l3-demo/`；錨定元件本地假 TSA，私鑰已銷毀；regtest 區塊頭），不具證據力。`examples/l2l3-demo/` 放示範 TSA 根憑證與 regtest 區塊頭（不放在 `demo/`，免得 `demo/*.json` 誤收）。示範情境之 STH 或區域總樹根若變動，須由 ADR Ledger 重產錨定示範產物，再 `npm run examples`。

