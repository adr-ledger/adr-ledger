// Local fake RFC 3161 TSA built on the `openssl ts` command (test-only; 錨定元件: CI uses a
// local openssl TSA, network tests are opt-in). Keys live in a temp dir removed by cleanup().

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type SignerVariant = 'rsa' | 'ec' | 'expired' | 'no_eku' | 'other_ca';

export interface FakeTsa {
  dir: string;
  /** Root CA certificate (DER) - the trust anchor. */
  caDer: Uint8Array;
  otherCaDer: Uint8Array;
  /** Produce a DER TimeStampResp for a DER TimeStampReq. */
  reply(tsq: Uint8Array, variant?: SignerVariant): Uint8Array;
  /**
   * CMS-sign an arbitrary TSTInfo with `openssl cms -cades` (used where `openssl ts -reply`
   * refuses, e.g. a signer certificate without the timeStamping EKU). Returns a ContentInfo.
   */
  signTstInfo(tstInfoDer: Uint8Array, variant: SignerVariant): Uint8Array;
  /** Build a TimeStampReq with openssl (cross-check of our builder). */
  query(digestHex: string, withNonce?: boolean): Uint8Array;
  cleanup(): void;
}

function ossl(args: string[], cwd: string, input?: Uint8Array): Buffer {
  return execFileSync('openssl', args, { cwd, input, stdio: ['pipe', 'pipe', 'pipe'] });
}

export function createFakeTsa(): FakeTsa {
  const dir = mkdtempSync(join(tmpdir(), 'adrl-fake-tsa-'));
  const run = (...a: string[]) => ossl(a, dir);
  const mkCa = (name: string, cn: string) => {
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.crt`, '-subj', `/CN=${cn}`,
      '-days', '3650', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  };
  mkCa('ca', 'ADRL Test TSA Root');
  mkCa('other', 'ADRL Unrelated Root');
  writeFileSync(join(dir, 'eku.ext'), 'extendedKeyUsage=critical,timeStamping\nkeyUsage=critical,digitalSignature\n');
  writeFileSync(join(dir, 'noeku.ext'), 'keyUsage=critical,digitalSignature\n');
  const mkLeaf = (name: string, keyArgs: string[], days: string, ext: string, ca = 'ca') => {
    run('req', '-new', ...keyArgs, '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/O=ADRL Test/CN=${name} TSA`);
    run('x509', '-req', '-in', `${name}.csr`, '-CA', `${ca}.crt`, '-CAkey', `${ca}.key`, '-CAcreateserial', '-days', days,
      '-extfile', ext, '-out', `${name}.crt`);
  };
  mkLeaf('rsa', ['-newkey', 'rsa:2048'], '365', 'eku.ext');
  mkLeaf('ec', ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256'], '365', 'eku.ext');
  // Expired leaf: `x509 -days -1` is rejected by newer OpenSSL builds ("end date before start date"),
  // so issue it through `openssl ca` with an explicit past validity window (portable across OpenSSL 3.x).
  {
    run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'expired.key', '-out', 'expired.csr', '-subj', '/O=ADRL Test/CN=expired TSA');
    writeFileSync(join(dir, 'index.txt'), '');
    writeFileSync(join(dir, 'ca-serial'), '1000\n');
    writeFileSync(
      join(dir, 'ca.cnf'),
      `[ ca ]\ndefault_ca = c\n[ c ]\ndatabase = ${dir}/index.txt\nserial = ${dir}/ca-serial\nnew_certs_dir = ${dir}\ndefault_md = sha256\npolicy = p\nunique_subject = no\n[ p ]\ncommonName = supplied\norganizationName = optional\n[ x ]\nextendedKeyUsage = critical,timeStamping\nkeyUsage = critical,digitalSignature\n`,
    );
    run('ca', '-batch', '-config', 'ca.cnf', '-cert', 'ca.crt', '-keyfile', 'ca.key', '-in', 'expired.csr', '-out', 'expired.crt',
      '-startdate', '20200101000000Z', '-enddate', '20200102000000Z', '-extensions', 'x', '-notext');
  }
  mkLeaf('no_eku', ['-newkey', 'rsa:2048'], '365', 'noeku.ext');
  mkLeaf('other_ca', ['-newkey', 'rsa:2048'], '365', 'eku.ext', 'other');
  writeFileSync(join(dir, 'serial'), '01\n');
  writeFileSync(
    join(dir, 'tsa.cnf'),
    `[ tsa ]
default_tsa = t
[ t ]
dir = ${dir}
serial = $dir/serial
crypto_device = builtin
signer_digest = sha256
default_policy = 1.3.6.1.4.1.99999.1.1
digests = sha256, sha384, sha512
accuracy = secs:1
ordering = no
tsa_name = yes
ess_cert_id_chain = no
ess_cert_id_alg = sha256
`,
  );
  const der = (pem: string) => ossl(['x509', '-in', pem, '-outform', 'DER'], dir);
  let n = 0;
  return {
    dir,
    caDer: new Uint8Array(der('ca.crt')),
    otherCaDer: new Uint8Array(der('other.crt')),
    reply(tsq, variant = 'rsa') {
      const q = join(dir, `q${++n}.tsq`);
      const out = join(dir, `r${n}.tsr`);
      writeFileSync(q, tsq);
      const chain = variant === 'other_ca' ? 'other.crt' : 'ca.crt';
      run('ts', '-reply', '-config', 'tsa.cnf', '-queryfile', q, '-signer', `${variant}.crt`, '-inkey', `${variant}.key`,
        '-chain', chain, '-out', out);
      return new Uint8Array(readFileSync(out));
    },
    signTstInfo(tstInfoDer, variant) {
      const inp = join(dir, `t${++n}.der`);
      const out = join(dir, `t${n}.p7`);
      writeFileSync(inp, tstInfoDer);
      run('cms', '-sign', '-binary', '-nodetach', '-cades', '-nosmimecap', '-econtent_type', '1.2.840.113549.1.9.16.1.4',
        '-in', inp, '-signer', `${variant}.crt`, '-inkey', `${variant}.key`, '-md', 'sha256', '-certfile', 'ca.crt',
        '-outform', 'DER', '-out', out);
      return new Uint8Array(readFileSync(out));
    },
    query(digestHex, withNonce = true) {
      const out = join(dir, `oq${++n}.tsq`);
      run('ts', '-query', '-digest', digestHex, '-sha256', '-cert', ...(withNonce ? [] : ['-no_nonce']), '-out', out);
      return new Uint8Array(readFileSync(out));
    },
    cleanup() {
      // test-owned mkdtemp directory (test keys only)
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** `openssl ts -verify` cross-check (錨定元件: token 可由 openssl 獨立驗). */
export function opensslVerify(fake: FakeTsa, tsr: Uint8Array, digestHex: string): boolean {
  const r = join(fake.dir, `v${Date.now()}${Math.random()}.tsr`);
  writeFileSync(r, tsr);
  try {
    ossl(['ts', '-verify', '-in', r, '-digest', digestHex, '-CAfile', join(fake.dir, 'ca.crt')], fake.dir);
    return true;
  } catch {
    return false;
  }
}
