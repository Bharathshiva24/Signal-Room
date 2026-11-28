# Security checklist

Signal Room runs on a server you control. These steps keep that server and your
platform accounts safe.

## Server access

- [ ] **SSH keys only.** Oracle's Ubuntu images disable password login by default. Keep it that way.
- [ ] **Protect the private key.** `chmod 600` it, keep it out of cloud-synced folders, and never paste it anywhere.
- [ ] **Limit SSH to your IP** in the cloud firewall (Source CIDR `your.ip/32` for port 22), if your home IP is stable.
- [ ] **Keep Ubuntu patched.** Unattended security upgrades are on by default. Reboot when you see `*** System restart required ***`.
- [ ] **Don't upgrade the OS release** (`do-release-upgrade`) on a working streaming server without a backup.

## Network

- [ ] Open only **80** and **443** (and **22** for SSH) in both the cloud firewall (Security List) and the server firewall (iptables). The installer handles the server side.
- [ ] **Never open port 3000.** The app listens on `127.0.0.1` and is reached only through Caddy over HTTPS.
- [ ] Open **1935** only while you use the "Receive from OBS" feed, and close it afterwards.

## The app

- [ ] Change the generated admin password in **Settings** (at least 10 characters).
- [ ] Keep `.env` private (`chmod 600`, set by the installer). It holds the session secret.
- [ ] Regenerate the API key in **Settings → API access** if it may have leaked.
- [ ] Treat stream keys like passwords. Anyone with one can broadcast to your channel. Reset them on the platform if exposed.
- [ ] Back up `data/` (settings, stream keys) and `uploads/` (videos) somewhere private.

## Your cloud account

- [ ] Turn on multi-factor authentication for the cloud console.
- [ ] On Oracle Free Tier, set a **budget alert** (Billing → Budgets) so you hear about any unexpected cost.
- [ ] Stay within Always Free shapes (VM.Standard.E2.1.Micro or Ampere A1 within the free allowance).

## Reporting a vulnerability

Please open a GitHub issue that describes the affected area without exploit
details, and ask for a private contact. Don't post stream keys, passwords or
server addresses in issues.
