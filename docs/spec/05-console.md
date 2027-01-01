# 05 租戶後台：調閱權、保管紀錄、連續性報表、爭議保全通知（v0.1 增補）

> 2026-12-08 租戶後台增補。**只新增定義，不改 01–04 任何既有定義**（紀錄、送件、日誌、證明包格式不變；既有路由回應不變）。
> 證明書（JSON＋PDF）見 `06-certificate.md`。v0.1.1 增補以「v0.1.1」標示。

## 1. 當事人與調閱權

| 名詞 | 定義 |
|---|---|
| party | 契約當事人，`vd_…`（廠商）或 `dp_…`（部署者），由 ADR Ledger 營運者以 `POST /v1/admin/parties` 建立並發給後台憑證 `adrl_c_…`（只存 SHA-256）。後台憑證與代理人送件用的租戶 token 不互通 |
| owner | 租戶的締約人（必須等於該租戶之 `vendor_id` 或 `deployer_id`）；每租戶恰一位 |
| co_client | V+D 三方契約之另一方；只由 ADR Ledger 營運者在契約簽署後登錄（付費方無法自行移除對方權限）；只增不刪 |

存取規則：

| 對象 | owner | co_client（V+D） | 無角色（含 V-only 被標記之部署者） |
|---|---|---|---|
| 紀錄（明文欄位、收據、inclusion proof） | 租戶內全部 | **登記為服務自己之代理人**（`serves_party_id` 等於自己）所送之紀錄（v0.1.2；v0.1.1 原為「紀錄之 `vendor_id` 或 `deployer_id` 等於自己者」，該標籤由送件方單方填寫，現只作顯示） | 無（404，不揭露存在與否） |
| 代理人、金鑰、工具清單 | 全部；可註冊、輪替、撤銷、登錄工具清單 | `serves_party_id` 等於自己之代理人；唯讀 | 無 |
| 連續性報表 | 全部代理人 | 服務自己之代理人 | 無 |
| 保管紀錄事件 | 全部 | `parties` 含自己者 | 無 |
| 選用明文欄位開關 | 檢視、變更 | 檢視與變更歷程（唯讀） | 無 |
| 爭議保全通知 | 全部；可提出 | 自己提出或受通知者；可提出（限自己可見之紀錄） | 無；被列為受通知人時標「須由提出人另以書面送達」 |
| 加密託管下載（v0.1.1） | 租戶內全部紀錄之託管密文 | 服務自己之代理人所送紀錄之託管密文（v0.1.2） | 無（404） |
| 證明書（06-certificate） | 申請、檢視、下載（全部紀錄） | 申請、檢視、下載（服務自己之代理人所送紀錄，v0.1.2）；兩方同證據狀態下內容相同 | 無 |

標籤綁定（v0.1.2）：收件時 `vendor_id` 必須等於租戶登記之廠商、代理人有 `serves_party_id` 者 `deployer_id`（或 `vendor_id`）若有必須等於之（02 §3 第 8a 項，`422 party_tag_mismatch`），缺漏者照收並標 `party_inferred: "agent_registration"`（v0.1.4，推定），故服務對象之紀錄標籤與登記一致；保管紀錄事件 `parties` 中之 co_client 亦依代理人登記判定。`access-matrix` 之 co_client 列 `scope` 由 `tagged_with_self` 改為 `agents_serving_self`。

模式判定（`/v1/console/access-matrix`）：owner 為部署者＝**D-only**；owner 為廠商時，對每一部署者：已登錄為 co_client＝**V+D**，否則＝**V-only**。三方對等：同一筆紀錄，owner 與 co_client 取得之 `entry`、`leaf_hash`、`receipt`、`inclusion` 逐位元相同。

## 2. 保管紀錄（custody chain）

每租戶日誌一條，記錄「證據周邊發生的事」：

