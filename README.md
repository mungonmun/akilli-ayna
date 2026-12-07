# Akıllı Ayna — Smart Mirror

A self-hosted smart mirror dashboard for a portrait screen (1080×1920), with a phone-friendly admin panel for live editing. It runs on an old laptop behind a two-way mirror and shows the time, weather, news, markets, transit, the nearest on-duty pharmacy and more.

*Akıllı Ayna* is Turkish for "smart mirror". The UI is in Turkish and some data sources only cover Istanbul and Turkey.

## Highlights

- **No npm dependencies.** The server is one Node.js file that uses only core modules. Leaflet, the fonts and the icons are vendored, so pages load without a CDN.
- **Live editing.** Drag and drop widgets on a 4-column grid in the admin panel. Saving pushes the new layout to every open mirror over Server-Sent Events, with no page reload.
- **Weekly plan.** Assign a layout to each day of the week; the mirror switches at midnight.
- **Undo.** The last 20 versions of the config are kept and can be restored from the admin panel.
- **API keys stay on the server.** Keys live in `secrets.json` (mode `600`) and are never sent to the browser.
- **Kiosk mode.** A systemd user service, a Firefox kiosk autostart, a watchdog that restarts a frozen page, and screen on/off scheduling.
- **Home network only.** The server only accepts private network addresses, Tailscale and known host names (DNS rebinding protection). Admin changes need a token, and an IP is locked out for 15 minutes after 10 failed attempts.

## Widgets

| Widget | Data source |
|---|---|
| Clock and calendar | Local; agenda from any ICS calendar URL |
| Weather and air quality | [Open-Meteo](https://open-meteo.com) |
| News ticker | BBC Türkçe RSS |
| Markets and crypto | Yahoo Finance, Frankfurter, Binance, CoinGecko |
| Route and live traffic | [TomTom](https://developer.tomtom.com), OpenStreetMap tiles |
| Public transit | Istanbul Metropolitan Municipality open data |
| On-duty pharmacy | Istanbul Chamber of Pharmacists, with [NosyAPI](https://www.nosyapi.com) as a fallback |
| Earthquakes | Kandilli Observatory via api.orhanaydogdu.com.tr |
| Prayer times | [Aladhan](https://aladhan.com) |
| Photos and artwork | Uploaded photos, Unsplash, Wikimedia Commons paintings (see [tablo-kaynaklari.md](tablo-kaynaklari.md)) |
| Daily menu and horoscope | Google Gemini (optional) |
| System stats | CPU, RAM, disk, uptime of the host |
| Ad blocker stats | AdGuard Home (optional) |
| Quotes | Built in, editable from the admin panel |

## Quick start

Requires Node.js 18 or later.

```bash
git clone https://github.com/mungonmun/akilli-ayna.git
cd akilli-ayna
cp mirror/secrets.example.json mirror/secrets.json   # optional: add your API keys
npm start
```

- Mirror: http://localhost:3001
- Admin panel: http://localhost:3001/admin

The server listens on port `3001`; set `PORT` to change it. If `secrets.json` is missing, the server generates a random admin token on first start and saves it there. Read it with:

```bash
node -p "require('./mirror/secrets.json').admin_token"
```

Widgets whose keys are missing show fallback content or turn themselves off.

## Configuration

**`mirror/config.json`** holds the layouts, widget settings and the weekly plan. The admin panel writes it, so you rarely need to edit it by hand. Change the coordinates and district in it (or in the admin panel) to your own location.

**`mirror/secrets.json`** holds API keys and is ignored by git. Every key is optional:

| Key | Used for |
|---|---|
| `admin_token` | Admin panel password; generated if missing |
| `tomtom` | Route and live traffic map |
| `gemini` | Daily menu and horoscope; `gemini_model` picks the model |
| `unsplash` | Unsplash collection photos |
| `adguard_url`, `adguard_user`, `adguard_pass` | AdGuard Home statistics |
| `agenda_ics` | Calendar ICS URL (can be set from the admin panel) |
| `pharmacy_api_key` | NosyAPI key, for pharmacies outside Istanbul |
| `kuma_push_url` | Uptime Kuma push monitor URL |
| `scrutiny_url` | Scrutiny disk health URL (default `http://127.0.0.1:8080`) |
| `allowed_hosts` | Extra allowed host names; IPs, `*.ts.net` and `*.local` are already allowed |

## Running on a dedicated device

The [`deploy/`](deploy) folder turns a Linux laptop with XFCE and Firefox into an always-on mirror: a systemd service for the server, a Firefox kiosk autostart, screen rotation, a watchdog cron job, nightly encrypted backups with rclone and some system hardening. See [deploy/README.md](deploy/README.md).

## Project layout

```
mirror/
  server.js              Node.js server and all /api/* endpoints
  mirror-dashboard.html  The mirror screen
  admin.html             Admin panel (installable as a home screen app)
  config.json            Layouts and settings
  vendor/                Leaflet, QR code generator, Tabler Icons, fonts
deploy/                  Install, kiosk, watchdog, backup and deploy scripts
tablo-kaynaklari.md      Sources of the artwork shown on the mirror
```

## Third-party assets

Bundled in `mirror/vendor/` under their own licenses: [Leaflet](https://leafletjs.com) (BSD-2-Clause), [Tabler Icons](https://tabler.io/icons) (MIT), the QR Code Generator by Kazuhiko Arase (MIT), and fonts from Google Fonts (SIL Open Font License). Paintings are loaded from Wikimedia Commons; each file's license is on its Commons page.
