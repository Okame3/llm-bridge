// claude-models.js — Claudeモデルの一枚表
//
// 設定画面の即答と既定の決定は、この表を正本とする。全アプリはここだけを参照する（自前のモデル配列を持たない）。
// モデルの世代交代時は、このファイルの表を直せば全アプリに反映される。
//
// 動的取得も今はできる：Agent SDK の supportedModels で、そのPCの Claude Code が実際に出せるモデルが取れる
// （adapter.js の dynamicModelList。会話モードと listModels({dynamic:true}) で使う）。
// ただし取得に Claude Code の起動が要り、返る名前は "opus" "fable" などの別名混じりなので、表は残している。
//
// ⚠ 5.x 世代（Opus 5.5 など）は Claude Code 2.1.280 以上でないと 400 で弾かれる。
//   アプリが SDK 同梱の古い Claude Code（例：SDK 0.3.175 同梱の 2.1.175）で動いていると、表で選べても動かない。
//   アプリは createLLM の claudeExecutable で本体の Claude Code を指すこと（2026-10-25 StoryForge で実測）。
//
// 形は CodexBridge の getModels() と揃えてある（id / displayName / isDefault）。
// id は世代を固定するエイリアス（例: claude-opus-4-8）。日付サフィックスは付けない。
// （更新: 2026-07-26 — Opus 5 追加。既定を Opus 4.8 から Opus 5 へ）
// （更新: 2026-10-11 — 5.x 世代（Fable 5.1・Opus 5.5・Sonnet 5.5・Haiku 5.5）を追加。既定を Opus 5 から Opus 5.5 へ。
//   古い行は、引退を確かめていないので残す＝設定に古い ID が書かれたアプリも、そのまま動く）

export const CLAUDE_MODELS = [
  { id: "claude-opus-5-5",   displayName: "Claude Opus 5.5",   isDefault: true  }, // 現行のOpus
  { id: "claude-fable-5-1",  displayName: "Claude Fable 5.1",  isDefault: false }, // 現行の最上位
  { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", isDefault: false },
  { id: "claude-haiku-5-5",  displayName: "Claude Haiku 5.5",  isDefault: false },
  { id: "claude-opus-5",    displayName: "Claude Opus 5",    isDefault: false }, // 一つ前のOpus
  { id: "claude-opus-4-8",  displayName: "Claude Opus 4.8",  isDefault: false },
  { id: "claude-fable-5",   displayName: "Claude Fable 5",   isDefault: false }, // 最上位。Opusより高単価
  { id: "claude-sonnet-5",  displayName: "Claude Sonnet 5",  isDefault: false },
  { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5", isDefault: false },
];

export function getClaudeModels() { return CLAUDE_MODELS; }

// 既定モデル（isDefault、無ければ先頭）。モデル未指定のアプリはこれに委ねる。
export function getDefaultClaudeModel() {
  return CLAUDE_MODELS.find(m => m.isDefault) || CLAUDE_MODELS[0] || null;
}

// 検証：表に無いIDは既定へフォールバックする。**throwしない。**
// 理由：throwすると引退モデルを選んだアプリが起動しなくなり、起動しないと選び直せない詰みになる。
// 保護層であり関所ではない（設計の思想④）。
// 警告は呼び出し側が拾って設定パネルに出す。
export function validateClaudeModel(modelId) {
  if (!modelId) return { model: null, warning: null }; // 未指定＝SDK既定に委譲
  const found = CLAUDE_MODELS.find(m => m.id === modelId);
  if (found) return { model: found, warning: null };
  const fallback = getDefaultClaudeModel();
  return {
    model: fallback,
    warning: `Claudeモデル『${modelId}』は一覧にありません。${fallback ? fallback.id : "既定"} で動作中です。設定を選び直してください。`,
  };
}
