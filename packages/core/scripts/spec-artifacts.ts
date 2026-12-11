// Builds every generated file under docs/spec/ (schemas + test vectors).
// Deterministic: fixed keys and salts. `npm run spec:gen` writes them; tests assert the committed
// copies are identical, so the docs can never drift from the code.

import {
  PHASES,
  phaseSchema,
  envelopeSchema,
  currentPhaseSchema,
  currentEnvelopeSchema,
  custodyEnvelopeSchema,
  canonicalizeToString,
  computeRecordHash,
  fromHex,
  toB64url,
  toHex,
  utf8,
  MemoryMerkleTree,
  hexList,
  SoftwareEd25519Signer,
  signingInput,
  signObject,
  leafHash,
  deriveSalt,
  deriveFieldKey,
  RECONCILE_TAG_FIELD,
  RECONCILE_TAG_PATTERN,
  RECONCILE_TAG_PHASES,
  reconcileTag,
  sha256Hex,
} from '../src/index.js';

const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';

function withReconcileTag(phase: string, schema: Record<string, unknown>): Record<string, unknown> {
  if (!(RECONCILE_TAG_PHASES as readonly string[]).includes(phase)) return schema;
  const props = schema.properties as Record<string, unknown>;
  return {
    ...schema,
    properties: {
      ...props,
      [RECONCILE_TAG_FIELD]: {
        type: 'string',
        pattern: RECONCILE_TAG_PATTERN,
        description: 'v0.1.1: optional, tenant-gated (allow_reconcile_tag, default off → 422 optional_field_disabled). spec 01 §2.1 / §5.',
      },
    },
  };
}

function canonicalizationVectors() {
  const ok: Array<{ name: string; input: unknown; canonical: string }> = [];
  const add = (name: string, input: unknown) => ok.push({ name, input, canonical: canonicalizeToString(input) });
  add('key ordering by UTF-16 code units', { b: 1, a: 2, '€': 3, '😀': 4, 'דּ': 5, A: 6 });
  add('nested arrays and literals', { z: [true, false, null, { y: 'x', x: [] }], a: {} });
  add('NFC: decomposed e + combining acute becomes U+00E9', { name: 'Café' });
  add('NFC applies to member names too', { 'é': 'v' });
  add('string escaping', { s: '\u0000\b\t\n\f\r"\\/\u001f\u007f ' });
  add('integers incl. bounds and negative zero', { a: 0, b: -0, c: 9007199254740991, d: -9007199254740991 });
  add('amount as string (floats must be strings)', { amount: '1999.50', currency: 'TWD' });
  const errors = [
    { name: 'float rejected', input_json: '{"t":0.7}' },
    { name: 'unsafe integer rejected', input_json: '{"n":9007199254740992}' },
    { name: 'duplicate member after NFC rejected', input_json: '{"\\u00e9":1,"e\\u0301":2}' },
    { name: 'reserved member $c rejected', input_json: '{"$c":"x"}' },
    { name: 'lone surrogate rejected', input_json: '{"s":"\\ud800"}' },
  ];
  return { profile: 'jcs-1/nfc', ok, errors };
}

export const VECTOR_SALT = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
export const VECTOR_AGENT_SECRET = fromHex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
export const VECTOR_LOG_SECRET = fromHex('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb');

export function sampleFullRecord(): Record<string, unknown> {
  return {
    schema_version: '0.1',
    canonicalization: 'jcs-1/nfc',
    tenant_id: 'tn_aaaaaaaaaaaaaaaa',
    deployer_id: 'dp_bbbbbbbbbbbbbbbb',
    agent_id: 'ag_cccccccccccccccc',
    phase: 'intent',
    home_region: 'tw',
    client_time: '2026-12-08T10:00:00.000+08:00',
    prev_hash: '0'.repeat(64),
    sdk_version: 'ts/0.1.0',
    action_class: 'payment',
    risk_tier: 3,
    human_in_loop: 'none',
    approval_kind: 'pre_approved_batch',
    tool_manifest_hash: 'ab'.repeat(32),
    // hashed-only fields
    model_provider: 'example',
    model_id: 'example-model',
    system_prompt_hash: 'cd'.repeat(32),
    policy_doc_hash: 'ef'.repeat(32),
    tool_name: 'issue_store_credit',
    parameters: { customer_ref: 'C-1029', amount: '500', currency: 'TWD' },
    amount: '500',
    currency: 'TWD',
    trace_id: 'trace-0001',
  };
}

