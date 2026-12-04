// bridge-claude.js — SetupGate 用 Claude アダプタ
//
// Claude Code の定額プラン（Pro/Max）の枠で動く。課金の扱いは流動的。
// モデル一覧は一枚表（claude/models.js）が既定の正本。SDK の supportedModels による動的取得（dynamicModelList）も持つ
// （会話モードと listModels({dynamic:true}) で使う）。
// どの Claude Code で動くかは executable（入口 createLLM の claudeExecutable）で決まる。指さないと SDK 同梱版で動き、
// 同梱版が古いと新しい世代のモデルを 400 で弾く（2026-10-25 StoryForge：SDK 0.3.175 同梱 2.1.175 が Opus 5.5 を拒否）。
//
// 【正直な限界】サインイン判定は best-effort。会話モードは `claude auth status --json` を見るが、これは手元の認証ファイルを
//   読むだけで実APIの可否は保証しない（実際は401のことがある）。通常モードは CLI の有無だけ。
//   本当の認証は初回 runOnce で確かめる（未ログインなら SDK がエラーを返す）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { getClaudeModels } from "./models.js";
import { imageBytes } from "../images.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

// Agent SDK は**アプリ側の node_modules**に入っている。
// このアダプタは共有フォルダに置かれているため、素の `import "@anthropic-ai/claude-agent-sdk"` だと
// 共有フォルダから上へ探しに行き、アプリの node_modules に届かず「SDKが無い」と誤判定する
// （2026-07-26 統合でアダプタを共有へ移した際に踏んだ回帰）。
// そこで**アプリのルートを起点に解決**する。見つからなければ従来どおり素の import を試す。
const _queryCache = new Map();
async function loadQuery(fromDir) {
  const key = fromDir || "";
  if (_queryCache.has(key)) return _queryCache.get(key);
  const tried = [];
  // ① アプリのルートから解決（node_modules を上へ辿る通常の解決規則）
  if (fromDir) {
    try {
      const req = createRequire(path.join(path.resolve(fromDir), "package.json"));
      const p = req.resolve("@anthropic-ai/claude-agent-sdk");
      const m = await import(pathToFileURL(p).href);
      _queryCache.set(key, m.query); return m.query;
    } catch (e) { tried.push(String(e.message).slice(0, 60)); }
  }
  // ② 共有側から素の解決（配布版のようにSDKが隣にある場合）
  try {
    const m = await import("@anthropic-ai/claude-agent-sdk");
    _queryCache.set(key, m.query); return m.query;
  } catch (e) { tried.push(String(e.message).slice(0, 60)); }
  throw new Error("claudeで動かすには @anthropic-ai/claude-agent-sdk が必要（アプリのフォルダで npm i）。既定の codex で試してください。");
}

