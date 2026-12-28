<p align="center">
  <a href="https://cuebook.app">
    <img
      src="https://cuebook.app/marketing/og-card.jpg"
      width="200"
      alt="Cuebook CLI"
    />
  </a>
</p>

<h1 align="center">Cuebook CLI (<code>cbk</code>) — real-time market intelligence for humans and AI agents</h1>

<p align="center">
  The official zero-dependency command-line interface for Cuebook. Bring live market quotes,
  options and crypto derivatives, SEC financials and call transcripts, 10-K supply chains,
  smart-money and on-chain flows, KOL stances, structured market opportunities, event calendars,
  and watch sentinels into Codex, Claude Code, Cursor, Hermes, OpenClaw, scripts, or any terminal.
</p>

<p align="center">
  <a href="https://github.com/cuebook-public/cuebook-cli/releases/latest">
    <img alt="Latest release" src="https://img.shields.io/github/v/release/cuebook-public/cuebook-cli?style=flat-square&amp;color=F5C400" />
  </a>
  <a href="https://github.com/cuebook-public/cuebook-cli/actions/workflows/ci.yml">
    <img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/cuebook-public/cuebook-cli/ci.yml?branch=main&amp;style=flat-square&amp;label=CI" />
  </a>
  <img alt="Node.js 20 or newer" src="https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" />
  <img alt="Zero runtime dependencies" src="https://img.shields.io/badge/dependencies-0-111111?style=flat-square" />
  <a href="LICENSE">
    <img alt="MIT License" src="https://img.shields.io/badge/License-MIT-111111?style=flat-square" />
  </a>
</p>

---

## Quick Start

### Requirements

- Node.js 20 or newer
- A Cuebook account with Pro access (or allowlist access)

### One-line install (no `sudo`)

macOS / Linux:

```bash
curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex
```

Optional — pin a specific release version (e.g. `v0.4.0`):

```bash
# macOS / Linux
CUEBOOK_CLI_VERSION=v0.4.0 curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh
```

```powershell
# Windows PowerShell
$env:CUEBOOK_CLI_VERSION = "v0.4.0"; irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex
```

This verifies the SHA-256 checksum of the single-file bundle (`cbk.mjs`), stores it in `~/.local/share/cuebook/cbk.mjs`, and installs `cbk` (with `cuebook` alias) in `~/.local/bin` along with the 5 official Cuebook Skills.

### Connect your account

Interactive terminal login:

```bash
cbk auth login
```

Split-flow login for AI agents (no secret `deviceCode` ever printed to `stdout`):

```bash
# Phase 1: start device flow and return public userCode + verificationUrl
cbk auth login --no-wait --json

# Phase 2: after user approves at https://cuebook.app/cli/auth, exchange tokens
cbk auth login --complete --json
```

Static Personal Access Token (CI / headless servers):

```bash
printf '%s\n' "$CBK_PAT" | cbk auth login --token-stdin
```

### Make your first calls

```bash
cbk whoami
cbk tools list --format table
cbk market quote NVDA BTC 0700 --json
cbk pack +ticker NVDA --json
cbk calendar upcoming --tickers NVDA TSM 0700 --days 14 --json
```

## Domains & Scopes

Cuebook CLI discovers commands dynamically from `/api/v1/cli/catalog` across 10 domains and enforces 11 fine-grained scopes (10 read-only scopes plus confirmation-gated `watch:write`). `cbk` separates the local CLI client version (`cbk --version`) from the server's dynamic `schemaVersion` (`cbk doctor`, `meta.schemaVersion`): when the server schema evolves (`X-Cuebook-Schema-Version`), `cbk` automatically invalidates and reloads the 5-minute local catalog cache (`catalog-cache.json`).

| Domain | Scope(s) | Capabilities |
| --- | --- | --- |
| `market` | `market:read` | Real-time quotes, historical candles, technicals, active flow, market overview, US equity/ETF options, short interest & FTDs, ETF flows, crypto perp derivatives, and US equity screener |
| `assets` | `assets:read` | Asset search, company/crypto profile, 10-K supply chain & corporate stakes, SEC financials, cross-platform discussion, IPO/token lockups, DeFi on-chain metrics, ETF holdings & exposure, peer comps, Form D private companies, forward guidance, and consensus estimates |
| `filings` | `filings:read` | Corporate announcements, regulatory filings, and segmented earnings call transcripts |
| `smart` | `smart:read` | 13F institutional holders, Form 4 insider trades, Form 144 proposed sale notices, Congress trades, person profiles, and CEX/Hyperliquid on-chain whale flows |
| `kol` | `kol:read` | Bull/bear stance ratios, recent stance reversals, and channel track records |
| `scout` | `scout:read` | Hot event clusters, Cue feed, external web search, Polymarket odds, and structured market opportunities |
| `calendar` | `calendar:read` | Upcoming earnings, lockups/unlocks, splits, dividends, FDA & corporate events (with option-implied expected moves), IPO schedules, macro releases, ALFRED macro vintages, and Fed macro nowcasts |
| `pack` | `pack:read` | One-shot research packs (`+ticker`, `+story`, `+variant`) |
| `me` | `me:read` | Personal watchlist, followed assets & KOLs, and saved Cues |
| `watch` | `watch:read`, `watch:write` | Compile watch rules, list sentinels, and create/stop asset watch sentinels (`--yes` gated) |

Request least-privilege scopes at login with `--domain market,filings` or `--scope market:read,smart:read`.

## Safety & Exit Codes

Cuebook CLI fails closed on state-modifying operations:

1. Read operations (`risk === "read"`) run normally and retry transient network failures.
2. State-modifying commands (any catalog method with `risk !== "read"` or non-`GET` `cbk api`) require `--yes` (or `--confirm`) and **never** retry automatically (`attempts = 1`).
3. `Authorization` headers are restricted to `https://cuebook.app`, `https://cuebook.xyz`, and local loopback servers unless `CUEBOOK_ALLOW_CUSTOM_SERVER=1` is explicitly set.

| Exit code | Meaning |
| --- | --- |
| `0` | Success (`stdout` JSON envelope) |
| `1` | General CLI, validation, or API error (`stderr` JSON) |
| `2` | Authentication, Pro subscription, or missing scope (`stderr` JSON) |
| `10` | Explicit `--yes` confirmation required before modifying state (`stderr` JSON) |

## Configuration

| Variable | Purpose |
| --- | --- |
| `CUEBOOK_SERVER_URL` | Override Cuebook server origin (default `https://cuebook.app`) |
| `CUEBOOK_ACCESS_TOKEN` | Provide an externally managed Bearer token (never persisted to disk) |
| `CUEBOOK_CONFIG_DIR` | Override local config/cache directory (`~/.config/cuebook`) |
| `CUEBOOK_ALLOW_CUSTOM_SERVER` | Set to `1` to permit sending credentials to a custom HTTPS origin |
| `CUEBOOK_CLI_VERSION` | Pin a specific CLI release tag during install (default `latest`, e.g. `v0.4.0`) |
| `CUEBOOK_CLI_RELEASE_REPO` | Override GitHub `owner/repo` for release downloads during install (`cuebook-public/cuebook-cli`) |
| `CUEBOOK_CLI_DOWNLOAD_BASE` | Override release asset download base URL during install |
| `CUEBOOK_SKIP_SKILLS` | Set to `1` during install to skip official Cuebook Skills installation |

## Development

```bash
npm ci
npm run check
```

## License

MIT License — see [LICENSE](LICENSE).
