# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project context

Personal home dashboard. Not for public use and not a polished project. Served as static HTML by Caddy on the home LAN and Tailscale tailnet only. It will never run on a public server. Favor simple, good-enough solutions over hardening or generality.

## Commands

```sh
python -m venv venv && source venv/bin/activate
python -m pip install -r requirements.txt
cp example_env .env        # LINODE_RO_API, LINODE_COMPUTE_ID, FRESHRSS_API_KEY, YOUTUBE_API_KEY (both optional)
python generate.py         # validates meta.yml, renders index.html, logs to latest.log
```

- No test suite or linter configured.
- Open generated `index.html` directly via `file://`; no server needed.
- Regenerate after changing `meta.yml`, `.env`, templates, or `generate.py`. Also regenerate before deploying `main.js` or `styles.css` changes: their links carry a content hash (`?v=`) to defeat browser caching.
- `deploy-homepage.sh` is author-specific (Linux, Caddy, hardcoded paths). Do not run locally.

## Architecture

Static site generator plus a client-side dashboard.

- `generate.py`: loads and validates `meta.yml` (ZIPs, tickers, URLs, tasks, refresh intervals, template name), reads `.env`, renders a Jinja2 template, and writes `index.html` only if content changed. Credentials and config are embedded in the page as JSON.
- `templates/`: `base.html` is the shared accessible shell. `vaporwave.html` (current, set in `meta.yml`) and `standard.html` extend it; theme CSS is scoped under `.theme-<name>` in `styles.css`. `thanksgiving-theme.html` is an alternate theme. `partials/` holds one file per widget.
- `static/main.js`: single classic-script bundle (no ES modules, so it works on `file://`). It holds the collectors, rendering, and UI. Order modules by dependency.
- `main.js` sections, in order (banner comments): storage/HTTP helpers, formatting/charts, weather, stocks, RSS, Linode, section definitions and caching, sections/UI. New data source = collector plus section definition plus partial template.
- All live data (NWS weather, CNBC quotes, Linode stats, NOAA space weather, RSS) is fetched in the browser. Each section caches in `localStorage` with its own `refresh_minutes`. The page checks what is due once a minute. A failed refresh shows cached data with a stale badge.
- Lab Status: `lab_status.py` runs on the server every minute (`systemd/lab-status.timer`, installed by `deploy-homepage.sh`) and writes `/run/lab-status/status.json`, symlinked into the web root as `lab-status.json`. Services are listed under `lab_status` in `meta.yml`: a local systemd `unit`, or a `dump1090` `aircraft.json` URL (judged by the age of its `now` timestamp). Missing or old (over 5 minutes) data shows grey, so dots are always grey via `file://`.
- Layout: header (Lab Status strip inside it), then four stacked columns (`.top-row`). It must fit a 1080p screen (about 1920x940 inside the browser) without scrolling. Discord and Tasks grow to fill the height.
- Space Weather and Sun: NOAA SWPC, keyless and CORS-enabled. The Sun collector only reads the image headers; the `<img>` URL carries the publish time so the picture is downloaded again only when it changes.
- YouTube: header pill (`partials/youtube.html`), channel from `youtube.channel_id` in `meta.yml`, key from `YOUTUBE_API_KEY` in `.env` (embedded in the page like the Linode token). Hidden without a key or count.
- Discord: one column holding the official widget iframe (`partials/discord.html`), configured by `discord.server_id` in `meta.yml`; no JS.
- News/RSS (inactive, commented out in `base.html`, `main.js` and `meta.yml`): `rss.freshrss_url` in `meta.yml` (no `token=`), token from `FRESHRSS_API_KEY` in `.env`, appended in the browser by `build_feed_urls`. It is a same-site path (`/freshrss/...`) reverse-proxied by Caddy to avoid CORS, so News does not load via `file://`. Absolute feed URLs need CORS headers.

## Conventions (from `.github/copilot-instructions.md`)

- Stack: vanilla HTML/CSS/JS plus Python 3. No new dependencies or frameworks unless asked. If unsure, ask.
- Comment out unused code. Never delete it. The README notes `collectors.py` as retained inactive code, but it is absent from the repo.
- No single-character variable names. Python uses `snake_case`, constants `UPPER_SNAKE_CASE`, and `_private` helpers.
- Type hints and Google-style docstrings on public Python.
- Max nesting depth 4. Use guard clauses. No recursion. Loops need deterministic bounds.
- No `shell=True`. No hardcoded secrets. Validate input. Never log secrets.
- Render API content with `textContent`, never injected HTML.

## Security

- Threat model is private network only. Don't add public-facing hardening.
- `index.html` is git-ignored because it can embed the Linode read-only token. `generate.py` refuses to embed credentials if `index.html` is tracked by git. Never commit it.
- Quote ZIP codes starting with `0` in `meta.yml`, because YAML parses them as integers.
- Template names and local asset paths are validated against expected locations in `generate.py`.
