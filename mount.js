// mount.js — LLMBridge のUI3画面をアプリのローカルサーバに生やす
//
//   （使い方）LLMBridge の入口（index.js）を読み込み、
//   const llm = createLLM({ from: import.meta.url });
//   const llmRoute = createLLMHandler(llm);
//   // アプリの request ハンドラの先頭で1行：
//   if (llmRoute(req, res)) return;
//   // 画面側はこの1行：
//   //   <script src="/_llm/panel.js"></script>
//
// ⚠️ 注入先は**ローカルサーバの管理画面のみ**。
//    公開静的書き出し（静的ホスティングへ出す公開版）には絶対に含めない。
//    cron等のヘッドレス経路もUI不要（createLLMHandler を呼ばなければよい）。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREFIX = "/_llm/";

function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(s);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

export function createLLMHandler(llm) {
  const sseClients = new Set();

  // 承認要求が出たら、開いている画面すべてへ流す
  llm.approval.onRequest((r) => {
    const line = `data: ${JSON.stringify({ t: "perm", ...r })}\n\n`;
    for (const res of sseClients) { try { res.write(line); } catch {} }
  });

  return function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith(PREFIX)) return false;
    const route = url.pathname.slice(PREFIX.length);

    // 画面本体（1本のscriptで完結。アプリのHTMLに1行足すだけ）
    if (route === "panel.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(fs.readFileSync(path.join(HERE, "ui", "panel.js"), "utf8"));
      return true;
    }

    // 承認要求のプッシュ
    if (route === "events") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(": ok\n\n");
      // 画面を開いた時点で未処理の要求を渡す（リロードしても取り逃さない）
      for (const p of llm.approval.list()) res.write(`data: ${JSON.stringify({ t: "perm", ...p })}\n\n`);
      sseClients.add(res);
      const beat = setInterval(() => { try { res.write(": beat\n\n"); } catch {} }, 25000);
      req.on("close", () => { clearInterval(beat); sseClients.delete(res); });
      return true;
    }

    // 状態一式（ゲート／設定／選択肢／使用量／警告／失敗）
    if (route === "state") {
      (async () => {
        const [gate, models, usage] = await Promise.all([
          llm.gate.check().catch(() => "UNKNOWN"),
          llm.settings.listModels().catch(() => []),
          llm.usage().catch(() => ({ windows: [] })),
        ]);
        json(res, 200, {
          client: llm.client,
          gate, gateMessage: llm.gate.messageFor(gate), blocking: llm.gate.isBlocking(gate),
          providers: llm.settings.providers(),
          models,
          settings: llm.settings.current(),
          usage,
          warnings: llm.settings.warnings(),
          failures: llm.settings.failures(20),
          pending: llm.approval.list(),
        });
      })().catch((e) => json(res, 500, { error: e.message }));
      return true;
    }

    if (route === "settings" && req.method === "POST") {
      readBody(req).then((b) => json(res, 200, llm.settings.set(b))).catch((e) => json(res, 500, { error: e.message }));
      return true;
    }

    if (route === "approve" && req.method === "POST") {
      readBody(req).then((b) => json(res, 200, { ok: llm.approval.answer(b.id, b.allow) })).catch((e) => json(res, 500, { error: e.message }));
      return true;
    }

    if (route === "models/refresh" && req.method === "POST") {
      llm.refreshModels().then((r) => json(res, 200, r)).catch((e) => json(res, 500, { error: e.message }));
      return true;
    }

    json(res, 404, { error: "unknown route" });
    return true;
  };
}
