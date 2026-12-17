# Changelog

All notable changes to Cuebook CLI will be documented here.

## [Unreleased]

## [0.4.0] - 2026-12-17

### Added

- Added response-driven `schemaVersion` drift detection (`X-Cuebook-Schema-Version` header & `invoke` `schemaVersion`) that immediately invalidates and reloads the 5-minute local catalog cache (`catalog-cache.json`) when the server schema evolves, plus `meta.schemaVersion` in command output and dual `cliVersion` / `schemaVersion` reporting in `cbk doctor`.

### Changed

- Changed `cbk schema`, `cbk tools list`, and `--help` to always revalidate against `/api/v1/cli/catalog` via `If-None-Match` (`304 Not Modified`) with offline cache fallback, and added safe read-only argument re-parse recovery on 5-minute schema drift.

## [0.3.0] - 2026-12-14

### Added

- Added `watch` domain (`watch:read`, `watch:write` scopes) and `portfolio-watch` public skill installation (5 skills total).

### Changed

- Improved `INSUFFICIENT_SCOPE` error guidance with explicit missing scopes and incremental `cbk auth login --scope` hints.
- Switched `install.sh` and `install.ps1` binary bundle distribution to GitHub Releases (`cuebook-public/cuebook-cli/releases`) with `CUEBOOK_CLI_VERSION`, `CUEBOOK_CLI_RELEASE_REPO`, and `CUEBOOK_CLI_DOWNLOAD_BASE` support, decoupling binary downloads from `CUEBOOK_SERVER_URL`.

## [0.2.0] - 2026-12-02

### Added

- Zero runtime third-party dependency architecture and self-contained single-file bundle (`dist/cbk.mjs` + SHA-256 digest).
- Zero-`sudo` POSIX `install.sh` with automatic Node >= 20 detection across system, Homebrew, Volta, and nvm, plus runtime fallback wrapper.
- Device Code Split-Flow authentication (`auth login --no-wait` / `--complete`), `--domain` & `--scope` least-privilege authorization across 11 scopes, and `--token-stdin` static PAT support.
- Lock-guarded single-flight local token pre-refresh (`refresh-<originHash>.lock`) with deadlock recovery and double-checked credential reloads.
- Deterministic two-phase CLI parser preserving string tickers (such as `"0700"`), dynamic catalog caching with on-demand unknown-flag refresh, field projection (`--fields`), and raw `cbk api` escape hatch.

### Removed

- Legacy MCP SDK runtime dependency, local loopback OAuth callback server, and simulated `paper` commands.

## [0.1.1] - 2026-07-17

### Fixed

- Retry transient network resets during connection setup and idempotent read operations.

## [0.1.0] - 2026-07-17

### Added

- Initial Cuebook CLI release.
