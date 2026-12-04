// codex-app-server.js — Codex app-server（JSON-RPC/stdio）の長寿命クライアント
//
// 役割：1プロセスに1つ常駐させ、Codex(ChatGPT定額) app-server と JSON-RPC/stdio で会話する。
// プロトコルは実機(codex-cli 0.140.0-alpha.2)から生成した codex-schema に準拠（推測なし）。
// Codex固有の知識はこのファイルに隔離する（各アプリの server.js / UI へ漏らさない）。
//
// 【共有版の方針】StoryForge/LoreForge/PeopleForge/MuseForge/ArenaForge/RefuteBot が共通利用する単一正本。
// アプリ識別名(clientInfo.name)は呼び出し側から渡せる（既定 "LLMBridge"）。プロトコル・挙動は全アプリ同一。
import { spawn } from "node:child_process";
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";

// CODEX_EXE 解決：PATH非登録＆binがハッシュ名なので、最新の bin\<hash>\codex.exe を選ぶ。
// 明示指定は CODEX_EXE（汎用）優先。旧 STORYFORGE_/LOREFORGE_ も後方互換で受ける。
export function resolveCodexExe() {
  const envExe = process.env.CODEX_EXE || process.env.STORYFORGE_CODEX_EXE || process.env.LOREFORGE_CODEX_EXE;
  if (envExe && fs.existsSync(envExe)) return envExe;
  const base = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin");
  try {
    let best = null, bestM = -1;
    for (const d of fs.readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const exe = path.join(base, d.name, "codex.exe");
      if (fs.existsSync(exe)) { const m = fs.statSync(exe).mtimeMs; if (m > bestM) { bestM = m; best = exe; } }
    }
    if (best) return best;
  } catch {}
  return "codex"; // 最後の手段（PATH上）
}

