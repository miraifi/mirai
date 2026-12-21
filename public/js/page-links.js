// /links: every official MIRAI link on one page, and a box that says whether a pasted link is ours (js/official.js).
import { M, I } from "/js/site.js";
import { checkOfficial } from "/js/official.js";
const { $, $$, S, esc } = M;
const BOT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 9 8.2 4.6l2.9 2.9h1.8l2.9-2.9L17 9"/><rect x="4.5" y="9" width="15" height="10.5" rx="3.6"/><path d="M4.5 13H3v3h1.5M19.5 13H21v3h-1.5M9.4 13.6v1.6M14.6 13.6v1.6"/></svg>';
const icons = { x: I.x, tg: I.tg, gh: I.gh, out: I.out, bot: BOT };
$$("[data-ic]").forEach((e) => { e.innerHTML = icons[e.dataset.ic] || ""; e.setAttribute("aria-hidden", "true"); });
$$("[data-sym]").forEach((e) => (e.textContent = S.tokenSymbol || "MIRAI"));

const ca = /^0x[0-9a-fA-F]{40}$/.test(S.ca || "") ? S.ca : "";
$("#lkCa").innerHTML = ca
  ? `<div><span>Contract address on Robinhood Chain</span><code class="mono">${esc(ca)}</code></div><button class="btn" type="button" data-copy="${esc(ca)}">${I.copy}Copy</button>`
  : `<div><span>Not launched yet</span></div>`;

const MARK = {
  ok: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 10.5 3.8 3.8 7.2-8.4"/></svg>',
  care: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M10 4.5v7M10 15.2v.1"/></svg>',
  no: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m5.5 5.5 9 9M14.5 5.5l-9 9"/></svg>',
};
const inp = $("#lkIn"), res = $("#lkRes");
function show() {
  const v = checkOfficial(inp.value, { ca });
  res.hidden = !v;
  if (!v) { res.innerHTML = ""; return; }
  const tone = v.verdict === "right" ? "ok" : v.verdict;
  res.className = `lk-res ${tone}`;
  res.innerHTML = `<i aria-hidden="true">${MARK[tone]}</i><div><b>${esc(v.title)}</b><p>${esc(v.text).replace("{host}", `<span class="mono">${esc(v.host)}</span>`)}</p></div>`;
}
$("#lkCheck").addEventListener("submit", (e) => { e.preventDefault(); show(); if (!inp.value.trim()) inp.focus(); });
inp.addEventListener("paste", () => setTimeout(show));
inp.addEventListener("input", () => { if (!res.hidden) { res.hidden = true; res.innerHTML = ""; } });
