// setup-gate.js — 初回セットアップ導線の共通ゲート
//
// 役割：定額相乗りアプリ（CodexBridge/ClaudeModelsに相乗り）の初回セットアップを肩代わりする。
// アプリ起動時に ①CLI導入 ②サインイン/課金 ③モデル取得 を上から自己診断し、
// 詰まっている関門の「次の一手」だけを道しるべ型で返す（READMEを読ませない・機能を並べない）。
//
// 【思想】プロバイダ差（codex/claude）はブリッジ・アダプタに閉じる。この芯はプロバイダを知らない。
//         UIも持たない＝状態＋コピー＋アクションを返すだけ。描画はアプリ側の責務（＝自作アプリへ挿す土台）。
//         保護層であり関所ではない：判定APIが落ちたら UNKNOWN を返し、アプリはそのまま起動できる。
//
// 公開IF:
//   createSetupGate({ bridge }) -> { check(), retry(), messageFor(state), isBlocking(state), STATES }
//   - bridge は bridge-codex.js / bridge-claude.js が返すアダプタ1個（下記の契約を満たす）。
//
// ブリッジ・アダプタ契約（この芯が使うのは診断3つとメタ情報のみ。runOnce等はアプリが使う別責務）:
//   { id, displayName, installBat, loginBat,
//     async cliPresent(): boolean,        // ①土台CLIが入っているか
//     async signedIn(): boolean,          // ②サインイン/課金が有効か
//     async modelsAvailable(): boolean }  // ③モデル一覧が取れるか（取れなければ素通し）

export const STATES = Object.freeze({
  CLI_MISSING: "CLI_MISSING",
  NOT_SIGNED_IN: "NOT_SIGNED_IN",
  READY: "READY",
  UNKNOWN: "UNKNOWN",
});

// 断層の注記（Claudeのみ）。将来メーター化が戻る可能性の告知。凍結中でも将来のために出す。
const CLAUDE_BILLING_NOTE =
  "※ Claudeは将来、アプリからの利用が定額と別枠になる可能性があります（2026-06に予告→現在は凍結中）。今は定額枠内で動きます。";

export function createSetupGate({ bridge } = {}) {
  if (!bridge) throw new Error("createSetupGate: bridge が必要です（bridge-codex.js / bridge-claude.js を渡す）");

  // 上から順に関門を判定。最初に詰まった関門を返す。全部通れば READY。
  // どこかで例外＝状態を確定できない → UNKNOWN（関所化せず素通しさせる）。
  async function check() {
    try {
      if (!(await bridge.cliPresent())) return STATES.CLI_MISSING;
      if (!(await bridge.signedIn())) return STATES.NOT_SIGNED_IN;
      // ③は保護層。取れなくても止めない（一覧APIが不調でも起動は許す）。
      try { await bridge.modelsAvailable(); } catch { /* 素通し */ }
      return STATES.READY;
    } catch {
      return STATES.UNKNOWN;
    }
  }

  // retry は check の再実行（〔もう一度確認〕ボタン用）。名前で意図を明示するだけ。
  function retry() { return check(); }

  // 詰まっている＝アプリ本体を見せてはいけない状態か。READY/UNKNOWN は先へ進ませる。
  function isBlocking(state) {
    return state === STATES.CLI_MISSING || state === STATES.NOT_SIGNED_IN;
  }

  // 状態→画面に出すもの（title/body/action/note）。READY は null（出すものなし）。
  // action.kind: "install" | "login" | "proceed"。bat があればUIはそれをダブルクリック導線にできる。
  function messageFor(state) {
    const name = bridge.displayName;
    switch (state) {
      case STATES.CLI_MISSING:
        return {
          title: `${name} がまだ入っていません`,
          body: `このアプリは “${name}” という土台ツールを使います。同梱の「${bridge.installBat}」をダブルクリックしてインストールし、〔もう一度確認〕を押してください。`,
          action: { kind: "install", bat: bridge.installBat, label: `${name}を入れる` },
          note: null,
        };
      case STATES.NOT_SIGNED_IN:
        return {
          title: `${name} のサインインが必要です`,
          body: `同梱の「${bridge.loginBat}」をダブルクリックして、いつものアカウントで入ってください。` +
            (bridge.id === "codex" ? "（ブラウザが開かない場合は codex login --device-auth）" : ""),
          action: { kind: "login", bat: bridge.loginBat, label: `${name}にログイン` },
          note: bridge.id === "claude" ? CLAUDE_BILLING_NOTE : null,
        };
      case STATES.UNKNOWN:
        return {
          title: "セットアップ状態を確認できませんでした",
          body: "土台ツールの状態を判定できませんでした。そのまま進めます（問題があれば操作したときにお知らせします）。",
          action: { kind: "proceed", label: "そのまま進む" },
          note: null,
        };
      case STATES.READY:
      default:
        return null;
    }
  }

  return { check, retry, messageFor, isBlocking, STATES };
}
