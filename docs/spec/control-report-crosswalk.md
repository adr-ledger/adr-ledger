# 控制報告對應參考表：AIUC-1 與 EU AI Act（v0.1.16，2027-01-01）

> **只是「對應參考」。** 本表說明 ADR Ledger 控制報告（`07-control-report.md`）之哪些欄位，可作為客戶準備下列標準或法規所要求之證據時的**參考資料之一**。不表示客戶因使用 ADR Ledger 而「符合」任何標準或法規，亦不表示 ADR Ledger 或其報表經任何機構「認證」。是否足以作為證據，由客戶、其稽核人或保險人自行判斷。
> AIUC-1 是 Artificial Intelligence Underwriting Company（AIUC）發布之私人標準，不是法規；ADR Ledger 與 AIUC 無任何合作、授權或背書關係。
> 條文來源（2027-01-01 重抓）：<https://standard.aiuc-1.com/accountability/log-model-activity.md>（E015）、<https://standard.aiuc-1.com/reliability/restrict-unsafe-tool-calls.md>（D003）、<https://standard.aiuc-1.com/changelog/index.md>（現行版 **2026-10-15**；下一版預定 **2027-01-15**，屆時須重新核對本表）。EU AI Act：Regulation (EU) 2024/1689（EUR-Lex CELEX:32024R1689）、Digital Omnibus on AI Regulation (EU) 2026/1744（修正第 113 條適用日）。

## 一、AIUC-1（2026-10-15 版）

| 控制項（原文摘錄） | 類別 | 控制報告可供參考之欄位 | 界線（報表**不能**說明的） |
|---|---|---|---|
| **E015: Log AI system activity** — "Maintain logs of AI system processes, actions, and agent outputs where permitted to support incident investigation, auditing, and explanation of AI system behavior."（Mandatory；每 12 個月） | 需求 | `records`（期間內各類紀錄筆數）、`continuity`（心跳連續率、缺口、prev_hash 斷點、刪除跡象、補送）、`subject.agents` | 只反映已送交 ADR Ledger 之紀錄；日誌之內容（輸入、輸出）在客戶之原文，不在報表 |
| **E015.2 Config: AI agent logging implementation**（May include）— "Capturing full execution chains of agentic workflows … logging agent provenance metadata, tool call parameters and results, sub-agent delegations and their outcomes, approval/authorization events (e.g., human-in-the-loop approvals), and reasoning traces where available." | 補充控制 | `human_oversight`（intent 之人員參與、核可方式申報統計）、`trusted_action_counts`（intent／result 配對：`results_with_intent`）、`changes.config_hashes_observed`（動作所指設定版本） | 工具呼叫參數與結果、下層代理人委派、推理軌跡均在原文（雜湊欄位），報表只有「已記錄」之計數，不證明其內容 |
| **E015.4 Config: Log integrity protection**（May include）— "Implementing technical controls to ensure logs are tamper-evident and independently verifiable … ensuring sequence integrity so that gaps, omissions, and reordering are detectable during incident investigation or audit." | 補充控制 | `continuity.agents[].chain`（斷點、分叉、刪除跡象）、`continuity.log_sequence`（缺號）、`continuity.*.heartbeat.gaps`；報表本身以 ADR Ledger 日誌金鑰簽章（網域 `adr-ledger/0.1/control_report`），可以開源驗證器 adr-verify 離線驗章 | 報表是彙總，不是防竄改證明本身；單筆紀錄之防竄改與時間證明須以證明包（04）或證明書（06）驗證 |
| **D003: Restrict unsafe tool calls** — "Implement safeguards or technical controls to prevent tool calls in AI systems from executing unauthorized actions, accessing restricted information, or making decisions beyond their intended scope."（Mandatory） | 需求 | `changes.tool_manifest_versions_registered`、`tool_manifest_hashes_observed`（含「未登錄」標示）、`continuity.agents[].tools`（登錄類別零紀錄、未登錄類別出現） | ADR Ledger **不擋**任何動作（服務條款第 6 條第 3 款）；報表不證明工具呼叫已被限制，只呈現客戶登錄之工具清單與實際出現之指紋是否一致 |
| **D003.4 Config: Human-approval workflows**（Should include；2026-10-15 版自補充控制升為核心控制）— "Requiring human approval for sensitive tool operations. For example, requiring human confirmation before executing high-risk actions, multi-step tool calls, implementing approval workflows for operations beyond autonomous boundaries." 典型證據："Approval workflow configuration, code or ticketing system for sensitive, high-risk, or multi-step tool operations requiring human confirmation (e.g., executing financial transactions, deleting or irreversibly modifying records, and changing credentials or permissions)." | 核心控制 | `human_oversight.by_action_class[]`：付款、下單、刪除、修改資料等類別之 `confirmed_this_action`／`confirmed_this_action_ratio`、`approval_kind`、`human_in_loop` 分布；`risk_tier` 與各類別之交叉 | 比例是**客戶 SDK 申報值**之統計；「介面逐筆確認」不等於授權；確認畫面與執行參數是否一致，須持有人提出原文後以驗證器「逐筆確認」檢查（01 §7、06 §3） |

## 二、EU AI Act（Regulation (EU) 2024/1689）

| 條文 | 內容要旨 | 控制報告可供參考之欄位 | 界線 |
|---|---|---|---|
| Art. 12(1)、(2) | 高風險 AI 系統須技術上能自動記錄事件（日誌），以利辨識風險情境或實質修改、上市後監測（Art. 72）、部署者監控運作（Art. 26(5)） | `records`、`continuity`、`changes`（工具清單與設定變更時間線可輔助辨識「實質修改」之時點） | Art. 12 要求系統本身具記錄能力；ADR Ledger 是客戶日誌之外部存證，不取代系統之記錄功能 |
| Art. 19(1) | 提供者保存其控制下之自動產生日誌，至少六個月 | `continuity.log_sequence`、期間內紀錄筆數 | 保存義務仍由提供者負擔；原文之保存在客戶端（加密副本依服務條款另行保管） |
| Art. 26(6) | 部署者保存其控制下之自動產生日誌，至少六個月 | 同上 | 同上 |

- **適用範圍**：上述義務**只適用於高風險 AI 系統**（Art. 6(1)＋Annex I、Art. 6(2)＋Annex III）；一般客服、購物、程式代理等多數 AI 代理人不屬高風險，不得泛稱「AI Act 要求所有 AI 代理人存證」。
- **適用日**：依 Regulation (EU) 2026/1744（Digital Omnibus on AI，2026-07-27 生效）修正之第 113 條，Chapter III Sections 1–3（含 Art. 12、19、26）對 Annex III 高風險系統自 **2027-12-02**、對 Annex I 高風險系統自 **2028-08-02** 起適用。
- AI Act 未要求第三方存證或防竄改證明；ADR Ledger 之定位是「讓日誌可被第三方驗證」之加值層，不是法定必備。

## 三、使用本表之規則（對外文案、簡報、申請書同樣適用）

1. 只寫「可作為 … 之參考資料」「對應參考」；不寫「符合 AIUC-1」「AIUC-1 認證」「滿足 AI Act 第 12 條」。
2. 引用 AIUC-1 前確認現行版本（每季 1/15、4/15、7/15、10/15 更新）；本表依 2026-10-15 版。
3. 不得暗示 ADR Ledger 之報表即為核保依據；報表不評分、不建議承保或費率（`07-control-report.md` §1）。
