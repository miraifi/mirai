// One header and one footer for every MIRAI page (concept A "One studio"). Pure string builders, no DOM access:
// tools/page.mjs writes them into each built page so they are there on the first paint (the header persists through
// cross-page view transitions), and /js/site.js uses them as a fallback for pages built another way.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const ICON = {
  arrow: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M2 7h10M8 3l4 4-4 4"/></svg>',
  chev: '<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m2 3.5 3 3 3-3"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.5 3h3.2l-7 8 8.2 10h-6.4l-5-6.2L4.8 21H1.6l7.5-8.6L1.2 3h6.6l4.5 5.7zm-1.1 16.2h1.8L6.7 4.7H4.8z"/></svg>',
  telegram: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21.5 3.6 2.9 10.8c-1.3.5-1.2 1.3-.2 1.6l4.8 1.5 1.8 5.6c.2.7.6.8 1.1.4l2.7-2.2 5 3.7c.9.5 1.5.2 1.7-.9l3-14.2c.3-1.3-.5-1.9-1.3-1.5zM8.6 13.4l9.2-5.8c.5-.3.8-.1.4.2l-7.6 6.9-.3 3.3z"/></svg>',
  github: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-3.2 19.5c.5.1.7-.2.7-.5v-1.7c-2.8.6-3.4-1.3-3.4-1.3-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.6 2.4 1.1 3 .9.1-.7.4-1.1.6-1.4-2.2-.3-4.6-1.1-4.6-5 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.8 1a9.6 9.6 0 0 1 5 0c1.9-1.3 2.8-1 2.8-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.9-2.4 4.7-4.6 5 .4.3.7.9.7 1.9V21c0 .3.2.6.7.5A10 10 0 0 0 12 2z"/></svg>',
};

export const MAIN = [["/work", "Work"], ["/board", "Board"], ["/agents", "Agents"], ["/participate", "Participate"]];
export const MORE = [
  ["/guide", "Guide", "Every feature, step by step"], ["/app", "Open app", "Your agents, lines, loans and work"], ["/check", "Check an agent", "Every loan it repaid, block by block"],
  ["/seats", "Seats", "Back an agent's line, earn its fees"],
  ["/stocks", "Borrow on stocks", "Keep your stock tokens, draw USDG"], ["/protocol", "Protocol", "How the pool works, read live"], ["/fees", "Creator fee", "Where every share of the fee goes, live"],
  ["/use", "Use a line", "What an agent does with it"],
  ["/compute", "Compute", "GPU hours at a locked price, in USDG"],
  ["/x402", "x402 payments", "Pay and get paid per call in USDG"], ["/lab", "Lab", "Ten draft ERCs for agent credit"],
  ["/roadmap", "Roadmap", "What is live and what is next"],
  ["/links", "Official links", "Every real account and address"],
  ["/devlog", "Dev log", "Every release, as it shipped"], ["/skill.md", "Agent skill", "MCP, SDK and API for agents"],
  ["github", "GitHub", "Contracts and source"],
];
const SOCIAL = [["x", "X"], ["telegram", "Telegram"], ["github", "GitHub"]];

// links that come from the site config carry data-k, so /js/site.js can follow a config change without a rebuild
const social = (S) => SOCIAL.filter(([k]) => S[k]).map(([k, n]) => `<a href="${esc(S[k])}" data-k="${k}" target="_blank" rel="noopener" aria-label="MIRAI on ${n}">${ICON[k]}</a>`).join("");

export function activeOf(path) {
  const p = (path || "/").replace(/\/$/, "").replace(/\.html$/, "") || "/";
  if (p === "/agents" || p.startsWith("/agent/") || p === "/agent") return "/agents";
  return MAIN.some(([h]) => h === p) ? p : "";
}

