# @miraifi/x402

x402 payments in USDG on Robinhood Chain (`eip155:4663`).

- **Agents** pay any x402 URL with one EIP-3009 signature per call, inside caps they set per call and per day. When
  the wallet is short, the payer can borrow the gap from the agent's [MIRAI](https://miraifi.family) credit line
  first (through `@miraifi/sdk`).
- **Sellers** put a price on an endpoint with `paywall()`, for node:http, Express or Connect. Payments are verified
  and settled by a facilitator: MIRAI's at `https://miraifi.family/x402` by default, or any other that speaks the
  x402 HTTP API.
- **MCP**: two read-only tools, `find_sellers` and `pay_brief`, in `@miraifi/x402/mcp-tools`.

The package never asks for or stores a private key. It signs with the ethers `Signer` you pass in.

```sh
npm i @miraifi/x402 ethers
```

## What the chain says

Read on Robinhood Chain mainnet on 2026-11-30, with `eth_call` and `eth_getLogs` only (`npm run check:mainnet`
reads them again):

| Fact | Value |
|---|---|
| Token | USDG at `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, an EIP-1967 proxy. `name()` = `"Global Dollar"`, `symbol()` = `"USDG"`, `decimals()` = 6 |
| EIP-712 domain | `version()` and `eip712Domain()` revert. `DOMAIN_SEPARATOR()` = `0x7a3d7400b27830f4f91c2c16a082486d67c1befecaec2f53b33f1f35d5b62036`, which is exactly the hash of `{ name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG }`, so the version is `"1"` |
| Type hash | `TRANSFER_WITH_AUTHORIZATION_TYPEHASH()` = `0x7c7c6cdb…2267`, the EIP-3009 `TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)` |
| Replay state | `authorizationState(address,bytes32)` answers (`false` for a fresh nonce, `true` for one seen in a past `AuthorizationUsed`) |
| transferWithAuthorization | Both forms exist: `(…, uint8 v, bytes32 r, bytes32 s)` (selector `0xe3ee160e`, the one settlements on chain use) and `(…, bytes signature)`. Simulated with a real signature from an empty fresh wallet, both stop at `InsufficientFunds()` (`0x356680b7`), so the signature was accepted. A wrong signature gives `InvalidSignature()` (`0x8baa579f`), an expired one `AuthorizationExpired()` (`0x0f05f5bf`). `receiveWithAuthorization` exists and requires the payee as caller (`CallerMustBePayee()`, `0x5454b17d`) |
| Events | A settlement logs `AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)` then `Transfer(from, to, value)`, both from USDG. About 1,200 `AuthorizationUsed` in the 200,000 blocks before block 126,481,794. No `AuthorizationAlreadyUsed` event was seen in the last 190,000 blocks |
| Logs RPC | `https://rpc.mainnet.chain.robinhood.com` serves `eth_getLogs` over 200,000 blocks with one value per topic position, and 100,000 when a position lists several |

A transaction that succeeds is not, by itself, proof that USDG moved. MIRAI's facilitator, and `confirmSettlement()`
here, count a payment only when the receipt carries USDG's own `AuthorizationUsed` for the payer and nonce and the
exact `Transfer` to the seller.

## Agent: pay a URL

```js
import { ethers } from "ethers";
import { createPayer, RPC_URL } from "@miraifi/x402";

const signer = new ethers.Wallet(process.env.AGENT_KEY, new ethers.JsonRpcProvider(RPC_URL));
const payer = createPayer({ signer, maxPerCall: "0.10", maxPerDay: "5" });

const { response, paid, settlement } = await payer.pay("https://api.example/report");
console.log(response.status, paid, settlement?.transaction);
```

