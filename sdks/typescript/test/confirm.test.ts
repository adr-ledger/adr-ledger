// v0.1.8 高風險動作逐筆確認（requireConfirmation）＋上游請求編號（providerRequestIds）。含故障注入：
// 確認被拒、逾時、回呼丟例外、畫面內容與執行參數不符、確認期間參數被改、ADR Ledger 不可用時付款仍擋下。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalHash, confirmationBinding, keyFingerprint } from '@adr-ledger/core';
import { verifyFiles } from '../../../tools/verifier/src/verify.js';
import {
  ActionNotConfirmedError,
  FailClosedError,
  RecordInputError,
  providerRequestIds,
  recordedAction,
  requireConfirmation,
  type ConfirmationRequest,
  type ConfirmableIntentInput,
  type LedgerClient,
} from '../src/index.js';
import { configured, mailIntent, setup, type Env } from './helpers.js';

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  env.ledger.clearFaults();
  await env.cleanup();
});

const booking: ConfirmableIntentInput = {
  action_class: 'payment',
  risk_tier: 3,
  tool_name: 'book_ticket',
  parameters: { train: '0123', date: '2026-12-20', seats: 2, from: '台北', to: '台中', fare_each: 700.5 },
  amount: '1401',
  currency: 'TWD',
  counterparty: 'THSR',
  trace_id: 'toolu_book_1',
  session_id: 'sess-1',
};

const full = (c: LedgerClient, h: string) => c.exportOriginal(h).record as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const atA = (h: string) => env.ledger.state().entries.filter((e) => e.record.record_hash === h);

async function notConfirmed(p: Promise<unknown>): Promise<ActionNotConfirmedError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ActionNotConfirmedError);
    return e as ActionNotConfirmedError;
  }
  throw new Error('expected ActionNotConfirmedError');
}

describe('requireConfirmation：確認通過', () => {
  it('呼叫回呼一次、以確認的參數執行；明文申報逐筆確認，確認紀錄與綁定雜湊在原文', async () => {
    const c = await configured(env);
    const seen: ConfirmationRequest[] = [];
    let ran: unknown;
    const out = await requireConfirmation(
      c,
      booking,
      async (_h, headers, confirmed) => {
        ran = confirmed.parameters;
        expect(headers['X-Attest-Record']).toMatch(/^[0-9a-f]{64}$/);
        return { pnr: 'PNR-9' };
      },
      {
        confirm: (req) => {
          seen.push(req);
          return { approved: true, confirmer_id: 'user-77', method: 'in_app_dialog' };
        },
        summary: '訂 12/20 台北→台中高鐵 2 張',
      },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.content).toEqual({ action_class: 'payment', tool_name: 'book_ticket', amount: '1401', currency: 'TWD', counterparty: 'THSR', summary: '訂 12/20 台北→台中高鐵 2 張' });
    expect(Object.isFrozen(seen[0]!.parameters)).toBe(true);
    expect(ran).toEqual({ train: '0123', date: '2026-12-20', seats: 2, from: '台北', to: '台中', fare_each: '700.5' }); // 浮點已轉字串
    expect(out.value).toEqual({ pnr: 'PNR-9' });
    expect(out.confirmation?.confirmation_outcome).toBe('approved');

    const sub = atA(out.intent.record_hash)[0]!.record;
    expect(sub).toMatchObject({ human_in_loop: 'approved_this_action', approval_kind: 'ui_confirmation', error_correction_offered: 'confirm_step' });
    for (const k of Object.keys(sub)) expect(k.startsWith('confirmation')).toBe(false); // 確認紀錄不進明文
    const rec = full(c, out.intent.record_hash);
    expect(rec).toMatchObject({ confirmation_outcome: 'approved', confirmation_method: 'in_app_dialog', confirmer_id: 'user-77' });
    expect(rec.approver_id).toBeUndefined(); // 確認不是授權：不寫入「授權」群組
    expect(rec.confirmation_content_hash).toBe(canonicalHash(rec.confirmation_content));
    expect(rec.confirmation_binding_hash).toBe(canonicalHash(confirmationBinding(rec)));
    expect(full(c, out.result.record_hash)).toMatchObject({ result_status: 'success', trace_id: 'toolu_book_1' });
  });

  it('另有授權伺服器 grant：approval_kind authz_grant 保留，確認仍記在 confirmation_*', async () => {
    const c = await configured(env);
    const out = await requireConfirmation(c, { ...booking, approval_kind: 'authz_grant', approval: { grant_ref: 'g-1', authz_server_id: 'as-1' } }, async () => 'ok', { confirm: () => true });
    expect(atA(out.intent.record_hash)[0]!.record).toMatchObject({ approval_kind: 'authz_grant', human_in_loop: 'approved_this_action' });
    expect(full(c, out.intent.record_hash)).toMatchObject({ grant_ref: 'g-1', confirmation_outcome: 'approved', confirmation_method: 'callback' });
  });

  it('不需確認之類別不呼叫回呼（等同 recordedAction）；需確認類別不收 pre_approved_batch', async () => {
    const c = await configured(env);
    let called = 0;
    const out = await requireConfirmation(c, mailIntent, async () => 'sent', { confirm: () => (called++, true) });
    expect(called).toBe(0);
    expect(out.confirmation).toBeNull();
    await expect(requireConfirmation(c, { ...booking, approval_kind: 'pre_approved_batch' }, async () => 1, { confirm: () => (called++, true) })).rejects.toBeInstanceOf(RecordInputError);
    expect(called).toBe(0);
    // 客戶可改需確認類別
    await requireConfirmation(c, mailIntent, async () => 'sent', { confirm: () => (called++, true), actionClasses: ['send_message'] });
    expect(called).toBe(1);
  });
});

