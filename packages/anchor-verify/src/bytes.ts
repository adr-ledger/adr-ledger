export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex: string): Uint8Array {
  const h = hex.trim().toLowerCase();
  if (h.length % 2 !== 0 || !/^[0-9a-f]*$/.test(h)) throw new Error('invalid hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Decodes base64 or base64url, padded or not. */
export function fromBase64(s: string): Uint8Array {
  const clean = s.replace(/\s+/g, '').replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*$/.test(clean) || clean.length % 4 === 1) throw new Error('invalid base64');
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const c of clean) {
    const v = c === '+' ? 62 : c === '/' ? 63 : B64.indexOf(c);
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** Unpadded base64url (spec v0.1 encoding). */
export function toBase64url(bytes: Uint8Array): string {
  const T = B64 + '-_';
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += T[(n >> 18) & 63]! + T[(n >> 12) & 63]! + T[(n >> 6) & 63]! + T[n & 63]!;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += T[(n >> 18) & 63]! + T[(n >> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += T[(n >> 18) & 63]! + T[(n >> 12) & 63]! + T[(n >> 6) & 63]!;
  }
  return out;
}

/** PEM (one or more blocks) or raw DER -> list of DER blobs. */
export function pemToDerList(pemOrDer: string | Uint8Array): Uint8Array[] {
  if (pemOrDer instanceof Uint8Array) {
    const text = pemOrDer[0] === 0x2d ? new TextDecoder().decode(pemOrDer) : null; // '-'
    if (text === null) return [pemOrDer];
    pemOrDer = text;
  }
  const out: Uint8Array[] = [];
  const re = /-----BEGIN [A-Z0-9 ]+-----([\s\S]*?)-----END [A-Z0-9 ]+-----/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(pemOrDer))) out.push(fromBase64(m[1]!));
  return out;
}
