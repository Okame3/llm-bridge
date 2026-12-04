// log.js — LLM呼び出しの失敗を必ず見える所に残す【LLMBridge 内部】
//
// なぜ要るか：呼び出し側が失敗を catch して握り潰す実装がある
// （失敗時に null にして処理をスキップする、など）。
// アプリの画面にも例外にも出ないため、入口で記録しないと「静かに何も起きない」状態になる。
// → 全ての run() 失敗を、呼び出し元つきでここに集約する。

const MAX = 200;
const entries = [];
const listeners = new Set();

export function recordFailure({ client, reason, message, provider, model, via }) {
  const e = {
    at: new Date().toISOString(),
    client: client || null,
    via: via || "app",        // "app" か "news-digest" 等。誰の依頼で走った呼び出しか
    provider: provider || null,
    model: model || null,
    reason: reason || "error",
    message: String(message || "").slice(0, 500),
  };
  entries.push(e);
  if (entries.length > MAX) entries.shift();
  // 端末にも必ず出す（UIを開いていなくても気づけるように）
  console.error(`[LLM失敗] ${e.client || "-"}/${e.via} ${e.provider || "-"} ${e.reason}: ${e.message}`);
  for (const fn of listeners) { try { fn(e); } catch { /* 通知先の失敗で本体を止めない */ } }
  return e;
}

export function recentFailures(limit = 50) { return entries.slice(-limit).reverse(); }
export function onFailure(fn) { listeners.add(fn); return () => listeners.delete(fn); }