| `event_type` | 何時 | `parties`（owner 以外可見者） |
|---|---|---|
| `record_accessed` | 每次調閱（`GET …/records/{seq}`）；**先寫入再回傳資料**，寫不進去就不回資料 | 調閱者＋該紀錄上屬 co_client 之 `vendor_id`／`deployer_id` |
| `dispute_notice_filed`／`dispute_notice_acknowledged` | §4 | 全部受通知人 |
| `options_changed` | 選用明文欄位開關實際變更（無變更不記）；後台與 admin 兩入口皆記 | 全部 co_client |
| `agent_registered`／`agent_key_added`／`agent_key_revoked` | 代理人註冊、金鑰輪替、撤銷；後台與 admin 兩入口皆記 | 代理人之 `serves_party_id` |
| `tool_manifest_registered` | 工具清單新版本 | 同上 |
| `party_linked` | 營運者登錄 owner／co_client | 被登錄者 |
| `certificate_issued`（v0.1.1） | 申請證明書（06 §6）；**先寫入再出具** | 得申請者中之 co_client＋申請人 |
| `escrow_downloaded`（v0.1.1） | 下載加密託管密文（後台 `GET …/records/{seq}/escrow` 或租戶 API `GET /v1/escrow/{record_hash}`）；**先寫入再回傳**，寫不進去就不回資料；`body.via ∈ {console, tenant_api}`；`escrow.access_events` 另行保留 | 下載者＋該紀錄上屬 co_client 之 `vendor_id`／`deployer_id` |
| `agent_writer_kind_changed`（v0.1.1） | ADR Ledger 營運者變更代理人寫入路徑（`sdk`／`mcp_interceptor`）；無變更不記 | 代理人之 `serves_party_id` |
| `a_outage_recorded`（v0.1.2） | ADR Ledger 營運者登錄停機（`POST /v1/admin/outages`）；與停機紀錄同一交易寫入**該地區每一個有效租戶日誌**；`body` ＝ `outage_id`、`record_hash`（＝SHA-256(JCS(停機紀錄))）及停機紀錄全部欄位 | 全部 co_client |
| `escrow_access`（v0.1.2） | 託管上傳、列出、對帳、金鑰登記、被拒或查無之下載；與 `escrow.access_events` 該列同一交易寫入擁有租戶（無則行為租戶）之鏈；`body` ＝ 該列欄位＋`access_event_hash`。成功下載仍為 `escrow_downloaded`，該等列以 `custody_log_id`／`custody_seq` 指向之 | 無（owner 可見） |

事件格式（JSON，`event_hash` 與簽章皆以 `jcs-1/nfc` 正規化）：

```
event = { spec:"adr-ledger/0.1", type:"custody_event", log_id, seq, prev_event_hash, recorded_at,
          event_type, actor:{kind:"party"|"operator", party_id?}, parties:[…排序、不重複], body:{…} }
event_hash    = SHA-256( JCS(NFC(event)) )                                  # 小寫 hex
ADR Ledger 簽章輸入    = UTF-8("adr-ledger/0.1/custody_event\n") || JCS(NFC(event))  # Ed25519，同 ADR Ledger 日誌金鑰
第一筆 prev_event_hash = 64 個 "0"；recorded_at 同鏈內單調不減
```