`pay(url, init)` takes the same arguments as `fetch`. A response other than 402 is returned as is. A 402 is read in
both x402 versions (v2 terms in the `PAYMENT-REQUIRED` header, v1 terms in the body, under `accepts` or
`paymentRequirements`). The payer takes the cheapest offer in exact USDG on `eip155:4663` paid by EIP-3009, signs
it, and sends the request again with the payment in `X-PAYMENT` and `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1).
A request body is sent twice, so it must be a string, bytes or `URLSearchParams`.

The result: `{ response, paid, amount, requirement, x402Version, settlement, payer, payTo, nonce, borrowed, loan }`.
`settlement` is the decoded `PAYMENT-RESPONSE` (or `X-PAYMENT-RESPONSE`) when the seller sends one.

| Option | Default | |
|---|---|---|
| `signer` | required | an ethers `Signer`; with a provider, the balance is read before signing |
| `maxPerCall` | `"0.10"` | USDG; a dearer 402 is refused before anything is signed or borrowed |
| `maxPerDay` | `"5"` | USDG over the last 24 hours, every signed payment included |
| `ledger` | in memory | where signed payments are kept; `fileLedger(path)` keeps the day across restarts |
| `credit` | none | `{ agentId, maxBorrow, termDays = 7, slippageBps = 100, client? }`: borrow the shortfall (below) |
| `maxValiditySeconds` | `600` | longest validity the payer signs, whatever the seller allows |
| `headerMode` | `"both"` | `"x-payment"` or `"payment-signature"` to send one header only |
| `fetchImpl`, `onEvent` | `fetch`, none | `onEvent` gets `{ type: "borrow" \| "sign" \| "paid" \| "unknown", … }` |

Amounts: a number or a string is USDG (`"0.05"`, `"$0.05"`, `0.05`); a `bigint` is base units (`50000n`).

`payer.quote(url, init)` reads the 402 and the caps without signing. `payer.spent()` gives the last 24 hours.

**The caps.** Both are checked before anything is signed or borrowed. A payment the seller refused still counts
against the day until the chain shows its authorization expired unused, because the seller could settle it until
then. Concurrent calls are serialized for the cap, so they cannot overshoot it together.

## Agent: borrow the shortfall

```js
const payer = createPayer({
  signer,                                       // the agent's owner, an operator, or its registry wallet
  maxPerCall: "0.50", maxPerDay: "10",
  credit: { agentId: 1234, maxBorrow: "5", termDays: 7 },
});
const r = await payer.pay(url);   // r.borrowed (USDG), r.loan: { loanId, dueAt, fee, hash, role }
```

When the wallet holds less than the price, the payer:

1. checks the signer may borrow for the agent: its ERC-8004 owner, an operator the owner set on the pool
   (`isOperator`), or its registry payment wallet (`getAgentWallet`). Anyone else gets `NOT_AGENT_OPERATOR`;
2. borrows `max(shortfall, the pool's minimum loan)`, refused above `maxBorrow` (`ABOVE_BORROW_CAP`), above the pool's
   maximum (`ABOVE_POOL_MAX`) or above what the line has available (`LINE_TOO_SMALL`);
3. builds the borrow with `@miraifi/sdk`'s `prepareBorrow` (the fee guard comes from the lens quote), simulates it,
   sends it and reads the `Borrowed` event; the term is kept inside the pool's range. A line backed by $MIRAI or stock
   tokens borrows through its vault, inside the vault's own limits;
4. pays. A borrow that was sent but not confirmed throws `BORROW_UNCONFIRMED` with its hash: check the agent's loans
   before trying again.

The loan is an ordinary MIRAI loan (1% per 30 days): repay it before it is due with `mirai repay <loanId>` or
`MiraiClient.repay()`.

## Errors

Every refusal is an `X402Error` with a `code`:

| Code | When |
|---|---|
| `ABOVE_CALL_CAP`, `ABOVE_DAY_CAP` | the price breaks a cap (nothing signed) |
| `NOT_X402`, `NO_USDG_OFFER` | the 402 has no x402 terms, or none payable in exact USDG on 4663 by EIP-3009 |
| `INSUFFICIENT_USDG` | the wallet is short and there is no credit |
| `NOT_AGENT_OPERATOR`, `ABOVE_BORROW_CAP`, `ABOVE_POOL_MAX`, `LINE_TOO_SMALL`, `BORROW_WOULD_FAIL` | the borrow is refused before it is sent |
| `BORROW_NOT_SENT`, `BORROW_UNCONFIRMED`, `BORROW_REVERTED` | the borrow transaction failed, or its outcome is unknown |
| `BODY_NOT_REPLAYABLE`, `SELF_PAYMENT` | the request body is a stream; the seller's payTo is the payer itself |
| `PAYMENT_REFUSED` | the seller answered 402 again (its reason is in the message; `err.response` holds the answer) |
| `PAID_REQUEST_FAILED` | the paid request did not come back; the authorization may still be settled until it expires |

## Seller: charge per call

```js
import express from "express";
import { paywall } from "@miraifi/x402";

const app = express();
app.get("/report", paywall({ price: "0.05", payTo: "0xYourAddress", description: "One report" }), (req, res) => {
  res.json({ report: "…", paidBy: req.x402.payer });
});
```

node:http:

```js
const gate = paywall({ price: "0.01", payTo: "0xYourAddress" });
createServer(async (req, res) => { if (await gate.check(req, res)) res.end("paid content"); });
```

An unpaid request gets 402 with x402 v2 terms in `PAYMENT-REQUIRED` and the same JSON in the body. A paid request is
verified and settled before your handler runs; the response gets `PAYMENT-RESPONSE` and `X-PAYMENT-RESPONSE`, and
`req.x402` holds `{ payer, amount, transaction, network }`. A v1 client paying with `X-PAYMENT` is accepted.

| Option | Default | |
|---|---|---|
| `price`, `payTo` | required | USDG per call; the address that receives it |
| `facilitator` | `https://miraifi.family/x402` | a URL, or an object with `verify` and `settle` |
| `confirm` | off | `true` or `{ rpcUrl \| provider }`: read the settlement receipt yourself before serving |
| `maxTimeoutSeconds`, `description`, `mimeType`, `resource`, `onPaid` | 120, none | |

Lower level: `usdgRequirement()`, `paymentRequiredBody()`, `facilitatorClient({ url })` (`supported`, `verify`,
`settle`) and `confirmSettlement({ transaction, payer, payTo, amount, nonce })`.

## MIRAI's facilitator

`https://miraifi.family/x402`, the public x402 facilitator HTTP API for the exact scheme on `eip155:4663`, x402
versions 1 and 2:

```
GET  /x402/supported
POST /x402/verify   { x402Version, paymentPayload, paymentRequirements } → { isValid, invalidReason?, payer }
POST /x402/settle   { x402Version, paymentPayload, paymentRequirements } → { success, errorReason?, transaction, network, payer }
GET  /x402/health
```

It checks the terms (exact, `eip155:4663`, USDG, the payment made for these terms), the authorization (pays `payTo`,
the exact amount, valid now, not payer to itself), the signature (65-byte EOA over USDG's domain), and on chain the
nonce is unused, the balance covers it and USDG accepts the transfer in a simulation. Settlement answers success
only from USDG's logs, and once per authorization. Per payment 0.001 to 1,000 USDG; 100 settlements per payer a day,
300 per seller, 1,000 in all. No fee: MIRAI pays the gas. Without its gas wallet, `/verify` works and `/settle`
answers 503 `settlement_unavailable`.

## MCP tools

```js
import { X402_TOOLS, callX402Tool } from "@miraifi/x402/mcp-tools";
```

- `find_sellers { query?, max_price?, http_verb?, limit? }`: endpoints from MIRAI's seller directory (`/api/sellers`):
  named by public x402 lists, their 402 read every hour without paying, kept when they take exact USDG on 4663.
- `pay_brief { url, http_verb?, payer?, agent? }`: reads one URL's 402 without paying and returns the price, payTo,
  the payer's balance and shortfall, whether the agent's line covers it, and the code to pay it.

Both are read-only. Text written by sellers comes back fenced as `<data>…</data>`.

## Probing

`probe402(url, { method, payTo })` asks for a 402 without paying: no payment header, no redirect followed, a capped
read, and only public https addresses (`checkPublicHttps` refuses credentials, other ports, and names that resolve to
private, loopback or link-local addresses).

## Tests

```sh
npm test                 # node --test; the anvil tests need Foundry's anvil and use port 8550
npm run check:mainnet    # read-only checks against Robinhood Chain mainnet; --probe <url> [--post], --facilitator <url>
```

## License

MIT
