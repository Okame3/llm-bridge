// app-root.js — アプリの素性を1つの引数から導出する【LLMBridge 内部】
//
// createLLM({ from: import.meta.url }) の from だけを頼りに、以下を決める：
//   ルート        … from から上へ辿って最初に package.json があるフォルダ
//   clientName    … package.json の name を ASCII化（日本語名を codex に渡さないための関門）
//   settingsPath  … <ルート>/agent-settings.json（固定名。アプリ固有設定と混ぜない規約）
//   cwd 既定      … ルート
//
// なぜ「呼び出し元のフォルダ」ではなくルートまで遡るのか：
//   G検定対策室は src/llm.js から呼ぶため、dirname だと src/ が根だと誤認して設定もcwdも1階層ずれる。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SETTINGS_FILE = "agent-settings.json";
const FALLBACK_CLIENT_NAME = "LLMBridge";

// codex は clientInfo.name に非ASCIIが混ざると全ターンを裸の "codex error" で落とす
// （2026-07-19 G検定対策室で発覚）。ここを通す限り日本語名は構造的に渡らない。
export function toAsciiClientName(raw) {
  const s = String(raw || "").replace(/[^\x20-\x7E]/g, "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return s.length >= 2 ? s.slice(0, 64) : FALLBACK_CLIENT_NAME;
}

function toDir(from) {
  if (!from) throw new Error("createLLM: from が必要です（import.meta.url を渡してください）");
  if (from.startsWith("file:")) return path.dirname(fileURLToPath(from));
  return fs.existsSync(from) && fs.statSync(from).isDirectory() ? from : path.dirname(from);
}

export function resolveAppRoot(from) {
  let dir = toDir(from);
  const start = dir;
  for (let i = 0; i < 24; i++) {
    const pkg = path.join(dir, "package.json");
    if (fs.existsSync(pkg)) {
      let name = null;
      try { name = JSON.parse(fs.readFileSync(pkg, "utf8")).name; } catch { /* 壊れていても止めない */ }
      return {
        root: dir,
        clientName: toAsciiClientName(name || path.basename(dir)),
        settingsPath: path.join(dir, SETTINGS_FILE),
      };
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  // package.json が無いアプリでも起動は止めない（保護層であり関所ではない）
  return {
    root: start,
    clientName: toAsciiClientName(path.basename(start)),
    settingsPath: path.join(start, SETTINGS_FILE),
  };
}
