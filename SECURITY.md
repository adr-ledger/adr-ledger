# Security policy ／ 安全性政策

**中文**

請**不要**在公開 issue、討論區或 pull request 回報安全性問題。

回報管道：

1. **GitHub Private Vulnerability Reporting**（優先）：本 repo 的 **Security** 分頁 → **Report a vulnerability**。
2. 電子郵件：security@adrledger.com。

請盡量附上：受影響的套件與版本、重現步驟或概念驗證、影響評估（例如可偽造收據、可繞過 fail-closed、驗證器誤判「一致」）。

我們收到後會回覆確認，評估後告知處理方式與預計時程，修正釋出後依你的意願致謝。預覽版階段只對最新的預覽版提供修正。

範圍：本 repo 的程式碼與規格（SDK、攔截器、核心、驗證器、錨定驗證）。ADR Ledger 營運的服務若有問題，也請走上述管道。請勿對他人的資料或 ADR Ledger 的正式服務進行破壞性測試；本機假服務（`npm run dev-ledger`）可自由測試。

---

**English**

Please do **not** report security issues in public issues, discussions or pull requests.

How to report:

1. **GitHub Private Vulnerability Reporting** (preferred): the repository's **Security** tab → **Report a vulnerability**.
2. Email: security@adrledger.com.

Please include the affected package and version, reproduction steps or a proof of concept, and the impact (for example: forged receipts, bypassing fail-closed, the verifier reporting "consistent" for altered data).

We will acknowledge your report, then tell you how and when we plan to address the issue, and credit you after the fix is released if you wish. During the preview-release stage only the latest preview release receives fixes.

Scope: the code and specification in this repository (SDKs, interceptor, core, verifier, anchor verification). Issues in the service operated by ADR Ledger can be reported through the same channels. Do not run destructive tests against other people's data or ADR Ledger's production service; the local fake ledger (`npm run dev-ledger`) is free to test against.