// コマンド文字列を、画面に1行で出せる要約へ。長い呼び出し形やPowerShellの定型は畳む。
function summarizeCommand(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^"?[A-Za-z]:\\[^"]*?(powershell|pwsh)\.exe"?\s*/i, "");
  s = s.replace(/^-(NoProfile|NonInteractive|ExecutionPolicy\s+\S+|Command)\s*/gi, "").trim();
  s = s.replace(/^bash\s+-lc\s*/i, "").replace(/^cmd(\.exe)?\s+\/c\s*/i, "");
  s = s.replace(/^["']|["']$/g, "").replace(/\s+/g, " ").trim();
  return s.length > 90 ? s.slice(0, 90) + "…" : (s || "コマンドを実行");
}

export class CodexAppServer {
  constructor(opts = {}) {
    const o = (typeof opts === "string") ? { clientName: opts } : (opts || {});
    this.exe = o.exe || resolveCodexExe();
    this.clientName = o.clientName || process.env.CODEX_CLIENT_NAME || "LLMBridge";
    this.proc = null;
    this.starting = null;
    this.nextId = 1;
    this.pending = new Map();      // id -> {resolve,reject}
    this.turns = new Map();        // threadId -> {onEvent, onApproval}
    this.stderr = "";
    this._models = null;           // model/list のキャッシュ
    this._threadModels = new Map(); // threadId -> modelId（null＝サーバ既定）。effort検証用
    this._loadedThreads = new Set();
    this._conversationThreads = new Set();
    this._conversationModels = null;
    this._activeOperations = 0;
    // 親(node)終了時に app-server 子プロセスを確実に終了する。
    // （Windowsでは子は自動終了せず、cwd等のハンドルを掴んだまま残るため）
    const killChild = () => { try { if (this.proc) this.proc.kill(); } catch {} };
    process.once("exit", killChild);
    process.once("SIGINT", () => { killChild(); process.exit(0); });
    process.once("SIGTERM", () => { killChild(); process.exit(0); });
  }

  async ensureStarted() {
    if (this.proc && this.starting) return this.starting;
    this.starting = (async () => {
      // windowsHide: 親にコンソールが無い環境（フック起動・detachedなど）だと、Windows が
      // codex.exe 用に**新しい黒い窓を割り当てて画面に出す**。batから起動する通常のアプリでは
      // 既存コンソールを引き継ぐので表面化しないが、2026-07-29にフックから起動するスクリプトで露見した。
      // stdio のパイプには影響しない（窓を作らないだけ）。
      this.proc = spawn(this.exe, ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      this.proc.on("error", (e) => this._failAll(new Error("codex spawn error: " + e.message)));
      this.proc.on("exit", (code) => { this._failAll(new Error("codex app-server exited (code=" + code + ")")); this.proc = null; this.starting = null; this._loadedThreads.clear(); });
      readline.createInterface({ input: this.proc.stdout }).on("line", (l) => this._onLine(l));
      readline.createInterface({ input: this.proc.stderr }).on("line", (l) => { this.stderr = (this.stderr + "\n" + l).slice(-4000); });
      // experimentalApi: runtimeWorkspaceRoots 等の実験的フィールド/メソッドを使うため必須。
      // requestAttestation: false（attestation/generate要求は扱わない）。
      await this._call("initialize", {
        clientInfo: { name: this.clientName, title: null, version: "1.0.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      this._notify("initialized");
    })();
    return this.starting;
  }

  _onLine(line) {
    const s = line.trim(); if (!s) return;
    let m; try { m = JSON.parse(s); } catch { return; }
    if (m.id !== undefined && (("result" in m) || ("error" in m))) {       // 応答
      const p = this.pending.get(m.id);
      if (p) { this.pending.delete(m.id); clearTimeout(p.timer); m.error ? p.reject(new Error(typeof m.error === "string" ? m.error : JSON.stringify(m.error))) : p.resolve(m.result); }
      return;
    }
    if (m.id !== undefined && m.method) { this._onServerRequest(m); return; }  // server→client 要求（承認等）
    if (m.method) { this._onNotification(m); return; }                          // 通知
  }

  // item/started・item/completed を、UIがそのまま出せる形へ翻訳する。
  // 出すのは「何をしているか」の要約だけ。stdout全文は詳細折りたたみ用に別枠で持つ。
  _itemEvent(item, started) {
    const it = item || {};
    if (it.type === "commandExecution") {
      const cmd = String(it.command || "");
      return started
        ? { type: "tool_started", tool: "command", command: cmd, message: summarizeCommand(cmd) }
        : { type: "tool_finished", tool: "command", command: cmd, exitCode: it.exitCode ?? null,
            output: typeof it.aggregatedOutput === "string" ? it.aggregatedOutput : (it.output || ""),
            message: summarizeCommand(cmd) + "（完了）" };
    }
    if (it.type === "fileChange" || it.type === "patchApply") {
      const files = Array.isArray(it.changes) ? it.changes.map(c => c.path).filter(Boolean) : Object.keys(it.changes || {});
      return { type: started ? "tool_started" : "tool_finished", tool: "file",
               message: "ファイル変更" + (files.length ? "：" + files.slice(0, 3).join(", ") : "") };
    }
    if (it.type === "agentMessage" && !started && it.phase === "commentary" && it.text) {
      // モデル自身の「いま何をするか」の一言。activity として出す。
      return { type: "activity", message: String(it.text).replace(/\s+/g, " ").slice(0, 120) };
    }
    return { type: "__ignore" };
  }

  _onNotification(m) {
    const t = m.params && m.params.threadId && this.turns.get(m.params.threadId);
    if (!t) return;
    switch (m.method) {
      case "item/agentMessage/delta": if (m.params.delta) t.onEvent({ type: "delta", text: m.params.delta, itemId: m.params.itemId }); break;
      case "turn/started": t.turnId = m.params.turn?.id || t.turnId; break;
      case "thread/tokenUsage/updated": t.onEvent({ type: "usage", usage: m.params.tokenUsage }); break;
      case "turn/completed": t.onEvent({ type: "turnCompleted", turn: m.params.turn }); break;
      case "turn/failed": t.onEvent({ type: "turnFailed", error: m.params.error }); break;
      case "error": if (m.params.willRetry) t.onEvent({ type: "activity", message: codexErr(m.params.error || m.params.message) }); else t.onEvent({ type: "error", message: codexErr(m.params.error || m.params.message) }); break;
      // 実行中の見える化（2026-07-26 追加）。従来はここを捨てていたため、
      // 画面には「無言のまま止まっているように見える」時間が生まれていた。
      case "item/started":   { const e = this._itemEvent(m.params.item, true);  if (e.type !== "__ignore") t.onEvent(e); break; }
      case "item/completed": { if (m.params.item?.type === "agentMessage") t.onEvent({ type: "agentMessageCompleted", item: m.params.item }); const e = this._itemEvent(m.params.item, false); if (e.type !== "__ignore") t.onEvent(e); break; }
    }
  }

  async _onServerRequest(m) {
    const tid = m.params && (m.params.threadId || m.params.conversationId);
    const t = tid && this.turns.get(tid);
    const ask = async (req) => (t && t.onApproval) ? !!(await t.onApproval(req)) : false;
    try {
      switch (m.method) {
        case "item/commandExecution/requestApproval": {
          const ok = await ask({ kind: "command", command: m.params.command || "", cwd: m.params.cwd, reason: m.params.reason });
          this._send({ id: m.id, result: { decision: ok ? "accept" : "decline" } }); break;
        }
        case "item/fileChange/requestApproval": {
          const ok = await ask({ kind: "file_change", changes: m.params.fileChanges, reason: m.params.reason });
          this._send({ id: m.id, result: { decision: ok ? "accept" : "decline" } }); break;
        }
        case "execCommandApproval": { // v1
          const ok = await ask({ kind: "command", command: (m.params.command || []).join(" "), cwd: m.params.cwd, reason: m.params.reason });
          this._send({ id: m.id, result: { decision: ok ? "approved" : "denied" } }); break;
        }
        case "applyPatchApproval": { // v1
          const ok = await ask({ kind: "file_change", changes: m.params.fileChanges, reason: m.params.reason });
          this._send({ id: m.id, result: { decision: ok ? "approved" : "denied" } }); break;
        }
        default:
          // 未対応のserver-requestはエラー応答（サーバをハングさせない）
          this._send({ id: m.id, error: { code: -32601, message: this.clientName + ": unhandled server request " + m.method } });
      }
    } catch (e) {
      this._send({ id: m.id, error: { code: -32000, message: String(e && e.message || e) } });
    }
  }

  _send(obj) { if (!this.proc) throw new Error("codex app-server not running"); this.proc.stdin.write(JSON.stringify(obj) + "\n"); }
  _notify(method, params) { const msg = { method }; if (params !== undefined) msg.params = params; this._send(msg); }
  _call(method, params) {
    const id = this.nextId++;
    const msg = { id, method }; if (params !== undefined) msg.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.pending.delete(id)) reject(new Error("codex timeout: " + method)); }, 180000);
      this.pending.set(id, { resolve, reject, timer });
      try { this._send(msg); } catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  _failAll(e) {
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(e); } this.pending.clear();
    for (const [, t] of this.turns) { try { t.onEvent({ type: "error", message: e.message }); } catch {} }
  }

  // app-server を作り直す（現行サインイン＝auth.json を読み直させる）。
  // アカウント切替/トークン失効時に、プロセス全体を再起動せず自己回復するための要。
  async _recycle() {
    const p = this.proc;
    this.proc = null;
    this.starting = null;
    this._models = null;                 // モデルキャッシュも破棄（別アカウントの可能性）
    this._conversationModels = null;
    this._loadedThreads.clear();
    this._failAll(new Error("codex app-server recycled (re-reading current sign-in)"));
    try { if (p) { p.removeAllListeners(); p.kill(); } } catch {}
  }

  // auth 対応 RPC：401/token_revoked 等を検知したら app-server を作り直して1回だけ再試行。
  // これで「アカウント切替後の初回リクエスト」も、丸ごと再起動なしに現行サインインで通る。
  async _rpc(method, params, { allowRecycle = true } = {}) {
    await this.ensureStarted();
    try {
      return await this._call(method, params);
    } catch (e) {
      if (!isAuthError(e) || !allowRecycle) throw e;
      await this._recycle();
      await this.ensureStarted();
      try { return await this._call(method, params); }
      catch (e2) { throw isAuthError(e2) ? new Error(AUTH_MSG + "（詳細: " + (e2.message || e2) + "）") : e2; }
    }
  }

  async getAuthStatus() { return this._rpc("getAuthStatus", {}); }
  async getAccountStatus() { return this._rpc("account/read", { refreshToken: false }); }
  async getRateLimits() { return this._rpc("account/rateLimits/read"); }
  async getConversationConfig() {
    const read = await this._rpc("config/read", { includeLayers: false }, { allowRecycle: false });
    // plugins／computer_use も切る：プラグインが自分で持つ MCP（unified-computer-use の cua_repl など）は
    // mcp_servers に出てこないので、下の enabled:false では止まらない（2026-10-11）。
    // 手伝いを呼ぶ（multi_agent）・目標（goals）・絵（image_generation）・コマンド（unified_exec）も、話すだけの線には要らない
    // （呼ばれると枠を食う）。
    const config = { "features.shell_tool": false, "features.apps": false, "features.plugins": false, "features.computer_use": false,
      "features.multi_agent": false, "features.goals": false, "features.image_generation": false, "features.unified_exec": false,
      web_search: "disabled" };
    const servers = Object.entries(read.config?.mcp_servers || {});
    // RPC config overrides split flat keys differently from TOML command-line
    // quoting. Preserve each literal server name and its existing transport in
    // a nested table; change only enabled for this thread.
    // config/read includes null for unset optional fields. JSON null cannot be
    // represented in TOML overrides; omit it instead of converting it to "".
    if (servers.length) config.mcp_servers = Object.fromEntries(servers.map(([name, server]) => [name, { ...Object.fromEntries(Object.entries(server).filter(([, value]) => value != null)), enabled: false }]));
    return config;
  }
  async getModels({ refresh = false, conversationMode = false, reloadAuth = false } = {}) {
    if (refresh) { this._models = null; this._conversationModels = null; }
    if (refresh && reloadAuth) {
      this.lastConnectionRefreshDeferred = !!(this.turns.size || this.pending.size || this._activeOperations);
      if (!this.lastConnectionRefreshDeferred) await this._recycle();
    }
    const cached = conversationMode ? this._conversationModels : this._models;
    if (cached) return cached;
    const data = []; let cursor = null;
    do { const r = await this._rpc("model/list", cursor ? { cursor } : {}, { allowRecycle: !conversationMode || !(this.turns.size || this._activeOperations) }); data.push(...(r?.data || [])); cursor = r?.nextCursor || null; } while (cursor);
    const modelInfo = m => ({
      id: m.id,
      displayName: m.displayName || m.id,
      efforts: (m.supportedReasoningEfforts || []).map(e => (typeof e === "string" ? e : e.reasoningEffort)).filter(Boolean),
      defaultEffort: m.defaultReasoningEffort || null,
      isDefault: !!m.isDefault,
      // 受け取れる入力（"text" / "image" / "audio"）。古い app-server は返さない＝null（その時は絵を止めない）。
      inputModalities: Array.isArray(m.inputModalities) ? m.inputModalities : null,
    });
    // Preserve the old catalogue for legacy callers. Upgrade is a migration hint,
    // not evidence that the currently listed model is unavailable.
    this._models = data.filter(m => !m.hidden && !m.upgrade && !m.upgradeInfo).map(modelInfo);
    this._conversationModels = data.filter(m => !m.hidden).map(modelInfo);
    return conversationMode ? this._conversationModels : this._models;
  }

  // 既定モデル（サーバがisDefaultを立てたもの。無ければ先頭）。モデル未指定のアプリはこれに委ねる。
  async getDefaultModel() {
    const list = await this.getModels();
    return list.find(m => m.isDefault) || list[0] || null;
  }

  // モデル検証：一覧に無いIDは実行前に理由付きで弾く。一覧が取れない時は検証せず通す（保護層であり関所ではない）。
  // 戻り値＝解決したモデル（未指定ならサーバ既定のモデル）。effort検証用にthread単位で記憶する。
  async _validateModel(modelId, { conversationMode = false } = {}) {
    let list = null;
    try { list = await this.getModels({ conversationMode }); } catch { return null; }
    if (!list || !list.length) return null;
    if (!modelId) return list.find(m => m.isDefault) || null;
    const found = list.find(m => m.id === modelId);
    if (found) return found;
    // 表に無い＝引退・プラン変更で消えた。throwせず既定へ落とす（起動を止めない）。
    // throwすると選び直す画面にも辿り着けなくなるため。警告は lastModelWarning で拾える。
    const fallback = list.find(m => m.isDefault) || list[0] || null;
    this.lastModelWarning = "モデル『" + modelId + "』はこのアカウントでは使えません。"
      + (fallback ? fallback.id + " で動作中です。" : "") + "設定を選び直してください。";
    return fallback;
  }

  // effort検証：そのthreadのモデルが受け付けないeffortを実行前に弾く。モデル不明（resume等）や一覧未取得なら通す。
  async _validateEffort(threadId, effort) {
    if (!effort || !this._threadModels.has(threadId)) return null;
    try {
      const list = await this.getModels({ conversationMode: !!this._conversationThreads?.has(threadId) });
      const modelId = this._threadModels.get(threadId);
      const m = modelId ? list.find(x => x.id === modelId) : (list.find(x => x.isDefault) || null);
      if (!m || !m.efforts || !m.efforts.length) return null;
      if (!m.efforts.includes(effort)) return "推論レベル『" + effort + "』は " + m.id + " では使えません。使用可能: " + m.efforts.join(", ");
    } catch {}
    return null;
  }

  // 絵の検証：そのthreadのモデルが画像入力を持たないと一覧に書いてあれば、実行前に理由付きで弾く（2026-11-13）。
  // 一覧が取れない・inputModalities を返さない古い app-server なら通す（保護層であり関所ではない）。
  async _imageSupportError(threadId) {
    try {
      const list = await this.getModels({ conversationMode: !!this._conversationThreads?.has(threadId) });
      const modelId = this._threadModels.get(threadId);
      const m = modelId ? list.find(x => x.id === modelId) : (list.find(x => x.isDefault) || null);
      if (m && Array.isArray(m.inputModalities) && !m.inputModalities.includes("image")) {
        return "モデル " + m.id + " は絵を受け取れません（受け取れる入力: " + (m.inputModalities.join(", ") || "なし") + "）。";
      }
    } catch {}
    return null;
  }

  async startThread(opts, { strictSelection = false } = {}) {
    const o = { ...(opts || {}) };
    this.lastModelWarning = null;
    this._activeOperations = (this._activeOperations || 0) + 1;
    try {
    const resolved = await this._validateModel(o.model, { conversationMode: strictSelection });
    if (strictSelection && o.model && !resolved) throw new Error("Codexモデル一覧を確認できません。接続を確認してから選び直してください。");
    if (strictSelection && this.lastModelWarning) throw new Error(this.lastModelWarning.replace(/で動作中です。/, "への自動切替は行いません。"));
    // 使えないモデルが指定されていたら、既定へ差し替えて実際に送る（throwせず起動を止めない）。
    // 差し替えないまま送ると codex 側が裸の "codex error" で落ちるため、ここで必ず上書きする。
    if (this.lastModelWarning && resolved && resolved.id) o.model = resolved.id;
    // 記録を残さない会話（2026-11-13・ephemeral）：呼ぶ側が true を渡した時だけ thread/start に付ける（既定＝付けない＝今まで通り残る）。
    // app-server の schema（codex-cli 0.166）：ThreadStartParams.ephemeral ＝ boolean|null、返りの thread.ephemeral ＝
    // 「disk に materialize しない」。true 以外の値は鍵ごと落とす（null や "true" を送らない）。
    const wantEphemeral = o.ephemeral === true;
    if (!wantEphemeral) delete o.ephemeral;
    const r = await this._rpc("thread/start", o);
    const threadId = r && r.thread && r.thread.id;
    // 頼んだのに返りが ephemeral でなければ、プロンプトを送る前にここで止める（古い app-server が鍵を黙って捨てた時に、
    // 「残さないつもりで残る」を作らない）。
    if (wantEphemeral && !(r && r.thread && r.thread.ephemeral === true)) throw new Error(EPHEMERAL_REFUSED_MSG);
    if (threadId && wantEphemeral) (this._ephemeralThreads ||= new Set()).add(threadId);
    if (threadId) { this._threadModels.set(threadId, r.model || o.model || (resolved && resolved.id) || null); this._loadedThreads.add(threadId); }
    if (threadId && strictSelection) this.markConversationThread(threadId);
    return threadId;
    } finally { this._activeOperations--; }
  }
  async resumeThread(threadId, opts) { const r = await this._rpc("thread/resume", { threadId, ...(opts || {}) }); const id = r?.thread?.id || threadId; this._loadedThreads.add(id); if (r?.model || opts?.model) this._threadModels.set(id, r?.model || opts.model); return id; }
  isThreadLoaded(threadId) { return this._loadedThreads.has(threadId); }
  isEphemeralThread(threadId) { return !!this._ephemeralThreads?.has(threadId); }
  markConversationThread(threadId) { (this._conversationThreads ||= new Set()).add(threadId); }
  async interrupt(threadId, turnId = this.turns.get(threadId)?.turnId) { if (!turnId) return false; try { await this._call("turn/interrupt", { threadId, turnId }); return true; } catch { return false; } }
  async close() { await this._recycle(); }

  // 1ターン実行。delta は onEvent({type:"delta"|"error"}) で随時、完了で {ok,usage} を返す。
  // auth エラー時は app-server を作り直し、スレッドを resume して1回だけ再試行（現行サインインで通す）。
  async runTurn(args) {
    this._activeOperations = (this._activeOperations || 0) + 1;
    try {
    await this.ensureStarted();
    // 記録を残さない会話は disk に無いので、app-server を作り直した後は読み直せない（resume しても見つからない）。
    if (!this.isThreadLoaded(args.threadId)) {
      if (this.isEphemeralThread(args.threadId)) throw new Error(EPHEMERAL_GONE_MSG);
      await this.resumeThread(args.threadId);
    }
    const res = await this._runTurnOnce(args, false);
    if (res && res.authError && !res.timedOut) {
      await this._recycle();
      // 記録を残さない会話は読み直せない＝同じスレッドでの再試行はできない。サインイン切れとして返す（呼ぶ側がもう一度 run すれば新しいスレッドで通る）。
      if (this.isEphemeralThread(args.threadId)) { try { args.onEvent?.({ type: "error", text: AUTH_MSG }); } catch {} return res; }
      try { await this.resumeThread(args.threadId); } catch {}   // 作り直した app-server にスレッドを読み直させる
      return this._runTurnOnce(args, true);
    }
    return res;
    } finally { this._activeOperations--; }
  }

  // turn/completed 通知が来ないハング対策：ターン全体にタイムアウトを設ける（既定5分・env で上書き可）。
  // final=true の再試行時のみ auth エラーをUIへ friendly 表示（初回は抑止して静かにリトライ）。
  async _runTurnOnce({ threadId, text, effort, onEvent, onApproval, idleTimeoutMs, overallTimeoutMs, signal, images }, final) {
    await this.ensureStarted();
    // effortはモデルごとに使える値が違う（例: max/ultraは一部モデルのみ）。不正値は実行前に理由付きで返す。
    const effortErr = await this._validateEffort(threadId, effort);
    if (effortErr) { onEvent({ type: "error", text: effortErr }); return { ok: false, usage: null }; }
    // 絵（2026-11-13）：パスは localImage、bytes は data URL の image。絵が無ければ input は今までと同じ一つだけ。
    const input = [];
    if (Array.isArray(images) && images.length) {
      const imageErr = await this._imageSupportError(threadId);
      if (imageErr) { onEvent({ type: "error", text: imageErr }); return { ok: false, usage: null }; }
      for (const img of images) {
        if (img.path) input.push({ type: "localImage", path: img.path });
        else input.push({ type: "image", url: "data:" + img.mediaType + ";base64," + Buffer.from(img.data).toString("base64") });
      }
    }
    input.push({ type: "text", text, text_elements: [] });
    let usage = null, finalText = "";
    // ── タイムアウト設計（2026-07-26 改訂）─────────────────────────────
    // 旧：300秒の固定 overall timeout。受信箱処理のような長い作業が
    //     「作業中なのに勝手に止まる」主因だったため廃止。
    // 新：無音が続いた時だけ切る idle 方式＋任意の overall。
    //     何か動いている限り（delta・ツール開始/終了・承認要求）は切らない。
    //   idleMs    … 最後の活動から何も来ない時間の上限（既定300秒）
    //   overallMs … 全体の上限。既定は無制限（0）。長丁場を止めないため。
    //   signal    … [キャンセル] ボタン用（AbortController）
    const idleMs = Number(idleTimeoutMs ?? process.env.CODEX_IDLE_TIMEOUT_MS ?? 300000) || 0;
    const overallMs = Number(overallTimeoutMs ?? process.env.CODEX_OVERALL_TIMEOUT_MS ?? 0) || 0;
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let finishTurn, stopRequested = false;

    const finished = new Promise((resolve) => {
      let settled = false;
      let idleTimer = null, overallTimer = null;
      const clearAll = () => { clearTimeout(idleTimer); clearTimeout(overallTimer); if (signal) signal.removeEventListener?.("abort", onAbort); };
      const done = (r) => { if (settled) return; settled = true; stopRequested = !!(r.cancelled || r.timedOut); clearAll(); resolve({ ...r, finalText, model: this._threadModels.get(threadId) || null }); };
      finishTurn = done;

      // 活動があるたびに idle の砂時計を倒し直す。これが「止まっていない」の判定。
      const bump = () => {
        if (settled) return;
        lastActivityAt = Date.now();
        if (!idleMs) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          onEvent({ type: "error", text: `Codexからの応答が${Math.round(idleMs / 1000)}秒間ありません（作業が止まっている可能性）` });
          try { this.interrupt(threadId); } catch {}
          done({ ok: false, usage, timedOut: true, reason: "idle" });
        }, idleMs);
      };
      if (overallMs) {
        overallTimer = setTimeout(() => {
          onEvent({ type: "error", text: `全体の上限時間（${Math.round(overallMs / 1000)}秒）に達したため中断しました` });
          try { this.interrupt(threadId); } catch {}
          done({ ok: false, usage, timedOut: true, reason: "overall" });
        }, overallMs);
      }

      const onAbort = () => {
        onEvent({ type: "cancelled", text: "ユーザーが中断しました" });
        try { this.interrupt(threadId); } catch {}
        done({ ok: false, usage, cancelled: true });
      };
      bump();
      if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener?.("abort", onAbort, { once: true }); }

      const fail = (raw) => {
        if (isAuthError(raw)) { if (final) onEvent({ type: "error", text: AUTH_MSG }); done({ ok: false, usage, authError: true }); }
        else { onEvent({ type: "error", text: codexErr(raw) }); done({ ok: false, usage }); }
      };
      this.turns.set(threadId, {
        turnId: null,
        // 承認要求も「活動」。人待ちの間に idle で切らないよう砂時計を倒す。
        onApproval: async (req) => {
          if (settled) return false;
          bump();
          onEvent({ type: "waiting_for_user", command: req?.command || "", reason: req?.reason || "" });
          const r = await (onApproval || (async () => false))(req);
          bump();
          return r;
        },
        onEvent: (ev) => {
          if (settled) return;
          bump();
          if (ev.type === "delta") onEvent(ev);
          else if (ev.type === "usage") usage = ev.usage;
          else if (ev.type === "agentMessageCompleted") { if (ev.item.phase !== "commentary") finalText = ev.item.text || ""; onEvent(ev); }
          else if (ev.type === "turnCompleted") {
            const status = ev.turn?.status;
            if (status === "failed") fail(ev.turn?.error);
            else if (status === "interrupted") done({ ok: false, usage, cancelled: true });
            else done({ ok: true, usage });
          }
          else if (ev.type === "turnFailed") fail(ev.error);
          else if (ev.type === "error") fail(ev.message);
          else onEvent(ev);   // tool_started / tool_finished / activity 等はそのまま上へ流す
        },
      });
    });
    this._lastActivity = () => lastActivityAt;
    if (signal?.aborted) return finished;
    try {
      const turnParams = { threadId, input };
      if (effort) turnParams.effort = effort; // 推論レベル（low/medium/high/xhigh）
      const starting = this._call("turn/start", turnParams);
      const outcome = await Promise.race([starting.then(started => ({ started })), finished.then(result => ({ result }))]);
      if ("result" in outcome) {
        // Return cancellation promptly even if turn/start has not replied yet.
        // Its RPC timer remains bounded, and a late turn ID is interrupted.
        starting.then(started => { if (stopRequested) return this.interrupt(threadId, started?.turn?.id); }).catch(() => {});
        this.turns.delete(threadId);
        return outcome.result;
      }
      const started = outcome.started;
      const active = this.turns.get(threadId);
      if (active) active.turnId = started?.turn?.id || active.turnId;
      // Abort can arrive while turn/start is awaiting its reply.
      if (stopRequested || signal?.aborted) await this.interrupt(threadId, started?.turn?.id);
    } catch (e) {
      this.turns.delete(threadId);
      finishTurn?.({ ok: false, usage, authError: isAuthError(e) });
      if (isAuthError(e)) { if (final) onEvent({ type: "error", text: AUTH_MSG }); return finished; }
      throw e;
    }
    const res = await finished;
    this.turns.delete(threadId);
    return res;
  }
}

