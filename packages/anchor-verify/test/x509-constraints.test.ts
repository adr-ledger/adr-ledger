// RFC 5280 path constraints on TSA certificate chains: issuer must be cA=TRUE with keyUsage
// keyCertSign, pathLenConstraint honoured, unknown critical extensions rejected. Certificates are minted with
// the local openssl (test keys only, removed afterwards).

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseCertificate, validateChain, type Certificate } from '../src/index.js';

let dir: string;
const run = (...a: string[]) => execFileSync('openssl', a, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
const load = (name: string): Certificate =>
  parseCertificate(new Uint8Array(execFileSync('openssl', ['x509', '-in', `${name}.crt`, '-outform', 'DER'], { cwd: dir })));

function mkRoot(name: string) {
  run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.crt`,
    '-subj', `/CN=${name}`, '-days', '3650', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
}
function mkCert(name: string, issuer: string, ext: string) {
  writeFileSync(join(dir, `${name}.ext`), ext);
  run('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
  run('x509', '-req', '-in', `${name}.csr`, '-CA', `${issuer}.crt`, '-CAkey', `${issuer}.key`, '-CAcreateserial', '-days', '365',
    '-extfile', `${name}.ext`, '-out', `${name}.crt`);
}

const CA = 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n';
const LEAF = 'extendedKeyUsage=critical,timeStamping\nkeyUsage=critical,digitalSignature\n';
// 憑證之 notBefore 為產生當下（秒）：以一小時後為驗證時點，避免模組載入早於產生而跨秒誤判
const at = new Date(Date.now() + 3600_000);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'adrl-x509-'));
  mkRoot('root');
  mkCert('inter', 'root', CA);
  mkCert('leaf', 'inter', LEAF);
  mkCert('inter_noca', 'root', 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,keyCertSign\n');
  mkCert('leaf_noca', 'inter_noca', LEAF);
  mkCert('inter_noku', 'root', 'basicConstraints=critical,CA:TRUE\n');
  mkCert('leaf_noku', 'inter_noku', LEAF);
  mkCert('inter_ku_ds', 'root', 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature\n');
  mkCert('leaf_ku_ds', 'inter_ku_ds', LEAF);
  mkCert('inter_pl0', 'root', 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign\n');
  mkCert('inter_under_pl0', 'inter_pl0', CA);
  mkCert('leaf_pl', 'inter_under_pl0', LEAF);
  mkCert('leaf_pl_ok', 'inter_pl0', LEAF);
  mkCert('leaf_crit', 'inter', `${LEAF}1.3.6.1.4.1.99999.7=critical,ASN1:NULL\n`);
  mkCert('inter_crit', 'root', `${CA}1.3.6.1.4.1.99999.8=critical,ASN1:NULL\n`);
  mkCert('leaf_under_crit', 'inter_crit', LEAF);
  mkCert('leaf_noncrit', 'inter', `${LEAF}1.3.6.1.4.1.99999.9=ASN1:NULL\n`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const chain = (leaf: string, ...inters: string[]) => validateChain(load(leaf), inters.map(load), [load('root')], at);

describe('TSA 憑證鏈 RFC 5280 限制', () => {
  it('正常：root → 中繼 CA（cA、keyCertSign）→ 葉', () => {
    const r = chain('leaf', 'inter');
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });
  it('中繼 basicConstraints cA=FALSE → 拒', () => {
    const r = chain('leaf_noca', 'inter_noca');
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/not a CA/);
  });
  it('中繼無 keyUsage → 拒', () => {
    const r = chain('leaf_noku', 'inter_noku');
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/no keyUsage/);
  });
  it('中繼 keyUsage 不含 keyCertSign → 拒', () => {
    const r = chain('leaf_ku_ds', 'inter_ku_ds');
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/lacks keyCertSign/);
  });
  it('pathLenConstraint 0 之下再掛中繼 → 拒；直接簽葉 → 可', () => {
    const bad = chain('leaf_pl', 'inter_under_pl0', 'inter_pl0');
    expect(bad.ok).toBe(false);
    expect(bad.errors.join()).toMatch(/pathLenConstraint 0 exceeded/);
    expect(chain('leaf_pl_ok', 'inter_pl0').ok).toBe(true);
    expect(load('inter_pl0').pathLen).toBe(0);
  });
  it('葉或中繼帶未知 critical 擴充 → 拒；非 critical 之未知擴充 → 可', () => {
    const a = chain('leaf_crit', 'inter');
    expect(a.ok).toBe(false);
    expect(a.errors.join()).toMatch(/unrecognized critical extension.*1\.3\.6\.1\.4\.1\.99999\.7/);
    const b = chain('leaf_under_crit', 'inter_crit');
    expect(b.ok).toBe(false);
    expect(b.errors.join()).toMatch(/99999\.8/);
    expect(chain('leaf_noncrit', 'inter').ok).toBe(true);
  });
  it('內建真實憑證（DigiCert G4、FreeTSA）解析後無未知 critical 擴充', () => {
    for (const f of ['digicert-trusted-root-g4.cer', 'freetsa-root.cer', 'freetsa-tsa.cer']) {
      const c = parseCertificate(new Uint8Array(readFileSync(new URL(`./fixtures/${f}`, import.meta.url))));
      expect(c.unknownCriticalExtensions ?? [], f).toEqual([]);
    }
  });
});
