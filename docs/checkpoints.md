# 比特幣主網難度期檢查點表

版本：2026.12.09（142 期；高度 697536–977760 每期連續，另含 356832、358848 兩期）
程式：`packages/anchor-verify/src/mainnet-checkpoints.ts`（產生檔，勿手改）、`packages/anchor-verify/src/checkpoints.ts`（檢查邏輯）
產生腳本：`scripts/checkpoints/fetch-checkpoints.mjs`

## 為什麼需要

比特幣錨定（OpenTimestamps）要對照「比特幣區塊頭」才能驗證。單一區塊頭的工作量只證明「花了多少運算」：
主網最低難度（難度 1）的假區塊頭在一般筆電上幾分鐘到十幾分鐘就能挖出，高度、時間、merkle root 都可任意填（獨立審查 2026-12-08 第 2 項，重現 643 秒）。

檢查點表把每個難度調整期（每 2016 個區塊）起點的**高度、區塊雜湊、難度值（nBits）、區塊時間**內建在驗證器裡。證明包所附的區塊頭快照必須：

1. 每塊的 nBits 與所屬期相同（同一期內主網難度不變）——偽造者每塊都得付出真實主網難度的算力；
2. 以 prev-hash（每個區塊頭記載前一塊的雜湊）一路連到某個檢查點：
   - **反向**：快照第一塊的 prev-hash 就是檢查點，或快照從檢查點那塊開始；
   - **正向**：快照一路連到下一期起點的檢查點那塊——檢查點的雜湊透過 prev-hash 鏈鎖定了前面每一塊，無法偽造。

兩者都通過時，報告標示「區塊頭取自證明包，已對照內建檢查點」。連不回去的快照不採用，本項「未驗（須自備區塊頭）」。

快照應涵蓋的高度範圍：`snapshotRangeFor(錨定高度)` 回傳較短的一種——反向「期起點 … 錨定高度+5」或正向「錨定高度 … 下一期起點」（最多 2017 個區塊頭，約 320 KB hex）。錨定在最新檢查點之後的期時無法鏈回，須等檢查點表更新或自備區塊頭。

## 使用者自備區塊頭（`--block-headers`）

使用者自己的節點或自行交叉比對的公開來源，視為可信來源，採**寬鬆**檢查：

- 表涵蓋的期：nBits 必須與表相同；檢查點高度的雜湊必須與表相同；
- 最新檢查點之後：nBits 不得比難度調整規則容許的更容易（每期目標值最多放寬 4 倍）；
- 表未涵蓋的舊期（2021 年以前，除 356832、358848 兩期）：退用最低工作量下限 `MAINNET_WORK_FLOORS`；
- 不要求鏈回檢查點。

## 最低工作量下限還需要嗎

以檢查點為主之後，下限只剩兩個用途：表未涵蓋之舊期的使用者自備區塊頭，以及檢查點表被刻意清空時的最後防線。證明包快照一律走檢查點（不在表內的期直接不採用），下限對快照已不起作用。下限值不變（皆比真實最低難度低約一個數量級，真實區塊頭不會觸發）；測試確認表內每期真實難度都高於下限。

## 資料來源與交叉比對

| 來源 | API |
|------|-----|
| mempool.space（Mempool Space K.K.） | `https://mempool.space/api/blocks/<高度>` |
| blockstream.info（Blockstream） | `https://blockstream.info/api/blocks/<高度>` |

兩者由不同業者以各自的節點營運。腳本對每個期起點 P 向兩來源各要一次 `/blocks/P`（回傳 P、P-1、… 多塊欄位），以欄位重組 80 bytes 區塊頭，並且：

1. 本機重算雙 SHA-256，須等於來源給的雜湊；雜湊須 ≤ nBits 目標（工作量合格）；
2. 兩來源的區塊頭逐位元相同；
3. P 的 prev-hash 等於 P-1 的雜湊；P-1 的 nBits 等於上一期起點的 nBits；
4. 依 Bitcoin Core `pow.cpp`（CalculateNextWorkRequired）由上一期第一塊與最後一塊的時間重算 P 的 nBits，須**完全相同**；變化在 ±4 倍內；
5. 只收至少 100 確認的期。

任何一項不符即停止（exit 2），不寫檔。請求速率合計每秒至多 2 次；確認夠深的回應快取在 `~/.cache/adr-ledger/checkpoints-http/`（可刪，刪了會重抓）。

同時寫出 `packages/anchor-verify/test/fixtures/mainnet-checkpoint-headers.json`（每個檢查點、其上一期起點與最後一塊的原始區塊頭），測試離線重算第 1、3、4 項，不需連網。

## 更新程序（建議每季，或有新錨定高度超出表時）

1. 在 repo 根目錄執行：

   ```sh
   node scripts/checkpoints/fetch-checkpoints.mjs --no-cache --check   # 先只比對：現有表與兩來源是否一致
   node scripts/checkpoints/fetch-checkpoints.mjs --version 2027.03.01  # 產生新表（版本號用日期）
   ```

   `--check` 回報「來源另有 N 個較新的期」屬正常；回報「現有表有 N 筆與來源不符」或 exit 2 時**停止**，人工查明（可能是來源被入侵、API 改版或鏈重組），不得改用單一來源。
2. 建議另以自有 Bitcoin Core 抽查最新幾筆：`bitcoin-cli getblockhash <高度>`、`bitcoin-cli getblockheader <雜湊>` 比對 hash 與 bits。也可用 `--source name=<Esplora 相容 API>` 換成或加入其他來源（至少兩個）。
3. 跑測試：`npm run test -w @adr-ledger/anchor-verify`、`npm run test --prefix tools/verifier`（檢查點表測試會重算每筆雜湊、prev-hash 與難度調整）。
4. 以 `git diff packages/anchor-verify/src/mainnet-checkpoints.ts` 確認只新增在表尾、既有列未變（既有列有任何變動即異常）。
5. commit 訊息寫明版本號、筆數、最新高度；重新建置驗證器（`npm run build:all`）並發布新版。報告會顯示所用的檢查點表版本。

選項：`--from <高度>`（預設 697536）、`--extra <期起點,…>`（預設 356832,358848）、`--min-confirmations <n>`（預設 100）、`--cache <目錄>`、`--no-cache`、`--record <起>-<迄>:<輸出檔>`（另錄一段連續區塊頭供測試，兩來源比對且須 prev-hash 相連）。

## 限制

- 檢查點表的可信度來自兩個公開來源一致＋本機規則重算；兩來源同時被入侵且給出自洽的假鏈，理論上可騙過腳本——但假鏈每塊都要符合真實難度與難度調整規則，成本等同改寫比特幣歷史。重要用途建議另以自有節點抽查（更新程序第 2 步）。
- 最新檢查點之後的錨定，快照無法鏈回，須自備區塊頭或等待驗證器更新。
- ADR Ledger 錨定服務目前只在證明包附 H…H+5 共 6 個區塊頭，連不回檢查點；需改為依 `snapshotRangeFor` 附足範圍（另案）。
