// MIRAI Lab pages: the home tour (/lab.html) and one guided page per draft (/lab-<n>.html, <main data-lab="n">).
// Everything comes from the lab API: /lab/api/config (chain), /lab/api/drafts (steps), /lab/api/actions (fields).
// The wallet is the site's own (site.js); on these pages it targets the lab's chain. Each step is shown before it is
// signed, and each result is read back from the chain through /lab/api/tx.
import { M, fmt } from "/js/site.js";
const { $, $$, esc, toast, wallet, S } = M;

const main = $("main[data-lab]");
const page = main?.dataset.lab || "home";
const KEY = "mirai.lab";
let cfg = null, drafts = [], tour = [], actions = new Map();
let mem = {};
try { mem = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { mem = {}; }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(mem)); } catch {} };
const remember = (o) => { for (const [k, v] of Object.entries(o || {})) if (v !== undefined && v !== null && v !== "") mem[k] = String(v); save(); renderMemory(); };
const pending = {}; // values for a later step's form, from a signing step

async function j(path, opt) {
  const r = await fetch(path, opt);
  const b = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(b.reason || b.error || `HTTP ${r.status}`); e.refusal = b.reason; throw e; }
  return b;
}
const post = (path, body) => j(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const pretty = (o) => esc(JSON.stringify(o, null, 2));
const short = (a) => (a && /^0x[0-9a-fA-F]{40}$/.test(a) ? fmt.short(a) : a);
const explorerTx = (h) => (cfg?.explorer ? `<a class="link" href="${esc(cfg.explorer)}/tx/${esc(h)}" target="_blank" rel="noopener">${esc(fmt.short(h))}</a>` : `<span class="mono">${esc(fmt.short(h))}</span>`);

// ── wallet on the lab chain ──
async function labWallet() {
  await wallet.connect();
  if (wallet.chainId !== cfg.chainId) await wallet.ensureChain();
  return wallet.address;
}
async function sendSteps(steps, out) {
  const from = await labWallet();
  const results = [];
  for (const [i, st] of steps.entries()) {
    out.insertAdjacentHTML("beforeend", `<p class="note" data-run="${i}">Step ${i + 1} of ${steps.length}: ${esc(st.label)}. Confirm it in your wallet…</p>`);
    const line = $(`[data-run="${i}"]`, out);
    let hash;
    try {
      hash = await wallet.provider.request({ method: "eth_sendTransaction", params: [{ from, to: st.to, data: st.data, value: "0x0" }] });
    } catch (e) {
      line.textContent = `Step ${i + 1}: ${e?.code === 4001 ? "cancelled in the wallet" : (e?.message || "not sent").slice(0, 160)}.`;
      throw e;
    }
    line.innerHTML = `Step ${i + 1} sent (${explorerTx(hash)}). Reading it back from the chain…`;
    const r = await readBack(hash);
    line.innerHTML = `Step ${i + 1}: <b>${esc(r.status)}</b> in block ${esc(r.block ?? "?")} (${explorerTx(hash)}). ${esc(r.reason || "")}`;
    results.push(r);
    if (r.status !== "success") throw new Error(r.reason || "reverted");
    remember(r.found);
  }
  return results;
}
async function readBack(hash) {
  for (let k = 0; k < 6; k++) {
    const r = await j(`/lab/api/tx?hash=${hash}`).catch(() => null);
    if (r && r.status !== "pending") return r;
  }
  return { hash, status: "pending", words: "Not in a block yet." };
}
async function signTyped(td) {
  const from = await labWallet();
  const typed = { ...td, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }], ...td.types } };
  return wallet.provider.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(typed)] });
}

