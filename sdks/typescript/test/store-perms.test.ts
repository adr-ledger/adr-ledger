// the original store and its -wal / -shm are owner-only (0600) under umask 022; the store
// directory must be 0700 (created so when missing, otherwise the SDK refuses to start).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StoreWriteError } from '../src/errors.js';
import { OriginalStore } from '../src/store.js';

const mode = (p: string) => statSync(p).mode & 0o777;
let dir: string;
let oldUmask: number;
const open: OriginalStore[] = [];

beforeEach(() => {
  oldUmask = process.umask(0o022);
  dir = mkdtempSync(join(tmpdir(), 'adrl-perms-'));
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  process.umask(oldUmask);
  rmSync(dir, { recursive: true, force: true });
});
const openStore = (p: string) => {
  const s = new OriginalStore(p);
  open.push(s);
  return s;
};

describe.skipIf(process.platform === 'win32')('store file permissions (umask 022)', () => {
  it('db, -wal and -shm are all 0600 while the store is open and written', () => {
    const p = join(dir, 'orig.db');
    const s = openStore(p);
    s.setMeta('probe', 'x'.repeat(5000));
    for (const f of [p, `${p}-wal`, `${p}-shm`]) {
      expect(existsSync(f), f).toBe(true);
      expect(mode(f), f).toBe(0o600);
    }
  });

  it('a missing store directory is created 0700 (including missing parents)', () => {
    const p = join(dir, 'a', 'b', 'orig.db');
    openStore(p);
    expect(mode(join(dir, 'a', 'b'))).toBe(0o700);
    expect(mode(join(dir, 'a'))).toBe(0o700);
    expect(mode(p)).toBe(0o600);
  });

  it('a store directory readable by group/others is refused with an explanation (not chmod-ed)', () => {
    const shared = join(dir, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    let err: unknown;
    try {
      openStore(join(shared, 'orig.db'));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreWriteError);
    expect((err as Error).message).toMatch(/mode 0755 but must be 0700/);
    expect((err as Error).message).toMatch(/chmod 700/);
    expect(mode(shared)).toBe(0o755);
    expect(existsSync(join(shared, 'orig.db'))).toBe(false);
  });

  it('every open tightens a loose db / -wal / -shm left by an older version back to 0600', () => {
    const p = join(dir, 'orig.db');
    const first = openStore(p);
    first.setMeta('probe', '1'); // keeps -wal / -shm alive while `first` is open
    for (const f of [p, `${p}-wal`, `${p}-shm`]) chmodSync(f, 0o644);
    openStore(p);
    for (const f of [p, `${p}-wal`, `${p}-shm`]) expect(mode(f), f).toBe(0o600);
  });
});
