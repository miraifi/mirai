// The Ethos lane in the app: one small first line with nothing to lock, for a wallet with a good enough Ethos score.
// The server reads the score and signs what it saw; the lane contract checks that signature, the owner's consent and
// its own limits. Used by Start's one screen (app-quick.js) and by Back (go-line.js).
import * as g from "/js/go-v2.js";
const { S, wallet, api } = window.MIRAI;

export const ethosOn = () => Boolean(S.v2?.ethosLane);
/** The lane as it is now, this wallet's score and what stands in the way ("" when nothing does). */
export const ethosLook = (id) => api(`/api/ethos/lane?owner=${wallet.address}${id != null ? `&agent=${id}` : ""}`).then((x) => (x.live && g.same(x.lane, S.v2.ethosLane) ? x : null));

/** The steps that open the line, in order. The last step of the caller's list may borrow on it. */
export const ethosSteps = (id, d) => [
  { title: "Check your Ethos score", body: "MIRAI reads the public score of this wallet and signs what it saw. Nothing to sign, no gas.", run: async (c) => {
    const r = await fetch("/api/ethos/attest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentId: id, owner: wallet.address }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.signature || !g.same(j.lane, S.v2.ethosLane)) throw new Error(j.error || "The score can't be checked right now. Try again in a moment.");
    c.data.at = j; c.say(`Score ${j.attestation.score}.`);
  } },
  { title: "Agree to the line (a signature, no gas)", body: "Lets the lane put its USDG behind your agent.", run: async (c) => { const s = await g.signConsent(id, BigInt(c.data.at.sponsorId)); c.data.c = s.c; c.data.sig = s.sig; c.say("Signed."); } },
  { title: `Open your ${g.usdg(d.line)} line`, body: "Nothing leaves your wallet but the gas.", run: async (c) => {
    const { attestation: a, signature } = c.data.at;
    await c.tx(await g.v2("ethosLane", true), "open", [{ agentId: BigInt(a.agentId), owner: a.owner, profileId: BigInt(a.profileId), score: BigInt(a.score), issuedAt: BigInt(a.issuedAt) }, signature, c.data.c, c.data.sig]);
    c.data.locked = true;
  } },
];
