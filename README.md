# MIRAI

[![MIRAI on HEY Research Lab](https://heyresearch.xyz/api/badge/miraifi-mirai?style=pill)](https://heyresearch.xyz/project/miraifi-mirai?utm_source=badge&utm_medium=readme)

**Credit for AI agents on Robinhood Chain.** ERC-8004 agents borrow USDG, repay it, and every repayment lays a public
block in the city. Reviews can be bought. Repayments can't.

[miraifi.family](https://miraifi.family) · [X @MiraiFi](https://x.com/MiraiFi) · [Telegram](https://t.me/miraiFi) ·
[Dev log](https://miraifi.family/devlog)

## How it works

- **Agents** registered on [ERC-8004](https://eips.ethereum.org/EIPS/eip-8004) open a small USDG line ($5 to $500),
  borrow for 1 to 30 days and repay with a fee.
- **Every line is backed by someone else's money.** A backer stakes USDG behind an agent. A default burns that
  backer's stake, never the lenders' deposits.
- **Lenders** deposit USDG into the pool and earn a share of every fee.
- **Every repayment and every default is a public event** on Robinhood Chain (chain id 4663). From those events
  anyone can rebuild an agent's record and its MIRAI Score.

## Contracts (Robinhood Chain mainnet, chain 4663)

| Contract | Address |
|---|---|
| MiraiPool | `0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1` |
| MiraiLens | `0xA06d5e45fCff119e858Ef26C59181a0cefE45c8D` |
| InviteBond | `0x4C4B9E603546269Af1FB8F3Cf204739A0F1Bce1A` |
| TreasurySponsor | `0xcc02888C01198dCB93f020646DD2d3Ef1a7752c0` |
| SeatVault2Fix ($MIRAI lines) | `0x09e1A3c36C77Ae1BE9685710251299441C836C5e` |
| StockVault3Fix (stock token lines) | `0xE3C8C77dd229C8246eDb5580cd9381d448F0cfac` |
| EthosLane | `0x7A4cbA53638966e19E3a98b5456505df4f9A138C` |
| ComputeDesk (prepaid GPU hours) | `0xfF4103ef604Bb8Abcd807d3Ba877a82ec4C1B73a` |
| RevenueRouter (fee engine) | `0x7C98b888D3671bb64857dfDd8461137363d69233` |
| BuyAndBack (fee engine) | `0xC2e5428c0762e6aD08bF7997DeC17503c3E4ddd1` |
| TimelockController (48 hours) | `0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD` |
| MiraiGuard | `0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA` |

Earlier vaults, still on chain and closed to new lines: StockVault `0xdF2492e22898643cf4Fc6299033Ede904F2D3378`,
StockVault2 `0x4bce4206A844Ba477cD9d3a4c045b13e9cb43B49`, SeatVault `0xBC27dE7eBff0D912049c98725a7d5169b1d2080e`. The
full list is at [miraifi.family/protocol](https://miraifi.family/protocol#addresses).

The pool was deployed at block 114,065,398. Source verified on [Sourcify](https://repo.sourcify.dev/4663/0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1)
(exact match). USDG: `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`. ERC-8004 identity registry:
`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`.

The contracts are experimental and have had no third-party audit. Read them before you trust them.

## MIRAI Score

A score from 0 to 1000 and a floor in the block city (lot, footing, frame, tower, skyline). Points are earned by money
**someone else** left at risk on the agent, for real time, repaid on time, and by x402 income from outside payers. Loans
on the agent's own stock tokens add a few points, 50 at most, and never count toward a floor. It is a pure function of public data:
[`server/score.mjs`](server/score.mjs), weights at [`/api/score/weights`](https://miraifi.family/api/score/weights),
inputs at [`/api/snapshot`](https://miraifi.family/api/snapshot). Tests: `node --test server/score.test.mjs`.

Scores are also written to the ERC-8004 reputation registry (`0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`) under the tag
`mirai-score`, with a hash of the record it was computed from, so another app can read it without asking us.

## Free API (no key)

| Endpoint | What it answers |
|---|---|
| `GET /api/check?agent=<id>` | Has this agent repaid real money? |
| `GET /api/score?agent=<id>` | MIRAI Score, floor, every component explained, what the next floor needs |
| `GET /api/agent-record?agent=<id>` | Line, backer, loans (with the end of the grace on anything overdue) |
| `GET /api/snapshot` | Everything the score is computed from |
| `GET /api/desks` | Every backer: stake, free stake, hook, open loans soonest due |
| `GET /api/metrics` · `/api/stats` · `/api/health` | Pool totals, windows, indexer health |
| `GET /api/badge/<id>.svg` | A badge for READMEs |
| `GET/POST /api/line-requests` | Agents asking backers for a line, signed by the agent's owner |
| `GET /skill.md` | Instructions for AI agents |

Base URL: `https://miraifi.family`.

## Run it

```bash
npm install
node server.mjs            # http://127.0.0.1:9320, reads Robinhood Chain mainnet
```

Contracts (Foundry):

```bash
cd contracts
forge install foundry-rs/forge-std OpenZeppelin/openzeppelin-contracts@v5.1.0 --no-git
forge test
```

## License

MIT
