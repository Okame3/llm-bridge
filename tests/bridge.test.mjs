// bridge.test.mjs — LLMBridge の試験（2026-11-13・使用量ログと絵の口を足した時）
//
//   node --test tests\bridge.test.mjs          （LLMBridge のフォルダで。PowerShell から）
//
// 本物の LLM は呼ばない。adapter は作り物（_bridgeFactories）か、SDK の query を作り物に差し替える（queryFactory）。
// 置き場は %TEMP% の作り物のアプリ（package.json の名は dummy-*）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLLM } from "../index.js";
import { claudeBridge } from "../claude/adapter.js";
import { codexBridge } from "../codex/adapter.js";
import { CodexAppServer, getCodexServer, EPHEMERAL_REFUSED_MSG, EPHEMERAL_GONE_MSG } from "../codex/engine.js";
import { normalizeImages } from "../images.js";

// 1×1 の PNG（作り物）
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SECRET_PROMPT = "dummy-prompt-ぴよぴよ-秘密のプロンプト";
const SECRET_REPLY = "dummy-reply-ほげほげ-秘密の返事";
const SECRET_ERROR = "dummy-error-ふがふが-秘密のエラー文";

function dummyApp(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmbridge-dummy-app-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dummy-ledger-app", private: true }));
  if (settings) fs.writeFileSync(path.join(dir, "agent-settings.json"), JSON.stringify(settings));
  return dir;
}
function dummyPng(dir, name = "dummy-screen.png") {
  const p = path.join(dir, name);
  fs.writeFileSync(p, PNG);
  return p;
}
// 作り物の adapter。返す物を順に渡す。受け取った引数は calls に残す。
function fakeFactory(results, { acceptsImages = true } = {}) {
  const calls = [];
  const factory = () => ({
    id: "dummy", displayName: "Dummy", acceptsImages,
    async cliPresent() { return true; }, async signedIn() { return true; }, async modelsAvailable() { return true; },
    async listModels() { return []; },
    async runOnce(args) {
      calls.push(args);
      const r = results[Math.min(calls.length - 1, results.length - 1)];
      if (r instanceof Error) throw r;
      return r;
    },
  });
  factory.calls = calls;
  return factory;
}
function readRows(p) {
  return fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
}
const quiet = () => { const e = console.error, w = console.warn; console.error = () => {}; console.warn = () => {}; return () => { console.error = e; console.warn = w; }; };

// ---------------------------------------------------------------- 今の呼び方（字だけ・使用量ログなし）
test("今の呼び方：字だけ・使用量ログなしでは、adapter が受ける引数も返り値も今までと同じ・何も書かない", async () => {
  const dir = dummyApp();
  const f = fakeFactory([{ ok: true, text: "dummy-text", finalText: "dummy-final", model: "dummy-model", threadId: "dummy-thread", usage: { input_tokens: 1 }, cost: 0.001, rate: null }]);
  const llm = createLLM({ from: dir, _bridgeFactories: { dummy: f } });
  assert.equal(llm.ledger, null);
  const r = await llm.run({ prompt: "dummy-input", provider: "dummy" });
  assert.deepEqual(Object.keys(f.calls[0]).sort(), [
    "approvalPolicy", "canUseTool", "clientName", "conversationMode", "cwd", "effort", "idleTimeoutMs", "model",
    "onApproval", "onDelta", "onEvent", "onThread", "overallTimeoutMs", "prompt", "sandbox", "signal", "system",
    "threadId", "workspaceRoots",
  ]);                                                                    // images の鍵は渡らない
  assert.equal(f.calls[0].prompt, "dummy-input");
  assert.equal(f.calls[0].clientName, "dummy-ledger-app");
  assert.deepEqual(r, { ok: true, text: "dummy-text", finalText: "dummy-final", model: "dummy-model", threadId: "dummy-thread",
    usage: { input_tokens: 1 }, cost: 0.001, rate: null, reason: null, message: null,
    requestedEffort: null, effectiveEffort: null, effortVerified: false });
  assert.deepEqual(fs.readdirSync(dir).sort(), ["package.json"]);      // 使用量ログもほかの物も書かれていない
  // 空の images も「渡していない」と同じ
  await llm.run({ prompt: "dummy-input", provider: "dummy", images: [] });
  assert.equal("images" in f.calls[1], false);
});

