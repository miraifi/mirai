// MIRAI home: links from config, CA chip, live numbers, nav dropdown/burger, hero video
const S = window.SITE || {};
const fmt = (n, d = 0) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
// links from the site config
document.querySelectorAll("[data-k]").forEach((a) => { const u = S[a.dataset.k]; if (a.dataset.k !== "mcp") { if (u) { a.href = u; a.target = "_blank"; a.rel = "noopener"; } else a.remove(); } });
// CA chip: the contract address only appears on the web, once laid
const ca = document.getElementById("ca");
const COPY = '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="2"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5h-6A1.5 1.5 0 0 0 4 5v6.5A1.5 1.5 0 0 0 5.5 13H7"/></svg>';
const DONE = '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>';
if (/^0x[0-9a-fA-F]{40}$/.test(S.ca || "")) {
  ca.classList.add("set");
  ca.innerHTML = `<b>CA</b><span class="addr">${S.ca}</span><button type="button" aria-label="Copy the contract address">${COPY}</button>`;
  const btn = ca.querySelector("button");
  btn.onclick = async () => {
    try { await navigator.clipboard.writeText(S.ca); } catch { return; }
    btn.innerHTML = DONE; btn.classList.add("ok");
    setTimeout(() => { btn.innerHTML = COPY; btn.classList.remove("ok"); }, 1400);
  };
} else ca.innerHTML = `<b>CA</b><span>$${S.tokenSymbol || "MIRAI"} · not laid yet</span>`;
// live numbers (no sample data: dashes until the chain answers)
fetch("/api/stats").then((r) => r.json()).then((s) => {
  document.getElementById("s-repaid").textContent = fmt(s.totals?.repaid, 2);
  document.getElementById("s-loans").textContent = fmt(s.totals?.repaidN);
  document.getElementById("s-agents").textContent = fmt(s.agents);
  document.getElementById("s-slots").textContent = s.treasury ? fmt(s.treasury.slots) : "–";
  document.getElementById("s-block").textContent = `live · block ${fmt(s.block)}`;
}).catch(() => { ["s-repaid", "s-loans", "s-agents", "s-slots"].forEach((k) => (document.getElementById(k).textContent = "–")); document.getElementById("s-block").textContent = "chain unreachable right now"; });
// nav: dropdown on desktop, burger on phones
const more = document.getElementById("more"), nav = document.getElementById("nav");
more.querySelector("button").addEventListener("click", (e) => { e.stopPropagation(); more.classList.toggle("open"); });
document.addEventListener("click", (e) => { if (!more.contains(e.target)) more.classList.remove("open"); });
document.getElementById("burger").addEventListener("click", () => nav.classList.toggle("open"));
// hero video: plays muted and loops; reduced motion keeps the still
const vid = document.getElementById("heroVid");
if (vid && !matchMedia("(prefers-reduced-motion: reduce)").matches) vid.play().then(() => vid.classList.add("on")).catch(() => {});
