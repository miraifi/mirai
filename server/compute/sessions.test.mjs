// node --test server/compute/sessions.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { runpod, mock, ProviderError } from "./providers.mjs";
import { usedWadOf, billedWadOf, sshKeyOk, openMessage, launchStep, awayStep } from "./sessions.mjs";
import { readCheck, CHECK_PY } from "./gpucheck.mjs";

const WAD = 10n ** 18n;
const res = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => (body == null ? "" : JSON.stringify(body)) });

test("by the minute: minutes are rounded up, whole hours are exact, never above the escrow", () => {
  const r = (ms, hours = 2n * WAD) => ({ runAt: 1_000_000, endAt: 1_000_000 + ms, hoursWad: hours.toString() });
  const m = (x) => usedWadOf(x, Date.now(), "minute");
  assert.equal(m({ hoursWad: WAD.toString() }), 0n);                          // never ran
  assert.equal(m(r(0)), 0n);
  assert.equal(m(r(1)), WAD / 60n);                                           // any running time counts as a minute
  assert.equal(m(r(60_000)), WAD / 60n);
  assert.equal(m(r(60_001)), 2n * (WAD / 60n));
  assert.equal(m(r(3600_000)), WAD);
  assert.equal(m(r(3 * 3600_000)), 2n * WAD);                                 // capped at the escrow
  assert.equal(m(r(40 * 60_000, WAD / 2n)), WAD / 2n);
});

