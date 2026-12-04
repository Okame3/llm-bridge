// index.js — アプリが触る唯一の入口
//
//   const llm = createLLM({ from: import.meta.url });
//
//   llm.gate                              … セットアップ診断（CLI導入/ログイン/モデル取得）
//   llm.settings                          … 選択肢の提示と選択の保存
//   llm.usage()                           … 枠の使用率
//   llm.run({ prompt, cwd, profile })     … 1ターン投げる
//   llm.run({ prompt, images: [png] })    … 絵を添えて投げる（2026-11-13・images.js）
//   llm.session()                         … 多ターン（現状 StoryForge のみ必要）
//
//   createLLM({ from, ledger: { path, name } }) … 使った量を一 run 一行で残す使用量ログ（2026-11-13・ledger.js）
//   provider "anthropic-api"（agent-settings.json で選んだ時だけ）… Anthropic API の従量の道（2026-11-13 午後・api/）
//     llm.estimate({ prompt, maxOutputTokens }) … 呼ぶ前の上限側の見積もり（maxUsd）。run の返り値に costUsd（usage ×料金表）。
//     鍵は LLMBRIDGE_ANTHROPIC_API_KEY を adapter の中だけで読む。料金表は api/prices.js の一か所だけ。
//   createLLM({ from, codex: { ephemeral: true } }) … Codex に会話の記録（利用者の .codex\sessions）を残させない（2026-11-13 夕）
//     agent-settings.json に "codex": { "ephemeral": true } でも同じ。true の時だけ効く。codex の道だけの話（claude の道には効かない）。
//   どれも渡さなければ、今までと全く同じ動き。
//   import { safeExit } … 呼んだ後に終わる時は process.exit(code) の代わりに `return safeExit(code)`（2026-11-14・exit.js）
//     Windows の node は fetch の応答の直後に process.exit() すると落ちる（0xC0000409）。300 ミリ秒待ってから終わる。
//
// 芯：アプリはプロバイダもモデルも推論レベルも「知らない」。渡すのは from と cwd と場面名だけ。

import { resolveAppRoot } from "./app-root.js";
import { loadSettings, saveSettings, effortFor, PROVIDERS } from "./settings-store.js";
import { recordFailure, recentFailures, onFailure } from "./log.js";
import { createSetupGate, STATES } from "./gate.js";
import { createApproval } from "./approval.js";
import { codexBridge } from "./codex/adapter.js";
import { claudeBridge } from "./claude/adapter.js";
import { getCodexServer } from "./codex/engine.js";
import { getClaudeModels, getDefaultClaudeModel, validateClaudeModel } from "./claude/models.js";
import { resolveLedger, writeLedger, ledgerRow } from "./ledger.js";
import { hasImages, normalizeImages } from "./images.js";
import { apiBridge, API_PROVIDER_ID, DEFAULT_MAX_OUTPUT_TOKENS } from "./api/adapter.js";

// anthropic-api は設定画面の選択肢（PROVIDERS）には出さない＝今のアプリの画面は変わらない。agent-settings.json に書いた時だけ動く。
const FACTORIES_SHARED = { codex: codexBridge, claude: claudeBridge, [API_PROVIDER_ID]: apiBridge };

// 従量の道だけが返す物（adapter が返さなければ足さない＝今の codex／claude の返り値は変わらない）
// httpStatus・errorType・errorKind（2026-11-15）＝API が断った時の番号と種類（API の文・鍵は入らない）。使用量ログに番号を残すため
const METERED_KEYS = ["costUsd", "costBasis", "costDetail", "requestId", "billing", "stopReason", "httpStatus", "errorType", "errorKind"];
const meteredExtras = (r) => { const o = {}; if (r) for (const k of METERED_KEYS) if (r[k] !== undefined) o[k] = r[k]; return o; };