- 不可刪改：`ledger.custody_events` 與 `ledger.outages` 以觸發器拒絕 UPDATE／DELETE／TRUNCATE；`ledger.custody_heads` 只能前進；API 無任何修改或刪除路由。
- 驗證：`GET …/custody/verify` 由資料庫重算全鏈（雜湊、前後鏈結、ADR Ledger 簽章、head）；v0.1.2 起另比對**已錨定之鏈頭**（接錨定服務時，`anchored_heads_checked` 為比對筆數；持有 ADR Ledger 金鑰者重簽整條鏈亦會 `anchored_head_mismatch`）與託管存取列（`access_row_missing`／`access_row_altered`）。繞過觸發器之竄改、刪除、改內容後重算雜湊，分別以 `event_hash_mismatch`、`seq_gap`／`prev_hash_mismatch`／`head_mismatch`、`signature_invalid` 報出。函式：`packages/core` `custodyEventHash`／`signCustodyEvent`／`verifyCustodyEvent`／`verifyCustodyChain`。
- 保管鏈 head 之外部錨定（v0.1.1）：鏈頭以 `custody_head` 葉併入區域總樹（05-anchoring §2.2），隨總樹根取得 RFC 3161 時戳與 OTS 錨定。
- 新增事件類型（v0.1.1）於 core `CUSTODY_EVENT_TYPES` 凍結清單之外以同一格式寫入；`verifyCustodyChain` 不檢查類型，舊驗證程式照常驗鏈。
- 保管紀錄 **不含自由文字**：爭議通知之案件參考與備註只存帳號庫（`accounts.dispute_notices`），保管紀錄只有代碼、流水號、雜湊。

## 3. 連續性報表（`GET …/continuity?from&to`，預設最近 24 小時，上限 31 天）

每代理人：

| 欄 | 計算 |
|---|---|
| `heartbeat.continuity_rate` | 視窗＝[max(from, 該代理人第一筆收件時間), to)。取準時心跳（`late_submission≠true`）之 **ADR Ledger 收件時間**；相鄰兩點（含視窗兩端）間隔 >120 秒為缺口，缺口缺少時間＝間隔−60 秒，扣除與 ADR Ledger 停機區間（只限及時登錄者，v0.1.2）重疊部分；比率＝1−Σ缺少時間／（視窗長−ADR Ledger 停機重疊）。客戶端時鐘只記不採 |
| `heartbeat.gaps` | 各缺口起訖、分鐘數、其中 ADR Ledger 停機分鐘數 |
| `heartbeat.late` | 補送心跳數 |
| `chain.prev_hash_gaps` | `chain.prev=not_yet_seen` 且前一筆**至今仍不在日誌**之 seq（斷點）；之後已補到者另列 `out_of_order_resolved` |
| `chain.prev_missing_now`（v0.1.3） | 收件時 `chain.prev=found`、現在前一筆**已不在日誌**之 seq：日誌只增不改，此項非空即表示紀錄在資料庫層被刪除（須繞過只增觸發器） |
| `log_sequence`（報表頂層，v0.1.3） | `{tree_size, entries, missing_count, missing_seqs（至多 50）, truncated?, note}`：小於樹大小卻查無紀錄之流水號；非空即刪除跡象，以自我稽核 `audit-log` 核對 |
| `chain.forks` | `chain.fork=true` 之 seq |
| `chain.foreign` | `chain.prev=foreign` 之 seq |
| `results_without_intent` | result 之 `intent_hash` 不在日誌者（事後補記） |
| `late_submission` | 期間 `late_submission=true` 筆數與 seq |
| `tools` | 與最新登錄工具清單比對：註冊類別期間零紀錄、未註冊類別出現、`tool_manifest_hash` 不屬任何已登錄版本之紀錄 |
| `a_outages`（報表層） | 與期間重疊、**及時登錄**之 ADR Ledger 停機區間（`POST /v1/admin/outages`，ADR Ledger 簽章，只增）；自心跳連續率扣除 |
| `a_outages_claimed_late`（報表層，v0.1.2） | `{label:"ADR Ledger 主張之停機（事後登錄）", note, items[]}`：登錄時點（`recorded_at`）晚於停機結束逾設定時限（`ADRL_OUTAGE_LATE_AFTER_HOURS`，預設 24 小時）者；**不扣除**，缺口照列，`heartbeat.gaps[].claimed_late_outage_minutes` 註明重疊分鐘數。v0.1.1 以前無簽章登錄時點之舊紀錄一律視為事後登錄 |
| `second_writer`（報表層，v0.1.1） | `writer_kind = mcp_interceptor` 之代理人另列於 `second_writer.agents`（不混入 `agents`），附固定文字 `statement`（＝MCP 攔截器 `ext.adr_recorder.statement_zh`：第二寫入路徑與被稽核方同一環境運行、獨立性有限） |

