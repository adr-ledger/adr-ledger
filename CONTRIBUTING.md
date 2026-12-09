# Contributing ／ 參與貢獻

**中文**

感謝參與。本 repo 是 ADR Ledger 的開源部分（規格、核心、SDK、MCP 攔截器、驗證器、範例）；存證服務本身不在這裡。

## 開始

```bash
npm ci
npm run build
npm test                                   # TypeScript 全部測試＋範例（假服務，離線）
python3 -m venv .venv && .venv/bin/pip install -r sdks/python/requirements-test.lock && .venv/bin/pip install --no-deps -e sdks/python
ADRL_PYTHON=.venv/bin/python npm run test:python
npm run scan                               # 發布前清查
```

## 規則

- **規格 v0.1 已凍結**：改 `docs/spec/` 的任何定義都要升版號並在 PR 說明理由；`docs/spec/schemas/` 與 `docs/spec/test-vectors/` 由 `npm run spec:gen` 從 `packages/core` 產生，不要手改（測試會比對）。
- `packages/core` 既有匯出不改語意，只新增；SDK、驗證器與服務端共用它。
- TypeScript 與 Python SDK 行為要一致：改一邊時同步另一邊，並更新跨語言向量（`sdks/testdata/`）。
- 新行為要附測試；失敗路徑（服務不可用、逾時、竄改、重送）要有故障注入測試。
- 測試不得連外網；需要服務時用假服務 `sdks/typescript/test/fake-ledger`。
- 不要提交金鑰、權杖、`.env` 或個人資料；`npm run scan` 會攔下常見樣式。示範金鑰要在檔案內標明是 demo／測試向量。

## DCO（Developer Certificate of Origin）

每個 commit 都要以 `Signed-off-by` 表示你有權依本 repo 授權提交該內容（[DCO 1.1](https://developercertificate.org/)）：

```bash
git commit -s -m "sdk: retry on 503 with jitter"
# 產生：Signed-off-by: 你的名字 <you@example.com>
```

名字與信箱須與 commit 作者一致。漏簽可用 `git commit --amend -s` 或 `git rebase --signoff` 補上。

## 授權

你的貢獻依所修改目錄的授權釋出（Apache-2.0 或 MIT，見各目錄 `LICENSE`）。依 Apache License 2.0 第 5 條，提交到 Apache-2.0 目錄的貢獻即依該授權提供。

---

**English**

Thank you for contributing. This repository holds the open-source parts of ADR Ledger (specification, core, SDKs, MCP interceptor, verifier, examples); the evidence service itself is not here.

## Getting started

```bash
npm ci
npm run build
npm test                                   # all TypeScript suites + examples (fake ledger, offline)
python3 -m venv .venv && .venv/bin/pip install -r sdks/python/requirements-test.lock && .venv/bin/pip install --no-deps -e sdks/python
ADRL_PYTHON=.venv/bin/python npm run test:python
npm run scan                               # pre-publication scan
```

## Rules

- **Specification v0.1 is frozen**: any change to a definition in `docs/spec/` needs a version bump and a rationale in the PR. `docs/spec/schemas/` and `docs/spec/test-vectors/` are generated from `packages/core` by `npm run spec:gen`; do not edit them by hand (tests compare them).
- Existing exports of `packages/core` keep their semantics; only additions are allowed.
- Keep the TypeScript and Python SDKs behaviourally identical; update the cross-language vectors (`sdks/testdata/`) when one changes.
- New behaviour needs tests; failure paths (service unavailable, timeouts, tampering, resends) need fault-injection tests.
- Tests must not use the network; use the fake ledger `sdks/typescript/test/fake-ledger` when a service is needed.
- Never commit keys, tokens, `.env` files or personal data; `npm run scan` catches common patterns. Demo keys must be labelled as demo / test vectors in the file.

## DCO (Developer Certificate of Origin)

Every commit must carry a `Signed-off-by` line certifying that you have the right to submit it under this repository's licenses ([DCO 1.1](https://developercertificate.org/)):

```bash
git commit -s -m "sdk: retry on 503 with jitter"
```

The name and email must match the commit author. Fix a missing sign-off with `git commit --amend -s` or `git rebase --signoff`.

## License

Contributions are released under the license of the directory they change (Apache-2.0 or MIT; see each `LICENSE`). Under section 5 of the Apache License 2.0, contributions submitted to Apache-2.0 directories are provided under that license.
