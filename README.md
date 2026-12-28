<p align="center">
  <a href="https://cuebook.app">
    <img
      src="https://cuebook.app/marketing/og-card.jpg"
      width="720"
      alt="Cuebook — Every trade starts with a Cue"
    />
  </a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">&#x7B80;&#x4F53;&#x4E2D;&#x6587;</a>
</p>

<h1 align="center">Cuebook CLI (<code>cbk</code>)</h1>

<p align="center">
  <strong>Institutional market intelligence for terminals, scripts, and AI agents.</strong><br/>
  Zero runtime dependencies · Dynamic OpenCLI catalog · Zero-secret Split-Flow auth · Fail-closed write safety
</p>

<p align="center">
  <a href="https://github.com/cuebook-public/cuebook-cli/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/cuebook-public/cuebook-cli?style=flat-square&amp;color=F6C500&amp;labelColor=111111" /></a>
  <a href="https://github.com/cuebook-public/cuebook-cli/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/cuebook-public/cuebook-cli/ci.yml?branch=main&amp;style=flat-square&amp;label=CI&amp;labelColor=111111" /></a>
  <img alt="Node.js 20 or newer" src="https://img.shields.io/badge/Node.js-%E2%89%A520-3C873A?style=flat-square&amp;labelColor=111111" />
  <img alt="Zero runtime dependencies" src="https://img.shields.io/badge/dependencies-0-4C6FFF?style=flat-square&amp;labelColor=111111" />
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-111111?style=flat-square" /></a>
</p>

<p align="center">
  <strong>Works with</strong><br/>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/codex.md"><img alt="Codex" src="https://img.shields.io/badge/Codex-111111?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/claude-code.md"><img alt="Claude Code" src="https://img.shields.io/badge/Claude_Code-D97757?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/cursor.md"><img alt="Cursor" src="https://img.shields.io/badge/Cursor-111111?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/hermes.md"><img alt="Hermes" src="https://img.shields.io/badge/Hermes-6D5CE7?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/openclaw.md"><img alt="OpenClaw" src="https://img.shields.io/badge/OpenClaw-E85D3F?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/generic-agent-skills.md"><img alt="Agent Skills" src="https://img.shields.io/badge/Agent_Skills-2B5B84?style=flat-square" /></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick Start</strong></a> ·
  <a href="#domains--scopes">Domains &amp; Scopes</a> ·
  <a href="#common-workflows">Examples</a> ·
  <a href="#safety--exit-codes">Safety &amp; Exit Codes</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="https://github.com/cuebook-public/cuebook-skills">Official Agent Skills</a>
</p>

---

