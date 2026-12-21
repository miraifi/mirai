// The app's Back section: the ways onto the ledger. New lanes for your own agents (the Ethos lane and a token seat,
// from go-line.js, each honest when not live), the desks (every root backer with its stake and record), backing an
// agent from your own stake (a root of yours, vouching with the agent owner's consent), and the open line requests.
import * as g from "/js/go-v2.js";
import * as desk from "/js/go-desk.js";
const M = window.MIRAI;
const { $, esc, S, wallet, api, fmt } = M;
const U = desk.U;
const KIND = { treasury: "MIRAI treasury", stock: "stock vault", seat: "$MIRAI seat vault", sponsor: "backer" };

export async function render(main, ctx) {
  main.innerHTML = `<div id="lanes"></div><section class="go-sec" id="mine"></section><section class="go-sec"><h3>Desks</h3><div id="desks"><div class="empty"><b>Reading the desks…</b></div></div></section><section class="go-sec"><h3>Open line requests</h3><div id="reqs"></div></section>`;
  const lanes = $("#lanes");
  if (wallet.connected && ctx.loaded) { const m = await import("/js/go-line.js"); await m.render(lanes, ctx); }
  else lanes.innerHTML = `<div class="action-box"><h3>New ways onto the ledger for your agents</h3><p class="note">The Ethos lane (a small first line with nothing to lock, for a good enough Ethos score) and a token seat (stake $${esc(S.tokenSymbol || "MIRAI")} behind your own agent). Connect the wallet that owns the agent.</p>${wallet.connected ? "" : `<button class="btn primary" type="button" data-connect>Connect wallet</button>`}</div>`;
  let desks = [];
  try { desks = (await api("/api/desks")).items || []; } catch {}
  $("#desks").innerHTML = desks.length ? `<div class="go-rows">${desks.map((d) => `<div class="go-row"><div><b>${esc(d.name || KIND[d.kind] || "root")} <span class="go-meta">#${d.id} · ${esc(KIND[d.kind] || d.kind)}</span></b><small>staked ${U(d.staked)} · free ${d.free != null ? U(d.free) : "—"} · ${d.lines} line${d.lines === 1 ? "" : "s"} · ${d.openLoans.length} open loan${d.openLoans.length === 1 ? "" : "s"} · ${d.defaultsBacked} default${d.defaultsBacked === 1 ? "" : "s"} backed${d.hook ? " · asks a hook contract before each borrow" : ""}${d.maxTermDays ? ` · loans up to ${d.maxTermDays} days` : ""}</small></div><div class="input-row"><a class="btn sm ghost" href="#agents/${d.id}">Record</a></div></div>`).join("")}</div><p class="hint">Every line on MIRAI stands on one of these stakes. A default is paid from the backer's stake first, never from lenders while the stake lasts.</p>` : `<p class="note">No desk is open yet.</p>`;
  let reqs = [];
  try { reqs = (await api("/api/line-requests")).items || []; } catch {}
  $("#reqs").innerHTML = reqs.length ? `<div class="go-rows">${reqs.map((r) => `<div class="go-row"><div><b>Agent #${r.agent} asks for ${U(r.amount)} for ${r.termDays} days</b><small>${esc(r.note || "")} · score ${fmt.num(r.score?.score || 0)}, floor ${esc(r.score?.floor || "lot")} · until ${g.when(r.expiresAt)}</small></div><div class="input-row"><a class="btn sm ghost" href="#agents/${r.agent}">Record</a></div></div>`).join("")}</div><p class="hint">Owners ask, signed with their wallet; a root's owner may answer with a line. Asking promises nothing. Not an endorsement.</p>` : `<p class="note">No open line request.</p>`;
  backer($("#mine"), ctx);
}

