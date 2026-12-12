---
title: Python SDK 參考
nav: Python SDK
description: adr-ledger-sdk（Python）參考：LedgerClient 參數、record_* 方法、recorded_action、錯誤類別與解開舊版託管密文的 CLI。與 TypeScript SDK 同名同義。
group: integrate
order: 50
lede: Python 版與 TypeScript 版同名同義：方法改成 snake_case（record_intent），輸入欄位名完全相同。兩種語言寫的原文庫可以互讀，對同一組輸入產生逐位元相同的紀錄與指紋。
---

## 安裝 {#install}

需求：Python ≥ 3.10。唯一相依套件是 `cryptography`（≥41、<52）；SQLite 用標準庫。

```bash
# 預覽版已發布在 PyPI
pip install adr-ledger-sdk
```

PyPI 版本號依 PEP 440 寫作 `0.1.0rc0`，對應 npm 套件的 `0.1.0-preview`。匯入名稱為 `adr_ledger`。

## 開啟 client {#open}

```python
from adr_ledger import LedgerClient, Ed25519Signer, FailClosedError

with LedgerClient(
    base_url="http://127.0.0.1:8791",
    api_token=os.environ["ADRL_API_TOKEN"],
    tenant_id="tn_…", agent_id="ag_…", home_region="tw",
    signer=Ed25519Signer(key_id="ak_…", secret_key=secret32),   # 或任何有 key_id / public_key / sign(bytes) 的物件
    store_path="/var/lib/agent/adrl-originals.sqlite",
) as client:
    ...
```

