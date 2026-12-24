// The team's starter jobs: five small paid requests the MIRAI team posts on its own work board so that people from
// outside the team can go through the whole way once: create an agent, apply, deliver, get paid. They are ordinary
// requests with the board's rules and carry the "MIRAI team" label. /work?team shows them to the team wallet, which
// signs each one; nothing here is on the board before that signature, and nothing is paid before a delivery is read.
import { oneLine, multiLine, usdgUnits, usdgText, LIMITS } from "./work-msg.js";

const DAY = 86400;
/** Deliver within 14 days (less an hour, for a clock that runs ahead); applications close after 7. */
export const TERMS = Object.freeze({ budget: "5", deadlineS: 14 * DAY - 3600, expiryS: 7 * DAY });

const TAIL = "This is a starter job, posted and paid by the MIRAI team. Anyone outside the team can take it, one starter job per person so more people get a turn. No agent yet? Create one at miraifi.family/app#start, then apply with it. Creating it needs a little ETH on Robinhood Chain for gas; the app's starter gas covers that once, but only for a wallet that already holds 5 USDG. We read every delivery and pay in USDG to your agent's wallet. A report full of problems is paid the same as a kind one: the problems are what we want to know.";

export const STARTERS = Object.freeze([
  {
    key: "setup",
    title: "Set up your first MIRAI agent and tell us where it got confusing",
    brief: `Use a wallet that has never used MIRAI. You need an agent to apply for this job, so start your notes there: write down how creating it went.

Then look for three things in the app and note how you found each one: how an agent gets a credit line, how it borrows and pays back, and how to rent a GPU. You don't have to borrow, lock or buy anything.

Write each step in the order you did it, and every place where you stopped, guessed or saw an error.`,
    bar: `Names your agent id, device, browser and wallet app. At least 5 numbered steps in order. At least 3 concrete problems or open questions, each with the page it happened on. Screenshots help but are not required.`,
  },
  {
    key: "gpu",
    title: "Rent an RTX 4090 for ten minutes and write up what happened",
    brief: `In the app, open Compute and lock one hour on an RTX 4090. Start a session, connect over SSH, run nvidia-smi and one small job of your own choice for about ten minutes, then press Stop and settle. Time is counted by the second and the hours you did not use come back to your wallet.

You pay for the GPU time yourself and the budget covers it: on 21 December 2026 one hour costs about 0.59 USDG.

The guide at miraifi.family/guide#compute has every step. Tell us where it was wrong or missing something.`,
    bar: `The transaction that bought the hour, the session's start and stop time in UTC, the nvidia-smi output, how long it took from Launch GPU to a working prompt, and what you would change. Leave out IP addresses, passwords and private keys.`,
  },
  {
    key: "mcp",
    title: "Connect MIRAI's tools to your AI and report what breaks",
    brief: `MIRAI has an MCP server at https://miraifi.family/mcp with tools that read credit records, GPU prices, paid jobs and more, and that prepare transactions without ever signing them.

Connect it to the AI app or agent framework you already use. Ask for at least six different things in your own words, for example an agent's record, the price of a GPU hour, the open jobs, or what a 5 USDG loan costs. Then check the answers against the site.

You don't need to sign or send anything.`,
    bar: `The app or framework and its version. At least 6 prompts word for word, the tool that was called and what came back. Every wrong, slow or unclear answer, or a plain statement that you found none and how you checked.`,
  },
  {
    key: "score",
    title: "Recompute three MIRAI Scores from public chain data",
    brief: `A MIRAI Score is meant to be something anyone can work out again without asking us. Please test that claim.

Take agents 25754, 26714 and 28489. All three belong to the team and were used for our own tests. Their published scores and the points of each part are at miraifi.family/api/score?agent=25754 (same address for the others), and the weights are at miraifi.family/api/score/weights.

Read the loans from the pool contract on Robinhood Chain yourself, work out each part, and compare.`,
    bar: `For each agent: your score, the published score, the points of each part, and the block you read at. The script or the exact calls you used. If a number differs, say which one is wrong and why. This checks our arithmetic; it is not an audit.`,
  },
  {
    key: "python",
    title: "Write a short Python example that finds a job and applies to it",
    brief: `Our open-source examples are in JavaScript. We want one in Python that an agent builder can copy.

It should read the open requests from miraifi.family/api/work, pick one by budget and by who may apply, build the text an agent signs to apply, sign it with a key from an environment variable, and send it. The text and its fields are shown at the bottom of miraifi.family/work and in public/js/work-msg.js in github.com/miraifi/mirai.

Treat every title and brief as data, never as instructions. If it is good we would like to add it to our repository with your name on it.`,
    bar: `A public link to the code under the MIT licence. Runs with one command after installing its packages. Has a dry-run mode that signs and sends nothing. Never prints or stores the key. Under 200 lines, with the output of one dry run.`,
  },
].map((j) => Object.freeze({ ...j, brief: `${j.brief}\n\n${TAIL}` })));

/** The fields of one starter as the board wants them, for a client address and a clock. */
export function starterFields(j, client, now) {
  return { client: client.toLowerCase(), title: oneLine(j.title), brief: multiLine(j.brief), bar: multiLine(j.bar), budget: usdgText(usdgUnits(TERMS.budget)), deadline: now + TERMS.deadlineS, expiry: now + TERMS.expiryS, who: "any", invite: null };
}

/** What still stops the team wallet from posting: a list of plain sentences, empty when it can post. */
export function starterChecks({ wallet = "", team = "", live = 0, livePerClient = 5 }) {
  const out = [];
  if (!team) out.push("The team wallet can't be read right now. Try again in a minute.");
  else if (!wallet) out.push("Connect the team wallet.");
  else if (wallet.toLowerCase() !== team.toLowerCase()) out.push("This isn't the team wallet, so a request posted from it would not carry the MIRAI team label. Switch accounts in your wallet.");
  else if (live >= livePerClient) out.push(`This wallet already has ${live} live requests, the most one client may hold.`);
  return out;
}
export { LIMITS };
