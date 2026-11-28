# Signal Room

**Run your own 24/7 live channel from a free cloud server.** Signal Room loops
your videos live to YouTube, Facebook, Twitch or any platform that accepts
RTMP/RTMPS, around the clock, with no streaming app running on your computer.

- **Website & full guide:** https://signal-room-taupe.vercel.app/
- **License:** MIT, free to use, change and share

![Signal Room on a laptop, tablet and phone](docs/assets/devices.png)

## Features

- **Several streams at once.** Each stream has its own destination, key and video queue.
- **Any RTMP/RTMPS platform.** Presets for YouTube, Facebook and Twitch, plus a custom server field for Kick, X, LinkedIn, Instagram and others.
- **Stream-ready videos.** Each upload is converted once, in the background, to a constant bitrate with a keyframe every 2 seconds, so platforms report healthy streams and live streaming needs almost no CPU.
- **Start on standby.** A still picture holds the stream until you start the broadcast on the platform, so the video plays from its first second.
- **Self-healing.** Streams reconnect with backoff if a connection drops and resume after the server restarts.
- **Live feeds.** Relay an `.m3u8`/`rtmp://` feed, or receive one from OBS on your computer (only feeds you have permission to rebroadcast).
- **Clean dashboard.** Live previews, upload progress, server health and estimated data use at a glance. Light and dark mode, and it works on phones.
- **REST API** for automation.

## Quick start

On a fresh Ubuntu 22.04/24.04 server (for example an Oracle Cloud Always Free VM) with ports 80 and 443 open:

```bash
git clone https://github.com/Bharathshiva24/Signal-Room.git ~/signal-room
bash ~/signal-room/scripts/install.sh
```

The installer sets up ffmpeg, Node.js, pm2 and Caddy (automatic HTTPS at
`<your-ip>.sslip.io`, or `--domain your.domain --email you@example.com`),
creates a random admin password, and starts Signal Room on boot. Open the URL
it prints and sign in.

**The complete step-by-step guide** (creating the free Oracle server, the
firewall, SSH, HTTPS, connecting each platform and keeping it secure) is on the
website: https://signal-room-taupe.vercel.app/#guide

## Requirements

| | |
|---|---|
| Server | Ubuntu 22.04 or 24.04, 1 GB RAM or more (swap is added automatically) |
| Software | Installed by the script: ffmpeg, Node.js 18+, pm2, Caddy |
| Network | Ports 80 and 443 open. About 2.3 TB per month per 24/7 stream at 6.8 Mbps |
| Platform | A stream key and server URL from each platform you stream to |

## Everyday use

1. **Upload** videos (or add a direct link). Each one is converted once to the stream bitrate.
2. **New Stream** → pick the platform → paste its stream key → choose videos → **Create**.
3. **Go Live.** On standby, start the broadcast on the platform, then **Start Video**.
4. To send the same videos to several platforms, create one stream per platform.

**Settings → Stream bitrate:** 6800 Kbps suits YouTube 1080p. Use 6000 or less for Twitch.

## Updating

```bash
bash ~/signal-room/scripts/update.sh
```

This pulls the latest version, installs dependencies and restarts the app.
Live streams resume within seconds. Your videos (`uploads/`), settings and
stream keys (`data/`) and `.env` are never touched by updates.

## Security

- The app listens on `127.0.0.1` only. Caddy serves it over HTTPS on 443.
- Open only ports **22** (SSH, preferably limited to your IP), **80** and **443**. Never open 3000.
- Use SSH keys, not passwords. Keep the private key off shared drives.
- Change the generated admin password in **Settings** (at least 10 characters).
- Stream keys and the API key are stored on your server in `data/` and are never shown in full in the dashboard.
- Never commit `.env`, `data/` or `uploads/`. They're in `.gitignore`.

See [SECURITY.md](SECURITY.md) for the full checklist.

## API

Send your API key (**Settings → API access**) in an `X-API-Key` header.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/status` | Live count, each stream's status and stats, server health |
| GET | `/api/streams` | All streams |
| POST | `/api/streams` | Create: `{ name, streamKey, rtmpBase?, encoding?, playlist?, watchUrl?, resumeOnBoot?, standbyFirst? }` |
| PATCH | `/api/streams/:id` | Change any of the fields above |
| DELETE | `/api/streams/:id` | Stop and delete a stream |
| POST | `/api/streams/:id/start` · `/stop` · `/restart` · `/play` | Control a stream (`play` leaves standby) |
| GET | `/api/streams/:id/logs?limit=200` | Encoder log |
| GET | `/api/videos` | All videos with length, resolution and codecs |
| POST | `/api/videos` | Add by link: `{ url, name? }` |
| POST | `/api/videos/upload` | Upload: multipart form, field `video` |
| POST/DELETE | `/api/videos/:id/convert` | Start or stop conversion |
| PATCH / DELETE | `/api/videos/:id` | Rename / delete |
| GET/PATCH | `/api/settings` | `{ streamKbps, autoConvert, restartDelaySeconds, maxRestartDelaySeconds }` |

```bash
curl -H "X-API-Key: YOUR_KEY" https://your-server/api/status
```

## Project layout

```
server.js             starts everything
services/streams.js   one supervised ffmpeg per stream: reconnects, standby, now playing
services/media.js     reads videos, thumbnails, background conversion
services/live.js      live feed sources (HLS, RTMP, OBS, YouTube live links)
services/db.js        JSON data store
routes/               dashboard API, public API, sign-in, media, live events
views/, public/       the dashboard
scripts/install.sh    first-time server setup
scripts/update.sh     one-command updates
docs/                 the product website (hosted on Vercel)
```

## Responsible use

Stream only content you own or are licensed to broadcast, credit others where
their licence requires it, and follow each platform's rules for live and
pre-recorded content.

## License

[MIT](LICENSE)
