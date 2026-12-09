// 故障注入：scripts/checkpoints/fetch-checkpoints.mjs 遇來源不一致必須停止（exit 2）、不寫檔。
// 以本機兩個假 Esplora 伺服器（資料取自已錄之真實主網區塊頭）代替公開來源，不連外網。

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../../../scripts/checkpoints/fetch-checkpoints.mjs', import.meta.url));
const OUT_TS = fileURLToPath(new URL('../src/mainnet-checkpoints.ts', import.meta.url));
const rec = JSON.parse(readFileSync(new URL('./fixtures/mainnet-checkpoint-headers.json', import.meta.url), 'utf8')) as { headers: Record<string, string> };

interface Block {
  id: string;
  height: number;
  version: number;
  timestamp: number;
  bits: number;
  nonce: number;
  merkle_root: string;
  previousblockhash: string;
}
const revHex = (b: Buffer) => Buffer.from(b).reverse().toString('hex');
function blockOf(height: number, raw: Buffer): Block {
  const id = revHex(createHash('sha256').update(createHash('sha256').update(raw).digest()).digest());
  return {
    id,
    height,
    version: raw.readUInt32LE(0),
    previousblockhash: revHex(raw.subarray(4, 36)),
    merkle_root: revHex(raw.subarray(36, 68)),
    timestamp: raw.readUInt32LE(68),
    bits: raw.readUInt32LE(72),
    nonce: raw.readUInt32LE(76),
  };
}
const TIP = 977760 + 100;
type Tamper = (b: Block) => Block;

function fakeEsplora(tamper: Tamper = (b) => b): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const u = req.url ?? '';
    if (u === '/api/blocks/tip/height') return res.end(String(TIP));
    const m = /^\/api\/blocks\/(\d+)$/.exec(u);
    if (!m) {
      res.statusCode = 404;
      return res.end('not found');
    }
    const top = Number(m[1]);
    const out: Block[] = [];
    for (let h = top; h > top - 10; h--) if (rec.headers[h]) out.push(tamper(blockOf(h, Buffer.from(rec.headers[h]!, 'hex'))));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(out));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api` })));
}

function run(a: string, b: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, '--check', '--no-cache', '--from', '975744', '--extra', '', '--source', `a=${a}`, '--source', `b=${b}`], { cwd: ROOT });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });
}

describe('檢查點產生腳本：兩來源交叉比對（故障注入）', () => {
  const servers: Server[] = [];
  let good: string;
  const before = readFileSync(OUT_TS, 'utf8');
  beforeAll(async () => {
    const g = await fakeEsplora();
    servers.push(g.server);
    good = g.url;
  });
  afterAll(async () => {
    for (const s of servers) await new Promise((r) => s.close(r));
    expect(readFileSync(OUT_TS, 'utf8')).toBe(before); // 任何情況都不改表
  });
  async function bad(t: Tamper) {
    const s = await fakeEsplora(t);
    servers.push(s.server);
    return s.url;
  }

  it('兩來源一致 → 與內建表一致', async () => {
    const r = await run(good, good);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('現有表與來源一致（2 筆）');
  }, 30_000);

  it('第二來源給另一個自洽但不同之區塊（換 merkle root 並重算雜湊）→ exit 2、停止', async () => {
    const url = await bad((b) => {
      if (b.height !== 977760) return b;
      const raw = Buffer.from(rec.headers[b.height]!, 'hex');
      raw[40] = raw[40]! ^ 1;
      return blockOf(b.height, raw);
    });
    const r = await run(good, url);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toMatch(/來源不一致，停止（未寫檔）：(高度 977760：.*區塊頭不同|b 高度 977760：工作量不合格)/);
  }, 30_000);

  it('來源所給雜湊與欄位不符（本機重算雙 SHA-256 不等）→ exit 2', async () => {
    const url = await bad((b) => (b.height === 975744 ? { ...b, nonce: (b.nonce + 1) >>> 0 } : b));
    const r = await run(good, url);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('本機重算雜湊');
  }, 30_000);

  it('兩來源一起給錯 nBits（兩者一致也不行）→ 工作量或難度調整規則不符，exit 2', async () => {
    const t: Tamper = (b) => (b.height === 977760 ? { ...b, bits: 0x1d00ffff } : b);
    const r = await run(await bad(t), await bad(t));
    expect(r.code, r.out).toBe(2);
  }, 30_000);
});
