// JSON 解析前檢查重複鍵（spec 01 §3 增補）。JSON.parse 遇重複鍵靜默取最後一個值，
// 而其他解析器可能取第一個：同一份原文在不同工具中會被讀成不同內容。任何層級出現重複鍵，該檔即視為格式錯誤。
// 純函式，CLI 與網頁共用。

export interface StrictJson {
  json: unknown;
  /** 重複鍵之路徑（例 `record.amount`、`anchors[0].ots`）；空陣列＝無重複 */
  duplicateKeys: string[];
}

export class JsonSyntaxError extends Error {}

/** 解析 JSON 並列出任何層級之重複鍵。語法錯誤拋 JsonSyntaxError（訊息同 JSON.parse）。 */
export function parseJsonStrict(text: string): StrictJson {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new JsonSyntaxError((e as Error).message);
  }
  return { json, duplicateKeys: findDuplicateKeys(text) };
}

/** 掃描（已知語法正確之）JSON 文字，回傳重複鍵路徑。鍵以 JSON 字串解碼後比較（"a" 與 "a" 視為相同）。 */
export function findDuplicateKeys(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  const ws = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };
  const str = (): string => {
    const start = i;
    i++; // opening quote
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++; // closing quote
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (path: string): void => {
    ws();
    const ch = text[i];
    if (ch === '{') {
      i++;
      const seen = new Set<string>();
      ws();
      if (text[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        ws();
        const k = str();
        const p = path ? `${path}.${k}` : k;
        if (seen.has(k)) out.push(p);
        seen.add(k);
        ws();
        i++; // ':'
        value(p);
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        i++; // '}'
        return;
      }
    }
    if (ch === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (let n = 0; ; n++) {
        value(`${path}[${n}]`);
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        i++; // ']'
        return;
      }
    }
    if (ch === '"') {
      str();
      return;
    }
    // number, true, false, null
    while (i < text.length && !',]} \t\n\r'.includes(text[i]!)) i++;
  };
  value('');
  return out;
}

export const DUPLICATE_KEY_PROBLEM = (keys: string[]) =>
  `JSON 含重複鍵：${keys.join('、')}（解析前檢查；同一鍵出現兩次時，不同工具可能讀到不同的值，不得作為證據輸入）`;
