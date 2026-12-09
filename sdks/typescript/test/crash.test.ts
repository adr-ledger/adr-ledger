// Process crash mid-record (送雜湊前，重啟後能補送」).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toB64url } from '@adr-ledger/core';
import { configured, setup, type Env } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.cleanup();
});

// Async spawn: the fake ledger runs in this process, so the event loop must stay free while the child talks to it.
function runChild(crashAt: 'after_store' | 'after_send', kind: 'payment' | 'send_message'): Promise<{ status: number | null; stderr: string }> {
  const { onEvent: _o, ...options } = env.options();
  const child = spawn(process.execPath, ['--no-warnings', '--import', 'tsx', 'test/crash-child.ts'], {
    cwd: ROOT,
    env: { ...process.env, ADRL_CHILD: JSON.stringify({ options: { ...options, signer: { keyId: env.agent.key_id } }, secret: toB64url(env.secret), crashAt, kind }) },
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.stdout.on('data', (d) => (stderr += d));
  return new Promise((resolve) => child.on('exit', (status) => resolve({ status, stderr })));
}

describe.each(['send_message', 'payment'] as const)('crash with action_class=%s', (kind) => {
  it('killed after the original was stored but before sending: restart -> flush -> late submission; chain intact', async () => {
    const c = await configured(env);
    await c.close();
    const r = await runChild('after_store', kind);
    expect(r.status, r.stderr).toBe(137);
    expect(env.ledger.state().entries).toHaveLength(1); // only the config
    const c2 = await env.open();
    expect(c2.queueDepth()).toBe(1);
    const rep = await c2.flush();
    expect(rep).toMatchObject({ sent: 1, remaining: 0 });
    const st = env.ledger.state().entries;
    expect(st).toHaveLength(2);
    expect(st[1]!.record).toMatchObject({ phase: 'intent', action_class: kind, late_submission: true });
    expect(st[1]!.chain.prev).toBe('found');
    // the next record continues the chain after the crashed one
    const next = await c2.recordHeartbeat();
    expect(c2.exportOriginal(next.record_hash).record.prev_hash).toBe(st[1]!.record.record_hash);
  });

  it('killed after ADR Ledger committed but before the receipt was stored: restart -> flush recovers the receipt; ADR Ledger holds one copy', async () => {
    const c = await configured(env);
    await c.close();
    const r = await runChild('after_send', kind);
    expect(r.status, r.stderr).toBe(137);
    const st = env.ledger.state().entries;
    expect(st).toHaveLength(2);
    const h = st[1]!.record.record_hash as string;
    const c2 = await env.open();
    expect(c2.getRecord(h)!.status).toBe('queued');
    await c2.flush();
    const after = c2.getRecord(h)!;
    expect(after).toMatchObject({ status: 'submitted', late_submission: false, seq: 1 });
    expect(env.ledger.state().entries).toHaveLength(2);
  });
});
