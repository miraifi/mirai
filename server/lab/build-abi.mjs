// Copies the ABIs the lab server needs from the Foundry build (contracts/out-lab) into server/lab/abi.json.
// Run after `forge build --out out-lab --cache-path cache-lab` in contracts/:  node server/lab/build-abi.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const OUT = fileURLToPath(new URL("../../contracts/out-lab/", import.meta.url));
const NAMES = {
  LabUSD: "LabUSD.sol", LabIdentityRegistry: "LabIdentityRegistry.sol", LabReputationRegistry: "LabReputationRegistry.sol",
  LabDefaultRegistry: "LabDefaultRegistry.sol", LabCreditLine: "LabCreditLine.sol", LabCreditBacker: "LabCreditBacker.sol",
  LabRepayFirstPayee: "LabRepayFirstPayee.sol", LabCreditMatchedLiquidity: "LabCreditMatchedLiquidity.sol",
  LabRangePositions: "LabRange.sol", LabRangePool: "LabRange.sol", LabPriceFeed: "LabMarket.sol", LabTradingStatus: "LabMarket.sol",
  LabBaseToken: "LabMarket.sol", LabFactory: "LabFactory.sol", LabLaunchpad: "LabLaunchpad.sol", LabPair: "LabLaunchKit.sol",
  LabLiquidityLocker: "LabLiquidityLocker.sol", LabLaunchDirectory: "LabLaunchDirectory.sol", LabLaunchDeclarations: "LabLaunchDeclarations.sol",
  LabIncomeVerifier: "LabProofs.sol", LabCreditLeafVerifier: "LabProofs.sol", LabCalls: "LabCalls.sol",
};
const out = {};
for (const [name, file] of Object.entries(NAMES)) {
  const j = JSON.parse(readFileSync(`${OUT}${file}/${name}.json`, "utf8"));
  out[name] = j.abi;
}
writeFileSync(fileURLToPath(new URL("./abi.json", import.meta.url)), JSON.stringify(out));
console.log("wrote server/lab/abi.json:", Object.keys(out).length, "contracts");
