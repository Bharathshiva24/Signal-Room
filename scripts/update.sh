#!/usr/bin/env bash
# Signal Room updater. One command, run on the server:
#   bash ~/signal-room/scripts/update.sh
#
# If the folder is connected to GitHub (see "Updating" in the README), it pulls
# the latest version first. Your videos (uploads/), settings and stream keys
# (data/) and .env are git-ignored, so updates never touch them.
#
# Everything is inside main() so bash reads the whole script before running it;
# the pull below may replace this very file.

main() {
  set -euo pipefail
  cd "$(dirname "$0")/.."

  if [ -d .git ]; then
    echo "› Getting the latest version from GitHub…"
    before=$(git rev-parse --short HEAD)
    git pull --ff-only origin main
    after=$(git rev-parse --short HEAD)
    if [ "$before" = "$after" ] && [ "${1:-}" != "--force" ]; then
      echo "  Already up to date ($after). Nothing to do — your streams weren't touched."
      echo "  (To reinstall and restart anyway: bash scripts/update.sh --force)"
      return 0
    elif [ "$before" = "$after" ]; then
      echo "  Already up to date ($after). Reinstalling because of --force."
    else
      echo "  Updated $before → $after:"
      git log --oneline "$before..$after" | sed 's/^/    /'
      # If this script itself changed, run the new version so its new steps
      # happen now rather than on the next update.
      if ! git diff --quiet "$before" "$after" -- scripts/update.sh; then
        echo "› The updater itself changed — running the new version…"
        exec bash scripts/update.sh --force
      fi
    fi
  fi

  echo "› Installing dependencies…"
  npm install --omit=dev --no-audit --no-fund

  # yt-dlp reads YouTube live links for live feeds. Kept up to date because
  # YouTube changes often.
  echo "› Updating yt-dlp (for YouTube live feeds)…"
  mkdir -p bin
  if curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o bin/yt-dlp.new; then
    chmod +x bin/yt-dlp.new && mv bin/yt-dlp.new bin/yt-dlp
    echo "  yt-dlp $(bin/yt-dlp --version 2>/dev/null || echo installed)"
  else
    rm -f bin/yt-dlp.new
    echo "  Couldn't download yt-dlp right now; YouTube live feeds won't work until the next update."
  fi

  echo "› Restarting Signal Room (live streams resume in a few seconds)…"
  if pm2 describe signal-room >/dev/null 2>&1; then
    pm2 restart signal-room --update-env
  else
    pm2 start server.js --name signal-room
  fi
  pm2 save

  sleep 3
  pm2 logs signal-room --lines 6 --nostream
  echo
  echo "✓ Signal Room $(node -p "require('./package.json').version") is running."
}

main "$@"
