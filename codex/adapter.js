// bridge-codex.js — SetupGate 用 Codex アダプタ
//
// Codex（ChatGPT定額）ブリッジを、SetupGate が要る形＋アプリが要る runOnce にまとめる。
// Codex固有の知識は CodexBridge の正本に隔離済み。ここはその薄い橋渡しだけ。
//
// 公開IF: codexBridge() -> アダプタ（診断3つ＋メタ＋runOnce）
import fs from "node:fs";
import { getCodexServer, resolveCodexExe } from "./engine.js";

export function codexBridge(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const model = opts.model || null;   // null=サーバ既定に委ねる
  const effort = opts.effort || null;

  return {
    id: "codex",
    displayName: "Codex",
    // run の images を受け取れる（app-server の turn/start が localImage・image を受ける・2026-11-13 に schema で確認）。
    // ただしモデルが画像入力を持たない時は engine が「絵を受け取れません」で断る。
    acceptsImages: true,
    installBat: "Codexを入れる.bat",
    loginBat: "Codexにログイン.bat",

    // ①：resolveCodexExe は最後の手段で文字列 "codex"（PATH頼み）を返す。
    // 実体パスが取れた時だけ「入っている」と判定＝取れなければインストール導線を出す（保守的）。
    async cliPresent() {
      const exe = resolveCodexExe();
      return exe !== "codex" && fs.existsSync(exe);
    },

    // ②：getAuthStatus は authMethod で判定。null=未ログイン。"chatgpt"=定額サインイン。
    async signedIn() {
      try {
        const auth = await getCodexServer().getAuthStatus();
        return !!(auth && auth.authMethod != null);
      } catch {
        return false; // 認証切れ等はサインイン導線へ寄せる
      }
    },

    // ③：一覧が1件でも取れれば OK。取れなければ throw させて芯側で素通しさせる。
    async modelsAvailable() {
      const list = await getCodexServer().getModels();
      if (!Array.isArray(list) || list.length === 0) throw new Error("no models");
      return true;
    },

    // 設定UI用：選べるモデル＋各モデルの推論レベル(efforts)を返す。取れなければ空配列（＝パネルは既定に委ねる）。
    async listModels(options = {}) {
      try {
        const list = await getCodexServer().getModels({ ...options, conversationMode: !!opts.conversationMode, reloadAuth: !!opts.conversationMode && !!options.refresh });
        return (list || []).map(m => ({
          id: m.id, displayName: m.displayName || m.id,
          efforts: m.efforts || [], defaultEffort: m.defaultEffort || null, isDefault: !!m.isDefault,
        }));
      } catch { return []; }
    },

    // アプリ用：1ターン投げて返答を返す。deltaはonDeltaで随時。
    // 呼び出しごとに cwd / clientName / 権限 / threadId を受ける（入口 index.js が渡す）。
    // threadId を渡せば同じ会話を継ぎ足す（多ターン）。返り値に threadId を含める。
    async runOnce({
      prompt, system, onDelta, onEvent, model: mArg, effort: eArg,
      cwd: cwdArg, clientName, threadId: tid, workspaceRoots, onThread,
      sandbox = "workspace-write", approvalPolicy = "on-request", onApproval,
      idleTimeoutMs, overallTimeoutMs, signal,
      conversationMode = opts.conversationMode || false,
      images,
      ephemeral,
    } = {}) {
      const useModel = mArg || model;
      const useEffort = eArg || effort;
      const codex = getCodexServer(clientName || undefined);
      let threadId = tid || null;
      if (!threadId) {
        const startOpts = { cwd: cwdArg || cwd, sandbox: conversationMode ? "read-only" : sandbox, approvalPolicy: conversationMode ? "never" : approvalPolicy };
        if (conversationMode) startOpts.config = await codex.getConversationConfig();
        if (useModel) startOpts.model = useModel;
        // system プロンプトは thread 単位。Codexでは developerInstructions が受け口。
        if (system) startOpts.developerInstructions = system;
        // 書き込みを許すフォルダ。cwd の外に書かせたい時だけ指定する
        // （StoryForge の GM は cwd に加えて 正史/受信箱 にだけ追記できる、等）。
        if (Array.isArray(workspaceRoots) && workspaceRoots.length) startOpts.runtimeWorkspaceRoots = workspaceRoots;
        // 記録を残さない（2026-11-13）：true の時だけ付ける。Codex は会話の記録（利用者の .codex\sessions）を書かない。
        // 新しい会話を立てる時だけ効く（threadId を渡した続きは、その会話が立った時のまま）。
        if (ephemeral === true) startOpts.ephemeral = true;
        threadId = await codex.startThread(startOpts, { strictSelection: conversationMode });
      }
      // スレッドが立った時点で知らせる。会話の続きを保存するアプリ（StoryForge）は
      // 応答を待たずにこのIDを控える必要があるため。
      onThread?.(threadId);
      if (conversationMode) codex.markConversationThread(threadId);
      let text = "", errText = null;
      const res = await codex.runTurn({
        threadId, text: prompt, effort: useEffort,
        idleTimeoutMs, overallTimeoutMs, signal,
        ...(Array.isArray(images) && images.length ? { images } : {}),
        onApproval: onApproval || (async () => false),
        onEvent: (ev) => {
          if (ev.type === "delta") { text += ev.text; if (!conversationMode) onDelta?.(ev.text); }
          else if (ev.type === "agentMessageCompleted") { if (conversationMode && ev.item.phase !== "commentary") onDelta?.(ev.item.text || ""); }
          else if (ev.type === "error") errText = ev.text;
          // 実行中の見える化（tool_started / tool_finished / activity / waiting_for_user / cancelled）。
          // 画面を持つアプリはこれを activity feed に流す。持たないアプリは無視してよい。
          else onEvent?.(ev);
        },
      });
      const ok = res?.ok !== false;
      return { ok, text: conversationMode ? (res?.finalText || "").trim() : (ok ? text.trim() : text), finalText: res?.finalText || "", error: errText, model: res?.model || useModel || null, threadId,
               usage: res?.usage || null, cancelled: !!res?.cancelled,
               ...(res?.timedOut ? { timedOut: res.reason || "timeout" } : {}),
               requestedEffort: useEffort || null, effectiveEffort: null, effortVerified: false };
    },
  };
}
