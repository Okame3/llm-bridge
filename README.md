# LLMBridge

自作の Web アプリから生成 AI を呼ぶための、小さな共通の入口です（Node.js・ESM）。
アプリは `createLLM({ from: import.meta.url })` を一つ呼ぶだけで、接続先（Codex／Claude Code／Anthropic API）も
モデルも推論レベルも知りません。どれを使うかは、アプリのルートに置く設定ファイル `agent-settings.json` で切り替えます。

> 個人開発の道具を、公開用に整理した下書きです。npm には出していません。

## まず見る所

| 見たい物 | 場所 |
| --- | --- |
| ソース | アプリが触る入口は [`index.js`](index.js)。全体の形は下の「構成」 |
| 最短の確かめ | `node --test tests/bridge.test.mjs tests/api.test.mjs tests/exit.test.mjs`（npm の依存なし・生成 AI を呼ばない・31 件。下の「試験」） |
| 画面 | 設定と承認の画面の部品は [`ui/panel.js`](ui/panel.js)（アプリのローカルサーバに足して使う。スクリーンショットはまだ載せていません） |
| 動いている所（URL） | このモジュールだけの公開 URL はありません。この入口を通して毎朝動いている物の一つが、AI ニュースの自動配信 <https://ai-impact-radar-brief.pages.dev/> です |
| 調べて直した記録 | 下の「Windows の異常終了の回避（`safeExit`）」。再現の条件を変えて数え、試験に入れた |

## 何に困って作ったか

- 自作の Web アプリから生成 AI を呼びたい。けれど、アプリごとに呼び出しを組み込むのは手間だった。
- Claude Code（定額）・Codex（定額）・API（従量）を使い分けたい。けれど、切り替えるたびにアプリ側を作り直すことになった。
- 設定の読み書き、モデル一覧、失敗の判定（サインイン切れ・枠切れ・時間切れ）を、アプリがそれぞれ同じ形で持っていた。
  一つ直すと全部のアプリを直すことになる。

そこで、呼び出しを一か所に集めました。作者の自作アプリ十数本が、この入口を通して生成 AI を呼んでいます。

## 何をするか

- **入口は一つ**：`createLLM({ from })`。アプリが渡すのは「自分がどこにあるか（`from`）」と、必要なら作業フォルダと場面名だけ。
- **接続先は設定で切り替える**：`agent-settings.json` の `provider` を書き換えるだけ。アプリのコードは変えない。
- **モデル ID や推論レベルをアプリのコードに書かない**：一覧は接続先から取るか、このリポジトリの一か所の表に置く。
- **保護層であって関所ではない**：知らない接続先の名前や、引退したモデルが設定に書かれていても、既定に落として警告し、アプリの起動は止めない。設定ファイルが無い時と、壊れている時の動きは別です（下の「設定ファイルが無い時・壊れている時」）。

## 構成

```mermaid
flowchart LR
  App["自作アプリ<br/>createLLM({ from: import.meta.url })"] --> Entry["index.js<br/>入口（run / session / estimate / usage）"]
  Settings[("agent-settings.json<br/>provider・models・effort")] -.-> Entry

  Entry --> Codex["codex/adapter.js<br/>codex/engine.js"]
  Entry --> Claude["claude/adapter.js<br/>claude/models.js"]
  Entry --> Api["api/adapter.js<br/>api/prices.js（料金表）"]

  Codex --> CodexCli["Codex app-server<br/>（JSON-RPC / stdio・定額）"]
  Claude --> ClaudeSdk["Claude Agent SDK<br/>（Claude Code・定額）"]
  Api --> AnthropicApi["Anthropic API<br/>（従量・API キー）"]

  Entry --> Ledger[("使用量ログ<br/>JSONL・一 run 一行")]
  Entry --> FailLog["log.js<br/>失敗の記録と分類"]
  Entry --> Approval["approval.js<br/>コマンド実行の承認"]
  Mount["mount.js ＋ ui/panel.js<br/>設定・承認の画面（任意）"] --> Entry
```

