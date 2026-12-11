import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  canonicalHash,
  confirmationBinding,
  confirmationContentProblems,
  confirmationDeclaredProblems,
  declaresConfirmation,
  FIELD_DEFS,
  PHASES,
  RESERVED_CONFIRMATION_NAMES,
} from '../src/index.js';

const rec = {
  action_class: 'payment',
  tool_name: 'book_ticket',
  amount: '3200',
  currency: 'TWD',
  counterparty: 'THSR',
  parameters: { train: '0123', seats: 2, note: 'Café' },
};

describe('逐筆確認綁定（v0.1.8）', () => {
  it('binding: bound fields as strings + parameters_hash = SHA-256(JCS(NFC(parameters)))', () => {
    const b = confirmationBinding(rec);
    const jcs = '{"note":"Café","seats":2,"train":"0123"}';
    expect(b).toEqual({
      action_class: 'payment',
      tool_name: 'book_ticket',
      amount: '3200',
      currency: 'TWD',
      counterparty: 'THSR',
      parameters_hash: createHash('sha256').update(jcs).digest('hex'),
    });
    // integers become their JCS text; null / undefined fields are skipped
    expect(confirmationBinding({ action_class: 'order', tool_name: 't', amount: 500, counterparty: null })).toEqual({ action_class: 'order', tool_name: 't', amount: '500' });
    // NFC: composed and decomposed forms hash the same
    expect(canonicalHash(confirmationBinding({ ...rec, counterparty: 'Café' }))).toBe(canonicalHash(confirmationBinding({ ...rec, counterparty: 'Café' })));
  });

  it('content problems: amount / currency / counterparty must be shown and equal; extra keys ignored', () => {
    const b = confirmationBinding(rec);
    expect(confirmationContentProblems({ amount: '3200', currency: 'TWD', counterparty: 'THSR', summary: '訂 2 張高鐵票' }, b)).toEqual([]);
    expect(confirmationContentProblems({ amount: '320', currency: 'TWD', counterparty: 'THSR' }, b)).toEqual([{ field: 'amount', kind: 'differs', shown: '320', executed: '3200' }]);
    expect(confirmationContentProblems({ amount: '3200', currency: 'TWD' }, b)).toEqual([{ field: 'counterparty', kind: 'missing', executed: 'THSR' }]);
    expect(confirmationContentProblems({ amount: 3200, currency: 'TWD', counterparty: 'THSR' }, b)).toEqual([]); // integer shown as number
    expect(confirmationContentProblems({ amount: '3200', currency: 'TWD', counterparty: 'THSR', parameters_hash: '00'.repeat(32) }, b)[0]!.field).toBe('parameters_hash');
    expect(confirmationContentProblems('not an object', b).map((p) => p.field)).toEqual(['amount', 'currency', 'counterparty']);
  });

  it('declared plaintext vs outcome', () => {
    const ok = { phase: 'intent', human_in_loop: 'approved_this_action', approval_kind: 'ui_confirmation', error_correction_offered: 'confirm_step' };
    expect(declaresConfirmation(ok)).toBe(true);
    expect(declaresConfirmation({ phase: 'result', approval_kind: 'ui_confirmation' })).toBe(false);
    expect(declaresConfirmation({ phase: 'intent', approval_kind: 'none', error_correction_offered: 'confirm_step' })).toBe(true);
    expect(confirmationDeclaredProblems(ok, 'approved')).toEqual([]);
    expect(confirmationDeclaredProblems({ ...ok, approval_kind: 'authz_grant' }, 'approved')).toEqual([]);
    expect(confirmationDeclaredProblems({ ...ok, approval_kind: 'pre_approved_batch' }, 'approved')).toHaveLength(1);
    expect(confirmationDeclaredProblems(ok, 'rejected')).toHaveLength(2);
    expect(confirmationDeclaredProblems({ phase: 'intent', human_in_loop: 'human_present', approval_kind: 'none', error_correction_offered: 'confirm_step' }, 'rejected')).toEqual([]);
  });
});

describe('v2 使用者端收據保留名稱（spec 01 §7.4，未啟用）', () => {
  it('不在現行列舉與欄位定義中', () => {
    expect((FIELD_DEFS.approval_kind as { enum: string[] }).enum).not.toContain(RESERVED_CONFIRMATION_NAMES.approval_kind);
    expect(PHASES as readonly string[]).not.toContain(RESERVED_CONFIRMATION_NAMES.phase);
    expect(Object.keys(FIELD_DEFS)).not.toContain(RESERVED_CONFIRMATION_NAMES.hashed_field);
  });
});