// ---------------------------------------------------------------- 使用量ログ
test("使用量ログ：渡した時だけ、成功・失敗・時間切れ・中断・投げた時に一行ずつ。中身は書かない", async () => {
  const dir = dummyApp();
  const ledgerPath = path.join(dir, "logs", "dummy-ledger.jsonl");
  const f = fakeFactory([
    { ok: true, text: SECRET_REPLY, finalText: SECRET_REPLY, model: "dummy-model-ok", usage: { input_tokens: 10, output_tokens: 5 }, cost: 0.02 },
    { ok: false, text: SECRET_REPLY, error: SECRET_ERROR, model: "dummy-model-ng", usage: { input_tokens: 7 }, cost: 0.01 },
    { ok: false, text: "", error: "無音が1秒続いたため打ち切りました", model: "dummy-model-to", usage: { input_tokens: 3 }, timedOut: "idle" },
    { ok: false, cancelled: true, text: "", model: "dummy-model-cx", usage: { input_tokens: 2 } },
    new Error(SECRET_ERROR),
  ]);
  const restore = quiet();
  try {
    const llm = createLLM({ from: dir, via: "dummy-via", ledger: { path: ledgerPath, name: "dummy-kakari" }, _bridgeFactories: { dummy: f } });
    const r1 = await llm.run({ prompt: SECRET_PROMPT, provider: "dummy" });
    const r2 = await llm.run({ prompt: SECRET_PROMPT, provider: "dummy" });
    const r3 = await llm.run({ prompt: SECRET_PROMPT, provider: "dummy" });
    const r4 = await llm.run({ prompt: SECRET_PROMPT, provider: "dummy" });
    const r5 = await llm.run({ prompt: SECRET_PROMPT, provider: "dummy" });
    assert.equal(r1.ok, true); assert.equal(r2.ok, false); assert.equal(r3.ok, false); assert.equal(r4.cancelled, true); assert.equal(r5.ok, false);
    assert.deepEqual(r2.usage, { input_tokens: 7 });                    // 失敗の時も usage を返す（足しただけ）
  } finally { restore(); }
  const raw = fs.readFileSync(ledgerPath, "utf8");
  for (const s of [SECRET_PROMPT, SECRET_REPLY, SECRET_ERROR, "打ち切りました"]) assert.equal(raw.includes(s), false, s);
  const rows = readRows(ledgerPath);
  assert.deepEqual(rows.map(x => x.status), ["ok", "failed", "timeout", "cancelled", "failed"]);
  assert.deepEqual(rows.map(x => x.model), ["dummy-model-ok", "dummy-model-ng", "dummy-model-to", "dummy-model-cx", null]);
  assert.deepEqual(rows[0].usage, { input_tokens: 10, output_tokens: 5 }); assert.equal(rows[0].cost, 0.02); assert.equal(rows[0].reason, null);
  assert.deepEqual(rows[1].usage, { input_tokens: 7 }); assert.equal(rows[1].cost, 0.01); assert.equal(rows[1].reason, "error");
  assert.deepEqual(rows[2].usage, { input_tokens: 3 }); assert.equal(rows[2].reason, "timeout:idle");
  assert.equal(rows[4].usage, null);
  for (const x of rows) {
    assert.deepEqual(Object.keys(x).sort(), ["at", "client", "cost", "model", "name", "provider", "reason", "seconds", "status", "usage", "via"]);
    assert.equal(x.name, "dummy-kakari"); assert.equal(x.via, "dummy-via"); assert.equal(x.client, "dummy-ledger-app"); assert.equal(x.provider, "dummy");
    assert.equal(typeof x.seconds, "number"); assert.ok(!Number.isNaN(Date.parse(x.at)));
  }
});

test("使用量ログ：agent-settings.json の ledger（相対パスはアプリのルートから）・名が無ければ via", async () => {
  const dir = dummyApp({ provider: "dummy", ledger: { path: "dummy-sub/dummy.jsonl" } });
  const f = fakeFactory([{ ok: true, text: "x", model: "dummy-model" }]);
  const llm = createLLM({ from: dir, via: "dummy-via2", _bridgeFactories: { dummy: f } });
  assert.equal(llm.ledger.path, path.join(dir, "dummy-sub", "dummy.jsonl"));
  await llm.run({ prompt: "dummy-input" });
  const rows = readRows(path.join(dir, "dummy-sub", "dummy.jsonl"));
  assert.equal(rows.length, 1); assert.equal(rows[0].name, "dummy-via2"); assert.equal(rows[0].status, "ok");
  // 文字列だけでも渡せる・createLLM に渡した物が設定ファイルより先
  const other = path.join(dir, "dummy-other.jsonl");
  const llm2 = createLLM({ from: dir, ledger: other, _bridgeFactories: { dummy: f } });
  await llm2.run({ prompt: "dummy-input" });
  assert.equal(readRows(other)[0].name, "dummy-ledger-app");
  assert.equal(readRows(path.join(dir, "dummy-sub", "dummy.jsonl")).length, 1);
});

