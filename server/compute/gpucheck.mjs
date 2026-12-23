// The GPU test every rented machine takes before a session's time starts to count. Now and then a machine comes up,
// answers SSH and even lists its card, but cannot compute on it. So the machine runs one short job first: a
// 4096 x 4096 matrix product on the card. A right answer from the right model passes; anything else, and the session
// service hands the machine back and rents another one (sessions.mjs). The test sees nothing of the holder: it runs
// before the SSH command is shown.
const NAME = {
  rtx4090: /RTX 4090/i, a100: /A100/i, h100: /H100/i,
  l40s: /L40S/i, h200: /H200/i, rtx5090: /RTX 5090/i, b200: /B200/i, pro6000: /RTX PRO 6000/i, a6000: /RTX A6000/i, rtx3090: /RTX 3090(?! Ti)/i,
};
// for random numbers the spread of the product is the square root of the size: 64
export const CHECK_PY = "import torch;a=torch.randn(4096,4096,device='cuda');s=float((a@a).std());print('GPU-CHECK '+('ok' if 60<s<68 else 'bad')+' '+torch.cuda.get_device_name(0))";

// reads the job's output: { ok, name, why } once it says something, null while it has not
export function readCheck(text, gpu) {
  const m = String(text || "").match(/GPU-CHECK (ok|bad)[ \t]*([^\r\n]*)/);
  if (!m) return null;
  const name = m[2].trim();
  if (m[1] !== "ok") return { ok: false, name, why: "the GPU did not compute" };
  if (NAME[gpu] && !NAME[gpu].test(name)) return { ok: false, name, why: `another GPU than the one asked for (${name})` };
  return { ok: true, name, why: "" };
}
