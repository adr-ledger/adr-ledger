// HTTP transport to ADR Ledger (docs/spec/openapi.yaml). Classifies every failure into exactly one bucket:
//   unavailable : timeout, connection refused/reset, DNS, 408/429/5xx, unparsable 2xx body  -> retry later
//   conflict    : 409 record_hash_conflict                                                   -> fetch receipt
//   rejected    : any other 4xx                                                               -> permanent
//   ok          : 200 (idempotent replay) / 201 (new leaf)

export type HttpOutcome =
  | { kind: 'ok'; status: number; body: any }
  | { kind: 'unavailable'; detail: string }
  | { kind: 'conflict'; body: any }
  | { kind: 'not_found' }
  | { kind: 'rejected'; status: number; error: string; body: any };

export class Transport {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch,
  ) {}

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<HttpOutcome> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl.replace(/\/$/, '') + path, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      const code = err.cause?.code ?? err.name;
      return { kind: 'unavailable', detail: `network: ${code}: ${err.message}` };
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      return { kind: 'unavailable', detail: `body read failed: ${(e as Error).message}` };
    }
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status === 200 || res.status === 201) {
      if (json === null) return { kind: 'unavailable', detail: `unparsable ${res.status} body` };
      return { kind: 'ok', status: res.status, body: json };
    }
    if (res.status === 409) return { kind: 'conflict', body: json };
    if (res.status === 404) return { kind: 'not_found' };
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      return { kind: 'unavailable', detail: `http ${res.status}${json?.error ? ' ' + json.error : ''}` };
    }
    return { kind: 'rejected', status: res.status, error: String(json?.error ?? `http_${res.status}`), body: json };
  }

  postRecord(envelope: unknown): Promise<HttpOutcome> {
    return this.request('POST', '/v1/records', envelope);
  }
  getRecord(recordHash: string): Promise<HttpOutcome> {
    return this.request('GET', `/v1/records/${recordHash}`);
  }
  /** 原文加密託管: upload one escrow envelope (ciphertext). */
  postEscrow(envelope: unknown): Promise<HttpOutcome> {
    return this.request('POST', '/v1/escrow', envelope);
  }
  /** v0.1.9 (E1): generic POST (custody deletions). */
  post(path: string, body: unknown): Promise<HttpOutcome> {
    return this.request('POST', path, body);
  }
  get(path: string): Promise<HttpOutcome> {
    return this.request('GET', path);
  }
}
