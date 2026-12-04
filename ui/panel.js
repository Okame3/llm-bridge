// panel.js — LLMBridge の3画面（ゲート／承認カード／設定）
//
// アプリのHTMLに1行足すだけで動く：  <script src="/_llm/panel.js"></script>
// モーダル（position:fixed）で出すため、アプリのレイアウトを一切知らなくてよい。
// 既に自前の設定画面を持つアプリ（StoryForge等）は、この設定タブを使わず
// /_llm/state と /_llm/settings だけを叩いてもよい（見た目は各アプリの自由）。

(() => {
  if (window.__llmPanel) return; window.__llmPanel = true;
  const $ = (h) => { const d = document.createElement("div"); d.innerHTML = h.trim(); return d.firstElementChild; };
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const api = async (p, o) => (await fetch("/_llm/" + p, o)).json();

  const style = document.createElement("style");
  style.textContent = `
  .llm-fab{position:fixed;right:16px;bottom:16px;z-index:99998;width:44px;height:44px;border-radius:50%;
    border:1px solid #0003;background:#1f2430;color:#fff;font-size:18px;cursor:pointer;box-shadow:0 4px 14px #0004}
  .llm-fab[data-warn="1"]::after{content:"";position:absolute;top:6px;right:6px;width:9px;height:9px;border-radius:50%;background:#e5484d}
  .llm-mask{position:fixed;inset:0;z-index:99999;background:#0008;display:flex;align-items:center;justify-content:center;padding:16px}
  .llm-card{background:#14171f;color:#e8eaf0;border:1px solid #ffffff1f;border-radius:12px;max-width:620px;width:100%;
    max-height:86vh;overflow:auto;font:14px/1.6 system-ui,'Segoe UI',sans-serif;box-shadow:0 18px 50px #0009}
  .llm-card h3{margin:0;padding:14px 18px;border-bottom:1px solid #ffffff14;font-size:15px}
  .llm-body{padding:16px 18px}
  .llm-row{display:flex;gap:10px;align-items:center;margin:0 0 12px}
  .llm-row label{width:9em;color:#98a2b3;flex:none}
  .llm-card select,.llm-card input{background:#0e1118;color:#e8eaf0;border:1px solid #ffffff26;border-radius:7px;padding:6px 9px;flex:1}
  .llm-btns{display:flex;gap:8px;justify-content:flex-end;padding:12px 18px;border-top:1px solid #ffffff14}
  .llm-btn{border:1px solid #ffffff26;background:#232838;color:#e8eaf0;border-radius:8px;padding:7px 14px;cursor:pointer}
  .llm-btn.primary{background:#2f6fed;border-color:#2f6fed}
  .llm-btn.danger{background:#7a2226;border-color:#a33}
  .llm-note{background:#3a2a0e;border:1px solid #a5731f;color:#ffd79a;border-radius:8px;padding:9px 11px;margin-bottom:12px}
  .llm-cmd{background:#0b0e14;border:1px solid #ffffff1a;border-radius:8px;padding:10px;white-space:pre-wrap;
    word-break:break-all;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;margin:8px 0}
  .llm-meter{height:7px;background:#ffffff14;border-radius:4px;overflow:hidden;margin-top:4px}
  .llm-meter>i{display:block;height:100%;background:#2f6fed}
  .llm-fail{font-size:12px;color:#ff9d9d;border-top:1px solid #ffffff10;padding-top:8px;margin-top:10px}`;
  document.head.appendChild(style);

  let overlay = null;
  const close = () => { if (overlay) { overlay.remove(); overlay = null; } };
  function show(html, wire) {
    close();
    overlay = $(`<div class="llm-mask"><div class="llm-card">${html}</div></div>`);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
    wire && wire(overlay);
  }

  // ── 承認カード（最優先。ゲートや設定より前に出す） ──────────────────
  const queue = [];
  let showingPerm = false;
  function pumpPerm() {
    if (showingPerm || !queue.length) return;
    const p = queue.shift(); showingPerm = true;
    show(`<h3>実行の許可</h3><div class="llm-body">
      ${p.reason ? `<div>${esc(p.reason)}</div>` : ""}
      <div class="llm-cmd">${esc(p.command)}</div>
      <div style="color:#98a2b3;font-size:12px">許可すると、この操作がそのまま実行されます。5分で自動的に拒否されます。</div>
    </div><div class="llm-btns">
      <button class="llm-btn danger" data-a="0">拒否</button>
      <button class="llm-btn primary" data-a="1">許可</button></div>`,
      (root) => root.querySelectorAll("[data-a]").forEach((b) => b.onclick = async () => {
        await api("approve", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: p.id, allow: b.dataset.a === "1" }) });
        showingPerm = false; close(); pumpPerm();
      }));
  }
  try {
    const es = new EventSource("/_llm/events");
    es.onmessage = (e) => { const d = JSON.parse(e.data); if (d.t === "perm") { queue.push(d); pumpPerm(); } };
  } catch {}

  // ── ゲート＋設定 ────────────────────────────────────────────────
  async function openPanel() {
    const s = await api("state");
    if (s.blocking && s.gateMessage) {
      return show(`<h3>${esc(s.gateMessage.title)}</h3><div class="llm-body">
        <div>${esc(s.gateMessage.body)}</div>
        ${s.gateMessage.note ? `<div class="llm-note" style="margin-top:12px">${esc(s.gateMessage.note)}</div>` : ""}
      </div><div class="llm-btns"><button class="llm-btn primary" data-r>もう一度確認</button></div>`,
        (root) => root.querySelector("[data-r]").onclick = openPanel);
    }
    const cur = s.settings, prov = cur.provider;
    const modelOpts = [`<option value="">（既定に任せる）</option>`]
      .concat(s.models.map((m) => `<option value="${esc(m.id)}"${cur.models[prov] === m.id ? " selected" : ""}>${esc(m.displayName)}</option>`)).join("");
    const cm = s.models.find((m) => m.id === (cur.models[prov] || "")) || s.models.find((m) => m.isDefault) || {};
    const effOpts = [`<option value="">（既定に任せる）</option>`]
      .concat((cm.efforts || []).map((e) => `<option value="${esc(e)}"${(cur.effort[prov] || {}).default === e ? " selected" : ""}>${esc(e)}</option>`)).join("");

    show(`<h3>LLM設定 — ${esc(s.client)}</h3><div class="llm-body">
      ${s.warnings.map((w) => `<div class="llm-note">${esc(w)}</div>`).join("")}
      <div class="llm-row"><label>プロバイダ</label><select data-k="provider">
        ${s.providers.map((p) => `<option value="${esc(p.id)}"${p.id === prov ? " selected" : ""}>${esc(p.displayName)}</option>`).join("")}
      </select></div>
      <div class="llm-row"><label>モデル</label><select data-k="model">${modelOpts}</select></div>
      <div class="llm-row"><label>推論レベル</label><select data-k="effort"${(cm.efforts || []).length ? "" : " disabled"}>${effOpts}</select></div>
      ${prov === "claude" ? `<div class="llm-row"><label></label><button class="llm-btn" data-refresh>モデル一覧の更新を確認</button></div>` : ""}
      <div style="margin-top:14px;color:#98a2b3;font-size:12px">${esc(s.usage.purse || "")}</div>
      ${(s.usage.windows || []).map((w) => `<div style="margin-top:6px">${esc(w.label)} ${w.percent}%<div class="llm-meter"><i style="width:${Math.min(100, w.percent)}%"></i></div></div>`).join("")}
      ${s.usage.note ? `<div style="color:#98a2b3;font-size:12px;margin-top:6px">${esc(s.usage.note)}</div>` : ""}
      ${s.failures.length ? `<div class="llm-fail">直近の失敗：${s.failures.slice(0, 3).map((f) => esc(f.reason + " / " + f.message.slice(0, 60))).join("<br>")}</div>` : ""}
    </div><div class="llm-btns"><button class="llm-btn" data-x>閉じる</button></div>`,
      (root) => {
        root.querySelector("[data-x]").onclick = close;
        const send = async (patch) => { await api("settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) }); openPanel(); };
        root.querySelector('[data-k="provider"]').onchange = (e) => send({ provider: e.target.value });
        root.querySelector('[data-k="model"]').onchange = (e) => send({ models: { [prov]: e.target.value || null } });
        const ef = root.querySelector('[data-k="effort"]');
        if (ef) ef.onchange = (e) => send({ effort: { [prov]: { ...(cur.effort[prov] || {}), default: e.target.value || null } } });
        const rf = root.querySelector("[data-refresh]");
        if (rf) rf.onclick = async () => { rf.textContent = "確認中…"; const r = await api("models/refresh", { method: "POST" }); alert(r.message || "更新の確認が終わりました"); openPanel(); };
      });
  }

  const fab = $(`<button class="llm-fab" title="LLM設定">⚙</button>`);
  fab.onclick = openPanel;
  document.body.appendChild(fab);
  api("state").then((s) => { if (s.blocking || s.warnings.length) fab.dataset.warn = "1"; }).catch(() => {});
})();