| ファイル | 役目 |
| --- | --- |
| `index.js` | アプリが触る唯一の入口。接続先の選択、失敗の分類、使用量ログ |
| `app-root.js` | `from` からアプリのルート・名前・設定ファイルの場所を決める |
| `settings-store.js` | `agent-settings.json` の読み書きと、壊れていた時の扱い |
| `codex/` | Codex app-server と JSON-RPC で話す長寿命クライアントと、その adapter |
| `claude/` | Claude Agent SDK の adapter と、Claude のモデル表 |
| `api/` | Anthropic API（従量）の adapter と料金表 |
| `ledger.js` | 使用量ログ（JSONL） |
| `images.js` | 画像の受け口（パスか bytes・形式は先頭の数バイトで判定） |
| `gate.js` | 初回セットアップの診断（CLI の有無・サインイン・モデル取得） |
| `approval.js` | モデルが求めたコマンド実行の承認（シェル演算子を含むものは自動で許可しない） |
| `exit.js` | `safeExit`（下の「Windows の異常終了の回避」） |
| `mount.js`・`ui/panel.js` | アプリのローカルサーバに、設定と承認の画面を足す（任意） |

## 使い方

前提：Node.js（作者は v24.14.0 で使用）。このリポジトリ自体に npm の依存はありません。接続先ごとに、アプリの側へ次の物が要ります。

| `provider` | 要る物 |
| --- | --- |
| `codex` | Codex CLI（サインイン済み） |
| `claude` | アプリの `node_modules` に `@anthropic-ai/claude-agent-sdk`、Claude Code（サインイン済み） |
| `anthropic-api` | アプリの `node_modules` に `@anthropic-ai/sdk`、環境変数 `LLMBRIDGE_ANTHROPIC_API_KEY` |

アプリのルート（`package.json` がある所）に `agent-settings.json` を置きます。無ければ既定（`codex`）で動きます（壊れている時の動きは、下の「設定ファイルが無い時・壊れている時」）。

```json
{
  "provider": "claude",
  "models": { "codex": null, "claude": null },
  "effort": { "codex": { "default": null }, "claude": { "default": null } },
  "autoAllow": []
}
```

アプリの側：

```js
import { createLLM, safeExit } from "../llm-bridge/index.js";

const llm = createLLM({ from: import.meta.url, via: "news-digest" });

const r = await llm.run({ prompt: "三行で要約してください。\n\n" + text });
if (r.ok) console.log(r.text);
else console.error(r.reason, r.message);   // auth / rate_limited / timeout / error など

await safeExit(r.ok ? 0 : 1);              // process.exit の代わり（理由は下）
```

接続先を変える時は、`agent-settings.json` の `"provider"` を `"codex"` や `"anthropic-api"` に書き換えるだけです。

そのほかの口：

- `llm.session()` … 会話を続ける（`send()` のたびに同じスレッドへ足す）
- `llm.run({ prompt, images: ["screen.png"] })` … 画像を添える（PNG・JPEG・GIF・WebP。パスでも bytes でも）
- `llm.settings` … 選べる接続先・モデル一覧・今の設定の取得と保存
- `llm.diagnose()`／`llm.gate` … セットアップの診断
- `llm.usage()` … 定額枠の使用率（Codex のみ取得できる）

### 設定ファイルが無い時・壊れている時

今の実装の動きです。上の三行は 2026-12-05 に一時フォルダのダミーのアプリで実際に動かして確かめ、最後の一行はコードで確かめました。

