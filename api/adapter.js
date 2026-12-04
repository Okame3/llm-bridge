// api/adapter.js — Anthropic API（従量・鍵）の接続先【LLMBridge 内部・2026-11-13】
//
// 接続先の名＝"anthropic-api"。agent-settings.json で provider に選んだ時だけ動く（今の codex／claude の呼び方は変えない）。
//   { "provider": "anthropic-api", "models": { "anthropic-api": "claude-haiku-5-5" },
//     "effort": { "anthropic-api": { "default": "low" } }, "api": { "maxOutputTokens": 1024 } }
//
// 鍵：環境変数 LLMBRIDGE_ANTHROPIC_API_KEY を、この adapter の中で、呼ぶその時にだけ読む。
//   **鍵の値は、画面・ログ・使用量ログ・ファイル・エラー文・返り値のどこにも出さない。** 外に出すのは「有る／無い」だけ。
//   ANTHROPIC_API_KEY・ANTHROPIC_AUTH_TOKEN・ANTHROPIC_BASE_URL・ログインの profile は使わない（別の課金先・別の宛先に行かないように、
//   apiKey・authToken・baseURL を明示する）。SDK のログは切る。
// SDK：公式の @anthropic-ai/sdk。アプリのルート（または createLLM の sdkRoot）の node_modules から探す（claude/adapter.js と同じ規則）。
// 再試行：SDK の自動の再試行は 0 回（一 run＝一回の頼み。勝手に二度払わない）。
// 費用：usage ×料金表（api/prices.js）でこの入口が計算した値＝「ローカルの計算」。**請求の確定値ではない**（costBasis で印を付ける）。
// 見積もり：estimate() は呼ぶ前の上限側。入力は count_tokens（無料）、取れなければ UTF-8 のバイト数（トークン数の上限）で数える。
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { imageBytes } from "../images.js";
import { PRICE_TABLE, PRICES_SOURCE, PRICES_CHECKED_AT, priceFor, costFromUsage, maxCostFor, picoToUsd } from "./prices.js";
import { getDefaultClaudeModel } from "../claude/models.js";

export const API_PROVIDER_ID = "anthropic-api";
export const KEY_ENV = "LLMBRIDGE_ANTHROPIC_API_KEY";
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const API_BASE = "https://api.anthropic.com";
const COST_BASIS = "local-calc";   // usage ×料金表。請求の確定値ではない
const ESTIMATE_BASIS = "estimate-upper"; // 呼ぶ前の上限側の見積もり

const _sdkCache = new Map();
async function loadSdk(fromDir) {
  const key = fromDir || "";
  if (_sdkCache.has(key)) return _sdkCache.get(key);
  if (fromDir) {
    try {
      const req = createRequire(path.join(path.resolve(fromDir), "package.json"));
      const m = await import(pathToFileURL(req.resolve("@anthropic-ai/sdk")).href);
      _sdkCache.set(key, m.default || m.Anthropic); return m.default || m.Anthropic;
    } catch { /* 次へ */ }
  }
  try {
    const m = await import("@anthropic-ai/sdk");
    _sdkCache.set(key, m.default || m.Anthropic); return m.default || m.Anthropic;
  } catch { /* 下で断る */ }
  throw new Error("anthropic-api で動かすには @anthropic-ai/sdk が必要です（アプリのフォルダで npm i、または createLLM の sdkRoot）。");
}

// 鍵が有るか（値は返さない）
export function keyPresent(env = process.env) { return typeof env[KEY_ENV] === "string" && env[KEY_ENV].trim().length > 0; }

// エラー文から鍵らしい物を消す（念のため。SDK・API のエラー文に鍵は入らない見込みだが、出口を一か所で塞ぐ）
export function scrub(text, env = process.env) {
  let t = String(text ?? "");
  const k = env[KEY_ENV];
  if (typeof k === "string" && k.length >= 8) t = t.split(k).join("[鍵]");
  return t.replace(/sk-ant-[A-Za-z0-9_\-]{4,}/g, "[鍵]");
}

function userContent(prompt, images) {
  if (!images || !images.length) return String(prompt ?? "");
  const content = images.map(img => ({ type: "image", source: { type: "base64", media_type: img.mediaType, data: imageBytes(img).toString("base64") } }));
  if (prompt != null && String(prompt) !== "") content.push({ type: "text", text: String(prompt) });
  return content;
}

// 絵を除いたプロンプトの UTF-8 のバイト数＋枠の分＝入力トークンの上限（一トークンは一バイト以上）。絵は一枚 5,000 トークンで数える
const IMAGE_TOKENS_UPPER = 5000, FRAME_TOKENS = 64;
export function byteUpperBound({ prompt, system, images }) {
  const b = Buffer.byteLength(String(prompt ?? ""), "utf8") + Buffer.byteLength(String(system ?? ""), "utf8");
  return b + FRAME_TOKENS + (images ? images.length : 0) * IMAGE_TOKENS_UPPER;
}