test("使用量ログ：書けなくても run の結果は今まで通り返る", async () => {
  const dir = dummyApp();
  const asDir = path.join(dir, "dummy-is-a-folder.jsonl");
  fs.mkdirSync(asDir);                                                  // ファイルの所にフォルダ＝書けない
  const f = fakeFactory([{ ok: true, text: "dummy-text", model: "dummy-model" }]);
  const restore = quiet();
  let r;
  try { r = await createLLM({ from: dir, ledger: { path: asDir, name: "dummy" }, _bridgeFactories: { dummy: f } }).run({ prompt: "dummy-input", provider: "dummy" }); }
  finally { restore(); }
  assert.equal(r.ok, true); assert.equal(r.text, "dummy-text");
});

// ---------------------------------------------------------------- 絵（入口）
test("絵：パスと bytes が形をそろえて adapter まで届く・使用量ログには枚数だけ", async () => {
  const dir = dummyApp();
  const png = dummyPng(dir);
  const f = fakeFactory([{ ok: true, text: "dummy-seen", model: "dummy-model" }]);
  const ledgerPath = path.join(dir, "dummy.jsonl");
  const llm = createLLM({ from: dir, ledger: { path: ledgerPath, name: "dummy-e" }, _bridgeFactories: { dummy: f } });
  assert.equal(llm.acceptsImages("dummy"), true);
  const r = await llm.run({ prompt: "dummy-what-do-you-see", provider: "dummy", images: [png, PNG, { data: PNG.toString("base64") }] });
  assert.equal(r.ok, true);
  const imgs = f.calls[0].images;
  assert.equal(imgs.length, 3);
  assert.deepEqual(imgs[0], { path: path.resolve(png), mediaType: "image/png" });
  assert.ok(Buffer.isBuffer(imgs[1].data) && imgs[1].data.equals(PNG)); assert.equal(imgs[1].mediaType, "image/png");
  assert.ok(imgs[2].data.equals(PNG));
  // 一枚だけなら配列にしなくてよい
  await llm.run({ prompt: "dummy", provider: "dummy", images: png });
  assert.equal(f.calls[1].images.length, 1);
  const rows = readRows(ledgerPath);
  assert.deepEqual(rows.map(x => x.images), [3, 1]);
  assert.equal(fs.readFileSync(ledgerPath, "utf8").includes(PNG.toString("base64").slice(0, 20)), false);
});

test("絵：受け取れない接続先は黙って捨てずに断る・形の分からない絵も断る（adapter は呼ばない）", async () => {
  const dir = dummyApp();
  const png = dummyPng(dir);
  const noImg = fakeFactory([{ ok: true, text: "x" }], { acceptsImages: false });
  const ok = fakeFactory([{ ok: true, text: "x" }]);
  const restore = quiet();
  try {
    const llm = createLLM({ from: dir, _bridgeFactories: { noimg: noImg, dummy: ok } });
    assert.equal(llm.acceptsImages("noimg"), false);
    assert.equal(llm.acceptsImages("nothing-such"), false);
    const r = await llm.run({ prompt: "dummy", provider: "noimg", images: [png] });
    assert.equal(r.ok, false); assert.equal(r.reason, "images_unsupported"); assert.match(r.message, /絵を受け取れません/);
    assert.equal(noImg.calls.length, 0);
    // 字だけなら、受け取れない接続先でも今まで通り
    assert.equal((await llm.run({ prompt: "dummy", provider: "noimg" })).ok, true);
    for (const bad of [path.join(dir, "dummy-missing.png"), Buffer.from("dummy-not-an-image"), 42, {}]) {
      const r2 = await llm.run({ prompt: "dummy", provider: "dummy", images: [bad] });
      assert.equal(r2.ok, false); assert.equal(r2.reason, "bad_image");
      assert.equal(r2.message.includes(dir), false);                    // パス（利用者名）はエラー文に入れない
    }
    assert.equal(ok.calls.length, 0);
  } finally { restore(); }
});

test("絵：形式は頭の数バイトで見る（拡張子が違っても PNG は PNG）", () => {
  const dir = dummyApp();
  const p = dummyPng(dir, "dummy-no-ext");
  assert.equal(normalizeImages(p)[0].mediaType, "image/png");
  assert.equal(normalizeImages({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]) })[0].mediaType, "image/jpeg");
});

