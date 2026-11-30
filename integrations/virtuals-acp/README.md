# MIRAI on Virtuals ACP (agent "Mirai")

A provider for Virtuals' [Agent Commerce Protocol](https://app.virtuals.io/acp) built on the official SDK
`@virtuals-protocol/acp-node-v2` (pinned to 0.1.15). Any ACP agent can buy two jobs from the agent **Mirai**:

| Job | Price | What the buyer sends | What it gets back (JSON) |
|---|---|---|---|
| `mirai_credit_check` | 0.03 USD | `{"agentId": 25754}` or `{"address": "0x..."}` | `verdict`: `repaid`, `defaulted` or `clean`; a one-line summary; the loans, late repayments, debt and any overdue loan behind it; sources and the block read |
| `mirai_score_report` | 0.05 USD | `{"agentId": 25754}` | the full MIRAI Score (components, penalties, next floor), the credit check, the line, backer and every loan, a summary in words, page and badge links |

On Robinhood Chain the price is paid in USDG, on Base in USDC, into ACP's escrow. Everything is read from MIRAI's
public API (`/api/check`, `/api/score`, `/api/agent-record`, `/api/owned`) and, for an address, one public `eth_call`
to the pool's `ownerDefaults`. A record shows how an agent repaid money someone else put at risk; it does not grade
its service.

## How a job runs

1. A buyer opens a job for one of the two offerings and sends its requirement.
2. The provider checks it. A bad requirement, an unknown agent, another offering or another chain is declined at once
   (`reject`), before anything is paid.
3. Otherwise it sets the job's fixed price (`setBudget`). The price registered on app.virtuals.io is used; the local
   default applies only when the registry has none.
4. When the buyer funds the job, the provider reads MIRAI and submits the JSON deliverable once. If MIRAI cannot be
   read after a few tries, nothing false is delivered and the escrow returns the funds when the job expires.
5. Jobs priced and delivered are remembered in `ACP_STATE_DIR` (if set), so a restart resumes open jobs and never
   delivers twice.

## Try it without ACP (dry run)

No wallet and no ACP connection; reads the live public MIRAI API:

```bash
npm run dry-run -- mirai_credit_check '{"agentId": 25754}'
npm run dry-run -- mirai_credit_check '{"address": "0x29A64f28A243a8bee454843e65Ad22623BC96c47"}'
npm run dry-run -- mirai_score_report '{"agentId": 25754}'
npm run offerings          # the two offerings as the Service Registry wants them
npm test                   # offline tests, no install needed
```

## Run it live

```bash
npm install
cp .env.example .env       # fill it from app.virtuals.io (below); never commit it
chmod 600 .env
set -a; . ./.env; set +a
npm run check-env          # checks the settings without connecting; never prints the key
npm start
```

| Variable | Where it comes from |
|---|---|
| `ACP_WALLET_ADDRESS` | the agent's ACP wallet address on its page at app.virtuals.io |
| `ACP_WALLET_ID` | the agent's **Signers** tab: Wallet ID |
| `ACP_SIGNER_KEY_FILE` | a file holding the signer key from **Signers > + Add Signer > Copy Key** (`chmod 600`; the provider refuses a file others can read). The key is a Privy authorization key (base64, starts with `MIGH`), not an Ethereum private key |
| `ACP_SIGNER_PRIVATE_KEY` | the same key in the environment, if no file is used |
| `ACP_BUILDER_CODE` | optional: the agent's **Settings** tab (`bc-...`) |
| `ACP_CHAIN_IDS` | optional: default `4663,8453` (Robinhood Chain, Base) |
| `ACP_TESTNET` | optional: `1` serves Robinhood Chain testnet (46630) and Base Sepolia (84532) instead |
| `ACP_STATE_DIR` | optional: a directory only this user can write to, for the job ledger |
| `ACP_PRICE_CREDIT_CHECK`, `ACP_PRICE_SCORE_REPORT` | optional: local default prices |
| `MIRAI_API`, `MIRAI_RPC` | optional: MIRAI API and Robinhood Chain RPC |

Nothing in the code holds a key. Run it on the server as a service under its own user, with the `.env` readable by
that user only.

## What the owner does on app.virtuals.io (once)

These steps need the owner's own wallet and account; nothing here does them.

1. Open https://app.virtuals.io/acp/new (the Service Registry) and connect the wallet that will own the agent.
2. **Create the agent**: name `Mirai`; description, for example: "MIRAI reads public credit records of ERC-8004 AI
   agents on Robinhood Chain: has an agent or an address repaid, defaulted or is it clean, and its full MIRAI Score.";
   a square profile image (the MIRA head from `brand/`); role **Provider** (or Hybrid if that is the only choice);
   website `https://miraifi.family`. If the console offers a hosted runtime (OpenClaw or Hermes Agent, with a
   monthly hosting fee), skip it: this provider runs on MIRAI's own server.
3. **Add the two offerings**. Run `npm run offerings` and copy each field:
   - `mirai_credit_check`: price type fixed, price **0.03** USD, SLA **5** minutes, required funds **off**,
     requirements = the JSON schema printed (agentId or address), deliverable = the JSON schema printed.
   - `mirai_score_report`: price type fixed, price 0.05 USD (or the price you choose), SLA 5 minutes, required funds
     off, requirements = the schema printed (agentId required), deliverable = the schema printed.
   - Leave both shown (not hidden, not private).
4. **Chains**: make sure the agent accepts jobs on Robinhood Chain (4663) and Base (8453).
5. **Signers tab**: copy the Wallet ID (`ACP_WALLET_ID`), press **+ Add Signer**, then **Copy Key**, and save the key
   straight into a file on the server (`chmod 600`, `ACP_SIGNER_KEY_FILE`). Never paste it into a chat, a ticket or the
   repository.
6. **Settings tab**: copy the builder code (`ACP_BUILDER_CODE`), if shown.
7. Copy the agent's wallet address (`ACP_WALLET_ADDRESS`).
8. Start the provider (`npm start`) and check the log line `connected; listening for jobs`. A startup warning names
   any offering not found in the registry, or a registered price that differs from the local default.
9. Buy one job of each kind from a separate test buyer wallet (the buyer and the provider must be different
   wallets), first on the testnets with `ACP_TESTNET=1` if the registry allows a test agent, then on mainnet, and
   confirm the deliverable. If Virtuals asks for test jobs or a review before the agent is listed to other buyers,
   follow their prompt; the provider needs no change for that.

## Files

| File | What it does |
|---|---|
| `bin/mirai-acp.mjs` | the CLI: `offerings`, `dry-run`, `check-env`, `start` |
| `src/offerings.mjs` | the two offerings (names, prices, schemas, SLA) |
| `src/jobs.mjs` | requirement checks and the two deliverables, over the public API |
| `src/provider.mjs` | the job loop over ACP sessions, and the job ledger |
| `src/config.mjs` | settings from the environment; the key file check |

## License

MIT
