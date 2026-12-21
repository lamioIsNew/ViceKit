# ViceKit Test Report

Generated: 2026-12-21T15:33:49.565Z

## Command

```powershell
node --test --test-concurrency=1 --test-reporter=tap tests/**/*.test.js
```

Exit code: **0** · Duration: 27.7 s

## Environment

- OS: Windows_NT 10.0.29716 (win32 x64)
- Node.js: v24.18.0
- Luau: 0.751 (vendored official source, native host; built with MSVC)
- Native Luau host SHA-256: `8399794737e0aa9a3755e895bbccc2f40c7e1bc24339a50a783072d96364a523`
- Vodaka: read-only discovery; live attach requires an authorized bridge endpoint. If the game process is not running, live tests are **SKIPPED/BLOCKED**, not PASS.
- Larp-City: real-instance tests are skipped when the launcher is absent; harness compatibility smoke still runs.
- No proxy is used by the test suite.

## Results (real TAP output)

| Metric | Count |
| --- | ---: |
| tests | 962 |
| pass | 960 |
| fail | 0 |
| cancelled | 0 |
| skipped | 2 |
| todo | 0 |

This total includes unit, sandbox, integration, concurrency, hotpatch, launcher-adapter, protocol/schema, data-driven usage-matrix and documentation/security tests discovered under `tests/`.

## Failures

No failing tests in this run.

## Skipped tests (explicit reasons)

```text
runLauncherSmoke("larp-city") real-machine smoke never fakes PASS — Larp-City installed but not attachable: no authorized bridge endpoint; ViceKit does not inject native mods or modify install directories
VodakaAdapter: real-machine discovery smoke (skips when not installed) — Vodaka not installed/running on this machine
```

## Not executed / blocked (live-game scope)

- **Live Vodaka in-game hotpatch application, real renderer/input capture, real frame-time validation:** BLOCKED in this environment because no GTA VI game process is running and no authorized `VICEKIT_BRIDGE_ENDPOINT` is configured. The in-process harness (Vodaka semantic profile) exercises the same lifecycle end-to-end; a live run requires a running Vodaka session plus a bridge endpoint and is listed as manual/uncovered in the matrices.
- **Live Larp-City compatibility smoke:** SKIPPED on this machine (Larp-City not installed); harness Larp-City-profile compatibility smoke passed.
- **Coverage numbers by kit/dimension/priority** are in `coverage-report.md` (item-count based, bounded, not 100%).

## Disk artifacts

- Test temp directories live outside the repository (under the OS temp directory) and are cleaned up by each test harness/guard.
- The raw TAP capture for this run was parsed in the OS temp directory (outside the repository) and removed afterwards; only this summary is kept.

