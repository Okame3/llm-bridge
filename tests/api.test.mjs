// api.test.mjs — Anthropic API（従量・鍵）の道の試験（2026-11-13 午後）
//
//   node --test tests\api.test.mjs          （LLMBridge のフォルダで。PowerShell から）
//
// 本物の API は呼ばない。SDK は作り物（sdkFactory）、鍵は作り物の環境（env）に入れたダミーの文字列。
// 置き場は %TEMP% の作り物のアプリ（package.json の名は dummy-*）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLLM } from "../index.js";
import { apiBridge, byteUpperBound, scrub } from "../api/adapter.js";
import { costFromUsage, maxCostFor, usdToPico, picoToUsd, PRICES_SOURCE, PRICES_CHECKED_AT } from "../api/prices.js";
import { loadSettings, saveSettings } from "../settings-store.js";

const DUMMY_KEY = "sk-ant-dummy-NOT-A-REAL-KEY-0000000000";
const SECRET_PROMPT = "dummy-prompt-ぴよぴよ-秘密のプロンプト";
const SECRET_REPLY = "dummy-reply-ほげほげ-秘密の返事";

function dummyApp(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmbridge-dummy-api-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dummy-api-app", private: true }));
  if (settings) fs.writeFileSync(path.join(dir, "agent-settings.json"), JSON.stringify(settings));
  return dir;
}
const API_SETTINGS = { provider: "anthropic-api", models: { "anthropic-api": "claude-haiku-5-5" },
                       effort: { "anthropic-api": { default: "low" } }, api: { maxOutputTokens: 300 } };

// 作り物の SDK。plan＝{ create: [返す物 or Error…], count: 数 or Error }
function fakeSdk(plan = {}) {
  const log = { ctor: [], create: [], count: [] };
  class APIError extends Error {}
  class APIConnectionTimeoutError extends Error {}
  class APIUserAbortError extends Error {}
  class Fake {
    constructor(opts) {
      log.ctor.push({ ...opts, apiKey: opts.apiKey === DUMMY_KEY ? "<ダミーの鍵>" : opts.apiKey === undefined ? undefined : "<別の物>" });
      const self = this;
      this.messages = {
        async create(body, reqOpts) {
          log.create.push({ body, reqOpts });
          const list = plan.create || [];
          const r = list[Math.min(log.create.length - 1, list.length - 1)];
          if (r instanceof Error) throw r;
          return r;
        },
        async countTokens(body) {
          log.count.push(body);
          if (plan.count instanceof Error) throw plan.count;
          return { input_tokens: plan.count ?? 10 };
        },
      };
    }
  }
  Fake.APIError = APIError; Fake.APIConnectionTimeoutError = APIConnectionTimeoutError; Fake.APIUserAbortError = APIUserAbortError;
  return { Sdk: Fake, log };
}
const withFake = (plan, env = { LLMBRIDGE_ANTHROPIC_API_KEY: DUMMY_KEY }) => {
  const f = fakeSdk(plan);
  return { ...f, factories: { "anthropic-api": (o) => apiBridge({ ...o, sdkFactory: f.Sdk, env }) } };
};
const reply = (usage, extra = {}) => ({ id: "msg_dummy", _request_id: "req_dummy_1", model: "claude-haiku-5-5", stop_reason: "end_turn",
  content: [{ type: "thinking", thinking: "" }, { type: "text", text: SECRET_REPLY }], usage, ...extra });
const quiet = () => { const e = console.error, w = console.warn; console.error = () => {}; console.warn = () => {}; return () => { console.error = e; console.warn = w; }; };
const readRows = (p) => fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));

// ---------------------------------------------------------------- 料金表と十進数
test("料金表：出所と写した日が一か所にある・十進数はピコドルの整数で誤差なし", () => {
  assert.equal(PRICES_SOURCE, "https://platform.claude.com/docs/en/about-claude/pricing");
  assert.equal(PRICES_CHECKED_AT, "2026-11-13");
  assert.equal(picoToUsd(usdToPico("0.1") + usdToPico("0.2")), "0.3");
  assert.equal(picoToUsd(usdToPico("100") - usdToPico("0.000000000001")), "99.999999999999");
  assert.equal(picoToUsd(usdToPico("-1.5")), "-1.5");
  assert.throws(() => usdToPico("1e-3"));
  assert.throws(() => usdToPico("0.0000000000001"));
});

