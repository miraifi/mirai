// Canonical JSON, entry decoding and Merkle trees. The vectors are the ones contracts/test/lab/LabProofs.t.sol pins,
// so the server's trees and the contracts' verifiers agree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, toUtf8Bytes, ZeroHash, getAddress, hexlify, randomBytes } from "ethers";
import { canonical, encodeFile, decodeEntry, merkleRoot, merkleProof, verifyProof, incomeLeafHash, creditLeafHash, URI_PREFIX } from "./statements.mjs";

test("canonical JSON sorts keys and has no whitespace", () => {
  assert.equal(canonical({ b: 1, a: { d: "x", c: null }, e: [2, "é"] }), '{"a":{"c":null,"d":"x"},"b":1,"e":[2,"é"]}');
  assert.equal(canonical({ "é": 1, z: 2, A: 3 }), '{"A":3,"z":2,"é":1}');
  assert.throws(() => canonical({ a: 1.5 }));
  assert.throws(() => canonical({ a: -1 }));
  assert.throws(() => canonical({ a: 2 ** 53 }));
});

test("an encoded file decodes back, and tampering is refused", () => {
  const enc = encodeFile({ value: "5", agentId: "7", tag1: "revenues" });
  assert.ok(enc.uri.startsWith(URI_PREFIX));
  assert.equal(enc.hash, keccak256(toUtf8Bytes(enc.text)));
  const d = decodeEntry(enc.uri, enc.hash);
  assert.equal(d.ok, true);
  assert.deepEqual(d.file, { agentId: "7", tag1: "revenues", value: "5" });
  assert.equal(decodeEntry(enc.uri, ZeroHash).ok, false, "wrong hash");
  const spaced = Buffer.from('{ "a":1}').toString("base64");
  assert.match(decodeEntry(URI_PREFIX + spaced, keccak256(Buffer.from('{ "a":1}'))).why, /canonical/);
  assert.match(decodeEntry("data:text/plain;base64,e30=", ZeroHash).why, /data URI/);
});

test("files above 8,192 bytes are refused", () => {
  assert.throws(() => encodeFile({ x: "a".repeat(9000) }), /8,192/);
});

const pay = (i) => ({
  chainId: 46630, asset: "0x1111111111111111111111111111111111111111", agentId: 7, owner: "0x2222222222222222222222222222222222222222",
  payer: getAddress("0x" + (0x10000 + i).toString(16).padStart(40, "0")), payTo: "0x4444444444444444444444444444444444444444",
  amount: 1_000_000 * (i + 1), paidAt: 1_800_000_000 + i, tx: "0x" + (0xabc0 + i).toString(16).padStart(64, "0"), log: i,
});

test("income leaves and root match the Solidity vectors", () => {
  const leaves = [0, 1, 2].map((i) => incomeLeafHash(pay(i)));
  assert.equal(leaves[0], "0x4f149f34c16725daa93e9413787eea4e8480a69c378de6d48d798162973c5eac");
  assert.equal(merkleRoot(leaves), "0x646f7357224b09bb0a160fd3d4a67570ba3a408052c50bafbcb8923ec36dc562");
});

test("credit leaves and root match the Solidity vectors", () => {
  const a = { chainId: 46630, source: "0x5555555555555555555555555555555555555555", agentId: 7, loan: 1, amount: 2_000_000, dueAt: 1_800_604_800, closedAt: 1_800_300_000, outcome: 1, tx: "0x" + (0xdef0).toString(16).padStart(64, "0"), log: 3 };
  const b = { ...a, loan: 2, outcome: 3, log: 4 };
  const la = creditLeafHash(a), lb = creditLeafHash(b);
  assert.equal(la, "0x91efd86e7c7cc8d4b1883acf85e7dafc802fe44023cb82d412f7244aebd95d6d");
  assert.equal(merkleRoot([la, lb]), "0x943480b3941b4e0ac590ee12247039479cc5c81aa82c57fd631999c56d3ea5c1");
});

test("every leaf of random trees has a proof that leads to the root", () => {
  assert.equal(merkleRoot([]), ZeroHash);
  for (let n = 1; n <= 17; n++) {
    const leaves = Array.from({ length: n }, () => keccak256(hexlify(randomBytes(32))));
    const root = merkleRoot(leaves);
    for (let i = 0; i < n; i++) assert.ok(verifyProof(root, leaves[i], merkleProof(leaves, i)), `n=${n} i=${i}`);
    assert.equal(verifyProof(root, keccak256("0x01"), merkleProof(leaves, 0)), false);
  }
});