其餘選填參數與 TypeScript 對應（秒為單位）：`vendor_id`、`deployer_id`、`fail_policy`、`ledger_keys`、`timeout=5.0`、`sync_retries=1`、`heartbeat_interval=60.0`、`flush_interval=5.0`、`include_raw_result=True`、`include_raw_input=True`、`custody=`（原文託管，見[原文託管](escrow.md#sdk)）、`breaker_base=2.0`、`breaker_max=30.0`、`on_event`。各項意義見 [TypeScript SDK](sdk-typescript.md#open)。

## 記一次動作 {#record}

```python
client.record_config(
    tool_manifest=TOOLS, capture_policy={"version": 1},
    system_prompt=PROMPT, policy_doc=POLICY,
    authorization_scope={"issue_store_credit": {"max_amount": "1000"}},
)

try:
    intent = client.record_intent(
        "payment", risk_tier=3, human_in_loop="none", approval_kind="pre_approved_batch",
        tool_name="issue_store_credit", parameters={"order": "A-1024", "amount": "500"},
        amount="500", currency="TWD", input_summary=user_message, trace_id=tool_call_id,
    )
except FailClosedError:
    return "記錄服務暫時無法使用，這筆購物金先不發放。"   # 動作不得執行

resp = requests.post(url, json=payload, headers=client.attest_headers(intent))
client.record_result(intent, result_status="success", result=resp.json())
```

> [!note] `FailClosedError` 只在 ADR Ledger 無法寫入紀錄時發生，目的是避免出現沒有存證的動作，不是審查動作內容：ADR Ledger 只記錄與證明，不決定 AI 能不能做某件事，不做放行／拒絕判斷，也不提供 AI 行為政策。詳見 [fail-closed 與 fail-open](failure-modes.md#defaults)。

`record_intent` 的第一個位置參數是 `action_class`，其餘都是關鍵字參數，名稱同 [TypeScript 輸入欄位](sdk-typescript.md#inputs)。

### recorded_action

```python
from adr_ledger import recorded_action

outcome = recorded_action(
    client, lambda handle, headers: issue_credit(order="A-1024", amount=500, headers=headers),
    action_class="payment", risk_tier=2, human_in_loop="none", approval_kind="pre_approved_batch",
    tool_name="issue_store_credit", parameters={"order": "A-1024", "amount": "500"},
)
outcome.value, outcome.intent, outcome.result
```

### require_confirmation：高風險動作先請使用者逐筆確認 {#confirmation}

```python
from adr_ledger import require_confirmation, ActionNotConfirmedError, FailClosedError

try:
    out = require_confirmation(
        client, lambda handle, headers, confirmed: api.book(confirmed["parameters"], headers),   # 用「已確認的參數」執行
        confirm=lambda req: {"approved": ui.ask(req["content"]), "confirmer_id": user_id, "method": "in_app_dialog"},
        provider_response=msg,   # 選：提出此動作的模型回應，請求編號（msg._request_id、msg.id）記入動作前紀錄
        action_class="payment", risk_tier=3, tool_name="book_ticket", parameters=params,
        amount="1400", currency="TWD", counterparty="THSR", trace_id=tool_call_id,
    )
except ActionNotConfirmedError as e:   # e.outcome：rejected／timeout／error／mismatch；沒有執行，已照樣記錄
    ...
except FailClosedError:                # 已確認，但 ADR Ledger 不可用：付款照樣擋下
    ...
```

規則與 TypeScript 相同（見 [requireConfirmation](sdk-typescript.md#confirmation)）：預設 `payment`、`order`、`delete` 需確認（`action_classes=` 可改）；`timeout` 以秒計，預設 120；確認內容由實際參數產生並以雜湊綁定，不符不執行；**介面確認不等於授權**。上游請求編號：`provider_request_ids(response)`，`recorded_action(..., provider_response=msg)` 亦可用。

## 方法一覽 {#methods}

| Python | TypeScript |
|---|---|
| `record_config(**ConfigInput)` | `recordConfig` |
| `record_intent(action_class, *, risk_tier, human_in_loop, approval_kind, tool_name, …)` | `recordIntent` |
| `record_result(intent, *, result_status, …)` | `recordResult` |
| `record_heartbeat()` | `recordHeartbeat` |
| `record_incident_notice(*, discovered_at, …)` | `recordIncidentNotice` |
| `flush() -> FlushReport` | `flush` |
| `attest_headers(handle)` | `attestHeaders` |
| `get_record(hash)`、`queue_depth()` | `getRecord`、`queueDepth` |
| `export_original(hash)`、`export_evidence(hash)`、`export_all(dir)` | `exportOriginal`、`exportEvidence`、`exportAll` |
| `fetch_proof_bundle(hash)` | `fetchProofBundle` |
| `custody_envelope(hash)`、`destroy_originals(hashes)` | `custodyEnvelope`、`destroyOriginals`；後者只刪本地那份，見[保存期間](escrow.md#retention) |
| `close()`（或 `with`） | `close` |
| `escrow_pending()`、`flush_escrow()`、`export_escrow(h)`、`escrow_recipient_key_id` | 同名 camelCase；v0.1.12 起停用，見[舊版加密託管（已停用）](escrow.md#legacy) |

`RecordHandle`、`FlushReport` 為 dataclass，欄位與 TypeScript 相同。錯誤類別：`FailClosedError`、`LedgerRejectedError`、`StoreWriteError`、`RecordInputError`、`ReceiptInvalidError`、`ActionNotConfirmedError`（v0.1.8），意義見[錯誤碼](errors.md#sdk)。

其他匯出：`content_hash`、`coerce_numbers`、`es_number_str`、`canonicalize`、`compute_record_hash`、`new_record_secret`、`derive_salt`、`derive_field_key`、`DEFAULT_FAIL_POLICY`、`SDK_VERSION`。

## 執行緒 {#threads}

心跳與補送是 daemon 執行緒；所有 `record_*` 以同一把鎖序列化，可以從多個執行緒呼叫。

## 數字與跨語言一致 {#numbers}

規格的正規化只接受安全整數。SDK 在算指紋前把其他數字一律轉成字串（格式同 JavaScript `Number.prototype.toString`：`0.7` → `"0.7"`、`1e21` → `"1e+21"`）。Python 的 `2.0` 視同整數 `2`；超過 ±(2⁵³−1) 的整數轉十進位字串；`NaN`／`Infinity` 拋 `RecordInputError`。**金額請一律給字串**，就不必擔心這些規則。

## 尚未支援 {#gaps}

- `reconcile_tag`（與 MCP 攔截器做服務端對帳的選用欄位）目前只有 TypeScript SDK 支援。Python 代理人可用客戶端對帳（`reconcileStores`，見 [MCP 攔截器](mcp.md#reconcile)）。

## 加密託管 CLI {#escrow-cli}

舊版加密託管已於 v0.1.12 停用；這個 CLI 只用來以收件人私鑰解開先前存入的託管密文：

```bash
python -m adr_ledger.escrow open key.json envelope.json original.json
```

詳見[舊版加密託管（已停用）](escrow.md#legacy)。