test("費用：usage ×料金表（Haiku 5.5 の普通の段・キャッシュの読み書き・長い頼みの段・us の 1.1 倍・表に無いモデル）", () => {
  // 1000×0.10 + 500×0.50 + 2000×0.01 + 100×0.125（$/MTok）= 0.0001+0.00025+0.00002+0.0000125
  const a = costFromUsage("claude-haiku-5-5", { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100 });
  assert.equal(a.usd, "0.0003825"); assert.equal(a.tier, "standard");
  // 1h の内訳：100 のうち 40 が 1 時間＝60×0.125 + 40×0.20
  const b = costFromUsage("claude-haiku-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 } });
  assert.equal(b.usd, "0.0000155");
  // 頼みが 100,000 を越える＝高い段：150000×0.50 + 10×2.50
  const c = costFromUsage("claude-haiku-5-5", { input_tokens: 150000, output_tokens: 10 });
  assert.equal(c.usd, "0.075025"); assert.equal(c.tier, "long");
  // キャッシュの読みも数える：入力 1000＋読み 99,500 → 越える
  assert.equal(costFromUsage("claude-haiku-5-5", { input_tokens: 1000, cache_read_input_tokens: 99500, output_tokens: 0 }).tier, "long");
  // us は 1.1 倍（Opus 5.5 の入力 100 万＝4 USD → 4.4）
  assert.equal(costFromUsage("claude-opus-5-5", { input_tokens: 1000000, output_tokens: 0, inference_geo: "us" }).usd, "4.4");
  assert.equal(costFromUsage("claude-opus-5-5", { input_tokens: 1000000, output_tokens: 0, inference_geo: "global" }).usd, "4");
  // ウェブ検索は 1,000 回 10 USD
  assert.equal(costFromUsage("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }).usd, "0.03");
  // 値段が決められない時は費用を作らない
  assert.equal(costFromUsage("dummy-model-x", { input_tokens: 1 }).ok, false);
  assert.equal(costFromUsage("claude-opus-5-5", { input_tokens: 1, speed: "fast" }).ok, false);
  // 上限側の見積もり：入力 137×0.10 + 出力 1000×0.50
  assert.equal(maxCostFor("claude-haiku-5-5", 137, 1000).usd, "0.0005137");
});

// ---------------------------------------------------------------- 今の道は変わらない
test("今の道：codex／claude の設定ファイルのアプリでは estimate は無い・metered は false・PROVIDERS の画面の選択肢も同じ", async () => {
  const dir = dummyApp({ provider: "codex", models: { codex: null, claude: null } });
  const llm = createLLM({ from: dir });
  const e = await llm.estimate({ prompt: "dummy" });
  assert.equal(e.ok, false); assert.equal(e.reason, "estimate_unsupported");
  assert.equal(llm.metered(), false);
  assert.deepEqual(llm.settings.providers().map(p => p.id), ["codex", "claude"]);
  // codex だけの設定ファイルを保存し直しても anthropic-api の欄は増えない
  const s = loadSettings(path.join(dir, "agent-settings.json"));
  assert.equal("anthropic-api" in s.models, false); assert.equal("anthropic-api" in s.effort, false);
});

test("設定ファイル：anthropic-api の models／effort は読み直し・保存し直しで消えない", () => {
  const dir = dummyApp(API_SETTINGS);
  const p = path.join(dir, "agent-settings.json");
  const s = loadSettings(p);
  assert.equal(s.provider, "anthropic-api");
  assert.equal(s.models["anthropic-api"], "claude-haiku-5-5");
  assert.deepEqual(s.effort["anthropic-api"], { default: "low" });
  assert.deepEqual(s.api, { maxOutputTokens: 300 });
  saveSettings(p, s);
  const s2 = loadSettings(p);
  assert.equal(s2.models["anthropic-api"], "claude-haiku-5-5");
  assert.deepEqual(s2.effort["anthropic-api"], { default: "low" });
});

// ---------------------------------------------------------------- run
test("run：鍵は環境変数から明示で渡す・宛先と再試行 0 回を明示・費用は usage ×料金表・使用量ログに cost_usd・中身と鍵は出ない", async () => {
  const dir = dummyApp(API_SETTINGS);
  const ledgerPath = path.join(dir, "logs", "dummy-api.jsonl");
  const f = withFake({ create: [reply({ input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100 })] });
  const llm = createLLM({ from: dir, via: "dummy-news-role", ledger: ledgerPath, _bridgeFactories: f.factories });
  assert.equal(llm.metered(), true);
  const r = await llm.run({ prompt: SECRET_PROMPT, overallTimeoutMs: 12345 });
  assert.equal(r.ok, true);
  assert.equal(r.text, SECRET_REPLY);                         // thinking の塊は返事に入れない
  assert.equal(r.costUsd, "0.0003825"); assert.equal(r.cost, 0.0003825); assert.equal(r.costBasis, "local-calc");
  assert.equal(r.requestId, "req_dummy_1"); assert.equal(r.billing, "usage");
  assert.equal(r.costDetail.prices.checkedAt, "2026-11-13");
  // SDK に渡した物
  assert.equal(f.log.ctor.length, 1);
  assert.deepEqual(f.log.ctor[0], { apiKey: "<ダミーの鍵>", authToken: null, baseURL: "https://api.anthropic.com", maxRetries: 0, logLevel: "off" });
  const { body, reqOpts } = f.log.create[0];
  assert.equal(body.model, "claude-haiku-5-5"); assert.equal(body.max_tokens, 300);
  assert.deepEqual(body.output_config, { effort: "low" });
  assert.deepEqual(body.messages, [{ role: "user", content: SECRET_PROMPT }]);
  assert.equal(reqOpts.timeout, 12345);
  // 使用量ログ
  const rows = readRows(ledgerPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "anthropic-api"); assert.equal(rows[0].status, "ok");
  assert.equal(rows[0].cost_usd, "0.0003825"); assert.equal(rows[0].cost_basis, "local-calc");
  assert.equal(rows[0].request_id, "req_dummy_1"); assert.equal(rows[0].billing, "usage");
  const all = fs.readFileSync(ledgerPath, "utf8") + JSON.stringify(r);
  assert.equal(all.includes(SECRET_PROMPT), false);
  assert.equal(fs.readFileSync(ledgerPath, "utf8").includes(SECRET_REPLY), false);
  assert.equal(all.includes(DUMMY_KEY), false);
  // run の maxOutputTokens は設定ファイルより先
  await llm.run({ prompt: "dummy", maxOutputTokens: 77 });
  assert.equal(f.log.create[1].body.max_tokens, 77);
});

test("run：鍵が無い時は SDK を立てずに auth で断る（請求なし）・料金表に無いモデルも呼ばない", async () => {
  const dir = dummyApp(API_SETTINGS);
  const ledgerPath = path.join(dir, "usage.jsonl");
  const f = withFake({ create: [reply({ input_tokens: 1, output_tokens: 1 })] }, {});
  const restore = quiet();
  try {
    const llm = createLLM({ from: dir, ledger: ledgerPath, _bridgeFactories: f.factories });
    const r = await llm.run({ prompt: "dummy" });
    assert.equal(r.ok, false); assert.equal(r.reason, "auth"); assert.equal(r.billing, "none");
    assert.equal(f.log.ctor.length, 0);
    assert.equal((await llm.diagnose()).ready, false);
    const f2 = withFake({ create: [reply({ input_tokens: 1, output_tokens: 1 })] });
    const llm2 = createLLM({ from: dir, _bridgeFactories: f2.factories });
    const r2 = await llm2.run({ prompt: "dummy", model: "dummy-model-not-in-table" });
    assert.equal(r2.ok, false); assert.equal(r2.billing, "none");
    assert.equal(f2.log.create.length, 0);
    assert.equal((await llm2.diagnose()).ready, true);       // 鍵が有る（有る無しだけ）
  } finally { restore(); }
  assert.deepEqual(readRows(ledgerPath).map(x => [x.status, x.reason, x.billing]), [["failed", "auth", "none"]]);
});

test("run：API が断った（401）＝billing none・時間切れ＝timeout／billing unknown・中断＝cancelled・refusal は費用つきで ok:false・エラー文に鍵は出ない", async () => {
  const dir = dummyApp(API_SETTINGS);
  const ledgerPath = path.join(dir, "usage.jsonl");
  const f = fakeSdk();
  const e401 = new f.Sdk.APIError(`401 dummy ${DUMMY_KEY}`); e401.status = 401; e401.error = { error: { type: "authentication_error" } };
  const eTo = new f.Sdk.APIConnectionTimeoutError(`timed out ${DUMMY_KEY}`);
  const eAb = new f.Sdk.APIUserAbortError("aborted");
  const eNet = new Error(`socket hang up ${DUMMY_KEY}`);
  const plan = [e401, eTo, eAb, eNet, reply({ input_tokens: 10, output_tokens: 2 }, { stop_reason: "refusal", content: [] })];
  let i = 0;
  f.Sdk.prototype; // 作り物の create を順に返す
  const Sdk = class extends f.Sdk { constructor(o) { super(o); this.messages.create = async () => { const x = plan[i++]; if (x instanceof Error) throw x; return x; }; } };
  Object.assign(Sdk, { APIConnectionTimeoutError: f.Sdk.APIConnectionTimeoutError, APIUserAbortError: f.Sdk.APIUserAbortError });
  const restore = quiet();
  const results = [];
  try {
    const llm = createLLM({ from: dir, ledger: ledgerPath, _bridgeFactories: { "anthropic-api": (o) => apiBridge({ ...o, sdkFactory: Sdk, env: { LLMBRIDGE_ANTHROPIC_API_KEY: DUMMY_KEY } }) } });
    for (let k = 0; k < plan.length; k++) results.push(await llm.run({ prompt: "dummy" }));
  } finally { restore(); }
  assert.deepEqual(results.map(r => [r.ok, r.reason, r.billing]), [
    [false, "auth", "none"], [false, "timeout", "unknown"], [false, "cancelled", "unknown"], [false, "error", "unknown"], [false, "error", "usage"]]);
  assert.equal(results[4].costUsd, "0.000002");               // 10×0.10 + 2×0.50（$/MTok）
  assert.deepEqual(readRows(ledgerPath).map(x => [x.status, x.billing]), [
    ["failed", "none"], ["timeout", "unknown"], ["cancelled", "unknown"], ["failed", "unknown"], ["failed", "usage"]]);
  const all = JSON.stringify(results) + fs.readFileSync(ledgerPath, "utf8");
  assert.equal(all.includes(DUMMY_KEY), false);
  assert.equal(scrub(`x ${DUMMY_KEY} y`, { LLMBRIDGE_ANTHROPIC_API_KEY: DUMMY_KEY }), "x [鍵] y");
  assert.equal(scrub("x sk-ant-abcdEFGH_123 y", {}), "x [鍵] y");
});

test("API が断った時の番号と種類（2026-11-15）：run と使用量ログに httpStatus／errorType／errorKind・estimate に countError・API の文と鍵は出ない", async () => {
  const dir = dummyApp(API_SETTINGS);
  const ledgerPath = path.join(dir, "usage.jsonl");
  const f = fakeSdk();
  const LIMIT_MSG = "You have reached your specified API usage limits. You will regain access on 2099-01-01 at 00:00 UTC.";
  const mk = (status, type, msg) => { const e = new f.Sdk.APIError(`${status} ${msg} ${DUMMY_KEY}`); e.status = status; e.error = { error: { type, message: msg } }; return e; };
  const eLimit = mk(400, "invalid_request_error", LIMIT_MSG);
  const eBad = mk(400, "invalid_request_error", "dummy bad request");
  const eOver = mk(529, "overloaded_error", "dummy overloaded");
  const plan = [eLimit, eBad, eOver];
  let i = 0;
  const Sdk = class extends f.Sdk { constructor(o) { super(o);
    this.messages.create = async () => { const x = plan[i++]; if (x instanceof Error) throw x; return x; };
    this.messages.countTokens = async () => { throw eLimit; }; } };
  Object.assign(Sdk, { APIConnectionTimeoutError: f.Sdk.APIConnectionTimeoutError, APIUserAbortError: f.Sdk.APIUserAbortError });
  const restore = quiet();
  const results = []; let est;
  try {
    const llm = createLLM({ from: dir, ledger: ledgerPath, _bridgeFactories: { "anthropic-api": (o) => apiBridge({ ...o, sdkFactory: Sdk, env: { LLMBRIDGE_ANTHROPIC_API_KEY: DUMMY_KEY } }) } });
    est = await llm.estimate({ prompt: "dummy" });
    for (let k = 0; k < plan.length; k++) results.push(await llm.run({ prompt: "dummy" }));
  } finally { restore(); }
  // 見積もりは今まで通り ok（バイト数の上限）＋断られた事実
  assert.equal(est.ok, true); assert.equal(est.inputMethod, "utf8-bytes-upper-bound");
  assert.deepEqual(est.countError, { httpStatus: 400, errorType: "invalid_request_error", errorKind: "usage_limit" });
  assert.deepEqual(results.map(r => [r.ok, r.reason, r.billing, r.httpStatus, r.errorType, r.errorKind]), [
    [false, "error", "none", 400, "invalid_request_error", "usage_limit"],
    [false, "error", "none", 400, "invalid_request_error", null],
    [false, "error", "none", 529, "overloaded_error", "overloaded"]]);
  assert.deepEqual(readRows(ledgerPath).map(x => [x.status, x.billing, x.http_status, x.error_type, x.error_kind ?? null]), [
    ["failed", "none", 400, "invalid_request_error", "usage_limit"],
    ["failed", "none", 400, "invalid_request_error", null],
    ["failed", "none", 529, "overloaded_error", "overloaded"]]);
  const all = JSON.stringify(results) + JSON.stringify(est) + fs.readFileSync(ledgerPath, "utf8");
  assert.equal(all.includes(DUMMY_KEY), false);
  assert.equal(all.includes("regain access"), false);       // API の文そのものは返さない・書かない（名だけ）
  // 断られていない見積もりには countError が無い（今の返り値のまま）
  const f2 = withFake({ count: 10 });
  const llm2 = createLLM({ from: dir, _bridgeFactories: f2.factories });
  assert.equal("countError" in (await llm2.estimate({ prompt: "dummy" })), false);
});

// ---------------------------------------------------------------- estimate
test("estimate：count_tokens＋5%＋32 で上限側・取れなければ UTF-8 のバイト数（上限）・定額の道には無い", async () => {
  const dir = dummyApp(API_SETTINGS);
  const f = withFake({ count: 100 });
  const llm = createLLM({ from: dir, _bridgeFactories: f.factories });
  const e = await llm.estimate({ prompt: SECRET_PROMPT, maxOutputTokens: 1000 });
  assert.equal(e.ok, true);
  assert.equal(e.inputTokens, 137); assert.equal(e.inputMethod, "count_tokens+5%");
  assert.equal(e.maxUsd, "0.0005137"); assert.equal(e.basis, "estimate-upper");
  assert.equal(f.log.count[0].model, "claude-haiku-5-5");
  assert.equal(f.log.create.length, 0);                       // 見積もりで推論は呼ばない
  // 設定ファイルの api.maxOutputTokens（300）が既定
  assert.equal((await llm.estimate({ prompt: "dummy" })).maxOutputTokens, 300);
  // count_tokens が落ちた
  const f2 = withFake({ count: new Error("dummy network") });
  const llm2 = createLLM({ from: dir, _bridgeFactories: f2.factories });
  const e2 = await llm2.estimate({ prompt: SECRET_PROMPT, maxOutputTokens: 1000 });
  assert.equal(e2.inputMethod, "utf8-bytes-upper-bound");
  assert.equal(e2.inputTokens, byteUpperBound({ prompt: SECRET_PROMPT }));
  assert.ok(e2.inputTokens >= Buffer.byteLength(SECRET_PROMPT, "utf8"));
  assert.equal(JSON.stringify(e2).includes(SECRET_PROMPT), false);
  // 料金表に無いモデルは見積もれない＝呼べない
  const e3 = await llm.estimate({ prompt: "dummy", model: "dummy-model-not-in-table" });
  assert.equal(e3.ok, false); assert.equal(e3.reason, "price_unknown");
});
