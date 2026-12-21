#!/usr/bin/env bash
# Publish the public part of MIRAI to github.com/miraifi/mirai. Allowlist only: contracts, the site, the API
# server, the packages, integrations, demo agents, registry files and the dev tools. Never: deploy script, data,
# content board, bot internals, brand sources, references, integration notes.
# Commits as the project account (miraifi, GitHub noreply email). Usage: tools/sync-github.sh "message" [--push]
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$HERE/_github"
mkdir -p "$OUT"
R=(rsync -a --delete --delete-excluded --exclude '.DS_Store')
"${R[@]}" --exclude '/lib/' --exclude 'out/' --exclude 'cache/' --exclude 'out-*/' --exclude 'cache-*/' --exclude 'broadcast/' --include 'deployments/' --include 'deployments/stock-list-4663.json' --exclude 'deployments/*' --include 'test/fork/' --include 'test/fork/FeeSplitFork.t.sol' --include 'test/fork/GuardFork.t.sol' --include 'test/fork/StockVault2Fork.t.sol' --include 'test/fork/StockFunderFork.t.sol' --include 'test/fork/SafeSwitchFork.t.sol' --exclude 'test/fork/*' "$HERE/contracts/" "$OUT/contracts/"
"${R[@]}" --exclude 'tg*.mjs' --exclude 'buybot*.mjs' --exclude 'botfacts*.mjs' --exclude 'llm.mjs' --exclude 'ask.mjs' --exclude 'lessons*.json' --exclude 'robinhood.mjs' --include '/data/' --include '/data/stock-feeds.json' --exclude 'data/*' --exclude 'INTEGRATION.md' "$HERE/server/" "$OUT/server/"
"${R[@]}" --exclude '/_*' "$HERE/public/" "$OUT/public/"
"${R[@]}" "$HERE/config/" "$OUT/config/"
# packages: sdk, mcp, x402, agentkit, plugin-elizaos
"${R[@]}" --exclude 'node_modules' --exclude '*.tgz' --exclude 'INTEGRATION.md' "$HERE/packages/" "$OUT/packages/"
# integrations (Hermes plugin, Virtuals ACP provider) and the open-source demo agents
"${R[@]}" --exclude 'node_modules' --exclude '.env' --exclude 'state/' "$HERE/integrations/" "$OUT/integrations/"
"${R[@]}" --exclude 'node_modules' --exclude '.scout' --exclude 'workers.json' --exclude '*.key.json' "$HERE/examples/" "$OUT/examples/"
# registry files at the repo root: the repo is also the Claude Code plugin root and the Gemini CLI extension root
"${R[@]}" "$HERE/registry/skills/" "$OUT/skills/"
"${R[@]}" "$HERE/registry/.claude-plugin/" "$OUT/.claude-plugin/"
mkdir -p "$OUT/.github/workflows" && cp "$HERE/registry/.github/workflows/mcp-registry.yml" "$OUT/.github/workflows/"
for f in .mcp.json gemini-extension.json GEMINI.md AGENTS.md llms-install.md glama.json server.json; do cp "$HERE/registry/$f" "$OUT/$f"; done
cmp -s "$HERE/registry/skills/mirai/SKILL.md" "$HERE/integrations/hermes/skills/mirai/SKILL.md" || { echo "BLOCKED: the two copies of skills/mirai/SKILL.md differ"; exit 1; }
mkdir -p "$OUT/tools"
for f in page.mjs seed-local.mjs e2e-ui.mjs withdraw-idle.mjs verify-feeds.mjs get-fonts.mjs sync-github.sh; do cp "$HERE/tools/$f" "$OUT/tools/$f"; done
cp "$HERE/server.mjs" "$HERE/package.json" "$HERE/package-lock.json" "$OUT/"
cp "$HERE/docs/github/README.md" "$HERE/docs/github/LICENSE" "$HERE/docs/github/.gitignore" "$HERE/docs/github/SECURITY.md" "$OUT/"
# last edits for the public copy, kept outside the repo
if [ -f "$HERE/tools/ops/public-copy.sh" ]; then source "$HERE/tools/ops/public-copy.sh"; fi
cd "$OUT"
[ -d .git ] || { git init -q -b main; git remote add origin https://github.com/miraifi/mirai.git; }
# guard: nothing private may leave
if grep -rIniE "priors|troya|trojan|selen\b|2\.28\.32\.42|snipedesk|mstofficial|danang|0xB78797B5|/Users/|sk-or-v1|TELEGRAM_BOT_TOKEN=|BEGIN (RSA|EC|OPENSSH) PRIVATE" --exclude-dir=.git --exclude=sync-github.sh . ; then echo "BLOCKED: private text found above"; exit 1; fi
if grep -rIlE '"privateKey"\s*:\s*"0x[0-9a-fA-F]{64}"' --exclude-dir=.git . ; then echo "BLOCKED: key file"; exit 1; fi
git add -A
if [ -z "$(git log -1 2>/dev/null)" ] || [ "${3:-}" = "--amend" ]; then AM=$([ -n "$(git log -1 2>/dev/null)" ] && echo --amend || true); else AM=""; fi
git -c user.name="miraifi" -c user.email="363031363+miraifi@users.noreply.github.com" commit -q $AM -m "${1:-Update}" || echo "(nothing to commit)"
git log --format='%h %an <%ae> %s' -3
if [ "${2:-}" = "--push" ]; then
  git -c credential.helper= -c 'credential.helper=!f(){ echo username=miraifi; echo "password=$(gh auth token -u miraifi)"; }; f' push -u origin main
fi
