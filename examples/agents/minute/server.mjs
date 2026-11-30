#!/usr/bin/env node
// Run the minute fleet:  node server.mjs            (dry run: payments are checked, never settled)
//                        MINUTE_LIVE=1 FACILITATOR_URL=https://… node server.mjs     (settles through the facilitator)
// Env: PORT (default 8402), HOST (default 127.0.0.1), PUBLIC_URL (what the 402 names as the resource),
//      MINUTE_WORKERS_FILE (default workers.json, else workers.example.json in a dry run), FACILITATOR_URL,
//      MINUTE_LIVE, MIRAI_API. The service holds no key: it is only ever paid.
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMinuteService, loadWorkers } from "./minute.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const live = process.env.MINUTE_LIVE === "1";
const file = process.env.MINUTE_WORKERS_FILE || (existsSync(join(HERE, "workers.json")) ? join(HERE, "workers.json") : join(HERE, "workers.example.json"));
const conf = JSON.parse(readFileSync(file, "utf8"));
if (live && conf.example) { console.error("minute: the example fleet has placeholder wallets; write workers.json with your workers' wallets first"); process.exit(1); }
const port = Number(process.env.PORT || 8402), host = process.env.HOST || "127.0.0.1";
const svc = createMinuteService({
  workers: loadWorkers(conf.workers), live, facilitatorUrl: process.env.FACILITATOR_URL || "", apiUrl: process.env.MIRAI_API,
  origin: process.env.PUBLIC_URL || `http://${host}:${port}`, log: (m) => console.log(new Date().toISOString(), m),
});
createServer((req, res) => svc.handler(req, res)).listen(port, host, () => console.log(`minute fleet on http://${host}:${port} · ${live ? "LIVE: payments settle" : "dry run: nothing is settled"} · ${conf.workers.length} workers from ${file}`));
