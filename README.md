<p align="center">
  <a href="https://cuebook.app">
    <img
      src="https://raw.githubusercontent.com/cuebook-public/cuebook-cli/main/assets/cuebook-cli-logo.png"
      width="200"
      alt="Cuebook CLI"
    />
  </a>
</p>

<h1 align="center">Cuebook CLI (<code>cbk</code>) — real-time market intelligence for humans and AI agents</h1>

<p align="center">
  The official zero-dependency command-line interface for Cuebook. Bring sourced Cues,
  live market quotes, SEC filings, smart-money flows, KOL stances, and watch alerts
  into Codex, Claude Code, OpenClaw, scripts, or any terminal.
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

```bash
curl -fsSL https://cuebook.app/cli/install.sh | sh
```

This verifies the SHA-256 checksum of the single-file bundle (`cbk.mjs`), stores it in `~/.local/share/cuebook/cbk.mjs`, and installs `cbk` (with `cuebook` symlink) in `~/.local/bin`.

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
cbk filings scan NVDA --kw "export controls" --forms 10-K,10-Q
```

## Domains & Scopes

Cuebook CLI discovers commands dynamically from `/api/v1/cli/catalog` and enforces 11 fine-grained scopes:

| Domain | Scope(s) | Capabilities |
| --- | --- | --- |
| `market` | `market:read` | Real-time quotes, historical candles, technicals, flow, market overview |
| `assets` | `assets:read` | Asset search, company/crypto profile, 10-K supply chain graph |
| `filings` | `filings:read` | Corporate announcements, SEC EDGAR text scan, risk factor diffs |
| `smart` | `smart:read` | 13F institutional holders, Form 4 insider trades, Congress trades, person profiles |
| `kol` | `kol:read` | Bull/bear stance ratios, recent stance reversals, channel track records |
| `scout` | `scout:read` | Hot event clusters, Cue feed, external web search, Polymarket odds |
| `calendar` | `calendar:read` | Upcoming earnings/corporate events, macro economic releases |
| `pack` | `pack:read` | One-shot research packs (`+ticker`, `+story`, `+variant`) |
| `me` | `me:read` | Personal watchlist and saved Cues |
| `watch` | `watch:read`, `watch:write` | Compile natural-language watch rules, list/create/stop watch alerts |

Request least-privilege scopes at login with `--domain market,filings` or `--scope market:read,watch:read`.

## Safety & Exit Codes

Cuebook CLI fails closed on state-modifying operations:

1. Read operations (`risk === "read"`) run normally and retry transient network failures.
2. State-modifying commands (`watch create`, `watch stop`, non-`GET` `cbk api`) require `--yes` (or `--confirm`) and **never** retry automatically (`attempts = 1`).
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

## Development

```bash
npm ci
npm run check
```

## License

MIT License — see [LICENSE](LICENSE).