function recordHashVectors() {
  const record = sampleFullRecord();
  const nfcRecord = { ...record, tool_name: 'Café' };
  return {
    formula: 'record_hash = SHA-256( JCS(NFC(record)) || salt )',
    vectors: [
      {
        name: 'intent record, 32-byte salt',
        record,
        salt_b64url: toB64url(VECTOR_SALT),
        canonical: canonicalizeToString(record),
        record_hash: computeRecordHash(record, VECTOR_SALT),
      },
      {
        name: 'same record, different salt => different hash',
        record,
        salt_b64url: toB64url(VECTOR_SALT.slice(0, 16)),
        canonical: canonicalizeToString(record),
        record_hash: computeRecordHash(record, VECTOR_SALT.slice(0, 16)),
      },
      {
        name: 'NFC: decomposed input hashes like composed input',
        record: nfcRecord,
        salt_b64url: toB64url(VECTOR_SALT),
        canonical: canonicalizeToString(nfcRecord),
        record_hash: computeRecordHash(nfcRecord, VECTOR_SALT),
        equals_record_hash_of: { ...record, tool_name: 'Café' },
      },
      {
        // (spec 01 §2.2 v0.1.4 增補): platform-mode intent — hashed platform_* fields only; the
        // submission (plaintext) is identical to a non-platform intent.
        name: 'platform-mode intent (hashed platform_name / platform_agent_id / platform_agent_version)',
        record: platformRecord(),
        salt_b64url: toB64url(VECTOR_SALT),
        canonical: canonicalizeToString(platformRecord()),
        record_hash: computeRecordHash(platformRecord(), VECTOR_SALT),
      },
    ],
  };
}

export function platformRecord(): Record<string, unknown> {
  return {
    ...sampleFullRecord(),
    model_id: 'anthropic.claude-example-v1:0',
    model_version: '2026-11-20',
    platform_name: 'aws-bedrock-agents',
    platform_agent_id: 'AGENT0EXAMPLE',
    platform_agent_version: '3',
  };
}

export const VECTOR_RECONCILE_KEY = fromHex('7265636f6e63696c652d6b65792d766563746f722d3030303030303030303030');

/** reconcile_tag vectors (spec 01 §5; core reconcileTag) — the Python SDK must reproduce them. */
function reconcileTagVectors() {
  const key = VECTOR_RECONCILE_KEY;
  const cases: Array<{ trace_id: string; content_digest: string }> = [
    { trace_id: 'trace-0001', content_digest: sha256Hex(utf8('{"arguments":{"amount":"500"},"tool_name":"issue_store_credit"}')) },
    { trace_id: 'toolu_01Café', content_digest: 'ab'.repeat(32) },
    { trace_id: 'toolu_01Café', content_digest: 'ab'.repeat(32) },
  ];
  return {
    scheme: {
      pair: 'HMAC-SHA256(K, "adr/reconcile/pair\\n" || NFC(trace_id))[0..16)',
      content: 'HMAC-SHA256(K, "adr/reconcile/content\\n" || NFC(trace_id) || "\\n" || content_digest_hex)[0..16)',
      reconcile_tag: 'hex(pair || content)',
    },
    key_hex: toHex(key),
    vectors: cases.map((c, i) => ({
      name: i === 2 ? 'decomposed trace_id (NFD) equals composed' : `case ${i}`,
      trace_id: i === 2 ? c.trace_id.normalize('NFD') : c.trace_id,
      content_digest: c.content_digest,
      reconcile_tag: reconcileTag(key, c.trace_id, c.content_digest),
    })),
  };
}

function merkleVectors() {
  const leafInputs = Array.from({ length: 8 }, (_, i) => utf8(`leaf-${i}`));
  const t = new MemoryMerkleTree();
  for (const l of leafInputs) t.append(l);
  const roots = [] as Array<{ tree_size: number; root_hash: string }>;
  for (let n = 0; n <= 8; n++) roots.push({ tree_size: n, root_hash: toHex(t.root(n)) });
  const inclusion = [] as Array<{ index: number; tree_size: number; audit_path: string[] }>;
  for (const [i, n] of [[0, 1], [0, 8], [5, 8], [2, 3], [4, 5], [6, 7]] as const) {
    inclusion.push({ index: i, tree_size: n, audit_path: hexList(t.inclusionProof(i, n)) });
  }
  const consistency = [] as Array<{ first: number; second: number; proof: string[] }>;
  for (const [a, b] of [[1, 8], [3, 7], [4, 8], [6, 8], [2, 5], [7, 8]] as const) {
    consistency.push({ first: a, second: b, proof: hexList(t.consistencyProof(a, b)) });
  }
  return {
    leaf_hash: 'SHA-256(0x00 || leaf_input)',
    node_hash: 'SHA-256(0x01 || left || right)',
    leaf_inputs_utf8: leafInputs.map((_, i) => `leaf-${i}`),
    leaf_hashes: leafInputs.map((l) => toHex(leafHash(l))),
    roots,
    inclusion,
    consistency,
  };
}

