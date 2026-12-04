// llm-settings.js — LLM設定（プロバイダ / モデル / 推論レベル）の状態管理
//
// 役割：アプリに「プロバイダ・モデル・推論レベルを選ばせる設定項目」をドロップインで足すための土台。
//   これが setup-gate.js（初回セットアップの関所）の相棒。関所を通した後の「日常の設定」を受け持つ。
//
// 【思想】setup-gate と同じ：UIは持たない。状態と一覧を返すだけ。描画（設定パネル）はアプリの責務。
//   ただし setup-gate が「プロバイダを知らない芯」なのに対し、こちらは複数プロバイダの束ね役なので
//   bridge ファクトリ（codex/claude）は知っている。プロバイダ固有の知識は各ブリッジに閉じたまま。
//
// 公開IF: createLlmSettings({ cwd, statePath?, defaultProvider? })
//   -> { providers(), current(), set(patch), listModels(), bridge() }
//   bridge() は「今の設定を焼き込んだブリッジ」。SetupGate の診断にも runOnce にも、これを渡す。
import fs from "node:fs";
import path from "node:path";
import { codexBridge } from "./codex/adapter.js";
import { claudeBridge } from "./claude/adapter.js";

// 対応プロバイダ。増やすときはここに1行足すだけ（ブリッジが listModels/runOnce 契約を満たせば）。
const FACTORIES = { codex: codexBridge, claude: claudeBridge };

export function createLlmSettings({ cwd = process.cwd(), statePath = null, defaultProvider = "codex" } = {}) {
  const initProvider = FACTORIES[defaultProvider] ? defaultProvider : "codex";
  let state = { provider: initProvider, model: null, effort: null };

  // 永続化（任意）。前回の選択を復元する。壊れていたら既定に戻す（関所化しない）。
  if (statePath && fs.existsSync(statePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (saved && FACTORIES[saved.provider]) state = { provider: saved.provider, model: saved.model || null, effort: saved.effort || null };
    } catch { /* 破損は無視して既定 */ }
  }
  function save() {
    if (!statePath) return;
    try { fs.mkdirSync(path.dirname(statePath), { recursive: true }); fs.writeFileSync(statePath, JSON.stringify(state, null, 2)); } catch {}
  }

  // 今の設定を焼き込んだブリッジ。呼ぶたび作る（設定変更を次のターンに即反映するため）。
  function bridge() {
    const make = FACTORIES[state.provider] || codexBridge;
    return make({ cwd, model: state.model || undefined, effort: state.effort || undefined });
  }

  return {
    // 選べるプロバイダ一覧（id + 表示名）。パネルのプロバイダ▼用。
    providers() {
      return Object.keys(FACTORIES).map(id => ({ id, displayName: FACTORIES[id]({ cwd }).displayName }));
    },
    // 現在の設定（provider/model/effort）。
    current() { return { ...state }; },
    // 設定変更。provider を変えたら model/effort はリセット（別プロバイダの値は無効なため）。
    set(patch = {}) {
      if (patch.provider && FACTORIES[patch.provider] && patch.provider !== state.provider) {
        state.provider = patch.provider; state.model = null; state.effort = null;
      }
      if ("model" in patch) state.model = patch.model || null;
      if ("effort" in patch) state.effort = patch.effort || null;
      save();
      return { ...state };
    },
    // 今のプロバイダで選べるモデル（＋各モデルの推論レベル efforts）。パネルのモデル▼/推論レベル▼用。
    async listModels() {
      const b = FACTORIES[state.provider]({ cwd });
      return typeof b.listModels === "function" ? await b.listModels() : [];
    },
    bridge,
  };
}