describe('requireConfirmation：故障注入（一律不執行、照樣記錄）', () => {
  const cases: Array<[string, Parameters<typeof requireConfirmation>[3]['confirm'], string, Record<string, unknown>]> = [
    ['使用者拒絕', () => ({ approved: false, confirmer_id: 'user-77' }), 'rejected', { human_in_loop: 'human_present', approval_kind: 'none' }],
    ['確認逾時', () => new Promise(() => undefined), 'timeout', { human_in_loop: 'none', approval_kind: 'none' }],
    ['確認回呼丟例外', () => {
      throw new Error('dialog crashed');
    }, 'error', { human_in_loop: 'none', approval_kind: 'none' }],
    ['畫面金額與執行參數不符', () => ({ approved: true, shown: { amount: '140', currency: 'TWD', counterparty: 'THSR' } }), 'mismatch', { human_in_loop: 'human_present', approval_kind: 'none' }],
    ['畫面未顯示對象', () => ({ approved: true, shown: { amount: '1401', currency: 'TWD' } }), 'mismatch', { human_in_loop: 'human_present', approval_kind: 'none' }],
  ];
  it.each(cases)('%s → %s', async (_n, confirm, outcome, plain) => {
    const c = await configured(env);
    let runs = 0;
    const e = await notConfirmed(requireConfirmation(c, booking, async () => ++runs, { confirm, timeoutMs: 100 }));
    expect(runs).toBe(0);
    expect(e.outcome).toBe(outcome);
    expect(e.intent?.status).toBe('submitted');
    expect(e.result?.status).toBe('submitted');
    expect(atA(e.intent!.record_hash)[0]!.record).toMatchObject({ ...plain, error_correction_offered: 'confirm_step' });
    const rec = full(c, e.intent!.record_hash);
    expect(rec.confirmation_outcome).toBe(outcome);
    expect(rec.confirmation_binding_hash).toBe(canonicalHash(confirmationBinding(rec)));
    expect(full(c, e.result!.record_hash)).toMatchObject({ result_status: 'not_executed', error: `confirmation_${outcome}` });
    if (outcome === 'error') expect((e.cause as Error).message).toBe('dialog crashed');
    if (outcome === 'mismatch') expect(rec.confirmation_error).toMatch(/amount shown 140 but executed 1401|counterparty not shown/);
  });

  it('確認期間參數被改（確認的≠執行的）→ mismatch、不執行；紀錄的是確認當時的參數', async () => {
    const c = await configured(env);
    const params = { train: '0123', seats: 2 };
    let runs = 0;
    const e = await notConfirmed(
      requireConfirmation(c, { ...booking, parameters: params }, async () => ++runs, {
        confirm: () => {
          params.seats = 20; // 程式在等確認時改了要執行的參數
          return true;
        },
      }),
    );
    expect(runs).toBe(0);
    expect(e.outcome).toBe('mismatch');
    const rec = full(c, e.intent!.record_hash);
    expect(rec.parameters).toEqual({ train: '0123', seats: 2 });
    expect(rec.confirmation_error).toMatch(/changed while waiting/);
  });

  it('ADR Ledger 不可用：確認通過的付款仍被擋下（FailClosedError，run 不執行）；恢復後補送且確認紀錄在原文', async () => {
    const c = await configured(env);
    await env.ledger.down();
    let runs = 0;
    let err: unknown;
    try {
      await requireConfirmation(c, booking, async () => ++runs, { confirm: () => true });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FailClosedError);
    expect(runs).toBe(0);
    const fe = err as FailClosedError;
    expect(full(c, fe.handle.record_hash)).toMatchObject({ confirmation_outcome: 'approved', human_in_loop: 'approved_this_action' });
    expect(full(c, fe.blockedResult!.record_hash)).toMatchObject({ result_status: 'not_executed', error: 'ledger_unavailable_fail_closed' });
    await env.ledger.up();
    expect(await c.flush()).toMatchObject({ sent: 2, remaining: 0 });
    expect(atA(fe.handle.record_hash)[0]!.record).toMatchObject({ late_submission: true, approval_kind: 'ui_confirmation' });
  });

  it('ADR Ledger 不可用且使用者拒絕：拋 ActionNotConfirmedError，intent 已排入佇列', async () => {
    const c = await configured(env);
    await env.ledger.down();
    const e = await notConfirmed(requireConfirmation(c, booking, async () => 1, { confirm: () => false }));
    expect(e.outcome).toBe('rejected');
    expect(e.intent?.status).toBe('queued');
    expect(e.result?.status).toBe('queued');
    await env.ledger.up();
  });
});