// 失敗の分類。アプリが自前で getRateLimits を叩いて判定していた処理（4アプリ）をここへ集約する。
async function classifyFailure(provider, errText) {
  const t = String(errText || "");
  // 絵を受け取れない（codex でモデルが画像入力を持たない時など）。下の auth の判定より先に見る。
  if (/絵を受け取れません/.test(t)) return { reason: "images_unsupported", message: t };
  if (/タイムアウト|timed?\s*out|timeout/i.test(t)) return { reason: "timeout", message: t || "応答がありませんでした" };
  if (/サインイン|401|unauthor|token_invalid|not logged in|login/i.test(t)) {
    return { reason: "auth", message: t || "サインインが切れています。ログインし直してください。" };
  }
  if (provider === "codex") {
    // 枠切れは本文に出ないことがあるので実測する（G検定・AIImpactRadar が各自やっていた処理）
    try {
      const p = (await getCodexServer().getRateLimits())?.rateLimits?.primary;
      if (p && p.usedPercent >= 100) {
        const at = p.resetsAt ? new Date(p.resetsAt * 1000).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" }) : "しばらく後";
        return { reason: "rate_limited", message: `利用枠を使い切っています（${at}頃に回復）` };
      }
    } catch { /* 判定できなければ error に落とす */ }
  }
  return { reason: "error", message: t || "不明なエラー" };
}

