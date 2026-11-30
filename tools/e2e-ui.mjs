// End-to-end UI test: a real browser clicks through the website with an injected test wallet (answers connect,
// personal_sign, eth_signTypedData_v4 and eth_sendTransaction like MetaMask would, signing with a local key).
//   BASE=https://miraifi.family RPC=https://robinhood-rpc.publicnode.com KEY=~/.config/mirai/tester.json node tools/e2e-ui.mjs
//   BASE=http://127.0.0.1:9321 RPC=http://127.0.0.1:8545 KEY=<anvil key json> node tools/e2e-ui.mjs     (local test chain)
// Steps: /start connect → create agent → post bond → invite + consent → $5 first line → /go borrow $5 (7 days) → repay.
// Screenshots go to OUT (default /tmp/mirai-e2e). Never prints the key.
import puppeteer from "puppeteer-core";
import { readdirSync, readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { JsonRpcProvider, Wallet, getBytes, isHexString, toUtf8String } from "ethers";

const BASE = process.env.BASE || "http://127.0.0.1:9321";
const RPC = process.env.RPC || "http://127.0.0.1:8545";
const KEY = (process.env.KEY || "~/.config/mirai/tester.json").replace(/^~/, homedir());
const OUT = process.env.OUT || "/tmp/mirai-e2e";
const NAME = process.env.AGENT_NAME || "MIRA test";
mkdirSync(OUT, { recursive: true });

const provider = new JsonRpcProvider(RPC);
const chainId = Number((await provider.getNetwork()).chainId);
const w = new Wallet(JSON.parse(readFileSync(KEY, "utf8")).privateKey, provider);
console.log(`wallet ${w.address} on chain ${chainId} · ${BASE}`);

let nextNonce = 0;
async function rpc(method, params) {
  switch (method) {
    case "eth_requestAccounts": case "eth_accounts": return [w.address];
    case "eth_chainId": return "0x" + chainId.toString(16);
    case "net_version": return String(chainId);
    case "wallet_switchEthereumChain": case "wallet_addEthereumChain": case "wallet_requestPermissions": return null;
    case "personal_sign": {
      const [msg] = params;
      const text = isHexString(msg) ? toUtf8String(msg) : msg;
      console.log("  ✍ personal_sign:", text.split("\n")[0]);
      return w.signMessage(text);
    }
    case "eth_signTypedData_v4": {
      const d = JSON.parse(params[1]);
      const types = { ...d.types }; delete types.EIP712Domain;
      console.log("  ✍ typed data:", d.primaryType);
      return w.signTypedData(d.domain, types, d.message);
    }
    case "eth_sendTransaction": {
      const t = params[0];
      // nonce straight from the node (ethers caches identical reads for a moment; back-to-back txs would reuse one)
      const pending = Number(await provider.send("eth_getTransactionCount", [w.address, "pending"]));
      nextNonce = Math.max(nextNonce, pending);
      const tx = await w.sendTransaction({ to: t.to, data: t.data, nonce: nextNonce, value: t.value ? BigInt(t.value) : 0n, ...(t.gas ? { gasLimit: BigInt(t.gas) } : {}) });
      nextNonce++;
      console.log("  ⛓ tx", tx.hash);
      return tx.hash;
    }
    default: return provider.send(method, params || []);
  }
}

const d = `${homedir()}/.cache/puppeteer/chrome`;
const exe = `${d}/${readdirSync(d).sort().pop()}/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const browser = await puppeteer.launch({ executablePath: exe, headless: true });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900 });
const errs = [], toasts = [];
page.on("pageerror", (e) => errs.push(e.message));
page.on("console", (m) => { if (m.type() === "error" && !/favicon/.test(m.text())) errs.push(m.text()); });
await page.exposeFunction("__walletRpc", async (method, p) => {
  try { return { ok: true, v: JSON.stringify(await rpc(method, JSON.parse(p || "[]")) ?? null) }; }
  catch (e) { console.log("  ✗ wallet", method, (e.shortMessage || e.message || "").slice(0, 200), "data:", e.data || e.info?.error?.data || e.error?.data || ""); return { ok: false, msg: e.shortMessage || e.message, code: e.code === "ACTION_REJECTED" ? 4001 : -32603 }; }
});
await page.evaluateOnNewDocument(() => {
  const listeners = {};
  const eth = {
    isMetaMask: false,
    async request({ method, params }) {
      const r = await window.__walletRpc(method, JSON.stringify(params || []));
      if (!r.ok) { const e = new Error(r.msg); e.code = r.code; throw e; }
      return JSON.parse(r.v);
    },
    on(ev, fn) { (listeners[ev] ||= []).push(fn); }, removeListener() {},
  };
  const info = { uuid: "e2e-test-wallet", name: "E2E test wallet", icon: "", rdns: "family.miraifi.e2e" };
  window.addEventListener("eip6963:requestProvider", () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider: eth }) })));
  try { localStorage.setItem("mirai.mode", "dark"); } catch {}
  // capture toasts (the site shows progress and errors there)
  // the site reuses one .toast element and swaps its text: log every new text
  new MutationObserver(() => { document.querySelectorAll(".toast").forEach((t) => { const s = (t.textContent || "").trim(); if (s && t.dataset.last !== s) { t.dataset.last = s; window.__toasts = (window.__toasts || []).concat(s); window.__allToasts = (window.__allToasts || []).concat(s); } }); }).observe(document, { childList: true, subtree: true, characterData: true });
});
const shot = (n) => page.screenshot({ path: `${OUT}/${n}.png` });
const waitFor = async (fn, ms = 180000, label = "") => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await page.evaluate(fn).catch(() => null); if (v) return v; await new Promise((r) => setTimeout(r, 1000)); } throw new Error("timeout: " + label); };
const toastLog = async () => { const t = await page.evaluate(() => { const x = window.__toasts || []; window.__toasts = []; return x; }); t.forEach((s) => { toasts.push(s); console.log("  💬", s); }); };
const step = async (name, fn) => { console.log("▶", name); try { await fn(); await toastLog(); await shot(name); console.log("  ✓", name); } catch (e) { await toastLog(); await shot(name + "-FAIL"); throw e; } };

let agentId = 0;
try {
  await page.goto(BASE + "/start", { waitUntil: "networkidle0" });
  await step("1-connect", async () => {
    await page.click("#cw");
    await page.waitForSelector(".wallets [data-i]", { timeout: 10000 });
    await page.click(".wallets [data-i]");
    await waitFor(() => document.querySelector("#n2"), 30000, "step 2");
  });
  await step("2-usdg", async () => { await page.click("#n2"); await page.waitForSelector("#an", { timeout: 10000 }); });
  await step("3-create-agent", async () => {
    await page.type("#an", NAME);
    await page.click("#mk");
    const h = await waitFor(() => { const t = document.querySelector("#panel h3")?.textContent || ""; return /How agent #(\d+) starts/.test(t) && t; }, 180000, "agent created");
    agentId = Number(h.match(/#(\d+)/)[1]);
    console.log("  agent id", agentId);
  });
  await step("4-bond", async () => {
    await page.click("#bond");
    await waitFor(() => (window.__allToasts || []).some((t) => /Post bond: done/.test(t)), 240000, "bond posted");
  });
  await step("5-first-line", async () => {
    await page.click("#open");
    await waitFor(() => /is set/.test(document.querySelector("#panel h3")?.textContent || ""), 240000, "line opened");
  });
  await step("6-go-borrow", async () => {
    await page.goto(BASE + "/go", { waitUntil: "networkidle0" });
    await waitFor(() => document.querySelector(`[data-amt]`), 240000, "agent card with line (indexer)");
    await page.type(`[data-amt="${agentId}"]`, "5");
    await page.click(`[data-act="borrow"][data-agent="${agentId}"]`);
    await waitFor(() => document.querySelector(`[data-act="repay"][data-agent]`), 240000, "open loan shows");
  });
  await step("7-repay", async () => {
    await page.click(`[data-act="repay"][data-agent="${agentId}"]`);
    await waitFor(() => !document.querySelector(`[data-act="repay"]`) && document.querySelector(`[data-act="leave"]`), 240000, "loan repaid");
  });
  await step("8-agent-page", async () => {
    await page.goto(`${BASE}/agent/${agentId}`, { waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 3000));
  });
  console.log(`\nDONE · agent #${agentId} · page errors: ${errs.length ? errs.join(" | ") : "none"}`);
} catch (e) {
  console.log(`\nFAILED: ${e.message} · agent #${agentId} · page errors: ${errs.length ? errs.join(" | ") : "none"}`);
  process.exitCode = 1;
} finally { await browser.close(); }