// a root of the wallet's own: stake, free backing, and a vouch for an agent whose owner consents (here: your own)
async function backer(box, ctx) {
  if (!wallet.connected || !ctx.loaded || !S.deployed) { box.innerHTML = ""; return; }
  const roots = ctx.agents.filter((a) => a.isSponsor);
  const pl = await g.pool();
  const info = await Promise.all(roots.map((r) => pl.sponsorInfo(r.id).catch(() => null)));
  const mine = ctx.agents.filter((a) => !a.isSponsor && !a.defaulted);
  const rootsHtml = roots.length ? roots.map((r, i) => { const v = info[i]; return `<div class="go-row"><div><b>${esc(desk.label(r))} <span class="go-meta">#${r.id}</span></b><small>${v ? `backing ${g.usdg(v.backing)} · free ${g.usdg(v.free)} · vouched out ${g.usdg(v.delegatedOut)} · fees to claim ${g.usdg(v.unclaimedFees)}` : "not readable"}</small></div><div class="input-row"><a class="btn sm ghost" href="#agents/${r.id}">Record</a></div></div>`; }).join("") : `<p class="note">You have no backer identity yet.</p>`;
  box.innerHTML = `<div class="go-grid"><div class="action-box"><h3>Back from your own stake</h3><div class="go-rows">${rootsHtml}</div>
    <div class="go-form"><div class="field"><label for="bkAmt">Stake to add, USDG</label><input class="input mono" id="bkAmt" inputmode="decimal" placeholder="at least ${ctx.params ? g.usdgText(ctx.params.minStake) : "10"} to start"></div>
    ${roots.length ? `<div class="field"><label for="bkRoot">Into</label><select class="input" id="bkRoot">${roots.map((r) => `<option value="${r.id}">#${r.id} · ${esc(desk.label(r))}</option>`).join("")}</select></div>` : `<div class="field"><label for="bkName">Name of the new backer identity</label><input class="input" id="bkName" maxlength="40" placeholder="e.g. harbour-desk"></div>`}</div>
    <p class="go-why" id="bkWhy" hidden></p><div class="input-row"><button class="btn primary" type="button" id="bkStake">${roots.length ? "Add stake" : "Become a backer"}</button></div>
    <p class="hint">A backer's stake stays in the pool and earns a share of the fees of the lines it backs. A default on a line it backs is paid from it.</p></div>
    ${roots.length && mine.length ? `<div class="action-box"><h3>Vouch a line for one of your agents</h3><div class="go-form"><div class="field"><label for="vcAgent">Agent</label><select class="input" id="vcAgent">${mine.map((a) => `<option value="${a.id}">#${a.id} · ${esc(desk.label(a))}${a.line ? ` · line ${U(a.line)}` : ""}</option>`).join("")}</select></div><div class="field"><label for="vcAmt">Line to add, USDG</label><input class="input mono" id="vcAmt" inputmode="decimal" placeholder="e.g. 50"></div></div><p class="go-why" id="vcWhy" hidden></p><div class="input-row"><button class="btn primary" type="button" id="vcGo">Review the steps</button></div><p class="hint">The agent's owner consents with a signature (here, you). An agent backed by its own owner's stake earns no score from it: the score counts only other people's money.</p></div>` : ""}</div>`;
  $("#bkStake", box).onclick = async () => {
    let amt; try { amt = g.toUnits($("#bkAmt", box).value); } catch (e) { return g.refuse($("#bkWhy", box), e.message); }
    const minStake = ctx.params ? BigInt(ctx.params.minStake) : 0n;
    const rootId = roots.length ? Number($("#bkRoot", box).value) : null;
    if (rootId == null && amt < minStake) return g.refuse($("#bkWhy", box), `A new backer stakes at least ${g.usdg(minStake)}.`);
    const name = rootId == null ? ($("#bkName", box).value.trim().replace(/[^\w .-]/g, "").slice(0, 40) || "backer") : "";
    g.refuse($("#bkWhy", box), "");
    const list = [];
    if (rootId == null) list.push({ title: "Create a backer identity", body: `An ERC-8004 identity "${esc(name)}" owned by your wallet, the name your stake goes under.`, run: async (c) => {
      const reg = new g.ethers.Contract(S.contracts.registry, ["function register(string agentURI) returns (uint256)", "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"], await g.connect());
      const file = { type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name, description: "MIRAI backer", image: "", services: [], x402Support: false };
      const rc = await c.tx(reg, "register", ["data:application/json;base64," + btoa(unescape(encodeURIComponent(JSON.stringify(file))))]);
      for (const l of rc.logs) { try { const ev = reg.interface.parseLog(l); if (ev?.name === "Transfer" && ev.args.from === g.ZERO) c.data.root = Number(ev.args.tokenId); } catch {} }
      c.say(`Identity #${c.data.root}.`);
    } });
    list.push(g.approveStep(S.contracts.usdg, S.contracts.pool, amt, { title: `Approve ${g.usdg(amt)} to the pool` }));
    list.push({ title: rootId == null ? "Stake as a backer" : "Add the stake", run: async (c) => { const p = await g.pool(true); const id = rootId ?? c.data.root; await c.tx(p, rootId == null ? "enrollRoot" : "addStake", [id, amt]); } });
    await g.steps({ title: rootId == null ? "Become a backer" : `Add stake to #${rootId}`, list });
    setTimeout(() => ctx.refresh(), 1500);
  };
  const vc = $("#vcGo", box);
  if (vc) vc.onclick = async () => {
    let amt; try { amt = g.toUnits($("#vcAmt", box).value); } catch (e) { return g.refuse($("#vcWhy", box), e.message); }
    const rootId = Number($("#bkRoot", box).value), agentId = Number($("#vcAgent", box).value);
    g.refuse($("#vcWhy", box), "");
    await g.steps({ title: `Vouch ${g.usdg(amt)} for agent #${agentId}`, intro: `From backer #${rootId}'s free stake. The line grows by this amount.`, list: [
      { title: "Sign the owner's consent (no transaction)", run: async (c) => { const r = await g.signConsent(agentId, rootId); c.data.c = r.c; c.data.sig = r.sig; c.say("Signed."); } },
      { title: "Vouch", run: async (c) => c.tx(await g.pool(true), "vouchWithConsent", [rootId, agentId, amt, 0, c.data.c, c.data.sig]) },
    ] });
    setTimeout(() => ctx.refresh(), 1500);
  };
}
