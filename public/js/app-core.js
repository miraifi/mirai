// The app's own core (the /app page is "bare": no site.js, no marketing header). Same small API the site's pages use
// (window.MIRAI): config, DOM and format helpers, the JSON API, toast, modal, copy, the live block, and the wallet
// through EIP-6963 (with window.ethereum as a fallback). The Go mode modules (go-*.js) read it from window.MIRAI.
import { WC_NAME, WC_ICON, connectWC, restoreWC, disconnectWC } from "./wc.js";
import "/js/i18n.js";   // the site language picker and translations
const S = window.SITE || {};
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const fmt = {
  usd: (n, d) => { const v = Number(n || 0); const dd = d ?? (Math.abs(v) >= 1000 ? 0 : 2); return "$" + v.toLocaleString("en-US", { minimumFractionDigits: dd, maximumFractionDigits: dd }); },
  num: (n) => Number(n || 0).toLocaleString("en-US"),
  short: (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : ""),
  ago: (t) => { if (!t) return "—"; const s = Math.max(1, Math.floor(Date.now() / 1000 - t)); if (s < 60) return s + "s ago"; if (s < 3600) return Math.floor(s / 60) + "m ago"; if (s < 86400) return Math.floor(s / 3600) + "h ago"; return Math.floor(s / 86400) + "d ago"; },
  date: (t) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "—"),
  esc,
};
export async function api(path, opt) {
  const r = await fetch(path, opt);
  if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; try { e.body = await r.json(); } catch {} throw e; }
  return r.json();
}
const INFO = '<svg class="ic" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="7.2"/><path d="M10 9v4.5M10 6.5v.1"/></svg>';
export function toast(msg) {
  let t = $(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); t.setAttribute("aria-live", "polite"); t.innerHTML = INFO + "<span></span>"; document.body.append(t); }
  t.querySelector("span").textContent = msg; t.classList.add("show");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), Math.max(2600, Math.min(6000, String(msg).length * 55)));
}
export async function copy(text, label = "Copied") { try { await navigator.clipboard.writeText(text); toast(label); } catch { toast("Copy failed: select it by hand"); } }
export function modal(html) {
  const m = document.createElement("div");
  m.className = "modal open";
  m.innerHTML = `<div class="modal-box" role="dialog" aria-modal="true">${html}</div>`;
  const opener = document.activeElement;
  document.body.append(m);
  m.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { m.remove(); return; }
    if (e.key !== "Tab") return;   // keep the focus inside the dialog
    const f = [...m.querySelectorAll("button:not([disabled]), input:not([disabled]):not([type=hidden]), select, textarea, a[href]")].filter((x) => x.offsetParent);
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
  });
  // back to where the person was once the dialog goes, whoever removes it
  new MutationObserver((_, o) => { if (!m.isConnected) { o.disconnect(); if (opener?.isConnected && !document.querySelector(".modal")) opener.focus?.(); } }).observe(document.body, { childList: true });
  const G = window.gsap;
  if (G && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    G.fromTo(m, { opacity: 0 }, { opacity: 1, duration: .4, ease: "power2.out" });
    G.fromTo(m.firstElementChild, { opacity: 0, scale: .94, y: 14, filter: "blur(8px)" }, { opacity: 1, scale: 1, y: 0, filter: "blur(0px)", duration: .6, ease: "expo.out", clearProps: "filter,transform" });
  }
  setTimeout(() => m.querySelector("button")?.focus(), 30);
  return m;
}
const CUBE = '<svg viewBox="0 0 20 20" width="20" height="20"><path d="M10 1 18.5 5.5 10 10 1.5 5.5Z" fill="#9fd6a6"/><path d="M1.5 5.5 10 10v9L1.5 14.5Z" fill="#4c6b50"/><path d="M18.5 5.5 10 10v9l8.5-4.5Z" fill="#76a07b"/></svg>';

