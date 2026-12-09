export * from '../src/index.js';
export function randomFlip(b64: string): string {
  const c = b64[10] === 'A' ? 'B' : 'A';
  return b64.slice(0, 10) + c + b64.slice(11);
}