// API が断った時の「誤りの種類」を、決まった短い名にする（2026-11-15）。API の文そのものは返さない（名だけ）。
//   usage_limit＝コンソールで決めた API の使用の上限に届いた（"You have reached your specified API usage limits"・HTTP 400。
//     2026-11-15 に作者のアプリで実際に出た）／credit_low＝クレジットの残高が足りない／auth＝鍵が通らない／permission／not_found／
//     rate_limit／overloaded／server。どれでもなければ null（errorType＝API の type だけが残る）
export function apiErrorKind(status, type, message) {
  const m = String(message ?? "");
  if (/usage limit/i.test(m)) return "usage_limit";
  if (/credit balance/i.test(m)) return "credit_low";
  if (status === 401 || type === "authentication_error") return "auth";
  if (status === 403 || type === "permission_error") return "permission";
  if (status === 404 || type === "not_found_error") return "not_found";
  if (status === 429 || type === "rate_limit_error") return "rate_limit";
  if (status === 529 || type === "overloaded_error") return "overloaded";
  if (typeof status === "number" && status >= 500) return "server";
  return null;
}
// SDK のエラーから、外に出してよい三つだけ（HTTP の番号・API の type・上の種類の名）。鍵も API の文も入らない
export function apiErrorFacts(e) {
  const status = e && typeof e.status === "number" ? e.status : null;
  if (status == null) return null;
  const type = String(e?.error?.error?.type || e?.type || "") || null;
  return { httpStatus: status, errorType: type, errorKind: apiErrorKind(status, type, e?.error?.error?.message ?? e?.message) };
}

// SDK のエラー → 分類（中身の文は鍵を消して短く）。billing：none＝API が断った（推論前・請求なしの見込み）／unknown＝届いたか分からない
// API が断った時は httpStatus・errorType・errorKind も返す（2026-11-15。使用量ログに番号を残すため。index.js が run の返り値に通す）
function classify(e, Anthropic) {
  const status = e && typeof e.status === "number" ? e.status : null;
  const isTimeout = Anthropic?.APIConnectionTimeoutError && e instanceof Anthropic.APIConnectionTimeoutError;
  const isAbort = (Anthropic?.APIUserAbortError && e instanceof Anthropic.APIUserAbortError) || e?.name === "AbortError";
  if (isAbort) return { cancelled: true, billing: "unknown", error: "中断しました" };
  if (isTimeout) return { timedOut: "overall", billing: "unknown", error: "全体の上限に達したため打ち切りました（timeout）" };
  if (status != null) {
    const facts = apiErrorFacts(e);
    const type = facts.errorType || "";
    const why = status === 401 ? "401 unauthorized（鍵が通らない）" : status === 429 ? "429 rate limited" : `${status} ${type}`.trim();
    return { billing: "none", status, ...facts, error: scrub(`API が断りました：${why}`) };
  }
  return { billing: "unknown", error: scrub(`API に届いたか分かりません：${e?.name || "error"}`) };
}

