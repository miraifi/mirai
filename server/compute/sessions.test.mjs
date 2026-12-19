// node --test server/compute/sessions.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { runpod, mock, ProviderError } from "./providers.mjs";
import { usedWadOf, sshKeyOk, openMessage } from "./sessions.mjs";

const WAD = 10n ** 18n;
const res = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => (body == null ? "" : JSON.stringify(body)) });

test("minutes are rounded up, whole hours are exact, never above the escrow", () => {
  const r = (ms, hours = 2n * WAD) => ({ runAt: 1_000_000, endAt: 1_000_000 + ms, hoursWad: hours.toString() });
  assert.equal(usedWadOf({ hoursWad: WAD.toString() }), 0n);                  // never ran
  assert.equal(usedWadOf(r(0)), 0n);
  assert.equal(usedWadOf(r(1)), WAD / 60n);                                   // any running time counts as a minute
  assert.equal(usedWadOf(r(60_000)), WAD / 60n);
  assert.equal(usedWadOf(r(60_001)), 2n * (WAD / 60n));
  assert.equal(usedWadOf(r(3600_000)), WAD);
  assert.equal(usedWadOf(r(3 * 3600_000)), 2n * WAD);                         // capped at the escrow
  assert.equal(usedWadOf(r(40 * 60_000, WAD / 2n)), WAD / 2n);
});

test("only SSH public keys are accepted", () => {
  assert.ok(sshKeyOk("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb9ECWmhbMBqTtXbiUmhEN2EUFP2yv4lbZVyG8fV6kq me@laptop"));
  assert.ok(!sshKeyOk("-----BEGIN PRIVATE KEY-----"));
  assert.ok(!sshKeyOk("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb9ECWmhbMBqTtXbiUmhEN2EUFP2yv4lbZVyG8fV6kq me\nssh-rsa AAAA"));
  assert.ok(!sshKeyOk("ssh-ed25519 short"));
  assert.ok(!sshKeyOk(null));
});

test("the sign-in message names the session, the wallet and an expiry", () => {
  assert.equal(openMessage(7, "0xAbC", 123), "MIRAI Compute session\nsession: 7\nwallet: 0xabc\nexpiry: 123");
});

const CAT = { gpus: [
  { id: "NVIDIA H100 80GB HBM3", community: true, secure: true, price: { community: 2.69, secure: 4.39 } },
  { id: "NVIDIA H100 PCIe", community: true, secure: true, price: { community: 1.99, secure: 2.89 } },
  { id: "NVIDIA H100 NVL", community: false, secure: true, price: { community: 0.5, secure: 3.19 } },
] };

test("runpod: launch tries the cheapest offer first, sends the user's key, moves on when one has no capacity", async () => {
  const calls = [];
  const fetchFn = async (url, o) => {
    if (url.endsWith("/catalog/gpus")) return res(200, CAT);
    calls.push({ url, method: o.method, headers: o.headers, body: o.body ? JSON.parse(o.body) : null });
    if (calls.length === 1) return res(400, { title: "Bad Request", status: 400, detail: "no capacity" });
    return res(201, { id: "pod1", status: "PROVISIONING", cost: 2.69 });
  };
  const p = runpod({ apiKey: "k", image: "img", fetchFn });
  assert.deepEqual((await p.offers("h100")).map((o) => `${o.type.slice(-4)} ${o.cloud} ${o.price}`), ["PCIe COMMUNITY 1.99", "HBM3 COMMUNITY 2.69", "PCIe SECURE 2.89", " NVL SECURE 3.19", "HBM3 SECURE 4.39"]);
  const m = await p.launch({ gpu: "h100", name: "mirai-1", sshKey: "ssh-ed25519 AAAA", stopAt: 1_800_000_000_000, idem: "x" });
  assert.deepEqual(m, { id: "pod1", costPerHour: 2.69, gpuType: "NVIDIA H100 80GB HBM3", cloud: "COMMUNITY" });
  assert.equal(calls[0].url, "https://api.runpod.io/v2/pods");
  assert.equal(calls[0].headers.authorization, "Bearer k");
  assert.equal(calls[0].body.gpu.id, "NVIDIA H100 PCIe");
  assert.equal(calls[0].body.cloud, "COMMUNITY");
  assert.equal(calls[1].body.env.PUBLIC_KEY, "ssh-ed25519 AAAA");
  assert.equal(calls[1].body.startSsh, true);
  assert.ok(calls[1].body.ports.includes("22/tcp"));
  assert.equal(calls[1].body.stopAt, new Date(1_800_000_000_000).toISOString());
  assert.notEqual(calls[0].headers["idempotency-key"], calls[1].headers["idempotency-key"]);
});

