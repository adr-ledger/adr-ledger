import { describe, expect, it } from 'vitest';
import { effectiveFailPolicy } from '@adr-ledger/sdk';
import {
  classifyTools,
  errorOutcome,
  formatClassification,
  inferActionClass,
  mcpOutcomeDigest,
  resolvePolicy,
  resolveTraceId,
  splitToolName,
  TRACE_META_KEY,
} from '../src/index.js';

describe('tool name -> action_class', () => {
  it.each([
    ['issue_coupon', 'payment'],
    ['refund_order', 'payment'],
    ['grant_store_credit', 'payment'],
    ['delete_account', 'delete'],
    ['crm.remove_contact', 'delete'],
    ['send_email', 'send_message'],
    ['place_order', 'order'],
    ['update_ticket', 'modify_record'],
    ['upload_file', 'file_write'],
    ['get_weather', 'other'],
  ])('%s -> %s', (name, cls) => expect(inferActionClass(name)).toBe(cls));

  // the seven names the review reproduced as mis-classified (fail-open) must be payment/delete.
  const failPolicy = effectiveFailPolicy();
  it.each([
    ['createPayment', 'payment'],
    ['stripe_createRefund', 'payment'],
    ['createCharge', 'payment'],
    ['issueRefund', 'payment'],
    ['grantStoreCredit', 'payment'],
    ['userDelete', 'delete'],
    ['sendMoney', 'payment'],
  ])('review repro %s -> %s, fail-closed', (name, cls) => {
    expect(inferActionClass(name)).toBe(cls);
    expect(resolvePolicy(name, {})).toMatchObject({ action_class: cls, risk_tier: 3, source: 'heuristic', unclassified: false });
    expect(classifyTools([name], { failPolicy })[0]).toMatchObject({ action_class: cls, fail_mode: 'closed' });
  });

  it.each([
    // more camelCase / PascalCase / acronym / separator variants of money and deletion
    ['createACHPayment', 'payment'],
    ['CreatePayout', 'payment'],
    ['payments.create', 'payment'],
    ['wallet-transfer', 'payment'],
    ['setCreditLimit', 'payment'], // money word beats the generic "set"
    ['createpayment', 'payment'], // no boundary at all: substring fallback
    ['RemoveUser', 'delete'],
    ['userdelete', 'delete'],
    ['db.dropTable', 'delete'],
    ['removePaymentMethod', 'payment'], // both closed; money wins
  ])('variant %s -> %s', (name, cls) => expect(inferActionClass(name)).toBe(cls));

  it.each([
    // control group: generic verbs without money / deletion words keep their (fail-open) class
    ['createTicket', 'modify_record', 'open'],
    ['updateOrderNote', 'order', 'open'],
    ['sendEmail', 'send_message', 'open'],
    ['uploadFile', 'file_write', 'open'],
    ['fetchUrl', 'external_api', 'open'],
    ['lookupCustomer', 'read_personal_data', 'open'],
    // unclassified -> fail-closed by default
    ['getWeather', 'other', 'closed'],
    ['search_docs', 'other', 'closed'],
  ])('control %s -> %s (%s)', (name, cls, mode) => {
    expect(inferActionClass(name)).toBe(cls);
    expect(classifyTools([name], { failPolicy })[0]).toMatchObject({ action_class: cls, fail_mode: mode });
  });

  it('splitToolName handles camel/Pascal case, acronyms, digits and separators', () => {
    expect(splitToolName('createACHPayment')).toEqual(['create', 'ach', 'payment']);
    expect(splitToolName('stripe_createRefund')).toEqual(['stripe', 'create', 'refund']);
    expect(splitToolName('crm.remove-Contact')).toEqual(['crm', 'remove', 'contact']);
    expect(splitToolName('HTTPRequestV2')).toEqual(['http', 'request', 'v', '2']);
    expect(splitToolName('getURLForUser')).toEqual(['get', 'url', 'for', 'user']);
  });

  it('unclassifiedPolicy: closed by default, open on request; a table entry "other" confirms a tool as fail-open', () => {
    expect(resolvePolicy('get_weather', {})).toMatchObject({ action_class: 'other', unclassified: true });
    expect(resolvePolicy('get_weather', {}, { get_weather: 'other' })).toMatchObject({ action_class: 'other', unclassified: false, source: 'table' });
    expect(resolvePolicy('x', {}, {}, () => 'other')).toMatchObject({ unclassified: false, source: 'classifier' });
    expect(classifyTools(['get_weather'], { failPolicy })[0]!.fail_mode).toBe('closed');
    expect(classifyTools(['get_weather'], { failPolicy, unclassifiedPolicy: 'open' })[0]!.fail_mode).toBe('open');
    expect(classifyTools(['get_weather'], { failPolicy, tools: { get_weather: 'other' } })[0]!.fail_mode).toBe('open');
    const table = formatClassification(classifyTools(['createPayment', 'get_weather'], { failPolicy }));
    expect(table).toMatch(/createPayment\s+payment\s+closed\s+heuristic/);
    expect(table).toMatch(/get_weather\s+other\s+closed\s+heuristic \(UNCLASSIFIED/);
  });
  it('table beats classifier beats heuristics; payment/delete default to risk tier 3', () => {
    expect(resolvePolicy('get_weather', {}, { get_weather: 'payment' })).toMatchObject({ action_class: 'payment', risk_tier: 3, source: 'table' });
    expect(resolvePolicy('x', {}, {}, () => ({ action_class: 'delete', risk_tier: 2 }))).toMatchObject({ action_class: 'delete', risk_tier: 2, source: 'classifier' });
    expect(resolvePolicy('issue_coupon', {})).toMatchObject({ action_class: 'payment', risk_tier: 3, human_in_loop: 'none', approval_kind: 'none', source: 'heuristic' });
  });
});

describe('trace id and outcome normalization', () => {
  it('explicit > _meta > session:request id > generated', () => {
    expect(resolveTraceId({ tool_name: 'a', trace_id: 'x', meta: { [TRACE_META_KEY]: 'y' }, request_id: 3 })).toBe('x');
    expect(resolveTraceId({ tool_name: 'a', meta: { [TRACE_META_KEY]: 'y' }, request_id: 3 })).toBe('y');
    expect(resolveTraceId({ tool_name: 'a', request_id: 3, session_id: 's1' })).toBe('mcp:s1:3');
    expect(resolveTraceId({ tool_name: 'a', request_id: 'r' })).toBe('mcp:-:r');
    expect(resolveTraceId({ tool_name: 'a' })).toMatch(/^mcp-gen:/);
  });
  it('McpError prefixes (client wraps the already-formatted wire message) do not change the digest', () => {
    const server = errorOutcome({ code: -32602, message: 'MCP error -32602: bad campaign' });
    const client = errorOutcome({ code: -32602, message: 'MCP error -32602: MCP error -32602: bad campaign' });
    const wire = { kind: 'error' as const, error: { code: -32602, message: 'MCP error -32602: bad campaign' } };
    expect(mcpOutcomeDigest(server)).toBe(mcpOutcomeDigest(client));
    expect(mcpOutcomeDigest(wire)).toBe(mcpOutcomeDigest(client));
    expect(errorOutcome(new Error('boom'))).toMatchObject({ error: { code: -32603, message: 'boom' } });
  });
  it('result digest ignores _meta and absent-vs-default fields', () => {
    const a = mcpOutcomeDigest({ kind: 'result', result: { content: [{ type: 'text', text: 'ok' }] } });
    const b = mcpOutcomeDigest({ kind: 'result', result: { content: [{ type: 'text', text: 'ok' }], isError: false, _meta: { x: 1 } } });
    expect(a).toBe(b);
    expect(mcpOutcomeDigest({ kind: 'result', result: { content: [{ type: 'text', text: 'ok' }], isError: true } })).not.toBe(a);
  });
});