// ── the wallet panel: connect, drip, test dollars ──
function walletPanel() {
  return `<div class="action-box notch lab-wallet" id="labWallet">
    <h3>Your wallet on the lab chain</h3>
    <p class="note">${esc(cfg.chainName)} (chain ${cfg.chainId}). Test tokens of no value. Nothing is signed until you confirm it in your wallet.</p>
    <dl class="kv" id="wkv"><dt>Wallet</dt><dd>not connected</dd></dl>
    <div class="input-row">
      <button class="btn primary sm" type="button" data-w="connect">${wallet.connected ? "Refresh" : "Connect wallet"}</button>
      <button class="btn sm" type="button" data-w="drip">Get test ETH</button>
      <button class="btn sm" type="button" data-w="mint">Mint 5 tUSDG</button>
    </div>
    <p class="hint" id="wmsg">${esc(cfg.drip?.words || "")}</p>
  </div>`;
}
async function refreshWallet() {
  const kv = $("#wkv");
  if (!kv) return;
  if (!wallet.connected) { kv.innerHTML = "<dt>Wallet</dt><dd>not connected</dd>"; return; }
  remember({ me: wallet.address });
  try {
    const w = await j(`/lab/api/wallet?address=${wallet.address}`);
    kv.innerHTML = `<dt>Wallet</dt><dd>${esc(short(w.address))}</dd><dt>Test ETH</dt><dd>${esc(Number(w.eth).toFixed(5))}</dd><dt>tUSDG</dt><dd>${esc(w.tUSDG)}</dd><dt>Agents</dt><dd>${esc(w.agents.join(", ") || "none yet")}</dd>${w.made.length ? `<dt>Made in the lab</dt><dd>${w.made.slice(-6).map((m) => `${esc(m.kind)} ${esc(short(m.address))}`).join("<br>")}</dd>` : ""}`;
    if (w.agents.length && !mem.agentId) remember({ agentId: w.agents[w.agents.length - 1] });
    if (!mem.agentWallet) remember({ agentWallet: w.address });
  } catch (e) { kv.innerHTML = `<dt>Wallet</dt><dd>${esc(short(wallet.address))}</dd><dt>Read</dt><dd>${esc(e.message)}</dd>`; }
}
async function onWallet(btn) {
  const msg = $("#wmsg");
  try {
    if (btn === "connect") { await labWallet(); await refreshWallet(); return; }
    const from = await labWallet();
    if (btn === "drip") {
      const st = await j(`/lab/api/drip?address=${from}`);
      if (!st.enabled) { msg.textContent = st.words; return; }
      const hex = "0x" + [...new TextEncoder().encode(st.message)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const signature = await wallet.provider.request({ method: "personal_sign", params: [hex, from] });
      const r = await post("/lab/api/drip", { address: from, issuedAt: st.issuedAt, signature });
      msg.textContent = r.words;
      setTimeout(refreshWallet, 3000);
    }
    if (btn === "mint") {
      const p = await post("/lab/api/mint_test_dollars", { from, amount: "5" });
      await sendSteps(p.steps, msg);
      await refreshWallet();
    }
  } catch (e) { msg.textContent = e.refusal || e.message || "Not done."; }
}

// ── steps ──
function fieldsOf(name, fill = {}) {
  const a = actions.get(name);
  if (!a) return "";
  return a.params.map((p) => {
    let v = p.name === "from" ? mem.me || "" : pending[name]?.[p.name] ?? (fill[p.name] ? mem[fill[p.name]] : undefined) ?? (mem[p.name] && ["agentId", "line", "backer", "payee", "cml", "token", "loanId", "lockId", "positionId", "pool", "feed", "writer", "recordId", "declarationId", "pair", "statusSource"].includes(p.name) ? mem[p.name] : undefined) ?? p.default ?? "";
    if (v === "<the signature>") v = "";
    const id = `f-${name}-${p.name}`;
    if (p.kind === "bool") return `<div class="field"><label for="${id}">${esc(p.name)}</label><select class="input" id="${id}" data-p="${esc(p.name)}"><option value="false"${String(v) !== "true" ? " selected" : ""}>no</option><option value="true"${String(v) === "true" ? " selected" : ""}>yes</option></select><span class="hint">${esc(p.description)}</span></div>`;
    return `<div class="field"><label for="${id}">${esc(p.name)}${p.required ? "" : " (optional)"}</label><input class="input${p.kind === "address" || p.kind === "hex" || p.kind === "bytes32" ? " mono" : ""}" id="${id}" data-p="${esc(p.name)}" value="${esc(v)}" autocomplete="off" spellcheck="false"><span class="hint">${esc(p.description)}</span></div>`;
  }).join("");
}
function argsOf(box) {
  const o = {};
  for (const el of $$("[data-p]", box)) { const v = el.value.trim(); if (v !== "") o[el.dataset.p] = v; }
  return o;
}
function agentView(name, args, kind) {
  const base = location.origin;
  const mcp = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  const http = kind === "read" ? `curl "${base}/lab/api/${name}?${new URLSearchParams(args)}"` : `curl -X POST ${base}/lab/api/${name} \\\n  -H 'content-type: application/json' \\\n  -d '${JSON.stringify(args)}'`;
  return `<details class="lab-agent"><summary>The same step for an agent: MCP and HTTP</summary>
    <p class="hint">MCP server: <span class="mono">${esc(base)}/lab/mcp</span> (JSON-RPC over HTTP POST).</p>
    <div class="code">${esc(JSON.stringify(mcp, null, 2))}</div><div class="code">${esc(http)}</div></details>`;
}
function stepCard(s, i, draftN) {
  const a = actions.get(s.action);
  if (!a) return "";
  return `<article class="lab-step card" data-action="${esc(s.action)}" data-fill='${esc(JSON.stringify(s.fill || {}))}'>
    <header><span class="pill${a.kind === "read" ? "" : " acc"}">${i !== null ? `Step ${i + 1}` : "Read"}${a.draft && a.draft !== draftN ? ` · ERC-${a.draft}` : ""}</span><h3>${esc(a.title)}</h3></header>
    <p class="note">${esc(s.why || a.summary)}</p>
    <div class="lab-fields">${fieldsOf(s.action, s.fill)}</div>
    <div class="input-row"><button class="btn ${a.kind === "read" ? "" : "primary "}sm" type="button" data-go>${a.kind === "read" ? "Read from the chain" : a.kind === "sign" ? "Show what you sign" : "Show the transaction"}</button></div>
    <div class="lab-out" aria-live="polite"></div>
    ${agentView(s.action, {}, a.kind)}
  </article>`;
}
function renderPrepared(out, p) {
  const sims = new Map((p.simulation || []).map((x) => [x.step, x]));
  const list = p.steps.map((st, i) => {
    const sim = sims.get(i + 1);
    return `<li><b>${esc(st.label)}</b><br><span class="hint">${esc(st.call.contract)}.${esc(st.call.function)}(${esc(st.call.args.map((x) => (typeof x === "string" && x.length > 70 ? x.slice(0, 66) + "…" : JSON.stringify(x))).join(", "))}) at <span class="mono">${esc(short(st.to))}</span></span>${st.words ? `<br><span class="note">${esc(st.words)}</span>` : ""}${sim ? `<br><span class="hint">${sim.ok === true ? "Simulated: it goes through." : sim.ok === null ? esc(sim.reason) : `Simulated: ${esc(sim.reason)}`}</span>` : ""}</li>`;
  }).join("");
  out.innerHTML = `<div class="lab-prepared"><p class="note">Nothing is signed yet. ${p.steps.length === 1 ? "One transaction" : `${p.steps.length} transactions, in order`}, chain ${p.chainId}, from <span class="mono">${esc(short(p.from))}</span>:</p><ol>${list}</ol>
    ${p.wallet ? `<p class="${p.wallet.short ? "notice" : "note"}">${esc(p.wallet.words)}</p>` : ""}
    ${p.statement ? `<details><summary>The statement file (${p.statement.bytes} bytes, hash ${esc(fmt.short(p.statement.feedbackHash))})</summary><div class="code">${pretty(p.statement.file)}</div></details>` : ""}
    <div class="input-row"><button class="btn primary sm" type="button" data-send>Sign and send</button><button class="btn ghost sm" type="button" data-raw>Raw</button></div><div class="lab-run"></div><div class="code" hidden>${pretty(p.steps)}</div></div>`;
  $("[data-raw]", out).onclick = () => { const c = $(".code", out); c.hidden = !c.hidden; };
  $("[data-send]", out).onclick = async (e) => {
    e.target.disabled = true;
    const run = $(".lab-run", out);
    try {
      const res = await sendSteps(p.steps, run);
      const last = res[res.length - 1];
      run.insertAdjacentHTML("beforeend", `<p class="note">Read back: ${esc(last.words)}${Object.keys(last.found || {}).length ? ` Remembered for the next steps: ${Object.entries(last.found).map(([k, v]) => `${esc(k)} ${esc(short(v))}`).join(", ")}.` : ""}</p><details><summary>Events</summary><div class="code">${pretty(last.events)}</div></details>`);
      refreshWallet();
      refillForms();
    } catch (err) { run.insertAdjacentHTML("beforeend", `<p class="notice">${esc(err.refusal || err.message || "Stopped.")}</p>`); }
    e.target.disabled = false;
  };
}
async function go(card) {
  const name = card.dataset.action, a = actions.get(name), out = $(".lab-out", card);
  const args = argsOf(card);
  $(".lab-agent", card).outerHTML = agentView(name, args, a.kind);
  out.innerHTML = `<p class="hint">${a.kind === "read" ? "Reading…" : "Preparing and checking…"}</p>`;
  try {
    if (a.kind === "read") {
      const r = await j(`/lab/api/${name}?${new URLSearchParams(args)}`);
      out.innerHTML = `${r.words ? `<p class="note">${esc(r.words)}</p>` : ""}<div class="code">${pretty(r)}</div>`;
      return;
    }
    if (!args.from) args.from = await labWallet();
    const p = await post(`/lab/api/${name}`, args);
    if (p.kind === "sign") return renderSign(out, p, args);
    renderPrepared(out, p);
  } catch (e) { out.innerHTML = `<p class="notice"><b>Refused.</b> ${esc(e.refusal || e.message)}</p>`; }
}
function renderSign(out, p, args) {
  out.innerHTML = `<p class="note">No transaction and no gas: your wallet signs this typed data (EIP-712, ${esc(p.typedData.primaryType)}).</p><div class="code">${pretty(p.typedData)}</div><div class="input-row"><button class="btn primary sm" type="button" data-sign>Sign</button></div><div class="lab-run"></div>`;
  $("[data-sign]", out).onclick = async () => {
    const run = $(".lab-run", out);
    try {
      const sig = await signTyped(p.typedData);
      const next = { ...p.next.with };
      for (const k of Object.keys(next)) if (next[k] === "<the signature>") next[k] = sig;
      if (p.next.action === p.action) {
        const again = await post(`/lab/api/${p.action}`, { ...args, ...next });
        renderPrepared(out, again);
        return;
      }
      pending[p.next.action] = next;
      remember({ consentSignature: sig, consentDeadline: next.deadline });
      run.innerHTML = `<p class="note">Signed. The next step (${esc(actions.get(p.next.action)?.title || p.next.action)}) has the signature filled in.</p>`;
      refillForms();
    } catch (e) { run.innerHTML = `<p class="notice">${esc(e.refusal || e.message || "Not signed.")}</p>`; }
  };
}
function refillForms() {
  for (const card of $$(".lab-step")) {
    const fill = JSON.parse(card.dataset.fill || "{}");
    const box = $(".lab-fields", card);
    const typed = argsOf(card);
    box.innerHTML = fieldsOf(card.dataset.action, fill);
    for (const el of $$("[data-p]", box)) if (!el.value && typed[el.dataset.p]) el.value = typed[el.dataset.p];
  }
}
function renderMemory() {
  const el = $("#labMem");
  if (!el) return;
  const keys = Object.keys(mem).filter((k) => k !== "me" && k !== "consentSignature");
  el.innerHTML = keys.length ? `<dl class="kv">${keys.map((k) => `<dt>${esc(k)}</dt><dd>${esc(short(mem[k]))}</dd>`).join("")}</dl><button class="btn ghost sm" type="button" id="labForget">Forget these</button>` : `<p class="hint">Ids and addresses from your results appear here and fill the next steps.</p>`;
  const f = $("#labForget");
  if (f) f.onclick = () => { mem = { me: mem.me }; save(); renderMemory(); refillForms(); };
}

// ── pages ──
function draftTabs(current) {
  return `<nav class="tabs lab-tabs" aria-label="Drafts"><a href="/lab.html"${current === "home" ? ' aria-current="page"' : ""}>Tour</a>${drafts.map((d) => `<a href="/lab-${d.n}.html"${String(d.n) === current ? ' aria-current="page"' : ""}><span class="n">${d.n}</span>${esc(d.title)}</a>`).join("")}</nav>`;
}
function renderHome() {
  $("#labTabs").innerHTML = draftTabs("home");
  $("#labSide").innerHTML = walletPanel() + `<div class="action-box notch"><h3>Remembered</h3><div id="labMem"></div></div>`;
  $("#labTour").innerHTML = `<ol class="lab-tour">${tour.map((t, i) => `<li class="card"><span class="pill acc">${String(i + 1).padStart(2, "0")}${t.draft ? ` · ERC-${t.draft}` : ""}</span><h3>${esc(t.title)}</h3><p class="note">${esc(t.why)}</p><p class="hint">${t.actions.map((a) => esc(actions.get(a)?.title || a)).join(" → ")}</p>${t.draft ? `<a class="link" href="/lab-${t.draft}.html">Open the ERC-${t.draft} page →</a>` : ""}</li>`).join("")}</ol>`;
  $("#labDrafts").innerHTML = drafts.map((d) => `<a class="lane notch lab-card" href="/lab-${d.n}.html"><span class="no">${d.n}</span><h3>${esc(d.title)}</h3><p>${esc(d.short)}</p><span class="fit"><span>${d.steps.length} steps</span><span>Open →</span></span></a>`).join("");
  $("#labStart").innerHTML = stepCard({ action: "wallet", fill: { address: "me" }, why: "What your wallet holds on the lab chain, the agents it owns and the lab contracts it made." }, null) + stepCard({ action: "register_agent" }, 0);
  $("#labAgents").innerHTML = `<div class="code">${esc(`# MCP (JSON-RPC 2.0 over HTTP POST)\nclaude mcp add --transport http mirai-lab ${location.origin}/lab/mcp\n\n# HTTP API\ncurl ${location.origin}/lab/openapi.json\ncurl ${location.origin}/lab/api/lab_status\ncurl -X POST ${location.origin}/lab/api/mint_test_dollars -H 'content-type: application/json' -d '{"from":"0xYourWallet","amount":"5"}'\n# → unsigned transactions: sign and send them yourself, then\ncurl "${location.origin}/lab/api/tx?hash=0x…"`)}</div>`;
  renderMemory();
}
function renderDraft(n) {
  const d = drafts.find((x) => String(x.n) === n);
  if (!d) { main.insertAdjacentHTML("beforeend", `<div class="wrap"><p class="notice">Unknown draft.</p></div>`); return; }
  $("#labTabs").innerHTML = draftTabs(n);
  $("#labSide").innerHTML = walletPanel() + `<div class="action-box notch"><h3>Remembered</h3><div id="labMem"></div></div><div class="action-box notch"><h3>Contracts</h3><dl class="kv">${d.contracts.map((k) => `<dt>${esc(k)}</dt><dd>${esc(short(cfg.contracts[k] || "not deployed"))}</dd>`).join("")}</dl></div>`;
  $("#labSteps").innerHTML = d.steps.map((s, i) => stepCard(s, i, d.n)).join("");
  $("#labReads").innerHTML = d.reads.map((s) => stepCard(s, null, d.n)).join("");
  renderMemory();
}

async function boot() {
  try {
    [cfg, { drafts, tour }] = await Promise.all([j("/lab/api/config"), j("/lab/api/drafts")]);
    actions = new Map((await j("/lab/api/actions")).actions.map((a) => [a.name, a]));
  } catch (e) {
    main.insertAdjacentHTML("afterbegin", `<div class="wrap"><p class="notice">The lab's API cannot be reached right now (${esc(e.message)}).</p></div>`);
    return;
  }
  // the site's wallet code targets S.chainId: on lab pages that is the lab's chain
  Object.assign(S, { chainId: cfg.chainId, chainName: cfg.chainName, walletRpc: cfg.rpc, explorer: cfg.explorer });
  const banner = $("#labChain");
  if (banner) banner.innerHTML = `${esc(cfg.chainName)} · chain ${cfg.chainId} · ${cfg.deployed ? "contracts deployed" : "contracts not deployed yet"}${cfg.writable ? "" : ` · ${esc(cfg.problems[0] || "")}`}`;
  if (banner && !cfg.deployed) banner.insertAdjacentHTML("afterend", `<p class="lab-off" role="note"><b>Not deployed yet.</b> The lab's contracts are not on the ${esc(cfg.chainName)} yet. Every draft and step can be read now; nothing can be prepared or signed until they are deployed.</p>`);
  if (page === "home") renderHome(); else renderDraft(page);
  main.addEventListener("click", (e) => {
    const g = e.target.closest("[data-go]");
    if (g) go(g.closest(".lab-step"));
    const w = e.target.closest("[data-w]");
    if (w) onWallet(w.dataset.w);
  });
  document.addEventListener("mirai:wallet", refreshWallet);
  refreshWallet();
}
boot();
