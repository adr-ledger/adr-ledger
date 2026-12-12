# ADR Ledger — open-source components

**中文** ｜ [English](#english)

ADR Ledger（Agent Data Recorder）是 AI 代理人的「黑盒子」：AI 代理人每次對外動作（發購物金、寄信、查個資、下單）之前與之後，各記一筆紀錄，交給獨立的第三方日誌存證。紀錄的**原文留在導入 AI 的企業自己的環境**，送出去的只有雜湊（指紋）與少數明文欄位；ADR Ledger 回傳簽章收據，並把每筆紀錄放進只增不改的 Merkle 日誌（RFC 6962）。出事時，網路商店、AI 廠商、顧客或第三方鑑定人都可以用本 repo 的**開源驗證器**離線核對：原文與當時送出的指紋是否一致、紀錄有沒有被抽換或刪除。

套件目前為**預覽版**（0.1.0-preview）：介面與格式可能調整。ADR Ledger 正式服務目前採邀請制試辦。

官網：<https://adrledger.com>　開發者文件：<https://adrledger.com/docs/>（與本 repo 的 [`docs/guide/`](docs/guide/zh/index.md) 同源）

## 本 repo 包含什麼

| 路徑 | 內容 | 授權 |
|---|---|---|
| `docs/spec/` | 紀錄與證明包格式規格 v0.1：紀錄、送件、日誌、證明包、錨定、託管、證明書；JSON Schema、測試向量、OpenAPI（SDK 與驗證相關路徑） | Apache-2.0 |
| `packages/core` | 規格核心：`jcs-1/nfc` 正規化、`record_hash`、RFC 6962 Merkle、Ed25519 簽章、HPKE 託管信封、schema | Apache-2.0 |
| `packages/anchor-verify` | RFC 3161 時戳與 OpenTimestamps（比特幣）錨定之離線驗證 | Apache-2.0 |
| `sdks/typescript`、`sdks/python` | SDK：原文與指紋原子寫入、fail-closed／fail-open、離線佇列與補送、收據驗證、原文加密託管 | Apache-2.0 |
| `packages/mcp-interceptor` | MCP（Model Context Protocol）攔截器：第二條寫入路徑與兩路對帳 | Apache-2.0 |
| `tools/verifier` | 開源驗證器 `adr-verify`（命令列＋單檔離線網頁）：不連任何 ADR Ledger 服務 | MIT |
| `tools/escrow` | 託管收件人工具：產生金鑰、下載並解開託管信封，交驗證器驗證 | Apache-2.0 |
| `examples/` | 接入範例：Anthropic tool use、OpenAI Agents、LangGraph、MCP、純 HTTP（curl）、Python；全部離線可跑 | MIT |
| `docs/guide/` | 開發者文件（快速上手、概念、SDK、API、錯誤碼、驗證器、FAQ），中英文 | Apache-2.0 |
| `sdks/typescript/test/fake-ledger` | 模擬 ADR Ledger 的假服務（記憶體）：依規格收件、真簽章收據與證明，供測試與範例使用 | Apache-2.0 |

**不在本 repo 的部分**：存證服務本身（收件、日誌與簽章金鑰、時戳與錨定排程、租戶後台、存證證明書、帳戶與計費）由 ADR Ledger 營運，不開放原始碼。規格與驗證器公開，讓任何人不必信任 ADR Ledger 也能自行驗證紀錄。

## 試用

需要 Node.js 22.13 以上（SDK 使用內建 `node:sqlite`）。全部在本機執行，不需要帳戶或 API key。

```bash
npm ci
npm run build
npm run dev-ledger                  # 終端機 1：本機假服務 http://127.0.0.1:8791，寫出 examples/adrl-dev.json
npx tsx examples/quickstart/first-record.ts examples/adrl-dev.json     # 終端機 2：送出設定、intent、result 三筆
node tools/verifier/dist/adr-verify.mjs examples/adrl-quickstart-out/*.json --trust-key <adrl-dev.json 的 ledgerKeyFingerprint>
```

驗證器結論應為「一致（demo 金鑰，不具證據力）」。改動任一份原文的一個字，再驗一次，結論會變成「不一致」。

- **假服務**（`npm run dev-ledger`）：記憶體內模擬 ADR Ledger API，以公開的 demo 金鑰簽章，紀錄**不具證據力**，只供開發與測試。詳見 [`examples/dev-ledger/`](examples/dev-ledger/README.md)。
- **正式服務**：需要 ADR Ledger 帳戶（目前為早期合作，洽 hello@adrledger.com）。SDK 換成帳戶的服務網址與 API token 即可，程式其他部分不變。
- 各框架範例見 [`examples/`](examples/README.md)；完整說明見 [`docs/guide/zh/`](docs/guide/zh/index.md)。

## 測試

```bash
npm ci && npm test                  # 建置＋全部 TypeScript 測試＋範例（假服務、離線）
python3 -m venv .venv && .venv/bin/pip install -r sdks/python/requirements-test.lock && .venv/bin/pip install --no-deps -e sdks/python
ADRL_PYTHON=.venv/bin/python npm run test:python
npm run pack:smoke                  # 打包冒煙：npm pack／pip wheel 後在乾淨目錄安裝使用
npm run scan                        # 發布前清查（金鑰、權杖、絕對路徑、失效路徑參照）
```

## 授權與商標

- 程式碼依各目錄的 `LICENSE`：核心、SDK、攔截器、錨定驗證、規格與文件為 Apache License 2.0（見 [`LICENSE`](LICENSE)、[`NOTICE`](NOTICE)）；驗證器與範例為 MIT。
- 著作權人：誠律文化事業有限公司（Chen Law Cultural Enterprise Co., Ltd.，ADR Ledger 營運公司）及貢獻者。
- 「ADR Ledger」名稱與標誌為商標，不在任何程式碼授權範圍內；驗證器網頁內嵌的小標誌亦同。使用規則見 [`TRADEMARK.md`](TRADEMARK.md)。

## 參與

歡迎 issue 與 pull request。提交前請讀 [`CONTRIBUTING.md`](CONTRIBUTING.md)（commit 須加 `Signed-off-by`，DCO）與 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。其他與本 repo 相關的事項請寄 oss@adrledger.com。安全性問題請**不要**開公開 issue，依 [`SECURITY.md`](SECURITY.md) 回報。

---

## English

ADR Ledger (Agent Data Recorder) is the black box for AI agents. Before and after every outbound action an agent takes (issuing store credit, sending an email, reading personal data, placing an order), the SDK records an entry and submits it to an independent third-party log. **The original record stays in the deploying company's own environment**; only hashes (fingerprints) and a few plaintext fields are sent. ADR Ledger returns a signed receipt and appends the entry to an append-only Merkle log (RFC 6962). When something goes wrong, the online shop, the AI vendor, the customer or an independent expert can use the **open-source verifier** in this repository to check offline whether an original matches the fingerprint submitted at the time, and whether entries were replaced or removed.

Status: packages are a **preview release** (0.1.0-preview); interfaces and formats may change. The ADR Ledger production service is currently an invitation-only pilot.

Website: <https://adrledger.com> · Developer docs: <https://adrledger.com/en/docs/> (same source as [`docs/guide/`](docs/guide/en/index.md) in this repository)

### What is in this repository

| Path | Contents | License |
|---|---|---|
| `docs/spec/` | Record and proof-bundle format specification v0.1 (records, submission, log, proof bundles, anchoring, escrow, certificates), JSON Schemas, test vectors, OpenAPI (SDK and verification paths) | Apache-2.0 |
| `packages/core` | Spec core: `jcs-1/nfc` canonicalization, `record_hash`, RFC 6962 Merkle, Ed25519 signatures, HPKE escrow envelopes, schemas | Apache-2.0 |
| `packages/anchor-verify` | Offline verification of RFC 3161 timestamps and OpenTimestamps (Bitcoin) anchors | Apache-2.0 |
| `sdks/typescript`, `sdks/python` | SDKs: atomic original + fingerprint writes, fail-closed / fail-open, offline queue and backfill, receipt verification, original escrow | Apache-2.0 |
| `packages/mcp-interceptor` | MCP interceptor: second write path and two-writer reconciliation | Apache-2.0 |
| `tools/verifier` | Open-source verifier `adr-verify` (CLI + single-file offline web page); never contacts any ADR Ledger service | MIT |
| `tools/escrow` | Escrow recipient tool: key generation, download and open escrow envelopes for the verifier | Apache-2.0 |
| `examples/` | Integration examples: Anthropic tool use, OpenAI Agents, LangGraph, MCP, plain HTTP (curl), Python; all run offline | MIT |
| `docs/guide/` | Developer documentation (quickstart, concepts, SDKs, API, errors, verifier, FAQ) in Chinese and English | Apache-2.0 |
| `sdks/typescript/test/fake-ledger` | In-memory fake of the ADR Ledger API with real signed receipts and proofs, for tests and examples | Apache-2.0 |

**Not in this repository:** the evidence service itself (intake, the log and its signing keys, timestamping and anchoring, tenant console, evidence certificates, accounts and billing) is operated by ADR Ledger and is not open source. The specification and the verifier are public so that anyone can verify records without having to trust ADR Ledger.

### Try it

Node.js 22.13 or later (the SDK uses the built-in `node:sqlite`). Everything runs locally; no account or API key is needed.

```bash
npm ci
npm run build
npm run dev-ledger                  # terminal 1: local fake ledger at http://127.0.0.1:8791, writes examples/adrl-dev.json
npx tsx examples/quickstart/first-record.ts examples/adrl-dev.json     # terminal 2: config, intent, result
node tools/verifier/dist/adr-verify.mjs examples/adrl-quickstart-out/*.json --trust-key <ledgerKeyFingerprint from adrl-dev.json>
```

Expected verdict: consistent (demo key, not evidence). Change one character of an original and verify again: inconsistent.

- **Fake ledger** (`npm run dev-ledger`): an in-memory simulation of the ADR Ledger API signed with a public demo key. Its records are **not evidence**; development and testing only. See [`examples/dev-ledger/`](examples/dev-ledger/README.md).
- **Hosted service**: requires an ADR Ledger account (early partnerships; hello@adrledger.com). Point the SDK at your account's base URL and API token; nothing else changes.
- Framework examples: [`examples/`](examples/README.md). Full documentation: [`docs/guide/en/`](docs/guide/en/index.md).

### Tests

```bash
npm ci && npm test                  # build + all TypeScript suites + examples (fake ledger, offline)
python3 -m venv .venv && .venv/bin/pip install -r sdks/python/requirements-test.lock && .venv/bin/pip install --no-deps -e sdks/python
ADRL_PYTHON=.venv/bin/python npm run test:python
npm run pack:smoke                  # npm pack / pip wheel, then install and use in a clean directory
npm run scan                        # pre-publication scan (keys, tokens, absolute paths, dangling path references)
```

### License and trademarks

- Code is licensed per directory (`LICENSE` files): core, SDKs, interceptor, anchor verification, specification and documentation under the Apache License 2.0 (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)); the verifier and the examples under MIT.
- Copyright holder: Chen Law Cultural Enterprise Co., Ltd. (the operator of ADR Ledger) and contributors.
- The "ADR Ledger" name and logo are trademarks and are not licensed under any of the code licenses, including the small logo embedded in the verifier web page. See [`TRADEMARK.md`](TRADEMARK.md).

### Contributing

Issues and pull requests are welcome. Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) (commits must carry a `Signed-off-by` line, DCO) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). For anything else about this repository, email oss@adrledger.com. Do **not** report security issues in public issues; follow [`SECURITY.md`](SECURITY.md).