| 設定ファイルの状態 | 動き | 警告 | ファイル |
| --- | --- | --- | --- |
| 無い | 既定（`codex`）で動く | 出さない（無いのは普通の状態として扱う） | 作らない。設定を保存した時に初めて書く |
| あるが読めない（JSON として壊れている・先頭に BOM がある） | 同じく既定（`codex`）で動く。**書いてあった `provider` や `codex.ephemeral` は効かない** | **今は出さない** | 読み込みでは書き換えない。ただし、その後に設定を保存すると、既定を元にした内容で上書きする（元のファイルの退避はしない） |
| 読めるが、知らない `provider` の名前 | 値は書き換えずに持ち、実行の時は `codex` で動く | 出す（端末と `llm.settings.warnings()`） | 読み込みでは書き換えない |
| 読めるが、モデルが一覧に無い（引退など） | その接続先の既定のモデルで動く | 出す（同上） | 読み込みでは書き換えない |

壊れている時に黙って既定で動く今の作りは、アプリの起動を止めない代わりに、**意図と違う接続先で動く**・**セッション記録の保存を抑える設定が外れる**、という危なさがあります（従量の API を選んでいた場合は、定額の Codex に落ちる向きです）。壊れている時に警告を出す事と、上書きの前に元のファイルを退避する事は、まだ実装していません（下の「限界と未確認」）。

## 付けた機能

### 使用量の記録

```js
const llm = createLLM({ from: import.meta.url, via: "news-digest",
                        ledger: { path: "logs/usage.jsonl", name: "news-digest" } });
```

渡した時だけ、一回の run ごとに JSONL へ一行書きます（`agent-settings.json` の `"ledger"` でも指定できます）。

```json
{"at":"2026-11-13T03:19:15.599Z","name":"news-digest","client":"my-app","via":"news-digest","provider":"claude",
 "model":"claude-opus-5-5","status":"ok","reason":null,"usage":{},"cost":0.0316,"seconds":6.36,"images":1}
```

- `status` は `ok`／`failed`／`timeout`／`cancelled`。失敗・時間切れ・中断の時も、分かっていれば `usage` を書きます。
- **プロンプト・返事・エラー文の中身は書きません。**
- ログが書けなくても run の結果はそのまま返します（端末に一度だけ警告を出します）。

### API の事前の費用の概算（`provider: "anthropic-api"`）

```js
const est = await llm.estimate({ prompt });   // { ok, model, inputTokens, maxOutputTokens, maxUsd, basis: "estimate-upper" }
const r   = await llm.run({ prompt });        // r.costUsd・r.costBasis（"local-calc"）・r.requestId・r.billing
llm.metered();                                // 従量の接続先なら true
```

- **呼ぶ前の金額（`maxUsd`）は、保守的な概算です**：`api/prices.js` の単価表と、「出力は `maxOutputTokens` を使い切る」という仮定で計算します。
  入力は `count_tokens`（無料）に 5%＋32 トークンを足した数。取れなければ UTF-8 のバイト数（一トークンは一バイト以上）。
- **請求額の確実な上限ではありません。** 返り値の名前（`maxUsd`・`basis: "estimate-upper"`）は「高い側に倒した概算」という意味です。
  地域による加算や、単価表が古くなっていた場合の差は入っていません（下の「限界と未確認」）。
- **実費の計算**：返ってきた `usage` × 料金表（`api/prices.js` の一か所だけ。金額は十進数の文字列、内部はピコドルの整数で誤差なし）。
- 料金表に無いモデルは、見積もりも run も断ります（費用を数えられない物は呼ばない）。
- SDK の自動の再試行は 0 回（勝手に二度払わない）。
- **API キー**は `LLMBRIDGE_ANTHROPIC_API_KEY` を adapter の中で、呼ぶその時にだけ読みます。値はログ・返り値・エラー文のどこにも出しません
  （エラー文は念のため、キーらしい文字列を伏せます）。`ANTHROPIC_API_KEY`・`ANTHROPIC_AUTH_TOKEN`・`ANTHROPIC_BASE_URL` は使いません。
