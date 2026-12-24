// Small render helpers shared by Board, Agents, Agent and Go mode.
import { fmt, I } from "/js/site.js";
const esc = fmt.esc;
// a block avatar per agent: two-tone isometric tile, colour from the id (no external images)
export function avatar(id, name, size = 34) {
  const h = (Number(id) * 137.508) % 360;
  const ch = (name || "#").replace(/[^A-Za-z0-9]/g, "").charAt(0).toUpperCase() || "#";
  return `<span class="av notch" style="--notch:5px;width:${size}px;height:${size}px;background:linear-gradient(135deg,hsl(${h} 70% 68%),hsl(${(h + 40) % 360} 62% 52%))">${esc(ch)}</span>`;
}
export const label = (a) => a.name || (a.isSponsor ? `backer-${a.id}` : `agent-${a.id}`);
export function agentCell(a) {
  return `<a class="ag" href="/agent/${a.id}">${avatar(a.id, a.name)}<span><b>${esc(label(a))}</b><small>#${a.id}${a.isSponsor ? " · backer" : ""}${a.origin ? " · " + esc(a.origin) : ""}</small></span></a>`;
}
export function record(a) {
  if (a.isSponsor && !a.line) return `<span class="muted">${a.children ? `${fmt.num(a.children)} agents backed` : "no loans yet"}</span>`;
  const n = a.repaidN || 0;
  const shown = Math.min(n, 18);
  return `<span class="rec">${Array.from({ length: shown }, () => "<i></i>").join("")}${a.late ? `<i class="late" title="late repayments"></i>` : ""}${a.defaulted ? `<i class="def" title="defaulted"></i>` : ""}<em>${fmt.num(n)}</em></span>`;
}
export function lineCell(a) {
  if (a.isSponsor && !a.line) return `<span class="num">${fmt.usd(a.staked || 0, 0)}</span><div class="hint">staked · ${fmt.usd(a.vouched || 0, 0)} vouched</div>`;
  if (!a.line) return `<span class="muted">—</span>`;
  const pct = Math.min(100, ((a.out || 0) / a.line) * 100), free = a.available ?? Math.max(0, a.line - (a.out || 0));
  return `<span class="num">${fmt.usd(a.out || 0, 0)}</span><span class="muted"> in use of ${fmt.usd(a.line, 0)}</span><div class="bar"><i style="width:${pct}%"></i></div><div class="hint">${fmt.usd(free, 0)} free</div>`;
}
export function statusOf(a) {
  if (a.defaulted) return ["defaulted", "defaulted"];
  if (a.isSponsor && !a.line) return ["root", "backer"];
  if (a.out > 0) return ["borrowing", "borrowing"];
  if (!a.line) return ["idle", "waiting for a line"];
  return ["idle", "idle"];
}
export const sourceName = { treasury: "treasury", sponsor: "sponsor", stock: "stock tokens", seat: "$MIRAI seat", none: "no line", root: "root backer" };
export function r7(a) { return `<span class="r7">${(a.r7 || [0, 0, 0, 0, 0, 0, 0]).map((n) => `<i class="${n ? "on" : ""}" title="${n} repaid"></i>`).join("")}</span>`; }
export { I };
// Stock logo chip (self-hosted in /img/stocks). Falls back to a lettered block if a file is missing.
export function stockLogo(sym, size = 32) {
  const s = String(sym || "").toUpperCase().replace(/[^A-Z0-9.]/g, "");
  return `<span class="tk-logo" style="--s:${size}px" data-sym="${s.slice(0, 4)}"><img src="/img/stocks/${s}.png" alt="" width="${size}" height="${size}" loading="lazy" decoding="async"></span>`;
}
// A missing logo file leaves the lettered block (no inline onerror: the CSP blocks inline handlers).
if (typeof document !== "undefined") document.addEventListener("error", (e) => { const t = e.target; if (t instanceof HTMLImageElement && t.parentElement?.classList.contains("tk-logo")) t.remove(); }, true);