停機紀錄格式（v0.1.2）：`{spec, type:"a_outage", region, started_at, ended_at, cause, recorded_at, late_registered}`；ADR Ledger 簽章輸入 ＝ `UTF-8("adr-ledger/0.1/a_outage\n") || JCS(NFC(紀錄))`（日誌金鑰）。`recorded_at`＝ADR Ledger 登錄時點（v0.1.1 未入簽章，ADR Ledger 可回溯登錄而不留痕）；`late_registered`＝`recorded_at − ended_at` 大於設定時限。登錄同時寫入各租戶保管鏈 `a_outage_recorded`（§2），隨 `custody_head` 錨定（05-anchoring §2.2），故 ADR Ledger 何時主張停機有外部時戳。證明書覆蓋聲明同此規則（06-certificate §4）。

工具清單雜湊：`tool_manifest_hash = SHA-256(JCS(NFC({tools:[{name, action_class, risk_tier}…] 依 name 排序})))`（`toolManifestHash`）。SDK（TS、Python）給工具陣列（或 `{tools}`）時以同一定義計算（12-08 修正，跨語言向量 `sdks/testdata/tool-manifest.json` 由 core 產生），報表即比得上。報表固定附聲明：只反映已送交 ADR Ledger 之紀錄、不證明未送交之動作不存在、分母由客戶自行登錄。

## 4. 爭議保全通知

`POST …/disputes`，標頭 `Idempotency-Key`（8–128 字元，必填），本文 `{seqs[1..50], case_ref?, note?}`。

1. 提出人須能看見所列每一筆紀錄，否則 404（不揭露哪一筆不存在）。
2. 受通知人＝租戶 owner ∪ 各紀錄之 `vendor_id`／`deployer_id` ∪ 提出人。在該租戶有角色者 `delivery=console`（後台即送達）；無角色者（如 V-only 之部署者）`delivery=manual_required`，由提出人另以書面（例：存證信函）送達，ADR Ledger 不代寄。
3. ADR Ledger 產生通知書全文：列通知編號、通知時點（ADR Ledger 時間）、提出人、受通知人與送達方式、每筆流水號與 `record_hash`，要求自通知時點起保全原文與每筆主秘密 m（或鹽），並載明「通知時點後原文或主秘密之滅失，屬爭議發生後之滅失」及「ADR Ledger 不就爭議是非表示意見」。
4. 同一交易內寫入：保管紀錄 `dispute_notice_filed`（含 `notice_id`、`records`、`notified_parties`、`letter_hash`＝通知書 UTF-8 之 SHA-256、`preservation_from`）＋帳號庫通知與受通知人列；任何一步失敗全部回滾。
5. 冪等：同一提出人＋同一 key＋同一請求（seqs 排序後相同）→ HTTP 200、`replayed:true`、同一通知；同 key 不同請求 → 409 `idempotency_conflict`；併發重送只產生一份。
6. 受通知人可於後台確認收受（`…/ack`，冪等），寫入 `dispute_notice_acknowledged`。

## 5. 選用明文欄位開關

`allow_data_categories`、`allow_recipient_domain`、`allow_reconcile_tag`（v0.1.1）預設關閉（#6）；未開而送來即 `422 optional_field_disabled`（spec 02 §3 第 5 項）。只有 owner（後台）或 ADR Ledger 營運者（admin）可變更，各入口語意相同：每次實際變更寫一筆 `options_changed`（`changes:[{field, before, after}]`），無變更不寫。MCP 攔截器之 `POST /v1/admin/tenants/{id}/reconcile` 保留，內部改呼叫同一函式（`ConsoleService.setOptions`）；`POST /v1/admin/agents/{id}/writer-kind` 改呼叫 `ConsoleService.setWriterKind`（`agent_writer_kind_changed`）。