- `billing` は `usage`（usage から費用）／`none`（API が断った＝請求なしの見込み）／`unknown`（時間切れ・通信の失敗＝届いたか分からない）。

### 失敗の分類

`run` は例外を投げず、`{ ok: false, reason, message }` を返します。アプリは `reason` だけ見れば足ります。

| `reason` | 意味 |
| --- | --- |
| `auth` | サインイン切れ・API キーが通らない |
| `rate_limited` | 定額枠を使い切った（Codex は本文に出ないことがあるので、枠を実際に問い合わせて判定） |
| `timeout` | 無音が続いた／全体の上限に達した |
| `cancelled` | 利用者が中断した（失敗として記録しない） |
| `images_unsupported`／`bad_image` | 画像を受け取れない接続先／読めない画像（黙って捨てずに断る） |
| `price_unknown` | 料金表に無いモデル（従量のみ） |
| `error` | 上のどれでもない |

API が断った時は、`httpStatus`・`errorType`・`errorKind`（`usage_limit`・`credit_low`・`rate_limit` など）も返し、使用量ログにも残します
（API の文そのものは返しません）。失敗は `log.js` に集め、端末にも必ず出します。呼び出し側が失敗を握りつぶしても、
「静かに何も起きない」にならないようにするためです。

### Codex のセッション記録の保存を抑制する設定（`codex.ephemeral`）

Codex（app-server）は、既定では会話を丸ごと利用者の `.codex/sessions` に書きます。望まないアプリだけ、設定ファイルに：

```json
{ "provider": "codex", "codex": { "ephemeral": true } }
```

- `true` の時だけ `thread/start` に `ephemeral: true` を付けます。書かなければ今まで通り（残る）。
- 頼んだのに app-server が ephemeral で返さなければ（古い版など）、**プロンプトを送る前に止めます**（頼んだのに `.codex/sessions` に保存される、を避けるため）。
- **抑えるのは、Codex のセッション記録（`.codex/sessions`）の保存だけです。** Codex 自身のログ（`logs_2.sqlite` など）や、接続先のサービスの側に残る記録は対象の外で、何が残るかは確かめていません。
  「会話の記録がどこにも残らない」という保証ではありません。
- 設定ファイルが壊れていて読めない時は、設定ファイルに書いたこの指定は効きません（上の「設定ファイルが無い時・壊れている時」）。
  コードで `createLLM({ from, codex: { ephemeral: true } })` と渡した指定は、設定ファイルより先に見ます。
- 引き換え：記録がディスクに無いので、会話の続きは同じプロセスの中だけです。

### Windows の異常終了の回避（`safeExit`）

**生成 AI を呼んだ後に終わる時は、`process.exit(code)` の代わりに `await safeExit(code)`（関数の中なら `return safeExit(code)`）。**

Windows の Node.js で、`fetch` の応答を読んだ直後に `process.exit()` すると、libuv の assert で落ちて
終了コードが `0xC0000409` になることがありました。仕事は済んだ後ですが、呼んだ側（スクリプトやタスク）には失敗が返ります。

測った結果（2026-11-14・Windows 10・Node.js v24.14.0）：

| 条件 | 落ちた回数 |
| --- | --- |
| 公開の HTTPS へ GET、直後に `process.exit()` | 8/8 |
| 同、25 ミリ秒待ってから | 10/10 |
| 同、50 ミリ秒待ってから | 4/10 |
| 同、100 ミリ秒以上待ってから | 0/10 |
| ローカルの HTTP（2000 バイト × 50 個）、直後に終了 | 8/8 |
| 同、50 ミリ秒待つ／100〜300 ミリ秒待つ | 0/10／各 0/25 |
| `--no-wasm-dynamic-tiering` か `--liftoff-only` を付けて、直後に終了 | 0/8 |

