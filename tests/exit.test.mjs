// exit.test.mjs — 安全に終わる口（safeExit）の試験（2026-11-14）
//
//   node --test tests\exit.test.mjs          （LLMBridge のフォルダで。PowerShell から）
//
// 本物の LLM もネットも使わない。子の node を作り物のスクリプト（%TEMP% の llmbridge-dummy-exit-*）で走らせて、終わりのコードを見る。
// 地雷の再現は、この試験の中に立てるローカルの小さな http（127.0.0.1・空きポート・中身はダミーの x）で。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safeExit, SAFE_EXIT_WAIT_MS } from "../exit.js";
import * as bridge from "../index.js";

const EXIT_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "exit.js")).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmbridge-dummy-exit-"));
let n = 0;

// 作り物の子を走らせる。body の中では safeExit・SAFE_EXIT_WAIT_MS・out(文字) が使える。終わる時に「EXIT <コード> <ミリ秒>」を出す
function child(body, args = []) {
  const file = path.join(dir, `dummy-child-${++n}.mjs`);
  fs.writeFileSync(file, [
    `import fs from "node:fs";`,
    `import { safeExit, SAFE_EXIT_WAIT_MS } from ${JSON.stringify(EXIT_URL)};`,
    `const out = (s) => fs.writeSync(1, s + "\\n");`,
    `const t0 = Date.now();`,
    `process.on("exit", (c) => out("EXIT " + c + " " + (Date.now() - t0)));`,
    body,
  ].join("\n"));
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [file, ...args.map(String)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (code, signal) => {
      const m = /EXIT (-?\d+) (\d+)/.exec(stdout);
      resolve({ code, signal, stdout, stderr, waited: m ? Number(m[2]) : null });
    });
  });
}

test("safeExit：待ってから、渡したコードで終わる（後ろの仕事は走らない）", async () => {
  const r = await child(`await safeExit(7, { waitMs: 150 });\nout("AFTER");`);
  assert.equal(r.code, 7);
  assert.ok(!r.stdout.includes("AFTER"), "await の後ろが走った");
  assert.ok(r.waited >= 140, `待ちが短い：${r.waited} ミリ秒`);
});

test("safeExit：待ちの既定は 300 ミリ秒。おかしな waitMs は既定に落とす", async () => {
  assert.equal(SAFE_EXIT_WAIT_MS, 300);
  const a = await child(`safeExit(0);`);
  assert.equal(a.code, 0);
  assert.ok(a.waited >= 290, `既定の待ちが短い：${a.waited} ミリ秒`);
  for (const bad of ["-1", "NaN", `"x"`, "null"]) {
    const b = await child(`safeExit(0, { waitMs: ${bad} });`);
    assert.equal(b.code, 0);
    assert.ok(b.waited >= 290, `waitMs: ${bad} の待ちが短い：${b.waited} ミリ秒`);
  }
  const c = await child(`safeExit(0, { waitMs: 0 });`);        // 0 は「待たない」として通す
  assert.equal(c.code, 0);
  assert.ok(c.waited < 250, `waitMs: 0 が待った：${c.waited} ミリ秒`);
});

test("safeExit：一度呼んだら、その終わり方で決まり（後から呼んでも変わらない）", async () => {
  const r = await child(`const a = safeExit(3, { waitMs: 120 });\nconst b = safeExit(9, { waitMs: 0 });\nout("SAME " + (a === b));`);
  assert.equal(r.code, 3);
  assert.ok(r.stdout.includes("SAME true"));
  assert.ok(r.waited >= 110, `後から呼んだ方の待ちで終わった：${r.waited} ミリ秒`);
});

test("safeExit：コードを渡さなければ process.exit() と同じ（process.exitCode）", async () => {
  const r = await child(`process.exitCode = 4;\nsafeExit(undefined, { waitMs: 20 });`);
  assert.equal(r.code, 4);
});

test("safeExit：常駐する子がいても終わる（運用ルール：全経路で process.exit）", async () => {
  // 子が、終わらない孫（stdio のパイプを持ったまま眠る node）を抱えたまま safeExit する
  const r = await child([
    `import { spawn } from "node:child_process";`,
    `const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });`,
    `out("GRAND " + g.pid);`,
    `process.on("exit", () => { try { g.kill(); } catch {} });`,
    `await safeExit(5, { waitMs: 50 });`,
  ].join("\n"));
  assert.equal(r.code, 5);
  assert.ok(r.waited < 5000, `居座った：${r.waited} ミリ秒`);
});

test("入口（index.js）から同じ safeExit が取れる", () => {
  assert.equal(bridge.safeExit, safeExit);
  assert.equal(bridge.SAFE_EXIT_WAIT_MS, 300);
  assert.equal(typeof bridge.createLLM, "function");
});

test("地雷の再現（ローカルの作り物の http）：fetch で長い応答を読んだ直後でも、safeExit なら 0 で終わる", async (t) => {
  // 2000 バイト× 50 個を続けて返す（2026-11-14・node v24.14.0 では、これを読んだ直後に process.exit(0) すると 8/8 落ちた）
  const srv = http.createServer((q, s) => {
    s.writeHead(200, { "content-type": "text/plain" });
    for (let i = 0; i < 50; i++) s.write("x".repeat(2000));
    s.end();
  });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  try {
    const fetchThen = (end) => `const r = await fetch(process.argv[2]);\nconst text = await r.text();\nout("LEN " + text.length);\n${end}`;
    // 直後に終わると落ちるか（その node しだい。直っている版では落ちない＝ここは数えるだけで、合否にしない）
    let crashed = 0;
    for (let i = 0; i < 3; i++) { const r = await child(fetchThen(`process.exit(0);`), [url]); if (r.code !== 0) crashed++; }
    t.diagnostic(`${process.platform}・node ${process.version}：fetch の直後に process.exit(0) → 3 回のうち ${crashed} 回落ちた`);
    // safeExit なら落ちない
    for (let i = 0; i < 5; i++) {
      const r = await child(fetchThen(`await safeExit(0);`), [url]);
      assert.ok(r.stdout.includes("LEN 100000"), "応答を読めていない");
      assert.equal(r.code, 0, `safeExit でも落ちた（${i + 1} 回目）：code=${r.code} signal=${r.signal} ${r.stderr.slice(0, 200)}`);
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
  }
});

// 作り物の子のスクリプトは %TEMP%\llmbridge-dummy-exit-* に残す（ほかの試験と同じ。試験は何も消さない）