// claude 実行体を探す：ネイティブ既定パス → PATH 上の claude(.exe/.cmd)。
export function findClaudeExe() {
  const home = os.homedir();
  const native = path.join(home, ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
  if (fs.existsSync(native)) return native;
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude.bat"] : ["claude"];
  for (const d of dirs) for (const n of names) {
    const p = path.join(d, n);
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

// The legacy agent defaults remain unchanged. Conversation mode is explicit.
export function buildClaudeRunOptions({ cwd, model, system, threadId, gate, abortController, effort, conversationMode = false, executable }) {
  const options = {
    cwd, model: model || undefined, resume: threadId || undefined,
    systemPrompt: system || { type: "preset", preset: "claude_code" },
    // ⚠ allowedTools は「許可を求めずに自動で実行する道具」の一覧（SDKの定義）。ここに Bash を入れると
    //   canUseTool（承認の関所）が一度も呼ばれず、承認カードを「断る」にしてもコマンドが走る。
    //   7/26 の統合からずっと Bash が入っていて、StoryForge の承認カードが素通りだった（2026-10-25 実測で発覚）。
    //   Bash は入れない＝関所（共有の承認層→アプリの承認UI）を必ず通す。道具そのものは使える（gate が許せば走る）。
    allowedTools: ["Read", "Glob", "Grep", "Write", "Edit"],
    canUseTool: gate, abortController, includePartialMessages: true,
  };
  if (conversationMode && effort != null) options.effort = effort;
  if (executable) options.pathToClaudeCodeExecutable = executable;
  if (conversationMode) {
    options.tools = [];
    options.allowedTools = [];
    options.mcpServers = {};
    options.strictMcpConfig = true;
    options.settingSources = [];
    options.permissionMode = "dontAsk";
    options.canUseTool = async () => ({ behavior: "deny", message: "会話モードではツールを使いません" });
  }
  return options;
}

// 絵を添える時の prompt（2026-11-13）。Agent SDK の query は prompt に文字列か AsyncIterable<SDKUserMessage> を受ける
// （sdk.d.ts の SDKUserMessage：message は Messages API の MessageParam＝content に image ブロックを置ける）。
// 一通だけ流して閉じる。SDK は canUseTool がある時、run が終わるまで stdin を閉じずに待つ（sdk.mjs の streamInput）。
// 絵は先に全部 bytes にする＝読めない絵は query を立てる前に throw する。
export function buildImagePrompt(prompt, images) {
  const content = images.map(img => ({
    type: "image",
    source: { type: "base64", media_type: img.mediaType, data: imageBytes(img).toString("base64") },
  }));
  if (prompt != null && String(prompt) !== "") content.push({ type: "text", text: String(prompt) });
  const message = { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
  return (async function* oneMessage() { yield message; })();
}

export function claudeBridge(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const model = opts.model || null;
  // SDK解決の起点。入口(index.js)がアプリのルートを渡す。
  const appRoot = opts.appRoot || opts.cwd || process.cwd();
  const sdkRoot = opts.sdkRoot || appRoot;
  const conversationModeDefault = !!opts.conversationMode;
  const executable = opts.executable || (conversationModeDefault ? findClaudeExe() : null);
  let dynamicModels = null;
  const getQuery = () => opts.queryFactory || loadQuery(sdkRoot);

  async function dynamicModelList({ refresh = false } = {}) {
    if (dynamicModels && !refresh) return dynamicModels;
    const query = await getQuery();
    const abortController = new AbortController();
    async function* noInferenceInput() { await new Promise(resolve => abortController.signal.addEventListener("abort", resolve, { once: true })); }
    const q = query({ prompt: noInferenceInput(), options: buildClaudeRunOptions({ cwd, abortController, conversationMode: true, executable: executable || findClaudeExe() }) });
    let timeout;
    try {
      if (typeof q.supportedModels !== "function") throw new Error("このClaude Agent SDKはモデル一覧の取得に対応していません");
      const list = await Promise.race([q.supportedModels(), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Claudeモデル一覧の取得がタイムアウトしました")), 15000); })]);
      dynamicModels = list.map(m => ({ id: m.value, displayName: m.displayName || m.value, efforts: m.supportedEffortLevels || [], defaultEffort: null, isDefault: false, supportsEffort: m.supportsEffort, source: "claude-sdk" }));
      return dynamicModels;
    } finally { clearTimeout(timeout); abortController.abort(); q.close?.(); }
  }

  async function authStatus() {
    const exe = executable || findClaudeExe();
    if (!exe) return { signedIn: false, source: "cli", verified: false };
    const { stdout } = await execFileAsync(exe, ["auth", "status", "--json"], { windowsHide: true, timeout: 15000, maxBuffer: 65536 });
    const status = JSON.parse(stdout);
    return { signedIn: !!status.loggedIn, method: status.authMethod || null, source: "cli", verified: false };
  }

  return {
    id: "claude",
    displayName: "Claude Code",
    acceptsImages: true,   // run の images（PNG・JPEG・GIF・WebP）を受け取れる
    installBat: "Claude Codeを入れる.bat",
    loginBat: "Claudeにログイン.bat",

    async cliPresent() { return !!findClaudeExe(); },

    // best-effort（上のコメント参照）。CLIが在れば通し、本当の認証は runOnce で確かめる。
    async signedIn() { if (!conversationModeDefault) return !!findClaudeExe(); try { return (await authStatus()).signedIn; } catch { return false; } },
    getAuthStatus: authStatus,

    // 一枚表は常在なので実質常に true。
    async modelsAvailable() {
      const list = conversationModeDefault ? await dynamicModelList() : getClaudeModels();
      if (!Array.isArray(list) || list.length === 0) throw new Error("no models");
      return true;
    },

    // 設定UI用：既定は一枚表をパネル用の形で返す（この経路では efforts は空）。
    // 会話モードか dynamic 指定なら SDK から動的に取り、efforts には SDK が返す推論レベルが入る。
    async listModels(options = {}) {
      if (conversationModeDefault || options.dynamic) return dynamicModelList(options);
      return getClaudeModels().map(m => ({
        id: m.id, displayName: m.displayName || m.id,
        efforts: [], defaultEffort: null, isDefault: !!m.isDefault,
      }));
    },

    // アプリ用：Agent SDK で1ターン。SDK未導入なら親切に throw（既定は codex なので通常ここに来ない）。
    // model は毎回上書き可（設定パネルの選択）。Claudeに推論レベルの口は無いので effort は受け取るが使わない。
    // allowedTools：読む・書く道具（Read/Glob/Grep/Write/Edit）は自動許可、Bash は関所を通す（buildClaudeRunOptions 参照）。
    //   旧実装は [] で「読むことすらできない」状態だった。逆に Bash まで自動許可にすると承認カードが素通りになる。
    // threadId/onThread：会話の継続（resume）。Codex の runOnce と対等にするための口。
    //   受け取らなかった時代は毎ターンまっさらな会話になり、GMが前のターンを覚えていなかった。
    //   resume が失敗（会話がもう無い）した場合は query が throw する。ここでは握り潰さず、
    //   呼び出し側（アプリの「1回だけ新規でやり直す」救済）に判断させる。
    // onEvent/signal/idleTimeoutMs/overallTimeoutMs：Codex と対等の「見える化・止める口」。
    //   onEvent の型は Codex が流すものに合わせる（tool_started / tool_finished / waiting_for_user
    //   / cancelled）。アプリ側の activity feed がそのまま受けられる形にすること。
    // overloadTimeoutMs：混雑(529等)でSDKが内部リトライを続ける時間の上限。
    //   SDKは自前で約3分粘ってから諦める。その間こちらには api_retry しか来ないため、
    //   画面は「作業中」のまま沈黙し、体感は完全な無反応になる（2026-07-27 実測 191.9秒）。
    //   本文がまだ1文字も出ていない間だけ、この予算を超えたら**こちらから打ち切る**。
    async runOnce({ prompt, system, onDelta, onEvent, model: mArg, cwd: cwdArg, canUseTool,
                    threadId: tid, onThread, idleTimeoutMs, overallTimeoutMs,
                    overloadTimeoutMs = 45000, signal, effort,
                    conversationMode = conversationModeDefault, images } = {}) {
      const useModel = mArg || model;
      // 絵が無ければ prompt は今までどおりの文字列のまま
      const promptInput = Array.isArray(images) && images.length ? buildImagePrompt(prompt, images) : prompt;
      let threadId = tid || null;
      const query = await getQuery();
      if (conversationMode) {
        const list = await dynamicModelList();
        const selected = useModel ? list.find(m => m.id === useModel) : null;
        if (useModel && !selected) throw new Error(`Claudeモデル『${useModel}』は現在の一覧にありません。設定を選び直してください。`);
        if (effort && (!selected || !selected.efforts.includes(effort))) throw new Error(`推論レベル『${effort}』の対応を確認できません。モデルと推論レベルを選び直してください。`);
      }

      // 中断・タイムアウトはすべてここへ集約する。SDKが受けるのは abortController だけなので、
      // 呼び出し側の signal・無音タイムアウト・全体上限を1つの AbortController に束ねる。
      const abortController = new AbortController();
      let cancelled = false, timedOut = null;
      const abort = (why) => {
        if (abortController.signal.aborted) return;
        if (why === "cancel") cancelled = true; else timedOut = why;
        abortController.abort();
      };
      const signalAbort = () => abort("cancel");
      if (signal) {
        if (signal.aborted) abort("cancel");
        else signal.addEventListener("abort", signalAbort, { once: true });
      }
      let idleTimer = null;
      // 「無音」の定義＝deltaもツールイベントも来ない時間。何か起きるたびに測り直す。
      const touch = () => {
        if (!idleTimeoutMs) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => abort("idle"), idleTimeoutMs);
      };
      const overallTimer = overallTimeoutMs ? setTimeout(() => abort("overall"), overallTimeoutMs) : null;
      touch();
      // 混雑の見張り。最初の api_retry から数え始める（普段は一度も張られない）。
      let overloadTimer = null, overloadStatus = null, overloadSince = 0;
      const watchOverload = () => {
        if (overloadTimer || !overloadTimeoutMs) return;
        overloadSince = Date.now();
        overloadTimer = setTimeout(() => abort("overload"), overloadTimeoutMs);
      };

      // 承認待ちは「無音」ではない（人間の返事を待っている）。待っている間はアイドル計測を止める。
      const gate = canUseTool || (async (t, input) => (t === "Bash"
        ? { behavior: "deny", message: "承認画面が無いため実行できません" }
        : { behavior: "allow", updatedInput: input }));
      const gateWithEvents = async (toolName, input, opts) => {
        onEvent?.({ type: "waiting_for_user", message: `${toolName} の実行許可を待っています`,
                    command: (input && input.command) || null });
        clearTimeout(idleTimer); idleTimer = null;
        try { return await gate(toolName, input, opts); } finally { touch(); }
      };

      const q = query({
        prompt: promptInput,
        options: buildClaudeRunOptions({ cwd: cwdArg || cwd, model: useModel, threadId, system, gate: gateWithEvents, abortController, effort, conversationMode, executable: executable || (conversationMode ? findClaudeExe() : null) }),
      });
      let text = "", finalText = "", resultError = null, used = useModel, usage = null, cost = null, rate = null, ok = true;
      // ツール名だけでは何をしたか分からないので、実行中の要約に使う引数を1つ添える。
      const briefOf = (name, input) => {
        const i = input || {};
        return i.command || i.file_path || i.pattern || i.path || "";
      };
      const names = new Map();                            // tool_use_id → ツール名（終了時の表示用）
      try {
        for await (const m of q) {
          // ⚠ api_retry は「進捗」ではない。ここで touch() すると無音タイマーが延命され、
          //    混雑中は永遠にアイドル判定されない（実測で191.9秒沈黙した原因のひとつ）。
          if (m.type === "system" && m.subtype === "api_retry") {
            overloadStatus = m.error_status || null;
            const sec = Math.round((m.retry_delay_ms || 0) / 1000);
            const knownOverload = [429, 503, 529].includes(Number(overloadStatus));
            const retryLabel = !conversationMode || knownOverload ? "混雑のため再試行中" : overloadStatus ? "接続先のエラーで再試行中" : "接続を再試行中（原因は未確認）";
            onEvent?.({ type: "activity", message:
              `${retryLabel}（${m.attempt}/${m.max_retries}` +
              (overloadStatus ? `・HTTP ${overloadStatus}` : "") +
              (sec ? `・約${sec}秒後` : "") + "）" });
            // 本文が出はじめていれば、それは混雑でなく途中のリトライ。打ち切らない。
            if (!text) watchOverload();
            continue;
          }
          touch();
          if (m.type === "system" && m.subtype === "init") {
            used = m.model;
            // 会話IDが立った／新規に切り替わった時だけ知らせる（アプリが state.json に控える）
            const sid = m.session_id;
            if (sid && sid !== threadId) { threadId = sid; onThread?.(sid); }
          }
          else if (m.type === "stream_event") {
            const ev = m.event;
            if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") { text += ev.delta.text; onDelta?.(ev.delta.text); }
          } else if (m.type === "assistant") {
            // ツール開始。Codex の tool_started と同じ形で流す
            for (const b of (m.message?.content || [])) {
              if (b.type !== "tool_use") continue;
              names.set(b.id, b.name);
              const brief = briefOf(b.name, b.input);
              onEvent?.({ type: "tool_started", message: brief ? `${b.name}: ${brief}` : b.name,
                          command: (b.input && b.input.command) || null });
            }
          } else if (m.type === "user") {
            // ツール終了。失敗は exitCode=1 に寄せる（Codex側の表示と揃える）
            for (const b of (m.message?.content || [])) {
              if (b.type !== "tool_result") continue;
              const name = names.get(b.tool_use_id) || "tool";
              const out = typeof b.content === "string"
                ? b.content
                : (Array.isArray(b.content) ? b.content.map((c) => c.text || "").join("") : "");
              onEvent?.({ type: "tool_finished", message: name, exitCode: b.is_error ? 1 : 0, output: out || null });
            }
          } else if (m.type === "rate_limit_event" && m.rate_limit_info) {
            rate = m.rate_limit_info;                       // 5時間枠/週間枠。usage表示に使う
          } else if (m.type === "result") {
            ok = m.subtype === "success"; usage = m.usage || null; cost = m.total_cost_usd ?? null; used = m.model || used;
            finalText = typeof m.result === "string" ? m.result : text;
            if (!ok) resultError = (m.errors || []).join("\n") || `Claude: ${m.subtype}`;
          }
        }
      } catch (e) {
        // 中断・タイムアウトで自分から abort した時だけ握る。
        // それ以外（resume失敗＝No conversation found 等）は**そのまま投げる**
        // ＝呼び出し側の「新規で1回だけやり直す」救済に判断させるため。
        if (!cancelled && !timedOut) throw e;
      } finally {
        clearTimeout(idleTimer);
        if (overallTimer) clearTimeout(overallTimer);
        if (overloadTimer) clearTimeout(overloadTimer);
        signal?.removeEventListener("abort", signalAbort);
        q.close?.();
      }

      if (cancelled) {
        onEvent?.({ type: "cancelled", message: "中断しました" });
        return { ok: false, cancelled: true, text: text.trim(), model: used, usage, cost, rate, threadId };
      }
      if (timedOut === "overload") {
        // 予算(overloadTimeoutMs)ではなく**実際に待たせた時間**を出す。
        // SDKが長い待機に入っている最中は abort が届くまで数秒〜十数秒ずれるため、
        // 予算をそのまま書くと画面の体感と食い違う（実測：予算45秒／実経過56.7秒）。
        const sec = Math.round((Date.now() - overloadSince) / 1000);
        const retryKind = !conversationMode || [429, 503, 529].includes(Number(overloadStatus)) ? "混雑" : "接続の再試行";
        const why = `${retryKind}${overloadStatus ? `（HTTP ${overloadStatus}）` : ""}が${sec}秒続いたため打ち切りました。` +
                    `時間をおいて送り直すか、別のプロバイダに切り替えてください。`;
        onEvent?.({ type: "cancelled", message: why });
        return { ok: false, text: "", error: why, model: used, usage, cost, rate, threadId, timedOut };
      }
      if (timedOut) {
        // 1.5秒を「2秒」と言わない（短い値を渡した時に嘘になる）
        const ms = timedOut === "idle" ? idleTimeoutMs : overallTimeoutMs;
        const sec = ms % 1000 === 0 ? ms / 1000 : Math.round(ms / 100) / 10;
        const why = timedOut === "idle" ? `無音が${sec}秒続いたため打ち切りました` : `全体の上限${sec}秒に達したため打ち切りました`;
        onEvent?.({ type: "cancelled", message: why });
        return { ok: false, text: text.trim(), error: why, model: used, usage, cost, rate, threadId, timedOut };
      }
      return { ok, text: conversationMode ? finalText.trim() : text.trim(), finalText: finalText.trim(), error: resultError, model: used, usage, cost, rate, threadId,
               requestedEffort: effort ?? null, effectiveEffort: null, effortVerified: false };
    },
  };
}