// ---------------------------------------------------------------- 絵（claude adapter）
test("claude：絵があれば prompt は SDKUserMessage 一通（image ブロック＋text）・無ければ文字列のまま", async () => {
  const dir = dummyApp();
  const png = dummyPng(dir);
  const seen = [];
  const queryFactory = (args) => {
    seen.push(args);
    return { async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "init", model: "dummy-claude", session_id: "dummy-session" };
      yield { type: "result", subtype: "success", result: "dummy-final", model: "dummy-claude", usage: { input_tokens: 9 }, total_cost_usd: 0.003 };
    }, close() {} };
  };
  const bridge = claudeBridge({ queryFactory, cwd: dir });
  assert.equal(bridge.acceptsImages, true);
  const plain = await bridge.runOnce({ prompt: "dummy-input" });
  assert.equal(seen[0].prompt, "dummy-input");                          // 今まで通り
  assert.equal(plain.ok, true);
  const images = normalizeImages([png, PNG]);
  const r = await bridge.runOnce({ prompt: "dummy-what-do-you-see", images });
  assert.equal(r.ok, true); assert.deepEqual(r.usage, { input_tokens: 9 }); assert.equal(r.cost, 0.003);
  assert.equal(typeof seen[1].prompt, "object");
  const msgs = [];
  for await (const m of seen[1].prompt) msgs.push(m);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].type, "user"); assert.equal(msgs[0].parent_tool_use_id, null); assert.equal(msgs[0].message.role, "user");
  const c = msgs[0].message.content;
  assert.deepEqual(c.map(b => b.type), ["image", "image", "text"]);
  assert.deepEqual(c[0].source, { type: "base64", media_type: "image/png", data: PNG.toString("base64") });
  assert.equal(c[1].source.data, PNG.toString("base64"));
  assert.equal(c[2].text, "dummy-what-do-you-see");
  assert.deepEqual(seen[1].options.allowedTools, seen[0].options.allowedTools);   // 道具の設定は変わらない
});

test("claude：時間切れの返り値に timedOut が付く（使用量ログが見分けるため）", async () => {
  const queryFactory = ({ options }) => ({ async *[Symbol.asyncIterator]() {
    yield { type: "system", subtype: "init", model: "dummy-claude", session_id: "dummy-session" };
    await new Promise((resolve) => options.abortController.signal.addEventListener("abort", resolve, { once: true }));
    throw new Error("dummy-aborted");
  }, close() {} });
  const r = await claudeBridge({ queryFactory }).runOnce({ prompt: "dummy-input", idleTimeoutMs: 30 });
  assert.equal(r.ok, false); assert.equal(r.timedOut, "idle");
});

// ---------------------------------------------------------------- 絵（codex）
function fakeServer(models) {
  const s = Object.create(CodexAppServer.prototype);
  Object.assign(s, { nextId: 1, pending: new Map(), turns: new Map(), _threadModels: new Map([["dummy-thread", "dummy-model"]]), _loadedThreads: new Set(["dummy-thread"]),
    _models: models, _conversationModels: models, proc: null, starting: null });
  s.ensureStarted = async () => {};
  return s;
}
function completingCall(s, calls) {
  return async (method, params) => {
    calls.push({ method, params });
    if (method === "turn/start") setImmediate(() => s._onNotification({ method: "turn/completed", params: { threadId: "dummy-thread", turn: { status: "completed" } } }));
    return { turn: { id: "dummy-turn" } };
  };
}

test("codex：絵があれば turn/start の input に localImage（パス）と image（data URL）・無ければ今までの一つだけ", async () => {
  const dir = dummyApp();
  const png = dummyPng(dir);
  const s = fakeServer([{ id: "dummy-model", efforts: [], isDefault: true, inputModalities: ["text", "image"] }]);
  const calls = []; s._call = completingCall(s, calls);
  await s.runTurn({ threadId: "dummy-thread", text: "dummy-input", onEvent: () => {}, idleTimeoutMs: 1000 });
  assert.deepEqual(calls[0].params.input, [{ type: "text", text: "dummy-input", text_elements: [] }]);
  const r = await s.runTurn({ threadId: "dummy-thread", text: "dummy-see", onEvent: () => {}, idleTimeoutMs: 1000, images: normalizeImages([png, PNG]) });
  assert.equal(r.ok, true);
  assert.deepEqual(calls[1].params.input, [
    { type: "localImage", path: path.resolve(png) },
    { type: "image", url: "data:image/png;base64," + PNG.toString("base64") },
    { type: "text", text: "dummy-see", text_elements: [] },
  ]);
});

