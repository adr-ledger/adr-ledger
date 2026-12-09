// Adapters implementing the the verifier verifier interfaces (tools/verifier/src/l2l3.ts:
// TimestampVerifier / AnchorVerifier). Structural types are repeated here so this package does
// not depend on tools/verifier. Messages are Traditional Chinese, as the verifier's report is.

import { fromBase64, toHex } from './bytes.js';
import { sha256 } from './hash.js';
import { verifyOts, type BitcoinNetwork } from './ots.js';
import { BUILTIN_TSA_ROOTS } from './trust-anchors.js';
import { verifyTimestampToken } from './tsp.js';

export type ExternalStatus = 'pass' | 'fail' | 'unverified';

export interface TimestampCheckInput {
  tsa: string;
  token: Uint8Array;
  chain: Uint8Array[];
  imprint: Uint8Array;
  imprintAlg: 'sha-256';
}
export interface TimestampCheckResult {
  status: ExternalStatus;
  reason: string;
  gen_time?: string;
  serial?: string;
  tsa_subject?: string;
}
export interface AnchorCheckInput {
  kind: 'opentimestamps';
  ots: Uint8Array;
  digest: Uint8Array;
  claimed_block_height: number | undefined;
  block_headers?: Record<number, string>;
}
export interface AnchorCheckResult {
  status: ExternalStatus;
  reason: string;
  bitcoin_block_height?: number;
  block_time?: string;
  confirmations_assumed?: number;
}

export interface Rfc3161VerifierOptions {
  /** Additional trust anchors (DER), e.g. a demo TSA root given with `--tsa-root`. */
  extraTrustAnchors?: Uint8Array[];
  /** Replace the built-in list entirely. */
  trustAnchors?: Uint8Array[];
}

export function builtinTsaRoots(): Uint8Array[] {
  return BUILTIN_TSA_ROOTS.map((r) => fromBase64(r.der_b64));
}

/** RFC 3161 TimestampVerifier for tools/verifier. */
export class Rfc3161TimestampVerifier {
  readonly id = 'adrl-rfc3161/0.1';
  private readonly anchors: Uint8Array[];
  constructor(opts: Rfc3161VerifierOptions = {}) {
    this.anchors = [...(opts.trustAnchors ?? builtinTsaRoots()), ...(opts.extraTrustAnchors ?? [])];
  }

  async verify(input: TimestampCheckInput): Promise<TimestampCheckResult> {
    if (input.imprintAlg !== 'sha-256') return { status: 'unverified', reason: `不支援的雜湊演算法 ${input.imprintAlg}` };
    const v = verifyTimestampToken(input.token, input.imprint, { trustAnchors: this.anchors, extraCerts: input.chain });
    const base = {
      ...(v.genTime ? { gen_time: v.genTime } : {}),
      ...(v.serialHex ? { serial: v.serialHex } : {}),
      ...(v.tsaSubject ? { tsa_subject: v.tsaSubject } : {}),
    };
    if (v.status === 'pass') {
      return {
        status: 'pass',
        reason: `TSA「${v.tsaSubject}」簽章、憑證鏈（${(v.chainSubjects ?? []).length} 層，至信任錨）與 message imprint 皆符；未查撤銷狀態（離線）${v.warnings.length ? `；注意：${v.warnings.join('；')}` : ''}`,
        ...base,
      };
    }
    if (v.status === 'fail') {
      const what: string[] = [];
      if (v.checks.parse === 'fail') what.push('符記無法解析');
      if (v.checks.messageImprint === 'fail') what.push('符記所蓋之摘要與 STH 樹根不同');
      if (v.checks.signedAttributes === 'fail') what.push('符記內容（TSTInfo）與簽章屬性不符，疑遭竄改');
      if (v.checks.signerCertBinding === 'fail') what.push('簽章憑證與 ESS 綁定不符');
      if (v.checks.signature === 'fail') what.push('TSA 簽章無效');
      if (v.checks.extendedKeyUsage === 'fail') what.push('簽章憑證不是時戳用途');
      if (v.checks.chain === 'fail') what.push('TSA 憑證鏈無效（含過期）');
      return { status: 'fail', reason: `${what.join('；') || '驗證失敗'}（${v.errors.join('; ')}）`, ...base };
    }
    return {
      status: 'unverified',
      reason: `符記本身一致，但 TSA 憑證不連到本驗證器信任之根憑證，無法確認 TSA 身分（${v.warnings.join('; ')}）；可用 --tsa-root 指定信任之 TSA 根憑證`,
      ...base,
    };
  }
}

