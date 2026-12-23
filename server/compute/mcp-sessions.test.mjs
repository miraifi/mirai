// node --test server/compute/mcp-sessions.test.mjs
// The MCP GPU session tools against a stand-in of the session API: sign text, open, launch, status, stop, and the
// token coming back even when a launch is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Wallet, verifyMessage } from "ethers";
import { handleRpc, TOOLS } from "../../packages/mcp/core.mjs";
import { openMessage } from "./sessions.mjs";

const wallet = Wallet.createRandom();
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb9ECWmhbMBqTtXbiUmhEN2EUFP2yv4lbZVyG8fV6kq agent";

async function fakeApi({ refuseLaunch = false } = {}) {
  const seen = [];
  let state = "new";
  const srv = createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const u = new URL(req.url, "http://x"), body = b ? JSON.parse(b) : {};
    seen.push(`${req.method} ${u.pathname}`);
    const send = (code, j) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    const session = () => ({ id: 5, state, gpu: "rtx4090", ...(state === "running" ? { ssh: { host: "1.2.3.4", port: 40100, user: "root" }, jupyter: { port: 8888, token: "jt" } } : {}) });
    if (u.pathname === "/api/compute/session/sign") return send(200, { sessionId: 5, wallet: wallet.address, expiry: 4_000_000_000, message: openMessage(5, wallet.address, 4_000_000_000) });
    if (u.pathname === "/api/compute/session/open") {
      const ok = body.sessionId === 5 && body.expiry === 4_000_000_000 && verifyMessage(openMessage(5, wallet.address, body.expiry), body.sig) === wallet.address;
      return ok ? send(200, { token: "tok", session: session() }) : send(401, { error: "The signature is not from the wallet that started this session." });
    }
    const token = body.token ?? u.searchParams.get("token");
    if (token !== "tok") return send(401, { error: "Sign in to this session first." });
    if (u.pathname === "/api/compute/session/launch") {
      if (refuseLaunch) return send(503, { error: "No machine of this model is free right now. Try again in a few minutes, or cancel to get the hours back." });
      if (body.sshKey !== KEY) return send(400, { error: "ssh key" });
      state = "running"; return send(200, session());
    }
    if (u.pathname === "/api/compute/session") return send(200, session());
    if (u.pathname === "/api/compute/session/stop") { state = "settled"; return send(200, session()); }
    send(404, { error: "not found" });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, seen, close: () => srv.close() };
}
const call = async (ctx, name, args) => {
  const r = (await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx)).result;
  return { error: r.isError ? r.content[0].text : null, out: r.isError ? null : JSON.parse(r.content[0].text) };
};

test("the four GPU session tools are listed; only launch and stop change anything, and stop is marked destructive", () => {
  const t = (n) => TOOLS.find((x) => x.name === n);
  for (const n of ["gpu_session_prepare", "gpu_session_launch", "gpu_session_status", "gpu_session_stop"]) assert.ok(t(n), n);
  assert.equal(t("gpu_session_prepare").annotations.readOnlyHint, true);
  assert.equal(t("gpu_session_status").annotations.readOnlyHint, true);
  assert.equal(t("gpu_session_launch").annotations.readOnlyHint, false);
  assert.equal(t("gpu_session_stop").annotations.destructiveHint, true);
});

test("launch: the text to sign, then open with the signature and launch with the key; status shows how to connect; stop settles", async () => {
  const api = await fakeApi(), ctx = { apiUrl: api.url };
  try {
    const a = await call(ctx, "gpu_session_launch", { session_id: 5 });
    assert.equal(a.out.needSignature, true);
    const sig = await wallet.signMessage(a.out.message);
    const bad = await call(ctx, "gpu_session_launch", { session_id: 5, signature: sig, ssh_key: KEY });
    assert.match(bad.error, /expiry/);
    const b = await call(ctx, "gpu_session_launch", { session_id: 5, signature: sig, expiry: a.out.expiry, ssh_key: KEY });
    assert.equal(b.out.token, "tok");
    assert.equal(b.out.session.state, "running");
    assert.equal(b.out.session.connect.ssh, "ssh -p 40100 root@1.2.3.4");
    assert.equal(b.out.session.connect.jupyter.tunnel, "ssh -N -L 8888:127.0.0.1:8888 -p 40100 root@1.2.3.4");
    assert.equal(b.out.session.connect.jupyter.open, "http://localhost:8888/?token=jt");
    const s = await call(ctx, "gpu_session_status", { session_id: 5, token: "tok" });
    assert.equal(s.out.state, "running");
    const wrong = await call(ctx, "gpu_session_status", { session_id: 5, token: "nope" });
    assert.match(wrong.error, /Sign in/);
    const z = await call(ctx, "gpu_session_stop", { session_id: 5, token: "tok" });
    assert.equal(z.out.state, "settled");
    assert.equal(z.out.connect, undefined);
    assert.deepEqual(api.seen.filter((x) => x.startsWith("POST")), ["POST /api/compute/session/open", "POST /api/compute/session/launch", "POST /api/compute/session/stop"]);
  } finally { api.close(); }
});

test("launch: a signature from another wallet is refused before anything is rented", async () => {
  const api = await fakeApi(), ctx = { apiUrl: api.url };
  try {
    const a = await call(ctx, "gpu_session_launch", { session_id: 5 });
    const sig = await Wallet.createRandom().signMessage(a.out.message);
    const b = await call(ctx, "gpu_session_launch", { session_id: 5, signature: sig, expiry: a.out.expiry, ssh_key: KEY });
    assert.match(b.error, /not from the wallet/);
    assert.ok(!api.seen.includes("POST /api/compute/session/launch"));
  } finally { api.close(); }
});

test("launch: when no machine can be had, the token still comes back so the agent can retry or cancel", async () => {
  const api = await fakeApi({ refuseLaunch: true }), ctx = { apiUrl: api.url };
  try {
    const a = await call(ctx, "gpu_session_launch", { session_id: 5 });
    const b = await call(ctx, "gpu_session_launch", { session_id: 5, signature: await wallet.signMessage(a.out.message), expiry: a.out.expiry, ssh_key: KEY });
    assert.equal(b.error, null);
    assert.equal(b.out.launched, false);
    assert.equal(b.out.token, "tok");
    assert.match(b.out.error, /No machine/);
    const z = await call(ctx, "gpu_session_stop", { session_id: 5, token: b.out.token });
    assert.equal(z.out.state, "settled");
  } finally { api.close(); }
});

test("prepare: a wallet that is not an address is refused before any request", async () => {
  const r = await call({ apiUrl: "http://127.0.0.1:9" }, "gpu_session_prepare", { gpu: "h100", hours: 1, wallet: "me" });
  assert.match(r.error, /wallet/);
});
