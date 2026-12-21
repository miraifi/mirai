// Test rig: a private anvil on port 8550 with chain id 4663 and stand-ins (testkit/fixtures/Mocks.sol) written to the
// real USDG, registry, MiraiPool and MiraiLens addresses, so the real SDK and the real constants work unchanged.
// Setup transactions go from anvil's unlocked account; test wallets are fresh random ones.
import { spawn, execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Contract, Wallet, toBeHex, parseEther } from "ethers";

const MOCKS = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/mocks.json", import.meta.url)), "utf8")).contracts;
export const ANVIL_PORT = Number(process.env.X402_ANVIL_PORT || 8550);
export const ANVIL_URL = `http://127.0.0.1:${ANVIL_PORT}`;
export const ADDR = Object.freeze({
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  registry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  pool: "0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1",
  lens: "0xA06d5e45fCff119e858Ef26C59181a0cefE45c8D",
  seatVault: "0xec73B5A132f5A17d9cB393777a52ab910299ae5c",
  stockVault: "0x336Bf895688A796ec0FDabD3C5E9dd495f8EbF15",
});

export function anvilBin() {
  const candidates = [process.env.ANVIL_BIN, join(homedir(), ".foundry", "bin", "anvil")].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  try { return execSync("command -v anvil", { encoding: "utf8" }).trim() || null; } catch { return null; }
}

const portBusy = () => { try { return execSync(`lsof -ti tcp:${ANVIL_PORT}`, { encoding: "utf8" }).trim().length > 0; } catch { return false; } };
export function killPort() { try { execSync(`lsof -ti tcp:${ANVIL_PORT} | xargs kill`, { stdio: "ignore" }); } catch {} }

export async function startAnvil() {
  const bin = anvilBin();
  if (!bin) return null;
  if (portBusy()) throw new Error(`port ${ANVIL_PORT} is already in use; stop that process first`);
  const child = spawn(bin, ["--port", String(ANVIL_PORT), "--chain-id", "4663", "--gas-price", "1000000000", "--base-fee", "1000000000"], { stdio: "ignore" });
  const provider = new JsonRpcProvider(ANVIL_URL, 4663, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 });
  provider.pollingInterval = 100;
  const until = Date.now() + 20_000;
  for (;;) {
    try { await provider.send("eth_chainId", []); break; }
    catch { if (Date.now() > until) { child.kill(); throw new Error("anvil did not start"); } await new Promise((r) => setTimeout(r, 150)); }
  }
  for (const [name, addr] of [["MockUsdg3009", ADDR.usdg], ["MockIdentityRegistry", ADDR.registry], ["MockMiraiPool", ADDR.pool], ["MockMiraiLens", ADDR.lens], ["MockVault", ADDR.seatVault], ["MockVault", ADDR.stockVault]]) {
    await provider.send("anvil_setCode", [addr, MOCKS[name].runtime]);
  }
  const admin = await provider.getSigner(0);
  const usdg = new Contract(ADDR.usdg, MOCKS.MockUsdg3009.abi, admin);
  const registry = new Contract(ADDR.registry, MOCKS.MockIdentityRegistry.abi, admin);
  const pool = new Contract(ADDR.pool, MOCKS.MockMiraiPool.abi, admin);
  const wait = async (txp) => (await txp).wait();
  const vault = (a) => new Contract(a, MOCKS.MockVault.abi, admin);
  await wait(vault(ADDR.seatVault).set(9001, 0, 0)); await wait(vault(ADDR.stockVault).set(9002, 0, 0));

  return {
    provider, admin, usdg, registry, pool, url: ANVIL_URL,
    async wallet(eth = "1") { const w = Wallet.createRandom().connect(provider); await provider.send("anvil_setBalance", [w.address, toBeHex(parseEther(eth))]); return w; },
    async fund(address, eth = "1") { await provider.send("anvil_setBalance", [address, toBeHex(parseEther(eth))]); },
    mint: (to, atomic) => wait(usdg.mint(to, atomic)),
    balance: (a) => usdg.balanceOf(a),
    setAgent: (id, owner, wallet) => wait(registry.setAgent(id, owner, wallet)),
    setLine: (id, sponsorId, atomic) => wait(pool.setLine(id, sponsorId, atomic)),
    setOperator: (id, op, on = true) => wait(pool.setOperator(id, op, on)),
    setDrawable: async (kind, atomic, why = 0) => { const v = vault(ADDR[`${kind}Vault`]); await wait(v.set(await v.sponsorId(), atomic, why)); },
    quietReplay: (on) => wait(usdg.setQuietReplay(on)),
    mine: () => provider.send("evm_mine", []),
    async stop() { try { child.kill("SIGTERM"); } catch {} await new Promise((r) => setTimeout(r, 200)); killPort(); provider.destroy(); },
  };
}
