// settings-store.js — 設定ファイルの器（読み書き・形式・既定・破損時の扱い）【LLMBridge 内部】
//
// 思想②「値と器を分ける」：
//   器（この形式・読み書き・壊れた時の扱い）＝共有側が1つだけ持つ
//   値（どのプロバイダ／モデル／推論レベルを選んだか）＝各アプリの設定ファイル
// 現状8アプリが同型の loadSettings を各自で実装している。それをここへ集約する。
//
// 形式（全アプリ共通・固定名 agent-settings.json）：
//   {
//     "provider": "codex",
//     "models": { "codex": null, "claude": null },
//     "effort":  { "codex": { "default": null }, "claude": { "default": null } },
//     "autoAllow": []
//   }
// effort は常に「場面名→値」のオブジェクト。スカラーとの型揺れを作らない。
// 場面を使い分けるのは現状 StandForge のみ（interviewer/repair/turn/stand）。

import fs from "node:fs";
import path from "node:path";

export const PROVIDERS = ["codex", "claude"];
// 画面の選択肢には出さないが、設定ファイルに書けば使える接続先（2026-11-13・Anthropic API の従量の道）。
// 設定ファイルに書いてある時だけ models／effort の欄を残す（書いていないアプリの設定ファイルは今までと一字も変わらない）。
export const EXTRA_PROVIDERS = ["anthropic-api"];

export function defaultSettings() {
  return {
    provider: "codex",
    models: { codex: null, claude: null },
    effort: { codex: { default: null }, claude: { default: null } },
    _autoAllow: "モデルに使わせる自前ツール。無ければ空。要求が来たら必ず承認カードを出す。",
    autoAllow: [],
  };
}

// 旧形式（effort がスカラー、キー欠落）を新形式へ寄せる。壊れていても既定で埋めて必ず形を返す。
function normalize(raw) {
  const d = defaultSettings();
  if (!raw || typeof raw !== "object") return d;
  // 未知のプロバイダ名は**書き換えず保持する**。
  // アプリ側にLLM以外の経路がある（StandForge の "mock" ＝配線検証用の作り物）ため、
  // 共有側が勝手に codex へ寄せると、そのアプリの分岐が黙って死ぬ。
  // 実行時にブリッジが無ければ index.js 側で既定へ落として警告する（保護層であり関所ではない）。
  const provider = typeof raw.provider === "string" && raw.provider ? raw.provider : d.provider;
  const models = { ...d.models };
  for (const p of PROVIDERS) if (raw.models && raw.models[p] !== undefined) models[p] = raw.models[p] || null;
  for (const p of EXTRA_PROVIDERS) if (raw.models && raw.models[p] !== undefined) models[p] = raw.models[p] || null;
  const effort = { ...d.effort };
  for (const p of PROVIDERS) {
    const v = raw.effort ? raw.effort[p] : undefined;
    if (v === undefined || v === null) effort[p] = { default: null };
    else if (typeof v === "string") effort[p] = { default: v };          // 旧形式の吸収
    else if (typeof v === "object") effort[p] = { default: null, ...v };
  }
  for (const p of EXTRA_PROVIDERS) {
    const v = raw.effort ? raw.effort[p] : undefined;
    if (typeof v === "string") effort[p] = { default: v };
    else if (v && typeof v === "object") effort[p] = { default: null, ...v };
  }
  const autoAllow = Array.isArray(raw.autoAllow)
    ? raw.autoAllow.filter(x => x && typeof x.cmd === "string")
    : [];
  return { ...raw, provider, models, effort, autoAllow, _autoAllow: raw._autoAllow || d._autoAllow };
}

export function loadSettings(settingsPath) {
  try {
    if (fs.existsSync(settingsPath)) return normalize(JSON.parse(fs.readFileSync(settingsPath, "utf8")));
  } catch { /* 壊れていたら既定で起動する（保護層であり関所ではない） */ }
  return defaultSettings();
}

export function saveSettings(settingsPath, s) {
  const next = normalize(s);
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  } catch (e) {
    // 保存できなくても動作は続ける。ただし黙らない。
    console.error("[LLM設定] 保存に失敗:", e.message);
  }
  return next;
}

// 場面名 → 推論レベル。未定義の場面は default に落ちる（隠れた導出を作らない）。
export function effortFor(settings, provider, profile) {
  const table = (settings.effort && settings.effort[provider]) || { default: null };
  const key = profile || "default";
  return table[key] !== undefined ? table[key] : (table.default ?? null);
}