// ── wallet (EIP-6963)
const providers = new Map();
addEventListener("eip6963:announceProvider", (e) => { const d = e.detail; if (d?.info?.uuid && !/phantom|solflare|backpack/i.test(d.info.name)) providers.set(d.info.uuid, d); });
const ask = () => dispatchEvent(new Event("eip6963:requestProvider"));
[0, 80, 250, 600, 1200].forEach((t) => setTimeout(ask, t));
const emit = () => document.dispatchEvent(new CustomEvent("mirai:wallet", { detail: wallet }));
export const wallet = {
  provider: null, address: "", chainId: 0, name: "",
  get connected() { return Boolean(this.address); },
  async pick() {
    ask(); await new Promise((r) => setTimeout(r, 250));
    let list = [...providers.values()];
    if (!list.length && window.ethereum) list = [{ info: { uuid: "injected", name: "Browser wallet", icon: "" }, provider: window.ethereum }];
    const none = !list.length;
    list.push({ info: { uuid: "wc", name: none ? "Connect your phone wallet" : "Phone wallet (WalletConnect)" }, wc: true });
    return new Promise((resolve, reject) => {
      const m = modal(`<h3>Connect a wallet</h3><p class="note">${esc(S.chainName || "Robinhood Chain")} (chain ${esc(S.chainId)}). Connecting only reads your address; every transaction asks you first.</p>
        ${none ? `<p class="note">No wallet in this browser. Connect the wallet on your phone instead: MetaMask, Rabby, Trust, OKX and others, through WalletConnect.</p>` : ""}
        <div class="wallets">${list.map((w, i) => `<button type="button" data-i="${i}">${w.wc ? WC_ICON : w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : CUBE}<span>${esc(w.info.name)}</span></button>`).join("")}</div>
        <button class="btn ghost sm" type="button" data-close>Cancel</button>`);
      m.addEventListener("click", async (e) => {
        const b = e.target.closest("[data-i]");
        if (e.target.closest("[data-close]") || e.target === m) { m.remove(); reject(new Error("cancelled")); }
        if (!b) return;
        m.remove();
        try { resolve(await this.use(list[+b.dataset.i])); } catch (err) { reject(err); }
      });
    });
  },
  async use(w) {
    const p = w.wc ? await connectWC() : w.provider;
    const name = w.wc ? WC_NAME : w.info.name;
    const [addr] = await p.request({ method: "eth_requestAccounts" });
    this.provider = p; this.address = addr; this.name = name;
    try { localStorage.setItem("mirai.wallet", name); } catch {}
    await this.ensureChain();
    p.on?.("accountsChanged", (a) => { this.address = a[0] || ""; emit(); });
    p.on?.("chainChanged", (c) => { this.chainId = parseInt(c, 16); emit(); });
    if (w.wc) p.on?.("disconnect", () => { if (this.provider === p) this.disconnect(); });
    emit();
    return addr;
  },
  async ensureChain() {
    const want = "0x" + Number(S.chainId).toString(16);
    const cur = await this.provider.request({ method: "eth_chainId" });
    this.chainId = parseInt(cur, 16);
    if (cur === want) return;
    try { await this.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }); }
    catch (e) {
      if (e?.code === 4001) throw e;
      await this.provider.request({ method: "wallet_addEthereumChain", params: [{ chainId: want, chainName: S.chainName, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [S.walletRpc], blockExplorerUrls: S.explorer ? [S.explorer] : [] }] });
    }
    this.chainId = Number(S.chainId);
  },
  async connect() { if (this.address) return this.address; return this.pick(); },
  disconnect() { if (this.name === WC_NAME) disconnectWC().catch(() => {}); this.address = ""; this.provider = null; this.name = ""; try { localStorage.removeItem("mirai.wallet"); } catch {} emit(); },
};
async function autoReconnect() {
  let name = ""; try { name = localStorage.getItem("mirai.wallet") || ""; } catch {}
  if (!name) return;
  if (name === WC_NAME) {   // a phone wallet from an earlier visit: its session comes back without opening anything
    const p = await restoreWC();
    if (p?.accounts?.[0]) { wallet.provider = p; wallet.address = p.accounts[0]; wallet.name = name; wallet.chainId = Number(p.chainId) || 0; p.on?.("accountsChanged", (x) => { wallet.address = x[0] || ""; emit(); }); p.on?.("chainChanged", (c) => { wallet.chainId = parseInt(c, 16); emit(); }); p.on?.("disconnect", () => { if (wallet.provider === p) wallet.disconnect(); }); emit(); }
    return;
  }
  ask(); await new Promise((r) => setTimeout(r, 700));
  const w = [...providers.values()].find((x) => x.info.name === name) || (window.ethereum && name === "Browser wallet" ? { info: { name }, provider: window.ethereum } : null);
  if (!w) return;
  try {
    const a = await w.provider.request({ method: "eth_accounts" });
    if (a[0]) { wallet.provider = w.provider; wallet.address = a[0]; wallet.name = name; wallet.chainId = parseInt(await w.provider.request({ method: "eth_chainId" }), 16); w.provider.on?.("accountsChanged", (x) => { wallet.address = x[0] || ""; emit(); }); emit(); }
  } catch {}
}

// ── the live block
async function live() {
  try { const s = await api("/api/status"); M.status = s; document.dispatchEvent(new CustomEvent("mirai:status", { detail: s })); }
  catch { document.dispatchEvent(new CustomEvent("mirai:status", { detail: null })); }
}

export const M = { S, $, $$, esc, fmt, api, toast, copy, wallet, modal, I: { cube: CUBE }, status: null };
window.MIRAI = M;
document.documentElement.dataset.theme = "dark";
document.addEventListener("click", (e) => { const c = e.target.closest("[data-copy]"); if (c) { e.preventDefault(); copy(c.dataset.copy, "Address copied"); } });
live(); setInterval(live, 8000);
autoReconnect();