test("runpod: a price limit leaves out dearer offers, and refuses when nothing fits", async () => {
  const bodies = [];
  const fetchFn = async (url, o) => { if (url.endsWith("/catalog/gpus")) return res(200, CAT); bodies.push(JSON.parse(o.body)); return res(400, { detail: "no capacity" }); };
  const p = runpod({ apiKey: "k", image: "i", fetchFn });
  await assert.rejects(() => p.launch({ gpu: "h100", name: "n", sshKey: "s", maxCost: 2.7 }), (e) => e.capacity === true);
  assert.equal(bodies.length, 2);                                              // only the two offers at or under 2.70
  await assert.rejects(() => p.launch({ gpu: "h100", name: "n", sshKey: "s", maxCost: 1.5 }), (e) => e.price === true);
  assert.equal(bodies.length, 2);                                              // nothing was asked of the provider
  const sec = runpod({ apiKey: "k", image: "i", cloud: "SECURE", fetchFn });
  assert.ok((await sec.offers("h100")).every((o) => o.cloud === "SECURE"));
});

test("runpod: no capacity anywhere and no funds are told apart", async () => {
  const none = runpod({ apiKey: "k", image: "i", fetchFn: async () => res(400, { detail: "no capacity" }) });
  await assert.rejects(() => none.launch({ gpu: "a100", name: "n", sshKey: "s" }), (e) => e instanceof ProviderError && e.capacity);
  let n = 0;
  const broke = runpod({ apiKey: "k", image: "i", fetchFn: async (url) => { if (url.endsWith("/catalog/gpus")) return res(500, {}); n++; return res(402, { detail: "insufficient balance" }); } });
  await assert.rejects(() => broke.launch({ gpu: "h100", name: "n", sshKey: "s" }), (e) => e.funds === true);
  assert.equal(n, 1);                                                          // no point trying other types
  await assert.rejects(() => none.launch({ gpu: "b200", name: "n", sshKey: "s" }), /not offered/);
});

test("runpod: state, SSH details, terminate and balance", async () => {
  const pod = { id: "p", status: "RUNNING", cost: 0.69, startedAt: "2026-12-19T00:00:00Z", ssh: { proxy: { host: "ssh.x", port: 22, username: "p-abc", command: "ssh p-abc@ssh.x" }, direct: { host: "1.2.3.4", port: 40022, username: "root", command: "ssh root@1.2.3.4 -p 40022" } } };
  const fetchFn = async (url, o) => {
    if (o.method === "DELETE") return res(url.endsWith("/gone") ? 404 : 204, url.endsWith("/gone") ? { detail: "not found" } : null);
    if (url.endsWith("/billing/balance")) return res(200, { balanceAmount: 42.18, billingMode: "PREPAID" });
    if (url.endsWith("/pods/gone")) return res(404, { detail: "not found" });
    if (url.endsWith("/pods/starting")) return res(200, { ...pod, status: "STARTING" });
    if (url.endsWith("/pods/exited")) return res(200, { ...pod, status: "EXITED" });
    return res(200, pod);
  };
  const p = runpod({ apiKey: "k", image: "i", fetchFn });
  const v = await p.get("p");
  assert.equal(v.status, "running"); assert.equal(v.ssh.command, "ssh root@1.2.3.4 -p 40022"); assert.equal(v.costPerHour, 0.69);
  assert.equal((await p.get("starting")).status, "starting"); assert.equal((await p.get("starting")).ssh, null);
  assert.equal((await p.get("exited")).status, "ended");
  assert.equal((await p.get("gone")).status, "gone");
  assert.equal(await p.terminate("p"), true); assert.equal(await p.terminate("gone"), true);
  assert.equal(await p.balance(), 42.18);
});

test("runpod: a rate limit is waited out and retried", async () => {
  let n = 0;
  const p = runpod({ apiKey: "k", image: "i", fetchFn: async () => (++n === 1 ? res(429, { detail: "slow down" }, { "retry-after": "0.01" }) : res(200, { id: "p", status: "RUNNING", ssh: { proxy: null, direct: { host: "1.2.3.4", port: 40022, username: "root" } } })) });
  assert.equal((await p.get("p")).status, "running"); assert.equal(n, 2);
});

test("mock: starting, then running, gone after terminate", async () => {
  const p = mock({ startMs: 30 });
  const { id } = await p.launch({ gpu: "h100" });
  assert.equal((await p.get(id)).status, "starting");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await p.get(id)).status, "running");
  await p.terminate(id);
  assert.equal((await p.get(id)).status, "gone");
});

test("runpod: a machine with only the provider's SSH proxy is still starting, since the holder's key works on the direct port only", async () => {
  const pod = { id: "p", status: "RUNNING", cost: 0.34, startedAt: "2026-12-19T00:00:00Z", ssh: { proxy: { host: "ssh.x", port: 22, username: "p-abc", command: "ssh p-abc@ssh.x" }, direct: null } };
  let direct = false;
  const p = runpod({ apiKey: "k", image: "i", fetchFn: async () => res(200, direct ? { ...pod, ssh: { ...pod.ssh, direct: { host: "1.2.3.4", port: 40022, username: "root" } } } : pod) });
  const a = await p.get("p");
  assert.equal(a.status, "starting"); assert.equal(a.ssh, null);
  direct = true;
  const b = await p.get("p");
  assert.equal(b.status, "running"); assert.equal(b.ssh.command, "ssh root@1.2.3.4 -p 40022"); assert.equal(b.ssh.kind, "direct");
});
