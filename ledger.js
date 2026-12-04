// ledger.js — 使った量を一行ずつ残す使用量ログ（JSONL）【LLMBridge 内部・2026-11-13】
//
// 呼ぶ側が「使用量ログの置き場」を渡した時だけ書く。渡さなければ何も書かない（今までと同じ）。
//   createLLM({ from, ledger: { path: "C:\\…\\usage.jsonl", name: "news-digest" } })
//   createLLM({ from, ledger: "C:\\…\\usage.jsonl" })            … 名は via（無ければアプリの名）
//   agent-settings.json に  "ledger": { "path": "usage.jsonl", "name": "news-digest" }  … 相対パスはアプリのルートから
// createLLM に渡した物が、agent-settings.json の物より先。
//
// 一回の run ごとに一行：
//   { at, name, client, via, provider, model, status, reason, usage, cost, seconds, images? }
//   status = "ok" | "failed" | "timeout" | "cancelled"
//   従量の道（anthropic-api）の時だけ、後ろに足す：cost_usd（十進数の文字列）・cost_basis（"local-calc"＝usage ×料金表の
//   ローカルの計算。請求の確定値ではない）・request_id・billing（usage｜none｜unknown）。今の道の行は今までと同じ。
//   API が断った行だけ、http_status・error_type・error_kind（api/adapter.js の apiErrorKind の名）も足す（2026-11-15）。
// **プロンプト・返事・エラー文の中身は書かない。** usage と cost は adapter が返した物をそのまま。
// 使用量ログを書くのに失敗しても run の結果は今まで通り返す（使用量ログの失敗で本の仕事を落とさない）。

import fs from "node:fs";
import path from "node:path";

export function resolveLedger(opt, { root, fallbackName } = {}) {
  if (!opt) return null;
  const o = typeof opt === "string" ? { path: opt } : (typeof opt === "object" ? opt : null);
  if (!o || typeof o.path !== "string" || !o.path.trim()) return null;
  const p = path.isAbsolute(o.path) ? o.path : path.resolve(root || process.cwd(), o.path);
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : (fallbackName || null);
  return { path: p, name };
}

const warned = new Set();

export function writeLedger(ledger, row) {
  if (!ledger) return false;
  try {
    fs.mkdirSync(path.dirname(ledger.path), { recursive: true });
    fs.appendFileSync(ledger.path, JSON.stringify(row) + "\n", "utf8");
    return true;
  } catch (e) {
    // 黙らない。ただし同じ使用量ログでは一度だけ（毎回出すと端末が埋まる）。
    if (!warned.has(ledger.path)) { warned.add(ledger.path); console.warn("[LLM使用量ログ] 書けませんでした（run の結果はそのまま返します）:", e && e.message); }
    return false;
  }
}

export function ledgerRow({ ledger, client, via, provider, model, status, reason, usage, cost, startedAt, images, extra }) {
  const row = {
    at: new Date().toISOString(),
    name: ledger?.name || null,
    client: client || null,
    via: via || "app",
    provider: provider || null,
    model: model || null,
    status,
    reason: status === "ok" ? null : (reason || null),
    usage: usage ?? null,
    cost: cost ?? null,
    seconds: Math.round((Date.now() - startedAt) / 10) / 100,
  };
  if (images) row.images = images;   // 枚数だけ（中身は書かない）
  if (extra) {                        // 従量の道だけ。費用の数と印だけ（内訳の行・プロンプト・返事は書かない）
    if (extra.costUsd !== undefined) row.cost_usd = extra.costUsd;
    if (extra.costBasis !== undefined) row.cost_basis = extra.costBasis;
    if (extra.requestId !== undefined) row.request_id = extra.requestId;
    if (extra.billing !== undefined) row.billing = extra.billing;
    // API が断った時の番号と種類（2026-11-15）。API の文・鍵は書かない
    if (extra.httpStatus != null) row.http_status = extra.httpStatus;
    if (extra.errorType != null) row.error_type = extra.errorType;
    if (extra.errorKind != null) row.error_kind = extra.errorKind;
  }
  return row;
}
