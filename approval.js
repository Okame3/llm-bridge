// approval.js — 承認層（保留管理・自動許可判定・カードへの橋渡し）
//
// 出どころ：StoryForge の server.js / agent-providers.js に実装されていた承認の仕組みを、
// アプリ固有の値（どのコマンドを自動許可するか）だけ外へ出して共有化したもの。
//
// 分担：
//   共有（ここ）… 保留の管理・ID発行・タイムアウト・既定拒否・シェル演算子の拒否・
//                  前置きの剥がし・Codex要求/Claude要求の共通形への変換
//   アプリ      … 「どのコマンドを自動許可するか」のリストだけ（設定ファイルの autoAllow）
//
// 安全の芯：**シェル演算子（; | & > < `）を含むコマンドは絶対に自動許可しない。**
// `roll.py; rm -rf ...` のような連結で自動許可をすり抜けられないようにするため。
// この判定はアプリのリストがどう書かれていても共有側で強制される。

import crypto from "node:crypto";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

// コマンド先頭の無害な前置き（cd移動・UTF8設定・Push/Pop-Location）を繰り返し剥がす。
// モデルは `cd "..." && python ...` や `PYTHONUTF8=1 python ...` の形を自然に付けるため。
export function stripCmdPrefix(cmd) {
  let s = String(cmd || "").trim(), prev;
  do {
    prev = s;
    s = s
      .replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/i, "")
      .replace(/^Push-Location\s+("[^"]*"|'[^']*'|\S+)\s*;?\s*/i, "")
      .replace(/^\$env:PYTHONUTF8\s*=\s*"?1"?\s*;?\s*/i, "")
      .replace(/^export\s+PYTHONUTF8=1\s*(?:&&|;)?\s*/i, "")
      .replace(/^(?:set\s+)?PYTHONUTF8\s*=\s*"?1"?\s*(?:&&|;)?\s*/i, "")
      .trim();
  } while (s !== prev);
  return s.replace(/\s*;?\s*Pop-Location\s*;?\s*$/i, "").trim();
}

// 設定の autoAllow（[{cmd, args?}]）に照らして自動許可してよいか。
// cmd はファイル名の後方一致（物語ごとにパスが変わる roll.py に対応するため）。
// args を書いた場合は「第1引数がそのどれか」を満たす時だけ許可する。
export function isAutoAllowed(command, autoAllow) {
  if (!Array.isArray(autoAllow) || !autoAllow.length) return false;
  const s = stripCmdPrefix(command);
  if (/[&|><`;]/.test(s)) return false;            // 連結・リダイレクトは無条件で人に聞く
  for (const rule of autoAllow) {
    if (!rule || typeof rule.cmd !== "string" || !rule.cmd) continue;
    const esc = rule.cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 例: python3? <なにか>/roll.py <引数>
    const head = new RegExp("^(?:py|python3?)\\s+\\S*" + esc + "(?:\\s+|$)", "i");
    if (!head.test(s)) continue;
    if (!Array.isArray(rule.args) || !rule.args.length) return true;
    const m = s.match(new RegExp(esc + "\\s+(\\S+)", "i"));
    if (m && rule.args.includes(m[1])) return true;
  }
  return false;
}

// 承認層の本体。ask を渡さないアプリでは全て拒否になる（今の全アプリの挙動と同じ）。
export function createApproval({ autoAllow = [], timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const pending = new Map();          // id -> { resolve, req, at, timer }
  const listeners = new Set();
  let rules = autoAllow;
  let external = null;                // アプリが自前の承認UIを持つ場合の差し込み口

  function setAutoAllow(next) { rules = Array.isArray(next) ? next : []; }

  // 既に自前の承認カードを持つアプリ（StoryForge）は、その関数をここに預ける。
  // 形は (toolName, {command, description}) => Promise<boolean> ＝ 既存の onPermission と同じ。
  // 預けられている間は共有パネルではなくアプリ側のカードが使われる（見た目はアプリの自由）。
  function useExternal(fn) { external = typeof fn === "function" ? fn : null; }

  // 共通形の要求を人に聞く。誰も聞ける相手がいなければ（listenerゼロ）即拒否。
  function ask(req) {
    if (!listeners.size) return Promise.resolve(false);
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) resolve(false);      // 応答がなければ拒否側に倒す
      }, timeoutMs);
      pending.set(id, { resolve, req, at: Date.now(), timer });
      for (const fn of listeners) { try { fn({ id, ...req }); } catch {} }
    });
  }

  async function decide(req) {
    if (req.kind === "command" && isAutoAllowed(req.command, rules)) return true;
    if (external) return !!(await external("Bash", { command: req.command, description: req.reason || "" }));
    return ask(req);
  }

  return {
    setAutoAllow,
    useExternal,

    // Codex（app-server の server→client 要求）→ 共通形
    async onApproval(r) {
      if (r && r.kind === "command") {
        return decide({ kind: "command", command: r.command || "", reason: r.reason || "" });
      }
      const files = Object.keys((r && r.changes) || {}).join(", ");
      return decide({ kind: "write", command: "[ファイル変更] " + files, reason: (r && r.reason) || "" });
    },

    // Claude（Agent SDK の canUseTool）→ 共通形
    async canUseTool(toolName, input) {
      if (toolName !== "Bash") {
        // 読み書き系ツールは Codex の workspace-write と対等に扱う（＝聞かずに通す）
        return { behavior: "allow", updatedInput: input };
      }
      const ok = await decide({
        kind: "command",
        command: String((input && input.command) || ""),
        reason: String((input && input.description) || ""),
      });
      return ok ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "ユーザーが許可しませんでした" };
    },

    // UI 側の口
    onRequest(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    list() { return [...pending.entries()].map(([id, p]) => ({ id, ...p.req, at: p.at })); },
    answer(id, allow) {
      const p = pending.get(id);
      if (!p) return false;
      pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(!!allow);
      return true;
    },
  };
}
