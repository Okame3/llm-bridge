// exit.js — 安全に終わる口【LLMBridge・2026-11-14】
//
//   import { safeExit } from "…/llm-bridge/index.js";
//   return safeExit(0);            // 300 ミリ秒待ってから process.exit(0)。返る約束は果たされない（後ろの仕事は走らない）
//   await safeExit(1, { waitMs: 500 });
//
// 地雷（2026-11-14 に作り物で確かめた・Windows 10・node v24.14.0）：
//   fetch（node に入っている undici）で応答を読んだすぐ後に process.exit() すると、libuv の assert
//   「!(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 76」で落ちて、終わりのコードが 0xC0000409 になる。
//   仕事（ファイルに書く等）は済んだ後だが、呼んだ側（ps1・タスク）には「しくじり」のコードが返る。
//   ・鍵なしの公開の GET（https）で、直後に終わると 8/8、25 ミリ秒後 10/10、50 ミリ秒後 4/10、100 ミリ秒から後は 0/10。
//   ・ネットなしでも出る：ローカルの http が 2000 バイト× 50 個を続けて返すと 8/8。待つと 50 ミリ秒 0/10・100〜300 ミリ秒 0/25 ずつ。
//   ・node に --no-wasm-dynamic-tiering か --liftoff-only を付けると 0/8。＝undici の HTTP の読み手（llhttp・WebAssembly）が
//     「よく使う関数」をバックグラウンドのスレッドで作り直している最中に終わると落ちる、という見立て（フラグで消えた所までが確かめた事実・仕組みは推測）。
//     作り直しは応答を読んで関数が温まった時に始まる＝長い応答（LLM の返事）を読み終えた直後がいちばん危ない。
//   ・process.reallyExit() でも同じに落ちる。process.exitCode を置いて自然に終わる分には落ちない（が、常駐の子がいると終わらない）。
//   ・node:https の get、tls だけ、dns だけでは落ちなかった（fetch の道だけ）。
// 避け方：待ってから終わる。待ちは既定 300 ミリ秒（落ちなくなった 100 ミリ秒の 3 倍・これは作者の判断）。
//   バックグラウンドのスレッドの仕事が終わったかを JS から知る口は無いので、時間で待つしかない（重い機械では足りないことがありうる＝未確認）。
//
// 作者の運用ルール「常駐する子プロセスを持つスクリプトは、全経路で process.exit() する」とぶつからない：最後は必ず process.exit(code) で終わる。
// このファイルは何も import しない（終わるだけの係が、LLM の道を読み込まなくて済むように）。

export const SAFE_EXIT_WAIT_MS = 300;

let pending = null;   // 一度呼んだら、その終わり方で決まり（後から呼んでも、コードも待ちも変わらない）

/**
 * 待ってから process.exit(code) する。
 * @param {number} [code]  終わりのコード（渡さなければ process.exit() と同じ＝process.exitCode か 0）
 * @param {{ waitMs?: number }} [opt]  待つ長さ（ミリ秒・既定 300。0 以上の数でなければ既定）
 * @returns {Promise<never>} 果たされない約束。`return safeExit(c)` か `await safeExit(c)` で、後ろの仕事を走らせない
 */
export function safeExit(code, { waitMs } = {}) {
  if (!pending) {
    const ms = Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : SAFE_EXIT_WAIT_MS;
    // unref しない：この時計が、待つ間イベントループを生かす
    // code が無い時は引数なしで呼ぶ（process.exit(undefined) は process.exitCode を消して 0 で終わってしまう）
    setTimeout(() => (code === undefined ? process.exit() : process.exit(code)), ms);
    pending = new Promise(() => {});
  }
  return pending;
}