export interface OtsVerifierOptions {
  minConfirmations?: number;
  /** 'regtest' only for local demos; reports are marked accordingly. */
  network?: BitcoinNetwork;
}

/** OpenTimestamps AnchorVerifier for tools/verifier. */
export class OtsAnchorVerifier {
  readonly id: string;
  constructor(private readonly opts: OtsVerifierOptions = {}) {
    this.id = opts.network === 'regtest' ? 'adrl-ots/0.1+regtest-demo' : 'adrl-ots/0.1';
  }

  async verify(input: AnchorCheckInput): Promise<AnchorCheckResult> {
    if (input.kind !== 'opentimestamps') return { status: 'unverified', reason: `不支援的錨定種類 ${input.kind}` };
    const minConf = this.opts.minConfirmations ?? 6;
    const v = verifyOts(input.ots, input.digest, input.block_headers ?? {}, { minConfirmations: minConf, network: this.opts.network ?? 'mainnet' });
    const demo = this.opts.network === 'regtest' ? '【示範：regtest 區塊頭，非比特幣主網，不具證據力】' : '';
    if (v.status === 'fail') return { status: 'fail', reason: `${demo}${v.errors.join('；')}` };
    const verified = v.attestations.filter((a) => a.result === 'verified');
    if (v.status === 'pass') {
      const best = verified
        .filter((a) => (a.confirmationsProven ?? 0) >= minConf)
        .sort((a, b) => (a.finalityTime ?? '') < (b.finalityTime ?? '') ? -1 : 1)[0]!;
      const claimed =
        input.claimed_block_height && input.claimed_block_height !== best.height ? `；證明包宣稱高度 ${input.claimed_block_height} 與實際 ${best.height} 不同（不採信宣稱值）` : '';
      return {
        status: 'pass',
        reason: `${demo}.ots 對區塊 #${best.height}（${best.blockHash}）之 merkle root 成立；該區塊時間 ${best.blockTime}，第 ${minConf} 確認區塊時間 ${best.finalityTime}（以此為「不晚於」）${claimed}`,
        bitcoin_block_height: best.height,
        block_time: best.finalityTime,
        confirmations_assumed: best.confirmationsProven,
      };
    }
    if (v.status === 'pending') {
      return { status: 'unverified', reason: `${demo}.ots 尚僅有日曆伺服器之待確認證明（${v.attestations.map((a) => a.uri).join('、')}），尚未寫入比特幣區塊；須升級後再驗` };
    }
    if (verified.length) {
      return {
        status: 'unverified',
        reason: `${demo}.ots 對區塊 #${verified[0]!.height} 成立，但所附區塊頭不足以證明 ${minConf} 個確認（請附高度 ${verified[0]!.height}～${verified[0]!.height! + minConf - 1} 之區塊頭）`,
        bitcoin_block_height: verified[0]!.height,
      };
    }
    const heights = v.attestations.filter((a) => a.result === 'no_header').map((a) => a.height);
    return {
      status: 'unverified',
      reason: `${demo}需比特幣區塊頭才能驗證（高度 ${heights.join('、') || '?'}；來源：自有 bitcoind 或 Blockstream 等公開 API，建議兩來源交叉比對）`,
    };
  }
}

/** Fingerprint helper for reports: SHA-256 of a DER certificate. */
export function certFingerprint(der: Uint8Array): string {
  return toHex(sha256(der));
}
