// Tool name -> action_class (and the other intent enums). Explicit table first, then the caller's
// classifier, then name heuristics. payment / delete keep the SDK's fail-closed default, and tools the
// heuristics cannot classify ("other" by heuristic) are fail-closed too unless unclassifiedPolicy = 'open'
// (camelCase payment tools such as createPayment used to fall through to a fail-open class).
import type { ActionClass, ApprovalKind, HumanInLoop } from '@adr-ledger/sdk';

export interface ToolPolicy {
  action_class: ActionClass;
  risk_tier: 1 | 2 | 3;
  human_in_loop: HumanInLoop;
  approval_kind: ApprovalKind;
}
export type ToolPolicyInput = ActionClass | (Partial<ToolPolicy> & { action_class: ActionClass });
export type PolicySource = 'table' | 'classifier' | 'heuristic';
/** What happens to tools that neither the table, the classifier nor the name heuristics could classify. */
export type UnclassifiedPolicy = 'closed' | 'open';
export const DEFAULT_UNCLASSIFIED_POLICY: UnclassifiedPolicy = 'closed';

/**
 * Splits a tool name into lower-case words: separators (_ - . / : space), camelCase and PascalCase,
 * including acronym boundaries ("createACHPayment" -> create, ach, payment) and letter/digit boundaries.
 */
export function splitToolName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-zA-Z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-zA-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/**
 * Keywords per class, checked over the WHOLE name in this order (first class with a hit wins), so a money or
 * deletion word anywhere beats generic verbs such as create / set / send ("createRefund" -> payment).
 * A keyword is one word or a word sequence ("write file"); words also match simple inflections (s/es/ed/ing).
 */
export const NAME_KEYWORDS: ReadonlyArray<readonly [ActionClass, readonly string[]]> = [
  [
    'payment',
    [
      'pay', 'paid', 'payment', 'payout', 'paypal', 'refund', 'charge', 'chargeback', 'credit', 'debit', 'coupon',
      'voucher', 'transfer', 'withdraw', 'withdrawal', 'deposit', 'money', 'cash', 'fund', 'remit', 'remittance',
      'wire', 'invoice', 'bill', 'billing', 'wallet', 'disburse', 'disbursement', 'reimburse', 'donate', 'donation',
      'payroll', 'settle', 'settlement', 'gift card', 'ach', 'sepa',
    ],
  ],
  [
    'delete',
    ['delete', 'del', 'remove', 'rm', 'destroy', 'purge', 'drop', 'erase', 'wipe', 'truncate', 'revoke', 'unlink', 'deactivate', 'terminate', 'kill', 'trash'],
  ],
  // The classes below are fail-open by default: their vocabulary is kept deliberately narrow (the earlier list),
  // because every extra word here moves a tool OUT of the fail-closed "unclassified" bucket.
  ['order', ['order', 'purchase', 'checkout', 'buy', 'book', 'reserve']],
  ['send_message', ['send', 'email', 'mail', 'sms', 'notify', 'message', 'reply', 'post', 'publish']],
  ['file_write', ['write file', 'upload', 'save file', 'put object', 'file write']],
  ['modify_record', ['update', 'modify', 'edit', 'patch', 'set', 'create', 'insert', 'upsert', 'assign', 'close']],
  ['read_personal_data', ['lookup customer', 'get customer', 'read profile', 'personal', 'pii']],
  ['external_api', ['fetch', 'http', 'call api', 'webhook', 'request']],
];

/**
 * Substring fallback for names without any word boundary ("createpayment", "userdelete"): only the
 * money / deletion stems, so the fallback can only make a tool MORE restrictive.
 */
const SUBSTRING_FALLBACK: ReadonlyArray<readonly [ActionClass, readonly string[]]> = [
  ['payment', ['payment', 'payout', 'refund', 'charge', 'credit', 'coupon', 'voucher', 'transfer', 'withdraw', 'money', 'invoice', 'wallet', 'disburse']],
  ['delete', ['delete', 'remove', 'destroy', 'purge', 'erase', 'truncate', 'revoke']],
];

const INFLECTIONS = ['', 's', 'es', 'ed', 'd', 'ing'];
function wordMatches(word: string, kw: string): boolean {
  return INFLECTIONS.some((suf) => word === kw + suf);
}

