# Deployment

These scripts turn a Linux laptop (XFCE + Firefox) into an always-on smart mirror. Run them on the device unless noted otherwise.

## How it works

- `server.js` runs as a systemd **user** service on port 3001.
- On login, XFCE autostarts `start-kiosk.sh`. It waits for the server, turns off screen blanking, rotates the display and opens Firefox in kiosk mode.
- Saving in the admin panel writes `config.json` and pushes the change to every open mirror over SSE, without a page reload.
- A disabled widget stops all of its timers, so it makes no API calls in the background.
- With the "weekly day plan" mode, each weekday gets its own layout and the mirror switches at midnight.
- `/api/health` reports the page heartbeat and server status for the watchdog and Uptime Kuma.
- Before each save, the previous config is copied to `config-history/` (last 20 versions); the admin panel can restore them.

The display rotation is the `xrandr --rotate left` line in `start-kiosk.sh`. Screen on/off times come from `settings.screen` in the admin panel.

## First install

Copy the `mirror` and `deploy` folders to the device's home directory, then run the installer there:

```bash
scp -r mirror deploy <user>@<device>:~/
ssh <user>@<device> "cd ~/deploy && bash install.sh"
```

`install.sh` runs `sudo loginctl enable-linger`, which may ask for a password.

After that, open the admin panel from your phone or computer at `http://<device>:3001/admin`. In Safari, "Add to Home Screen" installs it like an app.

The first admin action asks for the token. On the device, read it with:

```bash
cd ~/mirror && node -p "require('./secrets.json').admin_token"
```

If `secrets.json` does not exist, the server creates a random token on first start. After 10 wrong attempts in 15 minutes, that IP is locked out for 15 minutes.

## Updating

From the project folder on your computer:

```bash
bash deploy/deploy-to-lenovo.sh
```

The script tries the Tailscale name `akilli-ayna` first, then any addresses listed in `deploy/hosts.local` (space separated, ignored by git). You can also set `HOST=<address>` or `MIRROR_HOSTS="<a> <b>"`.

Put the device's user name in `deploy/user.local` (ignored by git), or set `MIRROR_USER=<user>`.

The device's `config.json` is never overwritten. Keys saved on the device in `secrets.json` are kept; only missing keys are added from your local copy.

## Notes on keys

See the [main README](../README.md#configuration) for every `secrets.json` key.

- The TomTom key stays on the server. The static file server only exposes the pages, photos and `vendor/` files.
- Route start and end points are set in the admin panel (`route` widget).
- If Gemini returns a quota or billing error (401, 402, 403 or 429), it is not retried for an hour and the menu and horoscope widgets show fallback content. The state is visible under `gemini` in `/api/health`.

## Files

| File | Purpose |
|---|---|
| `install.sh` | One-command install on the device |
| `mirror-server.service` | systemd user service running `node server.js` |
| `start-kiosk.sh` | Waits for the server, disables blanking, starts the Firefox kiosk |
| `mirror-kiosk.desktop` | XFCE autostart entry for the kiosk |
| `deploy-to-lenovo.sh` | Pushes updates from your computer to the device |
| `kiosk-watchdog.sh` | Cron job (every 3 min) that restarts Firefox if it died, was updated or the page froze |
| `nightly-backup.sh` | Nightly encrypted backup, skipping cache folders |
| `setup-drive-backup.sh` | Sets up the encrypted Google Drive remote for backups with rclone |
| `server-hardening.sh` | Hardens the always-on host: turns off Wi-Fi power saving, installs rclone and sqlite3 (needs sudo) |
| `cleanup-system.sh`, `cleanup-user.sh` | Stop and mask unneeded system services, and quit unneeded user apps |
| `test_admin_e2e.js`, `test_page_errors.js` | Headless Chrome tests for the admin panel and page errors |

## Uninstall

```bash
systemctl --user disable --now mirror-server
rm ~/.config/autostart/mirror-kiosk.desktop
crontab -l | grep -v '/usr/bin/xset dpms force off' | grep -v '/usr/bin/xset dpms force on' | crontab -
xrandr --output eDP-1 --rotate normal   # find the output name with: xrandr --query
```
