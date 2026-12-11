// 上游請求編號（規格 01 §8，v0.1.8 增補，只新增）：從模型或平台 SDK 的回應物件取出請求編號，記入雜湊欄位
// provider_request_id／provider_response_id。出事時可與上游（Anthropic、OpenAI、AWS…）自己的紀錄交叉比對；
// ADR Ledger 不向上游查證，只固定「此編號不晚於收件時間已被記錄」。Python 版：adr_ledger.provider_request_ids。

export interface ProviderIds {
  /** 請求層級編號：Anthropic `request-id`、OpenAI `x-request-id` 標頭（兩家 SDK 掛在回應的 `_request_id`）；AWS SDK `$metadata.requestId`。 */
  provider_request_id?: string;
  /** 回應本文的 id：Anthropic `msg_…`、OpenAI `chatcmpl-…`／`resp_…`。 */
  provider_response_id?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= 512 ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined);

/**
 * 依序嘗試（取到即用，取不到就略過該欄）：
 *   provider_request_id  ← `_request_id`（@anthropic-ai/sdk、openai；不可列舉屬性）→ `$metadata.requestId`（AWS SDK v3，例 Bedrock）
 *                          → `ResponseMetadata.RequestId`（boto3 形狀之 JSON）→ `request_id`／`requestId`
 *   provider_response_id ← 回應本文之字串 `id`
 * 不是物件或都取不到時回傳 `{}`。
 */
export function providerRequestIds(response: unknown): ProviderIds {
  const r = obj(response);
  if (!r) return {};
  const out: ProviderIds = {};
  const req =
    str(r._request_id) ??
    str(obj(r.$metadata)?.requestId) ??
    str(obj(r.ResponseMetadata)?.RequestId) ??
    str(r.request_id) ??
    str(r.requestId);
  if (req) out.provider_request_id = req;
  const id = str(r.id);
  if (id) out.provider_response_id = id;
  return out;
}

/** 在 intent／result 輸入未自行給值時，補上自回應取出之上游請求編號。 */
export function withProviderIds<T extends ProviderIds>(input: T, response: unknown): T {
  if (response === undefined) return input;
  const ids = providerRequestIds(response);
  return {
    ...input,
    ...(input.provider_request_id === undefined && ids.provider_request_id ? { provider_request_id: ids.provider_request_id } : {}),
    ...(input.provider_response_id === undefined && ids.provider_response_id ? { provider_response_id: ids.provider_response_id } : {}),
  };
}
