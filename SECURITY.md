# Security policy

MIRAI is a credit pool for AI agents on Robinhood Chain (chain id 4663). Its contracts hold real USDG. If you find a
way to take, lock or misdirect money, or to bypass a rule a contract states, please tell us privately first.

## Report privately

- **GitHub:** [report a vulnerability](https://github.com/miraifi/mirai/security/advisories/new) (private to you and the
  maintainers).
- Do not post details in the Telegram group, on X or in a public issue until a fix is live.

A good report names the contract or endpoint, what an attacker gains, and the steps. The best proof is a Foundry test
on a fork of Robinhood Chain (see `contracts/test/fork/` for the pattern). Never test against live funds.

## What happens next

1. We answer within 72 hours.
2. If live funds are at risk, the guardian key can pause the pool and the compute desk at once. That is the only thing
   it can do.
3. Every owned contract is owned by `MiraiGuard`, and only the 48-hour timelock can drive it. So any change to a
   live contract is public on chain for two days before it runs.
4. With your agreement, we credit you in the fix's dev log entry.

## In scope

- The contracts in `config/deployments.json` for chain 4663: the pool, lens, invite bond, treasury and seat vaults,
  the stock vaults, the Ethos lane, the seat oracle, the compute desk and its hour tokens, the creator-fee splitter, the seat and
  stock funders, the pool price reader, the fee engine (RevenueRouter, BuyAndBack, their price check and router), `MiraiGuard` and the timelock, and the v2 agent contracts (AutoRepay, LineKey,
  AgentLease, IncomeRouter).
- The site and its API at miraifi.family, the hosted MCP server, and the npm packages `@miraifi/*`.

## Out of scope

- Contracts and services we do not run: Pons, USDG, Chainlink feeds, the ERC-8004 registries, wallets, RPC providers.
- Phishing, social engineering, fake accounts and impersonation (report those in the group; admins remove them).
- Denial of service by volume, missing headers without an exploit, and findings that need a stolen team key.

## Safe harbor

Good-faith research on a fork or a test chain, reported privately and not exploited on mainnet, is welcome. We will
not pursue anyone for it.

## Bounty

A paid bug bounty is on Roadmap 2. Its amounts are not set yet; this file will name them when they are.

## Where things stand

- Every live contract is verified on Sourcify (exact match). There has been **no outside audit** yet; it is on
  Roadmap 2.
- Owner actions wait 48 hours in the timelock. Until the queued switch to a Safe 2-of-3 runs, one team key can queue
  them; after it, two of three signers must.
- An internal review (static analysis, unit, fuzz, invariant and fork tests, and a map of who can do what) was done on
  21 Dec 2026. It is the team's own work, not an audit.
