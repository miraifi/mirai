// MIRAI home: links from config, CA chip, live numbers, nav dropdown/burger, hero video
const S = window.SITE || {};
const fmt = (n, d = 0) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
// links from the site config
document.querySelectorAll("[data-k]").forEach((a) => { const u = S[a.dataset.k]; if (a.dataset.k !== "mcp") { if (u) { a.href = u; a.target = "_blank"; a.rel = "noopener"; } else a.remove(); } });
// CA chip: the contract address only appears on the web, once laid
const ca = document.getElementById("ca");
ca.innerHTML = S.ca ? `<b>CA</b><span>${S.ca}</span>` : `<b>CA</b><span>$${S.tokenSymbol || "MIRAI"} · not laid yet</span>`;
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