test("by the second (the default): seconds are rounded up, whole hours are exact, never above the escrow", () => {
  const r = (ms, hours = 2n * WAD) => ({ runAt: 1_000_000, endAt: 1_000_000 + ms, hoursWad: hours.toString() });
  const sec = (n) => (BigInt(n) * WAD + 3599n) / 3600n;
  assert.equal(usedWadOf({ hoursWad: WAD.toString() }), 0n);
  assert.equal(usedWadOf(r(0)), 0n);
  assert.equal(usedWadOf(r(1)), sec(1));                                      // any running time counts as a second
  assert.equal(usedWadOf(r(1000)), sec(1));
  assert.equal(usedWadOf(r(1001)), sec(2));
  assert.equal(usedWadOf(r(90_500)), sec(91));                                // 1 min 30.5 s → 91 seconds, not 2 minutes
  assert.ok(usedWadOf(r(90_500)) < usedWadOf(r(90_500), Date.now(), "minute"));
  assert.equal(usedWadOf(r(60_000)), sec(60));                                // a minute is 60 seconds
  assert.equal(usedWadOf(r(3600_000)), WAD);                                  // a whole hour is exactly one hour token
  assert.equal(usedWadOf(r(7200_000)), 2n * WAD);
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
  assert.deepEqual(m, { id: "pod1", costPerHour: 2.69, gpuType: "NVIDIA H100 80GB HBM3", cloud: "COMMUNITY", key: "NVIDIA H100 80GB HBM3|COMMUNITY" });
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

test("runpod: Jupyter gets the session's token and no public HTTP port is opened", async () => {
  const bodies = [];
  const fetchFn = async (url, o) => { if (url.endsWith("/catalog/gpus")) return res(200, CAT); bodies.push(JSON.parse(o.body)); return res(201, { id: "pod9", status: "PROVISIONING", cost: 1.99 }); };
  const p = runpod({ apiKey: "k", image: "img", fetchFn });
  await p.launch({ gpu: "h100", name: "n", sshKey: "ssh-ed25519 AAAA", jupyter: "tok123" });
  assert.equal(bodies[0].env.JUPYTER_PASSWORD, "tok123");
  assert.deepEqual(bodies[0].ports, ["22/tcp"]);
  await p.launch({ gpu: "h100", name: "n", sshKey: "ssh-ed25519 AAAA" });
  assert.equal(bodies[1].env.JUPYTER_PASSWORD, undefined);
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
  await assert.rejects(() => none.launch({ gpu: "mi300x", name: "n", sshKey: "s" }), /not offered/);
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

test("the GPU test: right answer from the right model only", () => {
  assert.deepEqual(readCheck("noise\nGPU-CHECK ok NVIDIA GeForce RTX 4090\n", "rtx4090"), { ok: true, name: "NVIDIA GeForce RTX 4090", why: "" });
  assert.equal(readCheck("GPU-CHECK ok NVIDIA A100-SXM4-80GB", "a100").ok, true);
  assert.equal(readCheck("GPU-CHECK ok NVIDIA GeForce RTX 3090", "rtx4090").ok, false);
  assert.equal(readCheck("RuntimeError: CUDA unknown error\nGPU-CHECK bad\n", "rtx4090").ok, false);
  assert.equal(readCheck("Setting up ssh", "rtx4090"), null);
  assert.ok(!/["$`\\]/.test(CHECK_PY), "safe inside a double-quoted shell string");
});

test("runpod: the GPU test runs inside the machine; a CUDA error fails it, a container still coming up is asked again", async () => {
  let next, asked;
  const p = runpod({ apiKey: "k", image: "i", fetchFn: async (url, o) => { asked = { url, body: JSON.parse(o.body) }; return next; } });
  next = res(200, { stdout: "GPU-CHECK ok NVIDIA GeForce RTX 4090\n", stderr: "", exitCode: 0, timedOut: false });
  assert.equal((await p.check("p1", "rtx4090")).ok, true);
  assert.match(asked.url, /\/pods\/p1\/exec$/); assert.equal(asked.body.command[2], CHECK_PY);
  next = res(200, { stdout: "", stderr: "Traceback\nRuntimeError: CUDA unknown error\n", exitCode: 1, timedOut: false });
  assert.deepEqual(await p.check("p1", "rtx4090"), { ok: false, name: "", why: "RuntimeError: CUDA unknown error" });
  next = res(200, { stdout: "", stderr: "", exitCode: null, timedOut: true });
  assert.equal(await p.check("p1", "rtx4090"), null);
  next = res(409, { detail: "Pod container is starting, retry shortly" });
  assert.equal(await p.check("p1", "rtx4090"), null);
});

test("runpod: an offer that gave a bad machine goes last", async () => {
  const order = [];
  const p = runpod({ apiKey: "k", image: "i", minCuda: "12.9", fetchFn: async (url, o) => { if (url.endsWith("/catalog/gpus")) return res(200, CAT); const b = JSON.parse(o.body); order.push(`${b.gpu.id}|${b.cloud}`); assert.equal(b.gpu.minCudaVersion, "12.9"); return res(400, { detail: "no capacity" }); } });
  await assert.rejects(p.launch({ gpu: "h100", name: "n", sshKey: "s", maxCost: 2.7, avoid: ["NVIDIA H100 PCIe|COMMUNITY"] }));
  assert.deepEqual(order, ["NVIDIA H100 80GB HBM3|COMMUNITY", "NVIDIA H100 PCIe|COMMUNITY"]);
});

test("a launch: time starts only after the GPU test; a bad, slow or silent machine is swapped; too late gives the hours back", async () => {
  const t = { launch: 1000, machine: 400, check: 200 }, ssh = { command: "ssh" };
  let now = 0, status = "starting", chk = null;
  const prov = { get: async () => ({ status, ssh, costPerHour: 0.4 }), check: async () => chk };
  const r = { podId: "p", gpu: "rtx4090", launchAt: 0, machineAt: 0 }, look = () => launchStep(r, prov, t, () => now);
  assert.equal((await look()).go, "wait");
  now = 401; assert.equal((await look()).go, "swap", "too slow to start");
  now = 100; status = "running"; assert.equal((await look()).go, "wait", "up, but the test has not answered");
  assert.equal(r.upAt, 100);
  now = 200; chk = { ok: false, why: "CUDA unknown error" }; assert.deepEqual(await look(), { go: "swap", why: "CUDA unknown error" });
  chk = { ok: true }; assert.deepEqual(await look(), { go: "run", ssh, cost: 0.4 });
  now = 301; chk = null; assert.equal((await look()).go, "swap", "silent for longer than the limit");
  status = "ended"; assert.equal((await look()).go, "swap");
  now = 1001; for (const s of ["ended", "starting", "running"]) { status = s; assert.equal((await look()).go, "stop", s); }
  chk = { ok: true }; status = "running"; assert.equal((await look()).go, "run", "a good machine is taken even at the last moment");
});

test("a machine out of reach: a short drop is waited out, a long one ends the session at the moment it dropped", () => {
  const r = {}, t = { away: 100 };
  assert.equal(awayStep(r, { unreachable: true }, t, 1000), false); assert.equal(r.awayAt, 1000);
  assert.equal(awayStep(r, { unreachable: true }, t, 1090), false);
  assert.equal(awayStep(r, {}, t, 1095), false); assert.equal(r.awayAt, 0);
  awayStep(r, { unreachable: true }, t, 2000);
  assert.equal(awayStep(r, { unreachable: true }, t, 2101), true); assert.equal(r.awayAt, 2000);
});

test("provider funds: the owner hears once when an account nears the minimum, not again for 12 hours, and not when all is well", async () => {
  const { watchFunds } = await import("./sessions.mjs");
  const acct = (name, v) => ({ name, balance: async () => v });
  const sent = [], send = async (t) => { sent.push(t); return true; }, db = {};
  assert.equal(await watchFunds({ prov: { providers: [acct("a", 9.8), acct("b", 9.9)] }, send, db, now: 1e12 }), null);
  const t = await watchFunds({ prov: { providers: [acct("a", 6.4), acct("b", 9.9)] }, send, db, now: 1e12 });
  assert.match(t, /a: \$6\.40 \(mendekati \$5\)/);
  assert.match(t, /b: \$9\.90\n/);
  assert.match(t, /masih jalan/);
  assert.equal(await watchFunds({ prov: { providers: [acct("a", 6.1), acct("b", 9.9)] }, send, db, now: 1e12 + 3600_000 }), null);   // within 12 h
  const all = await watchFunds({ prov: { providers: [acct("a", 4.2), acct("b", 3)] }, send, db, now: 1e12 + 13 * 3600_000 });
  assert.match(all, /di bawah \$5, tidak dipakai/);
  assert.match(all, /Semua akun di bawah \$5/);
  assert.equal(sent.length, 2);
  const failed = { providers: [acct("c", 1)] }, db2 = {};
  await watchFunds({ prov: failed, send: async () => false, db: db2, now: 1e12 });
  assert.equal(db2.funds.c, undefined);                                         // not sent: asked again next time
});

test("the GPU test knows the seven models queued on 22 Dec, and a near model does not pass for another", () => {
  const ok = (name, gpu) => readCheck(`GPU-CHECK ok ${name}`, gpu).ok;
  assert.ok(ok("NVIDIA L40S", "l40s"));
  assert.ok(ok("NVIDIA H200 NVL", "h200"));
  assert.ok(ok("NVIDIA GeForce RTX 5090", "rtx5090"));
  assert.ok(ok("NVIDIA B200", "b200"));
  assert.ok(ok("NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition", "pro6000"));
  assert.ok(ok("NVIDIA RTX A6000", "a6000"));
  assert.ok(ok("NVIDIA GeForce RTX 3090", "rtx3090"));
  assert.ok(!ok("NVIDIA GeForce RTX 3090 Ti", "rtx3090"));
  assert.ok(!ok("NVIDIA RTX 6000 Ada Generation", "a6000"));
  assert.ok(!ok("NVIDIA RTX 6000 Ada Generation", "pro6000"));
  assert.ok(!ok("NVIDIA L40", "l40s"));
  assert.ok(!ok("NVIDIA H100 80GB HBM3", "h200"));
});


test("settled at least 10 minutes once a machine ran, never above the escrow, not when the provider's machine failed", () => {
  const r = (ms, hours = 2n * WAD, extra = {}) => ({ runAt: 1_000_000, endAt: 1_000_000 + ms, hoursWad: hours.toString(), ...extra });
  const b = (x, min = 10) => billedWadOf(x, Date.now(), "second", min);
  const TEN = 10n * (WAD / 60n);
  assert.equal(b({ hoursWad: WAD.toString() }), 0n);                         // never ran: nothing
  assert.equal(b(r(0)), 0n);
  assert.equal(b(r(5_000)), TEN);                                             // 5 seconds → 10 minutes
  assert.equal(b(r(9 * 60_000)), TEN);
  assert.equal(b(r(11 * 60_000)), usedWadOf(r(11 * 60_000)));                 // past 10 minutes: the real seconds
  assert.equal(b(r(3600_000)), WAD);
  assert.equal(b(r(5_000, WAD / 12n)), WAD / 12n);                            // 5 minutes in escrow: at most those
  assert.equal(b(r(5_000, 2n * WAD, { actual: true })), usedWadOf(r(5_000))); // the provider's machine failed: real time
  assert.equal(b(r(5_000), 0), usedWadOf(r(5_000)));                          // minimum off
});
