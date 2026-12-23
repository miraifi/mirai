// node --test server/compute/prices.test.mjs   (no network)
import test from "node:test";
import assert from "node:assert/strict";
import { parseCsv, fromGph, fromGd, build, GPUS, costOf, costNow, COST_MAX_AGE } from "./prices.mjs";

const GPH = `snapshot_date,gpu_slug,gpu_name,basket_version,min_price_per_gpu,p25_price_per_gpu,median_price_per_gpu,p75_price_per_gpu,max_price_per_gpu,offer_count,provider_count,cheapest_provider,cheapest_region
2026-11-18,h100-sxm-80gb,NVIDIA H100 SXM,2026-09,2.1,,4.00,,6,30,7,Some Cloud,"Paris, FR"
2026-11-18,h100-pcie-80gb,NVIDIA H100 PCIe,2026-09,2.1,,3.00,,6,10,3,Other,"He said ""hi"", US"
2026-12-18,h100-sxm-80gb,NVIDIA H100 SXM,2026-09,2.1,,4.40,,6,20,7,Some Cloud,us-east-1
2026-12-18,rtx-4090,NVIDIA RTX 4090,2026-09,0.2,,0.66,,1,3,2,X,y
2026-12-18,a10,NVIDIA A10,2026-09,0.2,,,,1,3,2,X,y
`;
const GD = `gpu_slug,date,billing_type,reservation_months,min_price,max_price,median_price,provider_median_price,provider_count,offering_count
nvidia-h100,2026-12-07,ON_DEMAND,,2,9,4.30,3.9,50,90
nvidia-h100,2026-12-14,ON_DEMAND,,2,9,4.20,3.7,53,95
nvidia-h100,2026-12-14,SPOT,,1,5,2.80,2.7,13,20
nvidia-h100,2026-12-14,RESERVATION,12,1,5,2.00,2.0,9,12
nvidia-a100,2026-12-14,ON_DEMAND,,1,4,2.04,2.0,44,70
`;

test("csv: quoted fields, doubled quotes, short rows dropped", () => {
  const r = parseCsv(GPH);
  assert.equal(r.length, 5);
  assert.equal(r[0].cheapest_region, "Paris, FR");
  assert.equal(r[1].cheapest_region, 'He said "hi", US');
  assert.equal(parseCsv("a,b\n1\n2,3\n").length, 1);
  assert.deepEqual(parseCsv(""), []);
});

test("GPUPerHour: slugs of one model are averaged by offer count, per day", () => {
  const m = fromGph(parseCsv(GPH));
  assert.deepEqual(m.h100.map((d) => d.date), ["2026-11-18", "2026-12-18"]);
  assert.equal(m.h100[0].price, 3.75);          // (4.00×30 + 3.00×10) / 40
  assert.equal(m.h100[1].price, 4.4);
  assert.equal(m.rtx4090[0].price, 0.66);
  assert.equal(m.a100, undefined);              // no reading: no row, never a guess
});

test("GetDeploying: the latest on-demand week only", () => {
  const m = fromGd(parseCsv(GD));
  assert.deepEqual(m.h100, { date: "2026-12-14", price: 4.2, providers: 53 });
  assert.equal(m.a100.price, 2.04);
  assert.equal(m.rtx4090, undefined);
});

test("board: the middle of the two readings, one source alone is said, none is null", () => {
  const b = build({ gph: fromGph(parseCsv(GPH)), gd: fromGd(parseCsv(GD)), gphAt: 5, gdAt: 9 });
  const row = (k) => b.rows.find((r) => r.key === k);
  assert.equal(b.rows.length, GPUS.length);
  assert.equal(b.updatedAt, 9);
  assert.equal(row("h100").price, 4.3);         // (4.40 + 4.20) / 2
  assert.equal(row("h100").readings, 2);
  assert.equal(row("h100").change30d, 0.1733);  // 3.75 → 4.40 on GPUPerHour's series
  assert.equal(row("h100").low30d, 3.75);
  assert.equal(row("rtx4090").price, 0.66);
  assert.equal(row("rtx4090").readings, 1);
  assert.equal(row("a100").price, 2.04);
  assert.equal(row("a100").change30d, null);
  assert.equal(row("b200").price, null);
  assert.equal(row("b200").readings, 0);
  assert.ok(row("h100").lock && !row("b200").lock);
});

test("machine cost: the third-cheapest offer, or the dearest of fewer; nothing gives null", () => {
  assert.equal(costOf([{ price: 0.5 }, { price: 0.34 }, { price: 0.349 }, { price: 0.346 }]), 0.349);
  assert.equal(costOf([{ price: 7.1 }, { price: 5.98 }]), 7.1);
  assert.equal(costOf([{ price: 0 }, { price: null }, {}]), null);
  assert.equal(costOf([]), null);
  assert.equal(costOf(null), null);
});

test("machine cost: the median of six hours, only while the newest reading is under three hours old", () => {
  const H = 3600_000, now = 100 * H;
  assert.equal(costNow([{ price: 1, at: now - 5 * H }, { price: 3, at: now - 2 * H }, { price: 2, at: now - H }], now), 2);
  assert.equal(costNow([{ price: 1, at: now - 2 * H }, { price: 2, at: now - H }], now), 1.5);
  assert.equal(costNow([{ price: 9, at: now - 7 * H }, { price: 2, at: now - H }], now), 2);       // older than six hours: out
  assert.equal(costNow([{ price: 2, at: now - COST_MAX_AGE }], now), null);                         // too old: no cost
  assert.equal(costNow([], now), null);
});

test("desk price: machine cost plus the buffer, else the market price; the board price stays the market", () => {
  const now = Date.now();
  const b = build({ gph: fromGph(parseCsv(GPH)), gd: fromGd(parseCsv(GD)), gphAt: 5, gdAt: 9, cost: { h100: [{ price: 2.162, at: now - 60_000 }], rtx4090: [{ price: 0.3, at: now - 4 * 3600_000 }] }, buffer: 1000, now });
  const row = (k) => b.rows.find((r) => r.key === k);
  assert.equal(row("h100").price, 4.3);
  assert.equal(row("h100").desk, 2.3782);       // 2.162 × 1.10
  assert.equal(row("h100").deskFrom, "machine cost");
  assert.equal(row("rtx4090").desk, 0.66);      // its cost reading is too old: the market price
  assert.equal(row("rtx4090").deskFrom, "market");
  assert.equal(row("b200").desk, null);
  assert.equal(row("b200").deskFrom, null);
  assert.ok(["pro6000", "a6000", "rtx3090"].every((k) => row(k) && !row(k).lock));
});
