// EIP-3009 TransferWithAuthorization on USDG: build, sign, recover, check.
import { hexlify, randomBytes, verifyTypedData, Signature, isAddress, isHexString } from "ethers";
import { DOMAIN, TRANSFER_TYPES, nowSeconds } from "./usdg.mjs";

// A payer's clock may run behind the chain's: validAfter sits a little in the past so the payment is usable at once.
export const CLOCK_SLACK_SECONDS = 300;

export function newAuthorization({ from, to, value, validSeconds = 120, now = nowSeconds(), slack = CLOCK_SLACK_SECONDS }) {
  if (!isAddress(from) || !isAddress(to)) throw new Error("from and to must be addresses");
  const secs = Math.max(10, Math.floor(Number(validSeconds) || 0));
  return {
    from,
    to,
    value: BigInt(value).toString(),
    validAfter: String(Math.max(0, now - slack)),
    validBefore: String(now + secs),
    nonce: hexlify(randomBytes(32)),
  };
}

const message = (a) => ({ from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce });

export async function signAuthorization(signer, authorization, domain = DOMAIN) {
  return signer.signTypedData({ ...domain }, TRANSFER_TYPES, message(authorization));
}

export function recoverAuthorizer(authorization, signature, domain = DOMAIN) {
  return verifyTypedData({ ...domain }, TRANSFER_TYPES, message(authorization), signature);
}

export const splitSignature = (sig) => { const s = Signature.from(sig); return { v: s.v, r: s.r, s: s.s }; };

const uint = (x) => typeof x === "string" ? /^\d{1,78}$/.test(x) : typeof x === "number" ? Number.isSafeInteger(x) && x >= 0 : typeof x === "bigint" && x >= 0n;

// "" when the authorization has the right shape, else what is wrong with it.
export function authorizationShapeProblem(a) {
  if (!a || typeof a !== "object") return "authorization missing";
  if (!isAddress(a.from)) return "from is not an address";
  if (!isAddress(a.to)) return "to is not an address";
  for (const k of ["value", "validAfter", "validBefore"]) if (!uint(a[k])) return `${k} is not an unsigned integer`;
  if (!isHexString(a.nonce, 32)) return "nonce is not 32 bytes of hex";
  return "";
}

// 65-byte EOA signatures only (r, s, v)
export const isEoaSignature = (sig) => typeof sig === "string" && isHexString(sig, 65);