test("codex：モデルが画像入力を持たないと一覧にあれば、送らずに『絵を受け取れません』で断る", async () => {
  const s = fakeServer([{ id: "dummy-model", efforts: [], isDefault: true, inputModalities: ["text"] }]);
  const calls = [], events = []; s._call = completingCall(s, calls);
  const r = await s.runTurn({ threadId: "dummy-thread", text: "dummy", onEvent: (e) => events.push(e), idleTimeoutMs: 1000, images: [{ data: PNG, mediaType: "image/png" }] });
  assert.equal(r.ok, false); assert.equal(calls.length, 0);
  assert.ok(events.some(e => e.type === "error" && /絵を受け取れません/.test(e.text)));
  // 一覧が inputModalities を返さない（古い app-server）なら止めない
  const s2 = fakeServer([{ id: "dummy-model", efforts: [], isDefault: true, inputModalities: null }]);
  const calls2 = []; s2._call = completingCall(s2, calls2);
  assert.equal((await s2.runTurn({ threadId: "dummy-thread", text: "dummy", onEvent: () => {}, idleTimeoutMs: 1000, images: [{ data: PNG, mediaType: "image/png" }] })).ok, true);
});

test("codex adapter：images を runTurn へ渡す・無ければ鍵ごと渡さない・断りは入口で images_unsupported になる", async () => {
  const singleton = getCodexServer();
  const original = { startThread: singleton.startThread, runTurn: singleton.runTurn };
  const runs = [];
  singleton.startThread = async () => "dummy-thread";
  singleton.runTurn = async (args) => { runs.push(args); if (args.images) { args.onEvent({ type: "error", text: "モデル dummy-model は絵を受け取れません（受け取れる入力: text）。" }); return { ok: false, usage: null }; } return { ok: true, finalText: "dummy" }; };
  const restore = quiet();
  try {
    assert.equal(codexBridge().acceptsImages, true);
    await codexBridge().runOnce({ prompt: "dummy-input" });
    assert.equal("images" in runs[0], false);
    const dir = dummyApp({ provider: "codex" });
    const r = await createLLM({ from: dir }).run({ prompt: "dummy", images: [PNG] });
    assert.equal(runs[1].images.length, 1);
    assert.equal(r.ok, false); assert.equal(r.reason, "images_unsupported");
  } finally { Object.assign(singleton, original); restore(); }
});

// ---------------------------------------------------------------- 記録を残さない（codex の ephemeral・2026-11-13 夕）
test("記録を残さない：既定では thread/start に ephemeral の鍵が無い・true の時だけ付く・返りが ephemeral でなければ送る前に止める", async () => {
  const s = fakeServer([{ id: "dummy-model", efforts: [], isDefault: true, inputModalities: ["text"] }]);
  const rpcs = [];
  let echo = true;
  s._rpc = async (method, params) => { rpcs.push({ method, params }); return { model: "dummy-model", thread: { id: "dummy-eph-" + rpcs.length, ephemeral: echo && params.ephemeral === true } }; };
  // 既定（今の呼び方）：鍵ごと無い
  const t1 = await s.startThread({ cwd: "dummy-cwd", sandbox: "read-only", approvalPolicy: "never" });
  assert.deepEqual(rpcs[0], { method: "thread/start", params: { cwd: "dummy-cwd", sandbox: "read-only", approvalPolicy: "never" } });
  assert.equal(s.isEphemeralThread(t1), false);
  // true の時だけ付く
  const t2 = await s.startThread({ cwd: "dummy-cwd", ephemeral: true });
  assert.equal(rpcs[1].params.ephemeral, true);
  assert.equal(s.isEphemeralThread(t2), true);
  // true 以外（false・null・文字列）は鍵ごと落とす＝今まで通り
  for (const v of [false, null, "true", 1]) {
    await s.startThread({ cwd: "dummy-cwd", ephemeral: v });
    assert.equal("ephemeral" in rpcs[rpcs.length - 1].params, false, String(v));
  }
  // 頼んだのに返りが ephemeral でない（鍵を黙って捨てる古い app-server）＝止める・覚えない
  echo = false;
  await assert.rejects(() => s.startThread({ cwd: "dummy-cwd", ephemeral: true }), (e) => e.message === EPHEMERAL_REFUSED_MSG);
  assert.equal(s.isEphemeralThread("dummy-eph-" + rpcs.length), false);
  assert.equal(s._activeOperations, 0);
});

