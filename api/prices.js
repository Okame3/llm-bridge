// api/prices.js — Anthropic API（従量）の料金表【LLMBridge 内部・正本は一か所＝ここだけ・2026-11-13】
//
// 写した所：https://platform.claude.com/docs/en/about-claude/pricing （2026-11-13 に読んで写した）
// アプリの側に複製しない。アプリは料金を知らない（run／estimate の返り値の costUsd・maxUsd だけを使う）。
// 値は「USD / 百万トークン（MTok）」の十進数の文字列。計算はピコドル（1e-12 USD）の整数（BigInt）で行う＝誤差なし。
//
// 写した時の注（同じ頁から）：
//   - キャッシュの読み（hits and refreshes）：Fable 5.2／Mythos 5.2／Fable 5.1／Mythos 5.1 は基本入力の 0.025 倍、
//     Opus 5.5／Sonnet 5.5 は 0.05 倍、ほかは 0.1 倍（表の値に入っている）。
//   - Haiku 5.5 は、頼み（入力の全部＝キャッシュの読み書きも含む）が 100,000 トークンを越える一回は高い方の表（long）。
//   - inference_geo: "us" は 4.6 以降のモデルで全部の区分に 1.1 倍（geo:true の行）。この入口は inference_geo を送らない。
//   - 速いモード（speed: "fast"）とバッチは、この入口では使わない（使った印が usage に来たら費用を出さずに知らせる）。
//   - ウェブ検索は 1,000 回で 10 USD（この入口は道具を送らないので、普通は 0 回）。
//   - トークン数え（count_tokens）は無料（頁の料金表に項目が無い。速さの制限はある）。
// 料金は変わる。直す時はこの表と PRICES_CHECKED_AT だけを直す。

export const PRICES_SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";
export const PRICES_CHECKED_AT = "2026-11-13";

// in＝基本入力・w5m＝5 分キャッシュの書き込み・w1h＝1 時間キャッシュの書き込み・read＝キャッシュの読み・out＝出力
const ROWS = [
  ["claude-fable-5-2",  "Claude Fable 5.2",  { in: "8",    w5m: "10",    w1h: "16",  read: "0.20", out: "40" }, true],
  ["claude-mythos-5-2", "Claude Mythos 5.2", { in: "8",    w5m: "10",    w1h: "16",  read: "0.20", out: "40" }, true],
  ["claude-fable-5-1",  "Claude Fable 5.1",  { in: "10",   w5m: "12.50", w1h: "20",  read: "0.25", out: "50" }, true],
  ["claude-mythos-5-1", "Claude Mythos 5.1", { in: "10",   w5m: "12.50", w1h: "20",  read: "0.25", out: "50" }, true],
  ["claude-fable-5",    "Claude Fable 5",    { in: "10",   w5m: "12.50", w1h: "20",  read: "1",    out: "50" }, true],
  ["claude-mythos-5",   "Claude Mythos 5",   { in: "10",   w5m: "12.50", w1h: "20",  read: "1",    out: "50" }, true],
  ["claude-opus-5-5",   "Claude Opus 5.5",   { in: "4",    w5m: "5",     w1h: "8",   read: "0.20", out: "20" }, true],
  ["claude-opus-5",     "Claude Opus 5",     { in: "5",    w5m: "6.25",  w1h: "10",  read: "0.50", out: "25" }, true],
  ["claude-opus-4-8",   "Claude Opus 4.8",   { in: "5",    w5m: "6.25",  w1h: "10",  read: "0.50", out: "25" }, true],
  ["claude-opus-4-7",   "Claude Opus 4.7",   { in: "5",    w5m: "6.25",  w1h: "10",  read: "0.50", out: "25" }, true],
  ["claude-opus-4-6",   "Claude Opus 4.6",   { in: "5",    w5m: "6.25",  w1h: "10",  read: "0.50", out: "25" }, true],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", { in: "2",    w5m: "2.50",  w1h: "4",   read: "0.10", out: "10" }, true],
  ["claude-sonnet-5",   "Claude Sonnet 5",   { in: "2",    w5m: "2.50",  w1h: "4",   read: "0.20", out: "10" }, true],
  ["claude-sonnet-4-6", "Claude Sonnet 4.6", { in: "3",    w5m: "3.75",  w1h: "6",   read: "0.30", out: "15" }, true],
  ["claude-haiku-5-5",  "Claude Haiku 5.5",  { in: "0.10", w5m: "0.125", w1h: "0.20", read: "0.01", out: "0.50",
                                               long: { over: 100000, in: "0.50", w5m: "0.625", w1h: "1", read: "0.05", out: "2.50" } }, true],
  ["claude-haiku-4-5",  "Claude Haiku 4.5",  { in: "1",    w5m: "1.25",  w1h: "2",   read: "0.10", out: "5" }, false],
];
export const WEB_SEARCH_USD_PER_1000 = "10";