export function apiBridge(opts = {}) {
  const appRoot = opts.appRoot || opts.cwd || process.cwd();
  const sdkRoot = opts.sdkRoot || appRoot;
  const env = opts.env || process.env;
  const getSdk = () => (opts.sdkFactory ? Promise.resolve(opts.sdkFactory) : loadSdk(sdkRoot));

  async function client() {
    const Anthropic = await getSdk();
    if (!keyPresent(env)) { const e = new Error(`${KEY_ENV} がありません（鍵の環境変数が無い）`); e.noKey = true; throw e; }
    // 鍵はここでだけ読む。baseURL・authToken を明示して、環境の別の宛先・別の鍵に流れないようにする
    return { Anthropic, c: new Anthropic({ apiKey: env[KEY_ENV], authToken: null, baseURL: API_BASE, maxRetries: 0, logLevel: "off" }) };
  }

  function pickModel(model) {
    const m = model || getDefaultClaudeModel()?.id || null;
    return m;
  }

  function priceInfo() { return { source: PRICES_SOURCE, checkedAt: PRICES_CHECKED_AT }; }

  return {
    id: API_PROVIDER_ID,
    displayName: "Anthropic API（従量・鍵）",
    acceptsImages: true,
    metered: true,
    async cliPresent() { try { await getSdk(); return true; } catch { return false; } },
    async signedIn() { return keyPresent(env); },   // 有る無しだけ。本当に通るかは最初の run で分かる
    async modelsAvailable() { return true; },
    async listModels() { return PRICE_TABLE.map(r => ({ id: r.id, displayName: r.displayName, isDefault: r.id === getDefaultClaudeModel()?.id })); },
    prices: () => ({ ...priceInfo(), models: PRICE_TABLE.map(r => ({ id: r.id, displayName: r.displayName })) }),

    // 呼ぶ前の見積もり（上限側）。費用は使わない（count_tokens は無料）。
    async estimate({ prompt, system, images, model, maxOutputTokens } = {}) {
      const m = pickModel(model);
      const maxOut = Number.isInteger(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : DEFAULT_MAX_OUTPUT_TOKENS;
      if (!priceFor(m)) return { ok: false, reason: "price_unknown", message: "料金表に無いモデルです（見積もれないので呼ばない）", model: m };
      let inputTokens = null, inputMethod = null, countNote = null, countError = null;
      try {
        const { c } = await client();
        const r = await c.messages.countTokens({ model: m, ...(system ? { system: String(system) } : {}), messages: [{ role: "user", content: userContent(prompt, images) }] });
        if (Number.isFinite(r?.input_tokens)) {
          // count_tokens は目安（公式も estimate と書く）。5% と 32 トークンを上乗せして上限側に寄せる
          inputTokens = Math.ceil(r.input_tokens * 1.05) + 32; inputMethod = "count_tokens+5%";
        }
      } catch (e) {
        countNote = e?.noKey ? "鍵が無いので count_tokens を使わなかった" : "count_tokens が使えなかった";
        countError = apiErrorFacts(e);   // API が count_tokens を断った時だけ（番号・type・種類の名。無料の呼び出しなので、呼ぶ側が「まだ断られているか」を見る口になる）
      }
      if (inputTokens == null) { inputTokens = byteUpperBound({ prompt, system, images }); inputMethod = "utf8-bytes-upper-bound"; }
      const c = maxCostFor(m, inputTokens, maxOut);
      if (!c.ok) return { ok: false, reason: "price_unknown", message: c.note, model: m };
      return { ok: true, provider: API_PROVIDER_ID, model: m, inputTokens, inputMethod, maxOutputTokens: maxOut,
               maxUsd: c.usd, maxCost: Number(c.usd), tier: c.tier, basis: ESTIMATE_BASIS, note: countNote,
               ...(countError ? { countError } : {}),
               prices: priceInfo() };
    },

    async runOnce({ prompt, system, model, effort, images, overallTimeoutMs, idleTimeoutMs, signal, maxOutputTokens } = {}) {
      const m = pickModel(model);
      const maxOut = Number.isInteger(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : DEFAULT_MAX_OUTPUT_TOKENS;
      if (!priceFor(m)) return { ok: false, text: "", model: m, error: "料金表に無いモデルです（費用を数えられないので呼ばない）", reason: "price_unknown", billing: "none" };
      let Anthropic = null, c;
      try { ({ Anthropic, c } = await client()); }
      catch (e) { return { ok: false, text: "", model: m, error: e.noKey ? `鍵が無いのでサインインできません（${KEY_ENV} が無い）` : scrub(e.message), reason: e.noKey ? "auth" : "error", billing: "none" }; }
      const timeout = overallTimeoutMs || idleTimeoutMs || 180000;
      const body = {
        model: m, max_tokens: maxOut,
        ...(system ? { system: String(system) } : {}),
        messages: [{ role: "user", content: userContent(prompt, images) }],
        ...(effort ? { output_config: { effort } } : {}),
      };
      let res;
      try { res = await c.messages.create(body, { timeout, ...(signal ? { signal } : {}) }); }
      catch (e) {
        const f = classify(e, Anthropic);
        return { ok: false, text: "", model: m, usage: null, cost: null, costUsd: null, costBasis: null, threadId: null, ...f };
      }
      const usage = res?.usage || null;
      const cc = costFromUsage(res?.model || m, usage);
      const text = (res?.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
      const common = {
        model: res?.model || m, usage, threadId: null, requestId: res?._request_id || res?.id || null,
        cost: cc.ok ? Number(cc.usd) : null, costUsd: cc.ok ? cc.usd : null, costBasis: cc.ok ? COST_BASIS : null,
        costDetail: cc.ok ? { lines: cc.lines, tier: cc.tier, geo: cc.geo, prices: priceInfo() } : { note: cc.note, prices: priceInfo() },
        billing: "usage", stopReason: res?.stop_reason || null,
      };
      if (res?.stop_reason === "refusal") return { ok: false, text, error: "モデルが断りました（refusal）", ...common };
      return { ok: true, text, finalText: text, ...common };
    },
  };
}

export { picoToUsd };