`cbk` (also installed as `cuebook`) is the thin, zero-dependency command-line interface to [Cuebook](https://cuebook.app). Every response returns structured data paired with primary `citations` and `meta.asOf` timestamps—ready for shell pipelines (`jq`), research scripts, and autonomous coding or investment agents.

| Pillar | Built-in Design |
| --- | --- |
| **Zero-Dependency Bundle** | Ships as a single SHA-256-verified ESM bundle (`cbk.mjs`) running on stock Node.js 20+ without `sudo` or `node_modules`. |
| **Live Dynamic Catalog** | Discovers all domains, flags, and schemas from `/api/v1/cli/catalog` with `ETag` revalidation and automatic `X-Cuebook-Schema-Version` cache refresh. |
| **Zero-Secret Agent Auth** | Split-Flow device login (`--no-wait` / `--complete`) keeps `deviceCode`, `cbk_at_*`, and `cbk_rt_*` tokens off `stdout` and agent transcripts. |
| **Fail-Closed Write Gate** | Read-only by default; any state-modifying command stops locally with exit code `10` unless explicitly confirmed with `--yes` and never auto-retries. |

---

## Quick Start

### 1. Install `cbk` + Official Agent Skills (no `sudo`)

**macOS / Linux**

```bash
curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex
```

<details>
<summary>Optional: pin a specific release tag (e.g. <code>v0.4.0</code>) or skip Skills</summary>

```bash
# macOS / Linux — pin version
CUEBOOK_CLI_VERSION=v0.4.0 curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh

# macOS / Linux — install cbk binary only (skip official Cuebook Skills)
curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh -s -- --no-skills
```

```powershell
# Windows PowerShell — pin version
$env:CUEBOOK_CLI_VERSION = "v0.4.0"; irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex
```

The installer verifies the SHA-256 digest of `cbk.mjs`, places it in `~/.local/share/cuebook/cbk.mjs`, links `cbk` and `cuebook` into `~/.local/bin`, and installs the 5 official [Cuebook Agent Skills](https://github.com/cuebook-public/cuebook-skills) unless `--no-skills` (`CUEBOOK_SKIP_SKILLS=1`) is set.
</details>

### 2. Authenticate

> Requires a Cuebook account with **Pro** access (or allowlist access). You can activate Pro with USDC/USDT stablecoins directly at `https://cuebook.app/cli/auth`.

**Interactive terminal**

```bash
cbk auth login
```

**AI agents — zero-secret Split-Flow**

```bash
# Step 1: start device login (prints only public userCode + verificationUrl)
cbk auth login --no-wait --json

# Step 2: after approving in browser at https://cuebook.app/cli/auth
cbk auth login --complete --json
```

**CI / headless environments — Personal Access Token (`stdin`)**

```bash
printf '%s\n' "$CBK_PAT" | cbk auth login --token-stdin
```

### 3. Verify & Explore

```bash
cbk whoami
cbk schema --json
cbk tools list --format table
```

---

## Domains & Scopes

`cbk` dynamically loads all commands from `/api/v1/cli/catalog` across **10 domains** and **11 fine-grained scopes** (10 `:read` scopes + confirmation-gated `watch:write`). Request least-privilege tokens at login with `--domain market,filings` or `--scope market:read,smart:read`.

| Domain | Scope(s) | Actions | Coverage |
| --- | --- | --- | --- |
| **`market`** | `market:read` | `quote` `candles` `technicals` `flow` `overview` `options` `short` `etf-flows` `derivatives` `screener` | Live US equity & crypto quotes/OHLCV, structure levels, active USD flow, equity/ETF options chains & GEX walls, short interest & FTDs, ETF & spot crypto ETF flows, crypto perp OI/funding/liquidations, and multi-factor US equity screening |
| **`assets`** | `assets:read` | `search` `profile` `chain` `financials` `discussion` `lockup` `onchain` `etf-holdings` `etf-exposure` `comps` `private-search` `private-compare` `guidance` `estimates` | Symbol resolution, business & theme purity profiles, 10-K value chains & corporate stakes, SEC XBRL financials, cross-platform social/podcast discussion, IPO & token lockups, DeFi TVL/revenue/stablecoins, ETF constituents & reverse passive exposure, peer valuation comps, SEC Form D private companies, forward guidance, and consensus revision curves |
| **`filings`** | `filings:read` | `list` `transcripts` | Corporate announcements, SEC filings, and segmented earnings call transcripts (prepared remarks, Q&A, optional Whisper timestamps) |
| **`smart`** | `smart:read` | `holders` `insiders` `form144` `congress` `person` `onchain` | 13F institutional holdings, Form 4 open-market insider trades, Form 144 proposed sale notices, US congressional disclosures, investor/executive track records, and CEX reserve netflows & Hyperliquid whale positioning |
| **`kol`** | `kol:read` | `stances` `shifts` `profile` | Bull/bear commentator stance ratios, recent directional reversals, and settled channel win rates |
| **`scout`** | `scout:read` | `hot` `cues` `web` `odds` `opportunities` `opportunity` | Heating catalyst narratives, sourced Cue cards, grounded financial web search, Polymarket binary odds, and structured market opportunities (`intuition`, `clues`, `consensus`) |
| **`calendar`** | `calendar:read` | `upcoming` `ipo` `macro` `macro-vintages` `macro-nowcasts` | Earnings, lockups/unlocks, splits, dividends, FDA & corporate events (with option-implied `expectedMove`), US IPO schedules, macro releases, ALFRED vintage revisions, and Fed GDP/inflation nowcasts |
| **`pack`** | `pack:read` | `+ticker` `+story` `+variant` | Composite one-shot dossiers: single-ticker research pack, multi-source catalyst timeline, and consensus-vs-fact variant collision |
| **`me`** | `me:read` | `watchlist` `following` `cues` | Signed-in user's watchlist, followed assets & KOLs, and saved Cues |
| **`watch`** | `watch:read`<br/>`watch:write` | `compile` `list`<br/>`create` `stop` | Read-only natural-language watch rule compiler & active list (`watch:read`); confirmation-gated sentinel creation & termination (`watch:write` + `--yes`) |

---

## Common Workflows

```bash
# Market microstructure, options GEX walls & crypto perp positioning
cbk market quote NVDA BTC 0700 --json
cbk market options NVDA --section exposure --json
cbk market derivatives BTC --section liquidations --json
cbk market screener --sic-code 3674 --positive-fcf-only --sort-by revenue_growth --json

# Fundamentals, forward guidance/estimates, transcripts & 10-K value chains
cbk assets financials NVDA --limit 8 --json
cbk assets estimates NVDA --quarters 12 --json
cbk filings transcripts NVDA --limit 1 --section qa --json
cbk assets comps --anchor NVDA --auto-peers --json

# Smart money, structured opportunities, Fed nowcasts & watch sentinels
cbk smart insiders NVDA --non-plan-only --json
cbk smart form144 NVDA --non-plan-only --days 90 --json
cbk scout opportunities --view clues --symbols NVDA,TSM --json
cbk calendar macro-nowcasts --metric-code gdp_qoq_saar_pct --json
cbk watch compile "Alert me when NVDA breaks above 150" --sym NVDA --json
```

Inspect any command's live parameter contract on demand with `cbk schema <domain> <action> --json` or `cbk <domain> <action> --help`.

---

## Safety & Exit Codes

Cuebook CLI fails closed on state-modifying operations:

1. **Read operations (`risk === "read"`)** execute normally and automatically retry transient transport failures.
2. **Write operations (`risk !== "read"` or non-`GET` `cbk api`)** abort locally with exit code `10` unless `--yes` (`--confirm`) is supplied, and **never** retry automatically (`attempts = 1`).
3. **Origin-bound credentials**: `Authorization` headers are restricted to `https://cuebook.app`, `https://cuebook.xyz`, and local loopback servers unless `CUEBOOK_ALLOW_CUSTOM_SERVER=1` is explicitly set.

| Exit Code | Stream | Meaning |
| :---: | :---: | --- |
| `0` | `stdout` | Success (`{ ok: true, data, citations, warnings, meta }` JSON envelope) |
| `1` | `stderr` | Validation, rate-limit, quota, or transport error |
| `2` | `stderr` | Authentication required, Pro subscription required (`SUBSCRIPTION_REQUIRED`), or missing scope (`INSUFFICIENT_SCOPE`) |
| `10` | `stderr` | Explicit `--yes` user confirmation required before mutating state (`CONFIRMATION_REQUIRED`) |

---

## Configuration

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `CUEBOOK_SERVER_URL` | `https://cuebook.app` | Override Cuebook server origin (buckets credentials per origin) |
| `CUEBOOK_ACCESS_TOKEN` | — | Inject an external Bearer token / PAT in memory (never written to disk) |
| `CUEBOOK_CONFIG_DIR` | `~/.config/cuebook` | Override local credentials & catalog cache directory |
| `CUEBOOK_ALLOW_CUSTOM_SERVER` | `0` | Set to `1` to allow sending credentials to a custom HTTPS origin |
| `CUEBOOK_CLI_VERSION` | `latest` | Pin a release tag during `install.sh` / `install.ps1` (e.g. `v0.4.0`) |
| `CUEBOOK_CLI_RELEASE_REPO` | `cuebook-public/cuebook-cli` | Override GitHub `owner/repo` for release asset downloads |
| `CUEBOOK_CLI_DOWNLOAD_BASE` | — | Override release asset download base URL during installation |
| `CUEBOOK_SKIP_SKILLS` | `0` | Set to `1` during installation to skip official Cuebook Skills |

---

## Development

```bash
npm ci
npm run check
```

## License

MIT License — see [LICENSE](LICENSE).