function codexErr(error) {
  if (!error) return "Codex turn failed";
  if (typeof error === "string") return error;
  return error.message || JSON.stringify(error);
}

// UIへ出す統一メッセージ（アカウント切替/トークン失効で再試行しても駄目だった時）。
export const AUTH_MSG = "Codexのサインインが切れています（トークン失効・アカウント切替）。`codex login` で現在使うアカウントにサインインし直してください。";

// 記録を残さない会話（ephemeral）の二つの断り。
export const EPHEMERAL_REFUSED_MSG = "この Codex は『記録を残さない』指定（ephemeral）を受け付けませんでした。プロンプトは送っていません。";
export const EPHEMERAL_GONE_MSG = "記録を残さない会話は、Codex を作り直した後は続けられません（disk に無いため）。新しい会話で呼び直してください。";

// auth 系エラー判定：現行サインインの読み直しで回復しうる失敗か。
// 401/403、token_revoked、invalidated oauth、invalid_grant、not logged in 等を拾う。
function isAuthError(e) {
  const s = String((e && (e.message || e.text)) || e || "").toLowerCase();
  return /\b401\b|\b403\b|unauthorized|forbidden|token_revoked|invalidated oauth|oauth token|invalid[_ ]?grant|expired token|not logged in|logged out|please (re-?)?log/.test(s);
}

// 長寿命シングルトン（1プロセス1インスタンス）。clientName を渡せる：getCodexServer("PeopleForge") 等。
let _instance = null;
export function getCodexServer(opts) { if (!_instance) _instance = new CodexAppServer(opts); return _instance; }