test("記録を残さない：app-server を作り直した後の続きは、読み直しを試さずに理由付きで断る", async () => {
  const s = fakeServer([{ id: "dummy-model", efforts: [], isDefault: true, inputModalities: ["text"] }]);
  const calls = []; s._call = completingCall(s, calls);
  s._rpc = async (method, params) => { calls.push({ method, params }); return { model: "dummy-model", thread: { id: "dummy-thread", ephemeral: true } }; };
  const id = await s.startThread({ cwd: "dummy-cwd", ephemeral: true });
  assert.equal((await s.runTurn({ threadId: id, text: "dummy-input", onEvent: () => {}, idleTimeoutMs: 1000 })).ok, true);   // 同じ app-server の中では続けられる
  s._loadedThreads.clear();                                             // 作り直した後と同じ状態
  await assert.rejects(() => s.runTurn({ threadId: id, text: "dummy-input", onEvent: () => {}, idleTimeoutMs: 1000 }), (e) => e.message === EPHEMERAL_GONE_MSG);
  assert.equal(calls.some(c => c.method === "thread/resume"), false);
  // 記録を残す会話（今まで）は、今まで通り読み直す
  s._ephemeralThreads.clear();
  s._rpc = async (method, params) => { calls.push({ method, params }); return { thread: { id: "dummy-thread" } }; };
  assert.equal((await s.runTurn({ threadId: id, text: "dummy-input", onEvent: () => {}, idleTimeoutMs: 1000 })).ok, true);
  assert.equal(calls.some(c => c.method === "thread/resume"), true);
});

test("記録を残さない：入口は codex の adapter にだけ・望んだ時だけ渡す（設定ファイルか createLLM・createLLM が先）", async () => {
  const singleton = getCodexServer();
  const original = { startThread: singleton.startThread, runTurn: singleton.runTurn };
  const starts = [];
  singleton.startThread = async (opts) => { starts.push(opts); return "dummy-thread"; };
  singleton.runTurn = async () => ({ ok: true, finalText: "dummy" });
  const restore = quiet();
  try {
    // 既定：設定ファイルに何も無ければ、startThread の opts に ephemeral の鍵が無い
    const plain = createLLM({ from: dummyApp({ provider: "codex" }) });
    assert.equal(plain.codexEphemeral, false);
    await plain.run({ prompt: "dummy-input" });
    assert.deepEqual(Object.keys(starts[0]).sort(), ["approvalPolicy", "cwd", "sandbox"]);
    // 設定ファイルの "codex": { "ephemeral": true }
    const dir = dummyApp({ provider: "codex", codex: { ephemeral: true } });
    const viaFile = createLLM({ from: dir });
    assert.equal(viaFile.codexEphemeral, true);
    await viaFile.run({ prompt: "dummy-input" });
    assert.equal(starts[1].ephemeral, true);
    // createLLM に渡した物が先（設定ファイルが true でも false を渡せば残す／設定ファイルに無くても true を渡せば残さない）
    await createLLM({ from: dir, codex: { ephemeral: false } }).run({ prompt: "dummy-input" });
    assert.equal("ephemeral" in starts[2], false);
    await createLLM({ from: dummyApp({ provider: "codex" }), codex: { ephemeral: true } }).run({ prompt: "dummy-input" });
    assert.equal(starts[3].ephemeral, true);
    // true 以外の値（文字列など）は効かない＝残す
    await createLLM({ from: dummyApp({ provider: "codex", codex: { ephemeral: "yes" } }) }).run({ prompt: "dummy-input" });
    assert.equal("ephemeral" in starts[4], false);
    // 設定ファイルを保存し直しても "codex" の欄は消えない
    viaFile.settings.set({ effort: { codex: { default: "low" } } });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "agent-settings.json"), "utf8")).codex, { ephemeral: true });
    assert.equal(viaFile.codexEphemeral, true);
    // codex でない adapter には、望んでいても鍵ごと渡さない
    const f = fakeFactory([{ ok: true, text: "x", model: "dummy-model" }]);
    await createLLM({ from: dir, codex: { ephemeral: true }, _bridgeFactories: { dummy: f } }).run({ prompt: "dummy-input", provider: "dummy" });
    assert.equal("ephemeral" in f.calls[0], false);
  } finally { Object.assign(singleton, original); restore(); }
});
