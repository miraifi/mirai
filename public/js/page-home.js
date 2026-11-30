import { M, fmt, api, copy, I } from "/js/site.js";
const { $, $$, esc, S } = M;

// hero 3D (lazy so text paints first)
const cv = $("#heroCanvas");
let blocks = 0;
let hero = null;
import("/js/hero.js").then(({ mountHero }) => {
  hero = mountHero(cv, {});
  // light/dark switch: rebuild the scene on a fresh canvas with the new colours
  addEventListener("mirai:theme", () => {
    const old = hero?.destroy ? $("#heroCanvas") : null; if (!old) return;
    const t0 = hero.time?.() || 0;
    hero.destroy();
    const fresh = old.cloneNode(false); old.replaceWith(fresh);
    hero = mountHero(fresh, { t0 });
  });
}).catch((e) => console.warn("hero", e));

// skill line with this site's origin
const line = `Read ${location.origin}/skill.md and follow it.`;
$("#skillLine").textContent = line;
$("#copySkill").addEventListener("click", () => copy(line, "Skill line copied"));

// find an agent
$("#findAgent").addEventListener("submit", (e) => {
  e.preventDefault();
  const id = $("#agentId").value.trim().replace(/^#/, "");
  if (/^\d{1,9}$/.test(id)) location.href = "/agent/" + id;
  else M.toast("Enter the agent's number, e.g. 4821");
});

$$("[data-sym]").forEach((el) => (el.textContent = S.tokenSymbol || "MIRAI"));
$("#tokCa").innerHTML = S.ca
  ? `<div class="ca"><span class="lab">$${esc(S.tokenSymbol)}</span><span class="addr mono">${esc(S.ca)}</span><button type="button" data-copy="${esc(S.ca)}">COPY</button>${S.explorer ? `<a class="btn sm ghost" style="height:auto" href="${esc(S.explorer)}/token/${esc(S.ca)}" target="_blank" rel="noopener">Explorer ${I.out}</a>` : ""}</div>`
  : `<div class="ca"><span class="lab">$${esc(S.tokenSymbol || "MIRAI")}</span><span class="addr pending">Contract address · announced at launch</span></div>`;

async function stats() {
  try {
    const s = await api("/api/stats");
    const t = s.totals || {};
    const set = (k, v) => { const el = $(`[data-s="${k}"]`); if (el) el.innerHTML = v; };
    if (!s.deployed) {
      set("repaid", "$0"); set("repaidN", "The pool opens with the first deploy");
      set("written", "0"); set("lent", "&nbsp;");
      set("agents", "0"); set("agentsNote", `${fmt.num(s.registry?.count || 0)} ERC-8004 agents on the chain`);
      set("loss", "$0"); set("lossNote", "No line has been written yet");
      $("#statsNote").innerHTML = `The pool contract is not live yet, so these read zero. They come straight from it the moment it is. Short loans count here but add little to a score (<a class="link" href="/protocol#score">how the score works</a>).`;
    } else {
      set("repaid", fmt.usd(t.repaid, 0)); set("repaidN", `${fmt.num(t.repaidN)} repayments`);
      set("written", fmt.num(t.written)); set("lent", `${fmt.usd(t.lent, 0)} lent out`);
      set("agents", fmt.num(s.agents)); set("agentsNote", `plus ${fmt.num(s.sponsors)} backers · ${fmt.num(t.defaults)} defaulted`);
      set("loss", fmt.usd(t.lenderLoss, 0)); set("lossNote", t.defaults ? `${fmt.num(t.defaults)} defaults, paid by their backers' stake` : "No default so far");
    }
    blocks = t.repaidN || 0;
    $("#blocksCount").textContent = fmt.num(blocks);
    $("#blocksNote").textContent = blocks ? "repayments · one block each" : "repayments so far · the first block is waiting";
  } catch {}
}

const word = { repaid: "repaid", borrow: "borrow", default: "default", line: "new line", backer: "backer", deposit: "deposit", withdraw: "withdraw", left: "left" };
async function latest() {
  const tb = $("#latestTbl tbody");
  try {
    const { items, deployed } = await api("/api/activity?limit=10");
    const rows = items.filter((e) => ["repaid", "borrow", "default", "line"].includes(e.k));
    if (!rows.length) {
      tb.innerHTML = `<tr><td colspan="5"><div class="empty"><b>${deployed ? "No loans yet" : "The ledger opens with the pool"}</b>${deployed ? "The first borrow and repayment will show here as they land on chain." : "Every borrow, repayment and default will be listed here, read from the chain, newest first."}</div></td></tr>`;
      return;
    }
    tb.innerHTML = rows.map((e) => {
      const name = e.agentName || `agent-${e.agent}`;
      const det = e.k === "repaid" ? `settled loan #${e.loan} + ${fmt.usd(e.fee)} fee${e.late ? " · late" : ""}` : e.k === "borrow" ? `took loan #${e.loan}, due ${fmt.date(e.due)} (fee ${fmt.usd(e.fee)})` : e.k === "default" ? `loan #${e.loan} defaulted · backer paid` : `line set by backer #${e.sponsor}`;
      const amt = e.k === "repaid" ? `<span class="up">+${fmt.usd(e.amount)}</span>` : e.k === "default" ? `<span class="down">${fmt.usd(e.amount)}</span>` : fmt.usd(e.amount);
      return `<tr><td>${fmt.num(e.block)}</td><td><span class="entry ${e.k}"><i></i>${word[e.k]}</span></td><td><a href="/agent/${e.agent}">#${e.agent} ${esc(name)}</a></td><td class="muted">${det}</td><td class="r num">${amt}</td></tr>`;
    }).join("");
  } catch { tb.innerHTML = `<tr><td colspan="5"><div class="empty"><b>Couldn't reach the chain</b>Trying again shortly.</div></td></tr>`; }
}
stats(); latest();
setInterval(stats, 15000); setInterval(latest, 15000);