## 6. 平台持有資料之影響

本增補新增保存：party 名稱與後台憑證雜湊、owner／co_client 登錄、代理人 `serves_party_id`、客戶自報之工具清單（工具名稱、類別、風險級）、爭議通知之案件參考／備註／通知書全文（帳號庫）、保管紀錄（紀錄庫，只含代碼、流水號、雜湊）、ADR Ledger 停機區間。§5.4 表中「調閱、證明書申請、爭議保全通知紀錄」「租戶帳號與聯絡資料」兩列已涵蓋前述帳號庫資料；**工具清單內容**為新列，建議回寫至資料清單（非個資；屬營業資訊；保存期同紀錄）。

## 7. v0.1.9 增補：原文強制加密託管之保管事件、限期提出請求（E1）

| `event_type` | 鏈 | 何時 |
|---|---|---|
| `escrow_mode_changed` | 租戶 | 營運者變更 `required`↔`hash_only`（body 只有前後值與理由、契約代號之 SHA-256） |
| `escrow_release_requested`／`escrow_released` | 租戶 | 釋出申請成立／執行完成（含公開事件之 seq 與雜湊） |
| `escrow_wraps_destroyed` | 租戶 | 刪除登記＋加密銷毀（`record_hashes`、`basis`、`backup_expires_at`） |
| `escrow_downloaded`（`via: custody_api`） | 租戶 | 代理商取回自己之 `/3` 信封（先寫後回） |
| `escrow_release_wraps_rewrapped` | 租戶 | 保管方移交後新包裝存入 |
| `production_request_filed`／`originals_produced`／`production_refused` | 租戶 | 限期提出請求 |
| `escrow_layer_key_registered`／`_retired`、`escrow_release_approver_registered`、`escrow_release_logged`、`escrow_custodian_handover_logged` | **公開釋出鏈**（06-escrow §7.6） | 金鑰、核准人、釋出、移交；免驗證可讀、寫入公開鏡像 |

**限期提出請求**（報告 §2 保留項）：`POST /v1/console/tenants/{tenant_id}/production-requests {seqs[1..50]}`（提出人須看得見所列紀錄，否則 404），期限＝提出時點＋14 日；租戶 owner 以 `…/{request_id}/response {outcome: produced | refused}` 回覆；`GET` 列表狀態 `open／produced／refused／unanswered`（逾期未答）。owner 看全部、其他人只看自己提出者。釋出程序與本請求獨立：代理商自行提出原文即可不必走釋出。

前稿（保管稿）之保管抽查、原文庫偵測、`escrow_only` 不做；爭議保全通知（§4）沿用，且為刪除登記之法律保全閘門（06-escrow §7.7）。

## 8. v0.1.10 增補：爭議保全結案登記與到期解除（E2，2026-12-11）

依據：三方協議之爭議保全條款（爭議終結後六十日內暫停刪除，期間屆滿前得另提通知延長）。

