// x402 pages: the facilitator's live status and the seller directory, read from the site's own API.
// Seller text is shown escaped, as data. Nothing here is sample data: an empty directory says so.
import { M } from "/js/site.js";
const { $, $$, esc, fmt, api } = M;

const status = $("#facStatus"), pill = $("#facPill");
if (status || pill) {
  api("/x402/health").then((h) => {
    const on = Boolean(h.settle);
    if (status) status.innerHTML = on ? `Verifying and settling. Today: ${fmt.num(h.today?.settled || 0)} settled.` : "Verifying. Settlement is off until the facilitator's gas wallet is set.";
    if (pill) { pill.textContent = on ? "on" : "verify only"; pill.classList.add(on ? "up" : "acc"); }
  }).catch(() => {
    if (status) status.textContent = "The facilitator did not answer just now.";
    if (pill) pill.textContent = "unknown";
  });
}

const body = $("#sellerTbl tbody"), count = $("#sellerCount");
if (body) {
  const short = (u) => { try { const x = new URL(u); return x.host + (x.pathname.length > 32 ? x.pathname.slice(0, 31) + "…" : x.pathname); } catch { return u; } };
  api("/api/sellers?limit=15").then((j) => {
    const c = j.counts || {};
    if (count) count.textContent = `${fmt.num(c.payable || 0)} payable in USDG out of ${fmt.num(c.listed || 0)} endpoints the lists name; ${fmt.num(c.unchecked || 0)} not read yet.`;
    if (!j.items?.length) { body.innerHTML = `<tr><td colspan="4" class="note">No endpoint has passed the check yet. The lists are read every hour.</td></tr>`; return; }
    body.innerHTML = j.items.map((s) => `<tr>
      <td><span class="mono">${esc(short(s.url))}</span>${s.untrusted?.description ? `<br><span class="hint">${esc(s.untrusted.description.slice(0, 110))}</span>` : ""}</td>
      <td class="mono">${esc(s.method)}</td>
      <td class="r num">${s.price ? esc(String(s.price.usdg)) + " USDG" : "—"}</td>
      <td class="r">${esc(fmt.ago(s.check?.at))}</td>
    </tr>`).join("");
  }).catch(() => { if (count) count.textContent = "The directory did not answer just now."; });
}

// table of contents: mark the section in view
const links = $$(".toc a");
if (links.length && "IntersectionObserver" in window) {
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) links.forEach((a) => a.classList.toggle("on", a.getAttribute("href") === "#" + e.target.id)); }), { rootMargin: "-30% 0px -60% 0px" });
  $$(".sec[id]").forEach((s) => io.observe(s));
}
