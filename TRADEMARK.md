# Trademark policy ／ 商標政策

**中文**

「ADR Ledger」名稱、「Agent Data Recorder」與 ADR Ledger 標誌（括號圓點標誌、字標、時戳印章）為誠律文化事業有限公司（Chen Law Cultural Enterprise Co., Ltd.，ADR Ledger 營運公司）之商標。本 repo 的程式碼授權（Apache License 2.0、MIT）**不包含**任何商標使用權；Apache License 2.0 第 6 條亦明定不授予商標權。

可以：

- 以文字如實描述你的軟體與 ADR Ledger 的關係，例如「相容 ADR Ledger 證明包格式 v0.1」「使用 ADR Ledger SDK」。
- 原樣散布未修改的本 repo（含驗證器網頁內嵌的小標誌）。

請勿：

- 將修改過的版本（例如改過的驗證器）以「ADR Ledger」名稱或標誌散布。散布修改版驗證器時，請移除內嵌標誌（`tools/verifier/scripts/build.ts` 的 `{{MARK_*}}` 改為你自己的圖示或留空），並改用不會令人誤認的名稱。
- 以會讓人誤以為由 ADR Ledger 提供、背書或認證的方式使用名稱或標誌（產品名、網域、App 名稱、社群帳號等）。
- 改變標誌比例、顏色組合、加外框或特效，或在標誌旁加上盾牌、鎖頭、區塊鏈方塊、天秤、法槌等圖案。
- 以「ADR Ledger 證明」「經 ADR Ledger 認證」等字樣標示非由 ADR Ledger 服務簽發的紀錄；以假服務或 demo 金鑰簽發的紀錄不具證據力，驗證器也會如此標示。

`brand/svg/` 只收驗證器建置所需的小標誌；完整品牌套件不在本 repo。其他用途請洽 hello@adrledger.com。

---

**English**

The "ADR Ledger" name, "Agent Data Recorder" and the ADR Ledger logos (bracket-and-dot mark, wordmark, timestamp seal) are trademarks of Chen Law Cultural Enterprise Co., Ltd. (the operator of ADR Ledger). The code licenses in this repository (Apache License 2.0, MIT) **do not** grant any trademark rights; section 6 of the Apache License 2.0 says so explicitly.

You may:

- Describe your software's relationship with ADR Ledger truthfully in words, e.g. "compatible with the ADR Ledger proof-bundle format v0.1" or "uses the ADR Ledger SDK".
- Redistribute this repository unmodified, including the small logo embedded in the verifier web page.

Please do not:

- Distribute modified versions (for example a modified verifier) under the ADR Ledger name or logo. When distributing a modified verifier, remove the embedded logo (replace the `{{MARK_*}}` substitutions in `tools/verifier/scripts/build.ts` with your own icon or nothing) and use a name that cannot be confused with ADR Ledger.
- Use the name or logo in a way that suggests ADR Ledger provides, endorses or certifies your product (product names, domains, app names, social accounts).
- Alter the logo's proportions or colour combinations, add frames or effects, or place shields, locks, blockchain blocks, scales or gavels next to it.
- Label records that were not signed by the ADR Ledger service as "ADR Ledger evidence" or "certified by ADR Ledger". Records signed by the fake ledger or with the demo key are not evidence, and the verifier says so.

`brand/svg/` contains only the small marks the verifier build needs; the full brand kit is not part of this repository. For other uses contact hello@adrledger.com.
