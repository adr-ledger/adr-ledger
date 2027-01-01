// 字標 data URI：建置時由 scripts/build.ts 以 esbuild define 注入 brand/svg/adr-ledger-lockup.svg 原檔（不重繪）；
// 未經建置直接執行（tsx、測試）時為 undefined，歸因報告 HTML 改以文字抬頭。
declare const __ADRL_LOCKUP_URI__: string | undefined;
export const LOCKUP_URI: string | undefined = typeof __ADRL_LOCKUP_URI__ === 'string' ? __ADRL_LOCKUP_URI__ : undefined;
