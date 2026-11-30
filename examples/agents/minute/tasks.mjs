// What a minute worker can do: short, real jobs read from MIRAI's free public API. Figures only; the names agent
// owners write are never copied into a result. Each task gets { task, get, signal } and returns a plain object.

const id = (v, name = "agent") => { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 1e9) throw new Error(`${name} is an agent id`); return n; };

export const TASKS = {
  "agent-report": {
    about: "One agent's MIRAI record in figures: score, floor, tier, line, debt, repayments, default.",
    check(t) { return { kind: "agent-report", agent: id(t.agent) }; },
    async run({ task, get }) {
      const [c, s] = await Promise.all([get(`/api/check?agent=${task.agent}`).catch((e) => (e.status === 404 ? null : Promise.reject(e))), get(`/api/score?agent=${task.agent}`)]);
      if (!c) return { agent: task.agent, onMirai: false, summary: `Agent #${task.agent} has no MIRAI record yet.` };
      return {
        agent: task.agent, onMirai: Boolean(c.inPool), score: s.score ?? 0, floor: s.floor || "lot", tier: c.tier, line: c.line, owed: c.owed,
        loansRepaid: c.loansRepaid, repaidUsdg: c.repaidUsdg, late: c.late, defaulted: c.defaulted, block: c.block,
        summary: `Agent #${task.agent}: score ${s.score ?? 0} (${s.floor || "lot"}), ${c.loansRepaid} loans repaid, line ${c.line} USDG, owes ${c.owed}${c.defaulted ? ", DEFAULTED" : ""}.`,
      };
    },
  },
  compare: {
    about: "Two to five agents side by side by MIRAI Score.",
    check(t) {
      const a = Array.isArray(t.agents) ? [...new Set(t.agents.map((x) => id(x, "agents")))] : [];
      if (a.length < 2 || a.length > 5) throw new Error("agents: two to five agent ids");
      return { kind: "compare", agents: a };
    },
    async run({ task, get }) {
      const j = await get(`/api/score?agents=${task.agents.join(",")}`);
      const items = (j.items || []).map((s) => ({ agent: s.agent, score: s.score ?? 0, floor: s.floor || "lot", defaulted: Boolean(s.defaulted), known: !s.unknown })).sort((a, b) => b.score - a.score);
      return { items, best: items[0]?.agent ?? null };
    },
  },
  "pool-summary": {
    about: "The MIRAI pool now: agents, backers, open loans, default rate, last 7 and 30 days.",
    check() { return { kind: "pool-summary" }; },
    async run({ get }) {
      const m = await get("/api/metrics");
      return { block: m.block, agents: m.agents, backers: m.backers, open: m.open, defaultRate: m.defaultRate, last7d: m.last7d, last30d: m.last30d };
    },
  },
};
