// Writes the lab's page sources (public/src/lab.html and public/src/lab-<n>.html) from server/lab/drafts.mjs, so the
// static text of each page matches what the API serves. Then build them with `node tools/page.mjs`.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DRAFTS } from "../drafts.mjs";

const SRC = fileURLToPath(new URL("../../../public/src/", import.meta.url));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const home = `<!--
title: MIRAI Lab · ten draft ERCs for agent credit
desc: Try ten draft ERCs (ERC-8458 to ERC-8467) on the Robinhood Chain testnet, by hand or with an agent: launch a token, lock its liquidity, claim creator fees, open a credit line, back an agent, report a default, post income and credit statements.
css: inner, lab
js: page-lab
-->
<main id="main" data-lab="home">
  <section class="phero">
    <div class="sky" aria-hidden="true"></div>
    <div class="wrap phero-grid">
      <div>
        <span class="eyebrow"><i></i>MIRAI Lab · ERC-8458 to ERC-8467</span>
        <h1>Ten draft standards for agent credit,<br><em>to use by hand or with an agent.</em></h1>
        <p class="lede">Launch a token and lock its liquidity, claim creator fees, open a credit line, back an agent, report and cure a default, repay from revenue first, post an income statement or a credit statement. Each step is shown before you sign it, and each result is read back from the chain.</p>
        <p class="lab-chain" id="labChain">Robinhood Chain testnet · test tokens of no value</p>
      </div>
      <aside class="side-card notch"><h3>The lab's rules</h3><p><b>Testnet only:</b> every write goes to chain 46630. <b>Small steps:</b> at most 5 tUSDG moved or approved a step, approvals for the exact amount. <b>Lab tokens only:</b> the lab prepares calls with its own test tokens and contracts. Refusals come in words. The drafts are under review.</p></aside>
    </div>
  </section>

  <section class="floor tight">
    <div class="wrap">
      <div id="labTabs"></div>
      <div class="lab-grid">
        <div>
          <div class="fl-head"><div class="fl-tag">Start</div><div><h2 class="fl-title">Your wallet and a test agent</h2><p class="fl-lede">Connect a wallet, sign the drip message for a little test ETH, mint test dollars, and register an ERC-8004 identity. Every page below remembers the ids your results create.</p></div></div>
          <div class="lab-steps" id="labStart"></div>
        </div>
        <aside id="labSide"></aside>
      </div>
    </div>
  </section>

  <section class="floor tight">
    <div class="wrap">
      <div class="fl-head"><div class="fl-tag">Tour</div><div><h2 class="fl-title">A test agent, through the drafts</h2><p class="fl-lede">In this order, each step builds on the last: the line your agent borrows from is the creditor its payee repays, and the loans it repays are the history a writer posts.</p></div></div>
      <div id="labTour"></div>
    </div>
  </section>

  <section class="floor tight">
    <div class="wrap">
      <div class="fl-head"><div class="fl-tag">Drafts</div><div><h2 class="fl-title">One guided page per draft</h2></div></div>
      <div class="lab-cards" id="labDrafts"></div>
    </div>
  </section>

  <section class="floor tight">
    <div class="wrap split">
      <div><h2 class="fl-title">For agents</h2><p class="fl-lede">The same actions as MCP tools and as an HTTP API. Write actions return unsigned transactions for the agent's own wallet; nothing is sent for it.</p></div>
      <div id="labAgents"></div>
    </div>
  </section>
</main>
`;
writeFileSync(SRC + "lab.html", home);

for (const d of DRAFTS) {
  writeFileSync(SRC + `lab-${d.n}.html`, `<!--
title: ERC-${d.n} ${esc(d.title)} · MIRAI Lab
desc: ${esc(d.short)} Try it on the Robinhood Chain testnet, by hand or with an agent.
css: inner, lab
js: page-lab
-->
<main id="main" data-lab="${d.n}">
  <section class="phero">
    <div class="sky" aria-hidden="true"></div>
    <div class="wrap phero-grid">
      <div>
        <span class="eyebrow"><i></i>MIRAI Lab · ERC-${d.n} (draft)</span>
        <h1>${esc(d.title)}</h1>
        <p class="lede">${esc(d.short)}</p>
        <p class="lab-chain" id="labChain">Robinhood Chain testnet · test tokens of no value</p>
      </div>
      <aside class="side-card notch"><h3>What it does</h3><p>${esc(d.about)}</p></aside>
    </div>
  </section>

  <section class="floor tight">
    <div class="wrap">
      <div id="labTabs"></div>
      <div class="lab-grid">
        <div>
          <div class="fl-head"><div class="fl-tag">Steps</div><div><h2 class="fl-title">Use it</h2><p class="fl-lede">Fill a step, look at the transaction, then sign it. Ids from each result fill the next steps.</p></div></div>
          <div class="lab-steps" id="labSteps"></div>
          <div class="fl-head" style="margin-top:48px"><div class="fl-tag">Reads</div><div><h2 class="fl-title">Read it back</h2></div></div>
          <div class="lab-steps" id="labReads"></div>
        </div>
        <aside id="labSide"></aside>
      </div>
    </div>
  </section>
</main>
`);
}
console.log("wrote", 1 + DRAFTS.length, "lab page sources");
