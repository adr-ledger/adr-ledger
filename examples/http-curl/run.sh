#!/usr/bin/env bash
# 純 HTTP 範例：用 curl 打 ADR Ledger REST API 送三筆（設定 → 動作前 intent → 動作後 result），取回證明，交驗證器。
# 本地的組紀錄／加鹽雜湊／簽章由 adrl-http.ts 處理（沒有 SDK 的語言照它實作即可）。
#   用法（repo 根目錄）：bash examples/http-curl/run.sh examples/adrl-dev.json [輸出資料夾]
# 需要：先在另一個終端機跑 npm run dev-ledger --prefix examples；curl、node。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CFG="${1:?用法：run.sh <adrl-dev.json> [輸出資料夾]}"
OUT="${2:-$(dirname "$CFG")/adrl-http-curl-out}"
H=(node --import tsx "$ROOT/examples/http-curl/adrl-http.ts")
field() { (cd "$ROOT" && "${H[@]}" field "$CFG" "$1"); }
mkdir -p "$OUT" && chmod 700 "$OUT"
CFG="$(cd "$(dirname "$CFG")" && pwd)/$(basename "$CFG")"
OUT="$(cd "$OUT" && pwd)"
cd "$ROOT"

BASE="$(field baseUrl)"; LOG="$(field logId)"; FP="$(field ledgerKeyFingerprint)"
AUTH="authorization: Bearer $(field apiToken)"

seq_of() { # 回應本文 {"receipt": {"payload": {"seq": …}, "signature": …}}
  node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1])).receipt.payload.seq))' "$1"
}

post() { # $1 = 名稱（如 1-config）：POST /v1/records，201 新收據／200 重送取回原收據
  local code
  code=$(curl -sS -o "$OUT/$1.receipt.json" -w '%{http_code}' -X POST "$BASE/v1/records" \
    -H "$AUTH" -H 'content-type: application/json' --data-binary "@$OUT/$1.envelope.json")
  if [[ "$code" != 201 && "$code" != 200 ]]; then echo "POST $1 → HTTP $code：$(cat "$OUT/$1.receipt.json")" >&2; exit 1; fi
  echo "POST /v1/records  $1 → HTTP $code  seq=$(seq_of "$OUT/$1.receipt.json")"
}

names=()
for phase in config intent result; do
  n=$("${H[@]}" sign "$CFG" "$OUT" "$phase")
  post "$n"
  names+=("$n")
done

# 取證明：日誌每 500 ms 簽一次樹根（STH），等它涵蓋最後一筆
last_seq=$(seq_of "$OUT/${names[2]}.receipt.json")
for i in $(seq 1 50); do
  size=$(curl -sS -H "$AUTH" "$BASE/v1/logs/$LOG/sth" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).sth.payload.tree_size))}catch{process.stdout.write("0")}})')
  (( size > last_seq )) && break
  sleep 0.1
done
curl -sS -o "$OUT/keys.json" "$BASE/v1/keys"   # ADR Ledger 日誌公鑰（快照；是否屬於 ADR Ledger 以指紋比對為準）
for n in "${names[@]}"; do
  seq=$(seq_of "$OUT/$n.receipt.json")
  curl -sS -f -o "$OUT/$n.entry.json" -H "$AUTH" "$BASE/v1/logs/$LOG/entries/$seq"
  curl -sS -f -o "$OUT/$n.proof.json" -H "$AUTH" "$BASE/v1/logs/$LOG/proof/inclusion?seq=$seq"
  echo "GET entries/$seq、proof/inclusion?seq=$seq → $("${H[@]}" bundle "$CFG" "$OUT" "$n")"
done

echo
echo "驗證（離線；dev ledger 用 demo 金鑰）："
echo "  node tools/verifier/dist/adr-verify.mjs $OUT/*.original.json $OUT/*.bundle.json --trust-key $FP"
set +e
node tools/verifier/dist/adr-verify.mjs "$OUT"/*.original.json "$OUT"/*.bundle.json --trust-key "$FP" | grep '^結論'
exit "${PIPESTATUS[0]}"
