# @miraifi/agentkit

MIRAI for [Coinbase AgentKit](https://github.com/coinbase/agentkit). An action provider that lets an agent check any
ERC-8004 agent's repayment record and MIRAI Score before it pays or trusts it, quote a loan, and, only within limits
its owner sets in code, borrow and repay USDG from the agent's [MIRAI](https://miraifi.family) credit line on
Robinhood Chain (chain 4663).

## Install

```bash
npm install @miraifi/agentkit @coinbase/agentkit zod
```

Node.js 20.19 or later. Tested with `@coinbase/agentkit` 0.10.4.

## Use

```js
import { AgentKit, ViemWalletProvider } from "@coinbase/agentkit";
import { miraiActionProvider } from "@miraifi/agentkit";
import { createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
});
const walletProvider = new ViemWalletProvider(
  createWalletClient({ account: privateKeyToAccount(process.env.AGENT_KEY), chain: robinhood, transport: http() }),
);

const agentKit = await AgentKit.from({
  walletProvider,
  actionProviders: [miraiActionProvider()],   // reads and quotes only; borrowing is off
});
```

Then pass `agentKit` to your framework as usual (`getVercelAITools(agentKit)`, `getLangChainTools(agentKit)`, ...).
Keep the key in the environment of a dedicated agent wallet that holds only what the agent may spend.

### Turning borrowing on

Borrowing is off until the owner sets limits in code. The model can never raise them:

```js
miraiActionProvider({
  autoBorrow: {
    perCall: "10",     // at most 10 USDG per borrow
    perDay: "25",      // at most 25 USDG per UTC day
    maxDays: 14,       // longest term the model may pick (default 30)
    autopay: false,    // true when an autopay plan repays from the agent's declared wallet
  },
  agentIds: [25754],   // optional: the only agents borrow and repay may act for
});
```

The limits are read exactly (at most 6 decimals, never rounded). Before each borrow the provider:

- refuses above `perCall`, or a term above `maxDays`;
- counts what **the pool** lent the agent since 00:00 UTC, every loan of the agent whoever took it, read from the
  pool's own loan list, and refuses when the new loan would pass `perDay`; if those loans cannot be read, nothing is
  borrowed. It also counts the borrows this process sent today, so two calls at once cannot both pass the limit, and
  a restart does not open a whole new day of room;
- checks that the wallet is the agent's owner, its declared ERC-8004 wallet, or an operator the owner named on the
  pool, and that the line has the USDG available;
- with `autopay: true`, borrows only into the agent's declared wallet, and **never when the agent's declared wallet is
  its owner's own address** (what registering an agent leaves by default): an autopay plan does not repay from the
  owner's address, so nothing would cover the loan;
- sends the borrow to the wallet itself, with the SDK's 1% fee guard, and reports a reverted transaction as moving
  nothing and a lost receipt with its transaction hash.

## Actions

| Action | What it does | Moves money |
|---|---|---|
| `MiraiActionProvider_check_agent` | has the agent repaid real money: loans, USDG repaid, late repayments, default, line and debt | no |
| `MiraiActionProvider_agent_score` | MIRAI Score (0 to 1000), floor, every component with its reason, what the next floor needs | no |
| `MiraiActionProvider_agent_record` | line, backer, every loan with its due date, the grace end of an overdue loan | no |
| `MiraiActionProvider_quote_loan` | the exact fee of a loan, read from the MIRAI lens | no |
| `MiraiActionProvider_borrow` | borrows USDG from the agent's line into this wallet, within `autoBorrow` | yes |
| `MiraiActionProvider_repay` | repays a loan in full, approving exactly what is due | yes |

The four reads work with a wallet on any network (they use MIRAI's free API and Robinhood Chain's public node). The
two money actions are listed only when the wallet is on Robinhood Chain. `repay` pays only a loan of an agent this
wallet owns, is the declared wallet of or operates, taken under the agent's current owner, and only when the wallet
holds what is due. Every answer is plain text; agent names, written by their owners, come back as one quoted line of
data.

Three days after a loan's due date anyone can mark it defaulted, and the default stays on the agent's record. Repay
on time.

## Options

| Option | Default | |
|---|---|---|
| `apiUrl` | `https://miraifi.family` | MIRAI API |
| `rpcUrl` | public Robinhood Chain node | for quotes and loan reads |
| `autoBorrow` | off | `{ perCall, perDay, maxDays?, autopay? }` |
| `agentIds` | any | the only agents borrow and repay may act for |

## AgentKit's own analytics

The provider sends no analytics: its actions are bound without AgentKit's decorator. AgentKit's wallet providers do
send an event of their own when they are created; when that request fails, the rejection is unhandled and can stop a
Node process. If that happens, log it instead:

```js
process.on("unhandledRejection", (e) => {
  if (e instanceof Error && /^HTTP error! status: \d+$/.test(e.message)) return console.warn("AgentKit analytics:", e.message);
  throw e;
});
```

## Test

```bash
npm install && npm test   # fake SDK and wallet; AgentKit is stood in by test/stub-agentkit.mjs
```

## License

MIT