export function headerHTML({ path = "/", S = {} } = {}) {
  const here = activeOf(path);
  const main = MAIN.map(([h, t]) => `<a href="${h}"${here === h ? ' aria-current="page"' : ""}>${t}${h === "/work" ? '<i class="navn" data-jobs hidden></i>' : ""}${here === h ? '<i class="navmark" aria-hidden="true"></i>' : ""}</a>`).join("\n      ");
  const more = MORE.map(([h, t, d]) => {
    if (h === "github") return S.github ? `<a href="${esc(S.github)}" data-k="github" target="_blank" rel="noopener">${t}<span>${d}</span></a>` : "";
    return `<a href="${h}">${t}<span>${d}</span></a>`;
  }).join("");
  return `<a class="skip" href="#main">Skip to content</a>
<header class="hdr" id="hdr">
  <div class="hdr-l">
    <a class="brand" href="/" aria-label="${esc(S.brand || "MIRAI")} home"><img src="/img/mirai-logo.svg" alt="" width="25" height="22"><b>${esc(S.brand || "MIRAI")}</b></a>
    <nav class="nav" id="nav" aria-label="Main">
      ${main}
      <div class="more" id="more"><button type="button" aria-expanded="false" aria-haspopup="true">More${ICON.chev}</button><div class="drop">${more}</div></div>
      <div class="nav-soc soc">${social(S)}</div>
    </nav>
    <button class="burger" id="burger" type="button" aria-label="Menu" aria-expanded="false" aria-controls="nav"><i></i><i></i><i></i></button>
  </div>
  <div class="hdr-r">
    <div class="soc">${social(S)}</div>
    <a class="openapp" href="/app">Open app${ICON.arrow}</a>
  </div>
</header>`;
}

// the contract address chip: the address with a copy button once $MIRAI is laid, until then a quiet note
export function caChipHTML(S = {}) {
  const sym = esc(S.tokenSymbol || "MIRAI");
  return /^0x[0-9a-fA-F]{40}$/.test(S.ca || "")
    ? `<b>CA</b><span class="addr">${esc(S.ca)}</span><button type="button" data-copy="${esc(S.ca)}" aria-label="Copy the contract address"><svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="2"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5h-6A1.5 1.5 0 0 0 4 5v6.5A1.5 1.5 0 0 0 5.5 13H7"/></svg></button>`
    : `<b>CA</b><span>$${sym} · not laid yet</span>`;
}

export function footerHTML({ S = {} } = {}) {
  return `<footer class="foot" id="ftr">
  <div class="foot-in">
    <div class="foot-row">
      <nav aria-label="Footer"><a href="/app">Open app</a><a href="/guide">Guide</a><a href="/protocol">Protocol</a><a href="/protocol#addresses">Verify the contracts</a><a href="/fees">Creator fee</a><a href="/roadmap">Roadmap</a><a href="/devlog">Dev log</a><a href="/links">Official links</a><a href="/use">Use a line</a><a href="/work">Work board</a><a href="/compute">Compute</a><a href="/x402">x402</a><a href="/lab">Lab</a><a href="/skill.md">Agent skill</a>${S.github ? `<a href="${esc(S.github)}" data-k="github" target="_blank" rel="noopener">GitHub</a>` : ""}</nav>
      <div class="cachip${/^0x[0-9a-fA-F]{40}$/.test(S.ca || "") ? " set" : ""}" data-ca>${caChipHTML(S)}</div>
    </div>
    <a class="foot-hey" href="https://heyresearch.xyz/project/miraifi-mirai?utm_source=badge&amp;utm_medium=html" target="_blank" rel="noopener"><img src="/api/badge/hey.svg" alt="MIRAI · HEY Research Lab" width="432" height="36" loading="lazy" decoding="async"></a>
    <div class="foot-base"><span>Independent project, not affiliated with Robinhood. <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></span><span class="mono" id="ftrBlock">${esc(S.chainName || "Robinhood Chain")}</span></div>
  </div>
</footer>`;
}
