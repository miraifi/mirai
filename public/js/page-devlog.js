import { M, api } from "/js/site.js";
const { $, $$, esc } = M;
let items = [], tag = "";
// the same as entryId() in server/devlog-feed.mjs: the feed links to these
const entryId = (e) => `${e.date}-${String(e.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "")}`;
function draw() {
  const list = items.filter((e) => !tag || (e.tags || []).includes(tag));
  $("#log").innerHTML = list.length ? list.map((e) => `<article id="${esc(entryId(e))}"><time>${esc(e.date)}</time><div><div class="tags">${(e.tags || []).map((t) => `<span class="pill">${esc(t)}</span>`).join("")}</div><h3>${esc(e.title)}</h3><p>${esc(e.body)}</p>${(e.details || []).length ? `<details><summary class="link" style="cursor:pointer;display:inline-flex">details</summary><ul>${e.details.map((d) => `<li>${esc(d)}</li>`).join("")}</ul></details>` : ""}</div></article>`).join("") : `<div class="empty"><b>Nothing under this tag yet</b>Entries appear here as they ship.</div>`;
}
$("#tags").addEventListener("click", (e) => { const b = e.target.closest("[data-tag]"); if (!b) return; tag = b.dataset.tag; $$("#tags [data-tag]").forEach((x) => x.setAttribute("aria-pressed", x === b)); draw(); });
api("/api/devlog").then((d) => { items = d.items || []; draw(); const at = location.hash.length > 1 && document.getElementById(decodeURIComponent(location.hash.slice(1))); if (at) at.scrollIntoView({ block: "center" }); });
