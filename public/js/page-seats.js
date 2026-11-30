import { M, fmt, api } from "/js/site.js";
const { $, $$, esc, S, toast } = M;
$$("[data-sym]").forEach((e) => (e.textContent = S.tokenSymbol || "MIRAI"));
const ch = () => import("/js/chain.js");
const need = () => { if (!S.deployed) { toast("Opens when the MIRAI contracts are live"); return false; } return true; };
const agentId = () => { const v = $("#bondAgent").value.trim().replace("#", ""); if (!/^\d+$/.test(v)) { toast("Enter your agent id"); return 0; } return Number(v); };

async function check() {
  const id = agentId(); if (!id) return;
  const st = $("#bondState");
  try {
    const a = await api("/api/agent/" + id); if (a.unknown) throw 0;
    let bond = "";
    if (S.deployed) { try { const c = await ch(); const b = await c.bondInfo(id); bond = b.has ? `Bond posted (${fmt.usd(c.fromUsd6(b.bond.amount ?? b.bond[1] ?? 0n))}).` : "No bond posted yet."; } catch { bond = ""; } }
    st.innerHTML = `<b>${esc(a.name || "agent-" + id)}</b> · owner <span class="mono">${fmt.short(a.owner)}</span><br>${a.inPool && a.line ? `Line ${fmt.usd(a.line, 0)} from ${esc(a.source)}, ${fmt.usd(a.out || 0)} in use.` : "No line yet."} ${bond}`;
  } catch { st.textContent = "No agent with that id in the registry."; }
}
$("#bondCheck").addEventListener("click", check);

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  if (!need()) return;
  const c = await ch();
  b.disabled = true;
  try {
    const act = b.dataset.act;
    if (act === "postBond") { const id = agentId(); if (id) { await c.postBond(id); check(); } }
    if (act === "firstLine") { const id = agentId(); if (id) { await c.firstLine(id); check(); } }
    if (act === "leave") { const id = agentId(); if (id) { await c.leave(id); check(); } }
    if (act === "withdrawBond") { const id = agentId(); if (id) { await c.withdrawBond(id); check(); } }
    if (act === "registerIdentity") { const id = await c.registerIdentity("backer"); $("#spId").value = id; toast(`Backer id #${id} registered`); }
    if (act === "enrollRoot") { const sid = Number($("#spId").value), amt = Number($("#spAmt").value); if (!sid || !(amt > 0)) return toast("Enter your backer id and a stake"); await c.enrollRoot(sid, amt); }
    if (act === "vouch") { const sid = Number($("#spId").value), aid = Number($("#spAgent").value), amt = Number($("#spLine").value); if (!sid || !aid || !(amt > 0)) return toast("Enter backer id, agent id and a line"); await c.vouchSelf(sid, aid, amt); }
  } catch {} finally { b.disabled = false; }
});
