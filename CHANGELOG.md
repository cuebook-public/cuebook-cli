# Changelog

All notable changes to Cuebook CLI will be documented here.

## [Unreleased]

### Added

- `install.sh` and `install.ps1` install `portfolio-watch` as the fifth official Cuebook Skill, alongside `query-cuebook`, `variant-hunter`, `chain-dispersion`, and `morning-desk-brief`.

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