export const PRICE_TABLE = ROWS.map(([id, displayName, p, geo]) => ({ id, displayName, prices: p, geo }));
export function priceFor(model) { return PRICE_TABLE.find(r => r.id === model) || null; }

// ---- 十進数（ピコドル＝1e-12 USD の BigInt）
const PICO = 12;
export function usdToPico(s) {
  const t = String(s ?? "").trim();
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(t);
  if (!m) throw new Error("十進数の金額ではありません");
  const frac = (m[3] || "").padEnd(PICO, "0");
  if (frac.length > PICO && /[1-9]/.test(frac.slice(PICO))) throw new Error("小数が細かすぎます（1e-12 USD まで）");
  const v = BigInt(m[2]) * 10n ** BigInt(PICO) + BigInt(frac.slice(0, PICO) || "0");
  return m[1] ? -v : v;
}
export function picoToUsd(v) {
  const neg = v < 0n; let a = neg ? -v : v;
  const whole = a / 10n ** BigInt(PICO);
  let frac = (a % 10n ** BigInt(PICO)).toString().padStart(PICO, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}
// $/MTok の文字列 → 一トークンあたりのピコドル（$1/MTok = 1e-6 USD/token = 1e6 pico/token）
function perToken(perMTok) { return usdToPico(perMTok) / 1_000_000n; }

const n = (x) => (Number.isFinite(Number(x)) && Number(x) > 0 ? BigInt(Math.floor(Number(x))) : 0n);

// usage（Messages API の usage）→ 費用。返り値 { ok, usd, pico, lines, note }。値段が決められない時は ok:false（費用を作らない）。
export function costFromUsage(model, usage) {
  const row = priceFor(model);
  if (!row) return { ok: false, note: "料金表に無いモデル", usd: null, pico: null };
  if (!usage || typeof usage !== "object") return { ok: false, note: "usage が無い", usd: null, pico: null };
  if (usage.speed && usage.speed !== "standard") return { ok: false, note: `速いモード（${usage.speed}）の料金はこの表で計算しない`, usd: null, pico: null };
  const input = n(usage.input_tokens), out = n(usage.output_tokens);
  const cRead = n(usage.cache_read_input_tokens), cWrite = n(usage.cache_creation_input_tokens);
  let w5m = cWrite, w1h = 0n;
  if (usage.cache_creation && typeof usage.cache_creation === "object") {
    w5m = n(usage.cache_creation.ephemeral_5m_input_tokens); w1h = n(usage.cache_creation.ephemeral_1h_input_tokens);
    if (w5m + w1h !== cWrite) w5m = cWrite - w1h > 0n ? cWrite - w1h : 0n;  // 内訳が合わなければ足りない分は 5 分の値で数える
  }
  let p = row.prices, tier = "standard";
  if (p.long && input + cRead + cWrite > BigInt(p.long.over)) { p = p.long; tier = "long"; }
  const lines = {
    input: input * perToken(p.in), cache_write_5m: w5m * perToken(p.w5m), cache_write_1h: w1h * perToken(p.w1h),
    cache_read: cRead * perToken(p.read), output: out * perToken(p.out),
  };
  const searches = n(usage.server_tool_use?.web_search_requests);
  if (searches) lines.web_search = searches * usdToPico(WEB_SEARCH_USD_PER_1000) / 1000n;
  let pico = Object.values(lines).reduce((a, b) => a + b, 0n);
  let geo = "global";
  if (usage.inference_geo && usage.inference_geo !== "global" && usage.inference_geo !== "not_available") {
    geo = usage.inference_geo;
    if (row.geo && usage.inference_geo === "us") pico = pico * 11n / 10n;
  }
  const outLines = Object.fromEntries(Object.entries(lines).map(([k, v]) => [k, picoToUsd(v)]));
  return { ok: true, usd: picoToUsd(pico), pico, lines: outLines, tier, geo, note: null };
}

// 呼ぶ前の上限側の見積もり：入力 inputTokens（キャッシュなし＝基本入力）＋出力 maxOutputTokens 全部
export function maxCostFor(model, inputTokens, maxOutputTokens) {
  const row = priceFor(model);
  if (!row) return { ok: false, note: "料金表に無いモデル", usd: null, pico: null };
  let p = row.prices, tier = "standard";
  if (p.long && inputTokens > p.long.over) { p = p.long; tier = "long"; }
  const pico = n(inputTokens) * perToken(p.in) + n(maxOutputTokens) * perToken(p.out);
  return { ok: true, usd: picoToUsd(pico), pico, tier, note: null };
}