- `node:https` の `get`、TLS だけ、DNS だけでは落ちませんでした（`fetch` の経路だけ）。
- **見立て（推測）**：`fetch` の HTTP パーサ（WebAssembly）がバックグラウンドで最適化し直している最中に終わると落ちる。
  フラグで消えた所までが確かめた事実で、仕組みは推測です。
- **避け方**：`safeExit(code, { waitMs })` は、待ってから（既定 300 ミリ秒＝落ちなくなった 100 ミリ秒の 3 倍）`process.exit(code)` します。
  最後は必ず `process.exit` で終わるので、常駐する子プロセスを持つスクリプトでも居座りません。

詳しい記録は `exit.js` の冒頭、再現する試験は `tests/exit.test.mjs` にあります。

## 試験

```powershell
node --test tests/bridge.test.mjs tests/api.test.mjs tests/exit.test.mjs
```

（`npm test` でも同じです。）

- 本物の生成 AI は呼びません。adapter と SDK は差し替えた作り物、API キーはダミーの文字列です。
- 作業場所は OS の一時フォルダに作るダミーのアプリです（試験は後片付けをしないので、一時フォルダに残ります）。
- `exit.test.mjs` は、子の Node.js とローカルの小さな HTTP サーバ（127.0.0.1・空きポート）で上の異常終了を再現します（ネットは使いません）。
  「直後に終わると落ちるか」は Node.js の版しだいなので、数えるだけで合否にはしていません。
- 2026-12-05 時点：Windows 10・Node.js v24.14.0 で 31 件すべて合格。

## 限界と未確認

正直に書きます。

- **費用はローカルの計算で、請求の確定値ではありません。** 請求（Usage and Cost API）との照合はまだしていません。
  キャッシュは使わない前提で見積もり、地域による 1.1 倍は見積もりに入れていません。
  呼ぶ前の概算（`maxUsd`）も、単価表と出力量の仮定に基づく保守的な概算で、請求額の確実な上限ではありません。
- **設定ファイルが壊れていて読めない時、警告を出さずに既定（`codex`）で動きます。** その後に設定を保存すると、壊れたファイルを退避せずに上書きします。
  警告と退避は未実装です。設定ファイルを PowerShell などで書くと BOM が付いて、この状態になる事があります。
- **料金表は 2026-11-13 に公式の料金ページから写した物です。** 料金は変わります。
- **本物の Anthropic API での確認は、2026-11-13 に Haiku 5.5 へ一言を一回だけ**です。
- **Claude の `cost`**（SDK の `total_cost_usd`）は、定額枠で動いている時は「API ならいくら」の見込みと考えていますが、未確認です。
- **Codex へ画像を送る実機の試しはしていません**（schema と作り物の試験まで）。Claude では 2026-11-13 に一回確かめました。
- **`codex.ephemeral`**（セッション記録の保存の抑制）：`.codex/sessions` に残らないことは一回確かめました。Codex 自身のログの DB（`logs_2.sqlite`）は時刻が動きました。
  **そこにプロンプトが入るかは見ていません＝未確認。** Claude の経路（Agent SDK の会話記録）には効きません。
- **`safeExit` の 300 ミリ秒**は時間で待つだけです。重い機械では足りないことがありえます（未確認）。原因の仕組みも推測です。
- **サインインの判定は best-effort** です。CLI の状態表示は手元の認証ファイルを見るだけで、実際の API は 401 のことがあります。
  本当に通るかは最初の `run` で分かります。
- **Claude の定額枠の使用率は取得できません**（`llm.usage()` は Codex のみ）。
- **Claude のモデル表の更新確認（`llm.refreshModels()`）は未実装**です。表は手で直しています。
- **Windows でしか動かしていません。** ほかの OS は未確認です。画面や一部のメッセージは日本語だけです。
- コメントは作者の言葉づかいのままの所があります（「絵」＝画像、「口」＝API、「道」＝経路、「鍵」＝キー／API キー、など）。

## ライセンス

MIT（[LICENSE](LICENSE)）。
