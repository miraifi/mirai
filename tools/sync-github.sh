#!/usr/bin/env bash
# Publish the public part of MIRAI to github.com/miraifi/mirai. Allowlist only: contracts, the site, the API
# server and the dev tools. Never: deploy script, data, content board, bot internals, brand sources, references.
# Commits as the project account (miraifi, GitHub noreply email). Usage: tools/sync-github.sh "message" [--push]
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$HERE/_github"
mkdir -p "$OUT"
R=(rsync -a --delete --delete-excluded --exclude '.DS_Store')
"${R[@]}" --exclude 'lib/' --exclude 'out/' --exclude 'cache/' --exclude 'broadcast/' --exclude 'deployments/' --exclude 'test/fork/' "$HERE/contracts/" "$OUT/contracts/"
"${R[@]}" --exclude 'tgbot.mjs' --exclude 'tgmod.mjs' --exclude 'llm.mjs' --exclude 'robinhood.mjs' --exclude 'data/' "$HERE/server/" "$OUT/server/"
"${R[@]}" --exclude '/_*' "$HERE/public/" "$OUT/public/"
"${R[@]}" "$HERE/config/" "$OUT/config/"
"${R[@]}" --exclude 'node_modules' --exclude '*.tgz' "$HERE/packages/" "$OUT/packages/"
mkdir -p "$OUT/tools"
for f in page.mjs seed-local.mjs e2e-ui.mjs withdraw-idle.mjs verify-feeds.mjs get-fonts.mjs sync-github.sh; do cp "$HERE/tools/$f" "$OUT/tools/$f"; done
cp "$HERE/server.mjs" "$HERE/package.json" "$HERE/package-lock.json" "$OUT/"
cp "$HERE/docs/github/README.md" "$HERE/docs/github/LICENSE" "$HERE/docs/github/.gitignore" "$OUT/"
cd "$OUT"
[ -d .git ] || { git init -q -b main; git remote add origin https://github.com/miraifi/mirai.git; }
# guard: nothing private may leave
if grep -rIniE "priors|2\.28\.32\.42|snipedesk|mstofficial|danang|0xB78797B5|/Users/|sk-or-v1|TELEGRAM_BOT_TOKEN=|BEGIN (RSA|EC|OPENSSH) PRIVATE" --exclude-dir=.git --exclude=sync-github.sh . ; then echo "BLOCKED: private text found above"; exit 1; fi
if grep -rIlE '"privateKey"\s*:\s*"0x[0-9a-fA-F]{64}"' --exclude-dir=.git . ; then echo "BLOCKED: key file"; exit 1; fi
git add -A
if [ -z "$(git log -1 2>/dev/null)" ] || [ "${3:-}" = "--amend" ]; then AM=$([ -n "$(git log -1 2>/dev/null)" ] && echo --amend || true); else AM=""; fi
git -c user.name="miraifi" -c user.email="363031363+miraifi@users.noreply.github.com" commit -q $AM -m "${1:-Update}" || echo "(nothing to commit)"
git log --format='%h %an <%ae> %s' -3
if [ "${2:-}" = "--push" ]; then
  git -c credential.helper= -c 'credential.helper=!f(){ echo username=miraifi; echo "password=$(gh auth token -u miraifi)"; }; f' push -u origin main
fi