describe('v2 保留名稱（spec 01 §7.4）', () => {
  it('user_confirm_hash 不得出現於完整紀錄；approval_kind adr_widget_confirmation 本版不收', async () => {
    const c = await configured(env);
    await expect(c.recordIntent({ ...mailIntent, fields: { user_confirm_hash: 'ab'.repeat(32) } })).rejects.toBeInstanceOf(RecordInputError);
    await expect(c.recordIntent({ ...mailIntent, approval_kind: 'adr_widget_confirmation' as never })).rejects.toBeInstanceOf(RecordInputError);
    await expect(requireConfirmation(c, { ...booking, approval_kind: 'adr_widget_confirmation' as never }, async () => 1, { confirm: () => true })).rejects.toBeInstanceOf(RecordInputError);
  });
});

describe('確認紀錄交開源驗證器', () => {
  it('確認通過與拒絕兩種紀錄：6.逐筆確認 ✓、結論一致；改原文中確認內容 → ✗', async () => {
    const c = await configured(env);
    const ok = await requireConfirmation(c, booking, async () => 'ok', { confirm: () => true });
    const no = await notConfirmed(requireConfirmation(c, { ...booking, trace_id: 't2' }, async () => 'x', { confirm: () => false }));
    const files: Array<{ name: string; json: unknown }> = [];
    for (const [n, h] of [['ok-intent', ok.intent.record_hash], ['no-intent', no.intent!.record_hash]] as const) {
      files.push({ name: `${n}.original.json`, json: c.exportOriginal(h) }, { name: `${n}.bundle.json`, json: await c.fetchProofBundle(h) });
    }
    const trusted = [keyFingerprint(env.ledger.aSigner.publicKey)];
    const r = await verifyFiles({ files }, { trustedKeyFingerprints: trusted });
    expect(r.verdict).toBe('consistent');
    const conf = r.items.flatMap((i) => i.checks).filter((x) => x.group === 'confirmation');
    expect(conf.map((x) => x.status)).toEqual(['pass', 'pass', 'pass', 'pass']);
  });
});

describe('上游請求編號（provider_request_id／provider_response_id）', () => {
  it('providerRequestIds：Anthropic／OpenAI SDK 的 _request_id、AWS $metadata、boto3 形狀、本文 id', () => {
    const msg = { id: 'msg_01ABC', type: 'message' };
    Object.defineProperty(msg, '_request_id', { value: 'req_011', enumerable: false });
    expect(providerRequestIds(msg)).toEqual({ provider_request_id: 'req_011', provider_response_id: 'msg_01ABC' });
    expect(providerRequestIds({ $metadata: { requestId: 'aws-1', httpStatusCode: 200 }, output: {} })).toEqual({ provider_request_id: 'aws-1' });
    expect(providerRequestIds({ ResponseMetadata: { RequestId: 'boto-1' } })).toEqual({ provider_request_id: 'boto-1' });
    expect(providerRequestIds(null)).toEqual({});
    expect(providerRequestIds({ id: 42 })).toEqual({});
  });

  it('recordedAction providerResponse：自動記入 intent 雜湊欄位（不進明文）；自行給值者不覆蓋；型別錯誤拒收', async () => {
    const c = await configured(env);
    const msg = { id: 'chatcmpl-9', _request_id: 'req_x' };
    const r = await recordedAction(c, { ...mailIntent, provider_response_id: 'mine' }, async () => 'ok', { providerResponse: msg });
    expect(full(c, r.intent.record_hash)).toMatchObject({ provider_request_id: 'req_x', provider_response_id: 'mine' });
    expect(Object.keys(atA(r.intent.record_hash)[0]!.record).some((k) => k.startsWith('provider_'))).toBe(false);
    const res = await c.recordResult(r.intent, { result_status: 'success', provider_request_id: 'pay-req-1' });
    expect(full(c, res.record_hash).provider_request_id).toBe('pay-req-1');
    await expect(c.recordIntent({ ...mailIntent, provider_request_id: 12 as unknown as string })).rejects.toBeInstanceOf(RecordInputError);
  });
});
