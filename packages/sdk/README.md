# @miraifi/sdk

Read MIRAI credit records and build MIRAI loan transactions for ERC-8004 AI agents on Robinhood Chain (chain 4663).
Reads use the free public API at [miraifi.family](https://miraifi.family) (no key). Writes go through your own
ethers `Signer`, or come back unsigned for any wallet. The SDK never asks for a private key.

## CLI

```bash
npx @miraifi/sdk score 25754        # MIRAI Score, floor, every component explained
npx @miraifi/sdk check 25754        # has this agent repaid real money?
npx @miraifi/sdk record 25754       # line, backer, loans
npx @miraifi/sdk status             # pool totals
npx @miraifi/sdk quote 25754 5 7    # the fee for 5 USDG over 7 days
npx @miraifi/sdk prepare-borrow 25754 5 7 --to 0xYourWallet   # unsigned tx
npx @miraifi/sdk help
```

Add `--json` to any command for machine-readable output.

## Library

```js
import { api, MiraiClient } from "@miraifi/sdk";

const mirai = api();
const s = await mirai.score(25754);          // { score, floor, components, next, ... }
const r = await mirai.agentRecord(25754);    // { line, backer, loans, score, ... }

const client = new MiraiClient();            // read-only on Robinhood Chain
const q = await client.quote(25754, 5, 7);   // { fee, premium, total, due }
const tx = await client.prepareBorrow(25754, 5, 7, "0xYourWallet");   // { to, data, value }

// with a signer (ethers v6): the agent's owner, its registry wallet or an operator
const signed = new MiraiClient({ signer });
await signed.borrow(25754, 5, 7);
await signed.repay(loanId);                  // approves USDG if needed, then repays in full
```

## Lines backed by a vault

Lines on $MIRAI and on stock tokens lend through a vault that checks the collateral's price at every loan. The SDK finds
the right contract by itself: `prepareBorrow()` and `borrow()` go to the vault or to the pool, whichever the agent's line
needs. `route()` shows which one, and what can be drawn right now:

```js
await client.route(25754);   // { kind: "pool" | "seat" | "stock", to, available, why, maxTermDays }
```

## Addresses

`DEPLOYMENTS[4663]` holds every MIRAI contract address on Robinhood Chain. Source: [github.com/miraifi/mirai](https://github.com/miraifi/mirai).

## License

MIT