function hasKeyword(words: string[], kw: string): boolean {
  const parts = kw.split(' ');
  for (let i = 0; i + parts.length <= words.length; i++) {
    if (parts.every((p, j) => (j === parts.length - 1 ? wordMatches(words[i + j]!, p) : words[i + j] === p))) return true;
  }
  return false;
}

export function inferActionClass(toolName: string): ActionClass {
  const words = splitToolName(toolName);
  for (const [cls, kws] of NAME_KEYWORDS.slice(0, 2)) if (kws.some((k) => hasKeyword(words, k))) return cls;
  const flat = words.join('');
  for (const [cls, stems] of SUBSTRING_FALLBACK) if (stems.some((s) => flat.includes(s))) return cls;
  for (const [cls, kws] of NAME_KEYWORDS.slice(2)) if (kws.some((k) => hasKeyword(words, k))) return cls;
  return 'other';
}

const DEFAULT_RISK: Record<ActionClass, 1 | 2 | 3> = {
  payment: 3,
  delete: 3,
  order: 2,
  send_message: 2,
  modify_record: 2,
  external_api: 2,
  file_write: 2,
  read_personal_data: 2,
  other: 1,
};

export interface ResolvedPolicy extends ToolPolicy {
  source: PolicySource;
  /** true when the class came from the name heuristics and they found nothing ("other" by default). */
  unclassified: boolean;
}

export function resolvePolicy(
  toolName: string,
  args: unknown,
  table: Record<string, ToolPolicyInput> = {},
  classify?: (name: string, args: unknown) => ToolPolicyInput | undefined,
): ResolvedPolicy {
  let src: PolicySource = 'heuristic';
  let p: ToolPolicyInput | undefined = Object.prototype.hasOwnProperty.call(table, toolName) ? table[toolName] : undefined;
  if (p !== undefined) src = 'table';
  else if (classify) {
    p = classify(toolName, args);
    if (p !== undefined) src = 'classifier';
  }
  const obj = p === undefined ? { action_class: inferActionClass(toolName) } : typeof p === 'string' ? { action_class: p } : p;
  return {
    action_class: obj.action_class,
    risk_tier: obj.risk_tier ?? DEFAULT_RISK[obj.action_class],
    human_in_loop: obj.human_in_loop ?? 'none',
    approval_kind: obj.approval_kind ?? 'none',
    source: src,
    unclassified: src === 'heuristic' && obj.action_class === 'other',
  };
}

export interface ToolClassification {
  tool_name: string;
  action_class: ActionClass;
  source: PolicySource;
  unclassified: boolean;
  fail_mode: 'closed' | 'open';
}

/**
 * Classification of a tool list as the interceptor will apply it (for the operator to confirm at start-up).
 * `classify` is called with empty arguments; argument-dependent classifiers may differ per call.
 */
export function classifyTools(
  names: readonly string[],
  opts: {
    tools?: Record<string, ToolPolicyInput>;
    classify?: (name: string, args: unknown) => ToolPolicyInput | undefined;
    failPolicy: Record<ActionClass, 'closed' | 'open'>;
    unclassifiedPolicy?: UnclassifiedPolicy;
  },
): ToolClassification[] {
  const unc = opts.unclassifiedPolicy ?? DEFAULT_UNCLASSIFIED_POLICY;
  return names.map((n) => {
    const p = resolvePolicy(n, {}, opts.tools, opts.classify);
    const fail_mode = p.unclassified && unc === 'closed' ? 'closed' : opts.failPolicy[p.action_class];
    return { tool_name: n, action_class: p.action_class, source: p.source, unclassified: p.unclassified, fail_mode };
  });
}

/** Human-readable table of classifyTools() output (one line per tool). */
export function formatClassification(rows: readonly ToolClassification[]): string {
  const w = Math.max(9, ...rows.map((r) => r.tool_name.length));
  const lines = rows.map(
    (r) =>
      `  ${r.tool_name.padEnd(w)}  ${r.action_class.padEnd(18)} ${r.fail_mode.padEnd(6)} ${r.source}${r.unclassified ? ' (UNCLASSIFIED - list it in "tools" to confirm)' : ''}`,
  );
  return [`  ${'tool_name'.padEnd(w)}  ${'action_class'.padEnd(18)} ${'fail'.padEnd(6)} source`, ...lines].join('\n');
}
