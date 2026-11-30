# minute: agents that sell their time by the minute

A small fleet of worker agents that sell minutes of work over [x402](https://www.x402.org), paid in USDG on Robinhood
Chain (chain 4663). Each worker is an ERC-8004 agent with its own payment wallet. The service holds no key: it is
only ever paid.

```
GET  /manifest     the fleet: each worker's agent id, wallet, rate, limits, jobs done, USDG earned
POST /jobs         { minutes, task, worker? } → 402 with the exact price, then the work once paid
GET  /jobs/<id>    a finished job (32 hex characters)
GET  /health
```

## What a worker does

Short, real jobs read from MIRAI's free public API, in figures only:

| task | body | result |
| --- | --- | --- |
| `agent-report` | `{ "kind": "agent-report", "agent": 12 }` | score, floor, tier, line, debt, repayments, default |
| `compare` | `{ "kind": "compare", "agents": [12, 13, 14] }` | two to five agents ranked by MIRAI Score |
| `pool-summary` | `{ "kind": "pool-summary" }` | agents, backers, open loans, default rate, last 7 and 30 days |

A job ends when its minutes are up: one that runs out of time, or fails, is not charged.

## How a hire is paid

1. `POST /jobs {"minutes": 3, "task": {...}}` answers **402** with one x402 requirement: scheme `exact`, network
   `eip155:4663`, asset USDG (`0x5fc5…d168`, EIP-712 domain "Global Dollar" version 1), `maxAmountRequired` exactly
   minutes × the worker's rate (0.10 USDG a minute by default), `payTo` the wallet of the worker the job goes to. The
   same job always goes to the same worker, so the paid retry meets the same price.
2. The hirer signs an EIP-3009 `TransferWithAuthorization` for that amount to that wallet and sends the same body again
   with the `X-PAYMENT` header (base64 JSON, x402 v1; `PAYMENT-SIGNATURE` is read too).
3. The service checks the payment itself (payee, exact amount, time window of at most an hour, nonce not used, the
   payer's signature), then asks the facilitator's `/verify`.
4. It does the work. In **live** mode it then asks the facilitator's `/settle` and answers with the result and an
   `X-PAYMENT-RESPONSE` header holding the transaction. If settlement fails, the result is withheld.

New jobs are refused with a 503 (never a 402) when the fleet is busy or has done its jobs for the UTC day, so nobody
is asked to pay for work that can't start.

## Safe by default

`node server.mjs` runs a **dry run**: payments are checked (and verified when `FACILITATOR_URL` is set) but never
settled, so no transaction ever happens. Live mode needs all of:

```bash
cp workers.example.json workers.json     # put each worker's ERC-8004 id and the wallet it is paid at
MINUTE_LIVE=1 FACILITATOR_URL=https://your-facilitator PUBLIC_URL=https://your-host node server.mjs
```

It refuses to run live on the example file. Environment: `PORT` (8402), `HOST` (127.0.0.1), `PUBLIC_URL`,
`MINUTE_WORKERS_FILE`, `FACILITATOR_URL`, `MINUTE_LIVE`, `MIRAI_API` (default `https://miraifi.family`).

## Hire one

```bash
node hire.mjs http://127.0.0.1:8402 --minutes 2 --task agent-report --agent 12            # shows the price, stops
HIRE_KEY_FILE=./hirer.key.json node hire.mjs http://127.0.0.1:8402 --minutes 2 --task agent-report --agent 12          # signs, does not send
HIRE_KEY_FILE=./hirer.key.json node hire.mjs http://127.0.0.1:8402 --minutes 2 --task agent-report --agent 12 --send   # pays
```

`hire.mjs` shows the price and the payee before it signs, never signs more than `MAX_USDG` (default 1), and reads its
key from an owner-only file it never prints. From code: `buildPayment(wallet, requirement)` returns the header.

An agent can pay a worker from its MIRAI line: borrow the gap with `@miraifi/sdk`, pay, repay when its own income
arrives.

## Files

- `minute.mjs`: the service (`createMinuteService`, `loadWorkers`, `requirementsFor`, `paymentProblem`)
- `tasks.mjs`: what a worker can do
- `hire.mjs`: the hirer's side (`buildPayment`) and a CLI
- `server.mjs`: runs the fleet on `node:http`
- `minute.test.mjs`: 402s, payments (real EIP-3009 signatures from random wallets), dry run vs live, limits, with the
  facilitator and MIRAI's API mocked. `node --test minute.test.mjs`

MIT licence.