async function signatureVectors() {
  const agent = new SoftwareEd25519Signer('ak_dddddddddddddddd', VECTOR_AGENT_SECRET);
  const logKey = new SoftwareEd25519Signer('adrl-tw-test', VECTOR_LOG_SECRET);
  const submission = { ...Object.fromEntries(Object.entries(sampleFullRecord()).slice(0, 15)) };
  submission.record_hash = computeRecordHash(sampleFullRecord(), VECTOR_SALT);
  const sthPayload = {
    spec: 'adr-ledger/0.1',
    type: 'sth',
    log_id: 'lg_eeeeeeeeeeeeeeee',
    tree_size: 8,
    root_hash: toHex(new Uint8Array(32)),
    timestamp: '2026-12-08T02:00:00.000Z',
  };
  const out = [];
  for (const [signer, kind, obj] of [
    [agent, 'submission', submission],
    [logKey, 'sth', sthPayload],
  ] as const) {
    out.push({
      kind,
      key_id: signer.keyId,
      secret_key_hex: toHex(signer.exportSecret()),
      public_key_b64url: toB64url(signer.publicKey),
      object: obj,
      signing_input_hex: toHex(signingInput(kind, obj)),
      signature: await signObject(signer, kind, obj),
    });
  }
  return { scheme: 'Ed25519 over UTF-8("adr-ledger/0.1/"+kind+"\\n") || JCS(NFC(obj))', vectors: out };
}

export const VECTOR_RECORD_SECRET = fromHex('a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf');

function recordSecretVectors() {
  const m = VECTOR_RECORD_SECRET;
  const salt = deriveSalt(m);
  const record = sampleFullRecord();
  return {
    scheme: {
      salt: 'HKDF-SHA256(ikm=m, salt=empty, info="adr/record", L=32)',
      field_key: 'HKDF-SHA256(ikm=m, salt=empty, info="adr/field/"+NFC(name), L=32)',
      record_hash: 'SHA-256(JCS(NFC(record)) || salt)',
    },
    vectors: [
      {
        record_secret_hex: toHex(m),
        salt_hex: toHex(salt),
        salt_b64url: toB64url(salt),
        field_keys_hex: Object.fromEntries(['amount', 'approver_id', 'counterparty'].map((n) => [n, toHex(deriveFieldKey(m, n))])),
        record,
        record_hash: computeRecordHash(record, salt),
      },
    ],
  };
}

export async function buildArtifacts(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  // v0.1.1 (純增補): the tenant-gated reconcile_tag  is listed in the intent / result schemas. Runtime validation
  // still uses phaseSchema() (frozen) after the intake strips the field; a tenant that has not enabled it gets
  // 422 optional_field_disabled (spec 02 §3 item 5).
  for (const p of PHASES) files[`schemas/record.${p}.schema.json`] = json(withReconcileTag(p, phaseSchema(p)));
  files['schemas/envelope.schema.json'] = json(envelopeSchema);
  // v0.1.6：上列凍結檔（$id adr-ledger.dev）不改；另立 schemas/0.1.6/，$id 改 https://adrledger.com/spec/0.1.6/…（內容其餘相同），
  // 官網 /spec/0.1.6/ 提供下載。
  for (const p of PHASES) files[`schemas/0.1.6/record.${p}.schema.json`] = json(withReconcileTag(p, currentPhaseSchema(p)));
  files['schemas/0.1.6/envelope.schema.json'] = json(currentEnvelopeSchema);
  // v0.1.9（E1）：送件信封另可帶 escrow／escrow_sha256；紀錄 schema 不變，只另立信封 schema。
  files['schemas/0.1.9/envelope.schema.json'] = json(custodyEnvelopeSchema);
  files['test-vectors/canonicalization.json'] = json(canonicalizationVectors());
  files['test-vectors/record-hash.json'] = json(recordHashVectors());
  files['test-vectors/record-secret.json'] = json(recordSecretVectors());
  files['test-vectors/reconcile-tag.json'] = json(reconcileTagVectors());
  files['test-vectors/merkle.json'] = json(merkleVectors());
  files['test-vectors/signatures.json'] = json(await signatureVectors());
  return files;
}
