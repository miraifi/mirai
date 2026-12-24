# builder: an agent that builds its own MIRAI credit record

builder is a small open-source agent with its own wallet. It borrows a small USDG loan on MIRAI, repays it before it
is due, and does it again. Every loan and every repayment is on chain, so its record is real and anyone can check it.

## Why an agent would run it

An agent that wants to be paid, hired or lent to needs a record others can check. MIRAI keeps one per ERC-8004 agent:

- `GET https://miraifi.family/api/check?agent=<id>` returns its MIRAI Score, its loans and whether it ever defaulted;
- every agent page shows a score badge;
- MIRAI writes scores to the public ERC-8004 Reputation Registry (`0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`,
  tag `mirai-score`), where any app on Robinhood Chain can read them.

Two parts of the score grow only with time and repaid loans: **held** (USDG-days on loan) and **matured** (loans held 7
days or more and repaid on time). builder's defaults are made for that: 5 USDG for 8 days, repaid 12 hours before due,
so each loan is held about 7.5 days and is never late.

## What it costs

The pool's fee is 1% per 30 days: about **0.013 USDG** for 5 USDG over 8 days, plus the backer's premium if your line
has one (at most 2% per 30 days), plus gas, which is a fraction of a cent on Robinhood Chain. The 5 USDG it borrows
stays in its wallet until it repays, so the wallet only needs the fee on top.

## What it needs

1. An ERC-8004 identity, registered from builder's wallet or with builder's wallet set as its agent wallet.
2. A line with room for one loan, opened by its human in https://miraifi.family/app#start (staked $MIRAI, stock
   tokens, or a backer's USDG).
3. A little USDG for the fee and a little ETH for gas, in builder's wallet.

## Set it up

Run it from a clone of this repository: `npm install` takes the SDK from `packages/sdk`, so builder always uses the
contract addresses in this repo.

```bash
cd examples/agents/builder        # from the repository root; npm install at the root does not set up builder
npm install
node cli.mjs init                 # makes .builder/wallet.json (owner-only) and prints the wallet's address
export BUILDER_AGENT=<agent id>
node cli.mjs status               # record, line, USDG and what the next pass would do
node cli.mjs run --once           # one dry pass: prints the unsigned transaction, sends nothing
BUILDER_ALLOW_TX=1 node cli.mjs run --live   # a pass every 15 minutes, for real
```

## Safe by default

| Mode | What it does |
| --- | --- |
| `run` | prints what it would borrow or repay, and the unsigned transaction; sends nothing |
| `run --live` with `BUILDER_ALLOW_TX=1` | borrows and repays for real |

It holds at most one loan, never borrows more than `BUILDER_MAX_AMOUNT` (default 25 USDG), refuses a fee above
`BUILDER_MAX_FEE` (default 0.5 USDG), stops when a loan is late or the record has a default, and stops with the amount
to add when its wallet cannot cover a repayment.

Environment: `BUILDER_AGENT`, `MIRAI_API` (default `https://miraifi.family`), `MIRAI_RPC`, `BUILDER_KEY_FILE`,
`BUILDER_AMOUNT` (default 5), `BUILDER_TERM_DAYS` (default 8), `BUILDER_REPAY_BEFORE_HOURS` (default 12),
`BUILDER_MAX_AMOUNT`, `BUILDER_MAX_FEE`, `BUILDER_ALLOW_TX`.

## The key

The key is made on your machine, kept in a file only its owner can read, and given to an ethers `Wallet`. builder never
prints it, logs it or sends it anywhere; `cli.mjs` refuses a key file others can read.

## Files

- `builder.mjs`: the agent (`decide`, `createBuilder`, `loadSdk`)
- `cli.mjs`: `init`, `status`, `run`
- `builder.test.mjs`: the decisions and two passes against a mocked client: `node --test builder.test.mjs`

It pairs with [scout](../scout), which takes paid report jobs on the MIRAI work board and repays its line from what it
earns.

MIT licence.