| 項目 | 規則 |
|---|---|
| 登記 | `POST /v1/console/tenants/{tenant_id}/disputes/{notice_id}/closure {resolved_on, basis, document_sha256?}`；看得見該通知者（提出人、在該租戶有角色之受通知人、owner）皆可登記。`resolved_on`＝爭議終結之日曆日（Asia/Taipei），不得晚於今日、不得早於通知日；`basis ∈ final_judgment / arbitral_award / settlement / withdrawal / other`；`document_sha256` 選填（判決確定證明、和解書等之雜湊，ADR Ledger 不收文件本身） |
| 一次 | 每一通知只能登記一次；相同內容重送 → 200 `replayed`；不同內容 → 409 `conflict`（更正＝另提通知，不改舊登記） |
| 期間計算 | 民法第 120 條第 2 項（始日不算入）、第 121 條第 1 項（末日終止）：終結日 D → 第 1 日 D+1 … 第 60 日 D+60，於 D+60 之 24:00（台北）終止；`hold_until`＝(D+61) 00:00:00+08:00，**此時點（含）起**保全解除。登記日晚於 D 者自登記日起算（取兩者較晚），使他方在 ADR Ledger 留有登記後仍有完整六十日可另提通知延長 |
| 效力 | 只影響 ADR Ledger 端之刪除閘門（06-escrow §7.7 `legal_hold`）：同一紀錄另有其他仍在保全中之通知者照樣 409；延長＝期間屆滿前另提通知（§4） |
| 保管紀錄 | 登記時 `dispute_closure_registered`（body `{notice_id, resolved_on, basis, document_sha256, hold_until, hold_days: 60}`，parties＝全部受通知人）；屆期時 `dispute_hold_released`（`{notice_id, hold_until, record_hashes}`，actor operator），由定期掃描（`ADRL_DISPUTE_HOLD_SWEEP_MS`，預設 1 小時）或屆期後第一次刪除請求寫入，每一通知只寫一次，且**先於**任何據以執行之 `escrow_wraps_destroyed` |
| 查詢 | 通知物件另帶 `closure`（null 或登記內容＋`hold_until`）、`hold`（`in_force`／`released`）、`released`（null 或 `{released_at, custody_seq}`） |
| 資料表 | `accounts.dispute_closures`、`accounts.dispute_hold_releases`（只增，觸發器禁改刪；migration 070） |

## 9. v0.1.11 增補：刪除規則收緊（2026-12-12）

- 爭議保全通知（§4）與結案解除（§8）仍是 ADR Ledger 端一切銷毀之閘門；v0.1.11 起銷毀只剩兩條路徑，**皆非租戶觸發**（06-escrow §7.12）：保存期滿（營運者排程，最短 5 年）與當事人本人之刪除請求（身分驗證人簽章＋30 日公開等待期）。租戶呼叫 `POST /v1/escrow/sealed/deletions` 一律 403 `deletion_not_permitted`。
- 新增租戶保管事件：`escrow_retention_changed`、`escrow_retention_skipped`、`data_subject_erasure_requested`、`data_subject_erasure_held`、`data_subject_erasure_refused`（內容見 06-escrow §7.12.6）。`data_subject_erasure_requested` 之 `parties` 列出租戶 owner 與紀錄所載各方：受通知方在後台即可看見，得於 30 日等待期內依 §4 提出爭議保全通知擋下。
- `escrow_wraps_destroyed` 另可帶 `run_id`、`retention_years`（保存期滿）或 `request_id`（當事人請求）；既有欄位不變。

## 10. v0.1.16 增補：控制報告之保管事件（2027-01-01）

- 新增租戶保管事件 `control_report_issued`（出具控制報告；先寫入再出具）、`control_report_shared`（客戶分享給已連結保險人）與 `control_report_downloaded`（保險人每次取得分享給它之報表；**先寫入再回傳**，寫不進去就不回資料，同 `record_accessed`），`parties` 皆為共同接入之他方；內容見 `07-control-report.md` §4、§5。
- 控制報告之 `continuity` 段沿用本文件 §3 之連續性計算（`agentContinuitySql`），定義不變。

## 11. v0.1.19 增補：免費開發者層（06-escrow §7.17）

| 事件 | 鏈 | 說明 |
|---|---|---|
| `escrow_mode_changed` | 租戶 | body 另帶明文 `basis`（`free_developer_tier`＝建立時依方案預設；`insurable_upgrade`＝租戶自助升級，actor 為該當事人）；v0.1.9 管理端之事件不變 |
| `intake_suspended`／`intake_resumed` | 租戶 | 營運者對開發者層租戶之濫用停收／恢復；body `{reason_sha256, records_kept: true}` |

連續性報表（§3）：租戶目前為只存指紋時另帶 `original_custody: "none"`、`custody_tier`、`custody_statement`（固定文字）；其他租戶輸出不變。