// _bridgeFactories は試験用の差し込み口（作り物の adapter を足す）。アプリは使わない。
export function createLLM({ from, via = "app", conversationMode: conversationModeDefault = false, sdkRoot, claudeExecutable, ledger: ledgerOption, codex: codexOption, _bridgeFactories } = {}) {
  const app = resolveAppRoot(from);
  let settings = loadSettings(app.settingsPath);
  const FACTORIES = _bridgeFactories ? { ...FACTORIES_SHARED, ..._bridgeFactories } : FACTORIES_SHARED;
  // 使用量ログ：createLLM に渡した物 → agent-settings.json の "ledger" の順。どちらも無ければ null＝何も書かない。
  const ledger = resolveLedger(ledgerOption ?? settings.ledger, { root: app.root, fallbackName: via !== "app" ? via : app.clientName });
  // 記録を残さない（codex の道だけ）：createLLM に渡した物 → agent-settings.json の "codex": { "ephemeral": true } の順。
  // true の時だけ効く（既定＝今まで通り Codex が会話の記録を残す）。設定は後から変わりうるので、呼ぶ時に読む。
  const codexEphemeral = () => (codexOption?.ephemeral ?? settings.codex?.ephemeral) === true;
  const warnings = [];  // モデル引退などの非致命的な通知。設定パネルが拾う。
  // 承認層。自動許可のリストは設定ファイル由来（アプリ固有の値）。
  // 画面が繋がっていなければ ask は即 false を返す＝今の全アプリの挙動（拒否）と同じ。
  const approval = createApproval({ autoAllow: settings.autoAllow });
  const conversationBridges = new Map();

  // 共有が知らないプロバイダ（アプリ独自の "mock" 等）は既定へ落として警告する。
  // 通常アプリはその手前で自分の分岐に入るのでここには来ない。
  const bridgeFor = (provider) => {
    if (!FACTORIES[provider]) {
      noteWarning(`プロバイダ『${provider}』は共有ブリッジにありません。codex で動作します。`);
      return codexBridge({ cwd: app.root, appRoot: app.root });
    }
    if (conversationModeDefault && conversationBridges.has(provider)) return conversationBridges.get(provider);
    const bridge = FACTORIES[provider]({ cwd: app.root, appRoot: app.root, conversationMode: conversationModeDefault, sdkRoot, executable: provider === "claude" ? claudeExecutable : undefined });
    if (conversationModeDefault) conversationBridges.set(provider, bridge);
    return bridge;
  };

  function noteWarning(w) {
    if (!w) return;
    if (!warnings.includes(w)) { warnings.push(w); console.warn("[LLM設定] " + w); }
  }

  // 選んだモデルが選択肢に無ければ既定へ落とす（throwしない）。Codex側は engine が同じ扱いをする。
  function resolveModel(provider) {
    const chosen = settings.models?.[provider] || null;
    if (provider !== "claude") return chosen;
    const { model, warning } = validateClaudeModel(chosen);
    noteWarning(warning);
    return model ? model.id : null;
  }

  async function runTurn({ prompt, system, cwd, profile, provider, model, effort, onDelta, onEvent, threadId, workspaceRoots, onThread, idleTimeoutMs, overallTimeoutMs, signal, conversationMode = conversationModeDefault, images, maxOutputTokens }) {
    const startedAt = Date.now();
    const p = provider || settings.provider;
    const useModel = model !== undefined ? model : (conversationMode ? settings.models?.[p] || null : resolveModel(p));
    const useEffort = effort !== undefined ? effort : effortFor(settings, p, profile);
    const effortMetadata = { requestedEffort: useEffort ?? null, effectiveEffort: null, effortVerified: false };
    const bridge = bridgeFor(p);
    // 出力の上限（従量の道だけが使う）。渡されず設定ファイルの api.maxOutputTokens も無ければ adapter の既定。無い時は adapter に鍵ごと渡さない
    const maxOut = maxOutputTokens ?? (p === API_PROVIDER_ID ? settings.api?.maxOutputTokens : undefined);
    const withImages = hasImages(images);
    let imageCount = 0;
    // 使用量ログ（渡された時だけ）。中身（プロンプト・返事・エラー文）は書かない。書けなくても run の結果は変えない。
    const note = (status, { model: m, usage, cost, reason, extra } = {}) => {
      if (!ledger) return;
      try {
        writeLedger(ledger, ledgerRow({ ledger, client: app.clientName, via, provider: p, model: m || useModel, status, reason, usage, cost, startedAt, images: imageCount, extra }));
      } catch { /* 使用量ログの失敗で本の仕事を落とさない */ }
    };
    try {
      if (conversationMode && !FACTORIES[p]) throw new Error(`プロバイダ『${p}』は利用できません。接続先を選び直してください。`);
      // 絵：受け取れない接続先は黙って捨てずに断る。形の分からない絵も断る。
      let imgs = null;
      if (withImages) {
        if (!bridge.acceptsImages) {
          const f = { reason: "images_unsupported", message: `この接続先（${bridge.id || p}）は絵を受け取れません。` };
          recordFailure({ client: app.clientName, via, provider: p, model: useModel, ...f });
          note("failed", { reason: f.reason });
          return { ok: false, text: "", model: useModel, threadId: null, ...f, ...effortMetadata };
        }
        try { imgs = normalizeImages(images); } catch (e) {
          const f = { reason: "bad_image", message: e.message };
          recordFailure({ client: app.clientName, via, provider: p, model: useModel, ...f });
          note("failed", { reason: f.reason });
          return { ok: false, text: "", model: useModel, threadId: null, ...f, ...effortMetadata };
        }
        imageCount = imgs.length;
      }
      const r = await bridge.runOnce({
        prompt, system, onDelta, onEvent, model: useModel, effort: useEffort,
        idleTimeoutMs, overallTimeoutMs, signal,
        cwd: cwd || app.root, clientName: app.clientName, threadId, workspaceRoots, onThread,
        sandbox: "workspace-write", approvalPolicy: "on-request",
        onApproval: approval.onApproval, canUseTool: approval.canUseTool,
        conversationMode,
        ...(imgs ? { images: imgs } : {}),
        ...(maxOut != null ? { maxOutputTokens: maxOut } : {}),
        // 記録を残さない：codex の adapter にだけ、望んだ時だけ渡す（ほかの adapter・望まない時は鍵ごと渡さない）。
        ...(bridge.id === "codex" && codexEphemeral() ? { ephemeral: true } : {}),
      });
      const mx = meteredExtras(r);
      if (r && r.ok === false) {
        // ユーザーが押した [キャンセル] は失敗ではない。ログにも残さない。
        if (r.cancelled) {
          note("cancelled", { model: r.model, usage: r.usage, cost: r.cost, reason: "cancelled", extra: mx });
          return { ok: false, cancelled: true, text: r.text || "", model: r.model || useModel,
                   threadId: r.threadId || null, reason: "cancelled", message: "中断しました",
                   usage: r.usage || null, cost: r.cost ?? null, ...mx, ...effortMetadata };
        }
        const f = await classifyFailure(p, r.error || r.text);
        recordFailure({ client: app.clientName, via, provider: p, model: useModel, ...f });
        note(r.timedOut || f.reason === "timeout" ? "timeout" : "failed", { model: r.model, usage: r.usage, cost: r.cost, reason: r.timedOut ? `timeout:${r.timedOut}` : f.reason, extra: mx });
        return { ok: false, text: r.text || "", model: r.model || useModel, threadId: r.threadId || null, cancelled: !!r.cancelled,
                 usage: r.usage || null, cost: r.cost ?? null, ...mx, ...f, ...effortMetadata };
      }
      // Codex側で引退モデルに当たっていたら警告を拾う
      if (p === "codex") { try { noteWarning(getCodexServer().lastModelWarning); } catch {} }
      note("ok", { model: r.model, usage: r.usage, cost: r.cost, extra: mx });
      return {
        ok: true, text: r.text, finalText: r.finalText ?? r.text, model: r.model || useModel, threadId: r.threadId || null,
        usage: r.usage || null, cost: r.cost ?? null, rate: r.rate || null,
        reason: null, message: null,
        ...mx,
        ...effortMetadata,
      };
    } catch (e) {
      const f = await classifyFailure(p, e && e.message);
      recordFailure({ client: app.clientName, via, provider: p, model: useModel, ...f });
      note(f.reason === "timeout" ? "timeout" : "failed", { reason: f.reason });
      return { ok: false, text: "", model: useModel, ...f, ...effortMetadata };
    }
  }

  return {
    client: app.clientName,
    root: app.root,
    settingsPath: app.settingsPath,

    gate: createSetupGate({ bridge: bridgeFor(settings.provider) }),
    STATES,
    async diagnose(provider = settings.provider) {
      if (!FACTORIES[provider]) return { ready: false, state: STATES.UNKNOWN, message: "接続先を選び直してください。" };
      const gate = createSetupGate({ bridge: bridgeFor(provider) });
      const state = await gate.check();
      const message = state === STATES.READY ? "ログインを確認しました。返答生成は接続確認で検証できます。" : state === STATES.CLI_MISSING ? "接続先のCLIが見つかりません。" : state === STATES.NOT_SIGNED_IN ? "接続先のCLIへのログインが必要です。" : "接続状態を確認できませんでした。";
      const refreshDeferred = provider === "codex" && !!getCodexServer().lastConnectionRefreshDeferred;
      return { ready: state === STATES.UNKNOWN ? null : state === STATES.READY, state, message, refreshDeferred };
    },

    settings: {
      // 選択肢＝プロバイダとアカウントの事実。アプリは一覧を持たない（思想③）
      providers: () => PROVIDERS.map(id => ({ id, displayName: FACTORIES[id]({ cwd: app.root, appRoot: app.root }).displayName })),
      async listModels(provider, options = {}) {
        const p = provider || settings.provider;
        try { return await bridgeFor(p).listModels(options); } catch (e) { if (conversationModeDefault) noteWarning(e.message); return []; }
      },
      current: () => JSON.parse(JSON.stringify(settings)),
      set(patch = {}) {
        const next = { ...settings };
        // 共有が知る2つに加え、アプリ独自の値も受ける（StandForge の "mock" 等）。
        // UIが出す選択肢は providers() の2つだけなので、画面から独自値は入らない。
        if (patch.provider && typeof patch.provider === "string") next.provider = patch.provider;
        if (patch.models) next.models = { ...next.models, ...patch.models };
        if (patch.effort) next.effort = { ...next.effort, ...patch.effort };
        if (patch.autoAllow) next.autoAllow = patch.autoAllow;
        settings = saveSettings(app.settingsPath, next);
        approval.setAutoAllow(settings.autoAllow);
        return this.current();
      },
      warnings: () => warnings.slice(),
      failures: (n) => recentFailures(n),
      onFailure,
    },

    async usage() {
      const p = settings.provider;
      const out = { provider: p, model: settings.models?.[p] || null, windows: [], purse: p === "codex" ? "ChatGPT定額枠" : p === API_PROVIDER_ID ? "Anthropic API（従量）" : "Claude定額枠" };
      if (p === API_PROVIDER_ID) { out.note = "従量の道に枠はありません。使った額は run の costUsd と使用量ログで見ます。"; return out; }
      if (p !== "codex") { out.note = "Claudeは枠使用率を取得する口がありません。"; return out; }
      try {
        const raw = await getCodexServer().getRateLimits();
        out.raw = raw;                       // 生形が要るアプリ向け（LoreForgeは {rateLimits:{...}} を直接読む）
        const rl = raw?.rateLimits || {};
        if (rl.primary) out.windows.push({ label: "5時間枠", percent: rl.primary.usedPercent, resetsAt: rl.primary.resetsAt });
        if (rl.secondary) out.windows.push({ label: "週間枠", percent: rl.secondary.usedPercent, resetsAt: rl.secondary.resetsAt });
      } catch (e) { out.error = e.message; }
      return out;
    },

    approval,

    // Claudeのモデル表の更新確認。Codexは getModels() が動的取得するため対象外。
    // 公式ドキュメント1枚を取ってきてID列を写す「抽出」であって、検索して書かせる「生成」ではない。
    // 反映は人が差分を見て決める（公式ページには定額プランで使えるかが書かれていないため）。
    async refreshModels() {
      if (settings.provider !== "claude") {
        return { changed: false, message: "Codexはモデル一覧を自動取得するため、更新の確認は不要です。" };
      }
      return { changed: false, message: "モデル一覧の更新確認は未実装です（段5で接続）。" };
    },

    run: (args = {}) => runTurn(args),

    // 呼ぶ前の見積もり（従量の道だけ）。{ ok, model, inputTokens, inputMethod, maxOutputTokens, maxUsd, basis:"estimate-upper", prices }
    // 定額の道（codex／claude）は値段が無いので ok:false・reason "estimate_unsupported"。**見積もりは請求の確定値ではない。**
    async estimate({ prompt, system, images, provider, model, maxOutputTokens } = {}) {
      const p = provider || settings.provider;
      const bridge = FACTORIES[p] ? bridgeFor(p) : null;
      if (!bridge || typeof bridge.estimate !== "function") return { ok: false, provider: p, reason: "estimate_unsupported", message: "この接続先は従量ではないので見積もりがありません。" };
      let imgs = null;
      if (hasImages(images)) { try { imgs = normalizeImages(images); } catch (e) { return { ok: false, provider: p, reason: "bad_image", message: e.message }; } }
      const useModel = model !== undefined ? model : (settings.models?.[p] || null);
      const maxOut = maxOutputTokens ?? settings.api?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
      try { return await bridge.estimate({ prompt, system, images: imgs, model: useModel, maxOutputTokens: maxOut }); }
      catch { return { ok: false, provider: p, reason: "error", message: "見積もりに失敗しました" }; }
    },

    // 従量の道か（呼ぶ側の予算管理が「通すべき呼び出しか」を知る口）
    metered(provider = settings.provider) { return !!FACTORIES[provider] && !!bridgeFor(provider).metered; },

    // この接続先が run の images を受け取れるか（先に分かる口）。受け取れない時に images を渡すと
    // run は ok:false・reason "images_unsupported" で返す（黙って捨てない）。
    // codex はモデルごとに違うことがあり、ここで true でも run が同じ理由で断ることがある。
    acceptsImages(provider = settings.provider) {
      return !!FACTORIES[provider] && !!bridgeFor(provider).acceptsImages;
    },

    // 使用量ログの置き場と名（渡されていなければ null）
    ledger: ledger ? { ...ledger } : null,

    // Codex に会話の記録を残させない指定が入っているか（codex の道で run する時に効く。claude／API の道には関係しない）
    get codexEphemeral() { return codexEphemeral(); },

    // 多ターン。threadId を保持して同じ会話を継ぎ足す（現状 StoryForge のみ必要）。
    session() {
      let threadId = null;
      return {
        get id() { return threadId; },
        resume(id) { threadId = id || null; },
        async send(args = {}) {
          const r = await runTurn({ ...args, threadId });
          if (r.threadId) threadId = r.threadId;
          return r;
        },
      };
    },
  };
}

export { STATES } from "./gate.js";
export { getClaudeModels, getDefaultClaudeModel };
// 安全に終わる口（2026-11-14）：fetch の直後に process.exit() すると Windows の node が落ちる地雷を、待ってから終わって避ける。訳＝exit.js
export { safeExit, SAFE_EXIT_WAIT_MS } from "./exit.js";
