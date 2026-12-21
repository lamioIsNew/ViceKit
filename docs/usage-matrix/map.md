# MapKit Usage-Possibility Matrix

Machine-readable source: `docs/usage-matrix/map.json` (schema `sdk/schema/usage-matrix.schema.json`, schema_version `1.0`).
Kit source: `kits/map/index.js` (v0.1.0). Luau binding: `sdk/luau/mapkit.luau`.

## Overview

- **Total items:** 90
- **Automated:** 76
- **Manual:** 11
- **Uncovered:** 3 (explicit reason and residual risk)
- **Border:** Covers the deterministic in-process MapKit simulator: seeded landmarks, custom points, order blips with expiry and menu entries, destination/route math, E-key interaction menu, hotpatch surfaces, permissions, sandbox, concurrency and disk guard. Excludes real game radar/GPU rendering, live input hardware and anti-cheat behaviour.

## Coverage by dimension

| Dimension | Automated | Manual | Uncovered | Total |
|---|---:|---:|---:|---:|
| normal | 9 | 0 | 0 | 9 |
| boundary | 7 | 0 | 0 | 7 |
| exception | 8 | 0 | 0 | 8 |
| concurrency | 4 | 0 | 0 | 4 |
| timing | 3 | 0 | 0 | 3 |
| permission | 4 | 0 | 0 | 4 |
| sandbox | 3 | 0 | 0 | 3 |
| hotpatch | 5 | 0 | 0 | 5 |
| rollback | 3 | 0 | 0 | 3 |
| performance | 0 | 2 | 1 | 3 |
| resource | 3 | 1 | 0 | 4 |
| disk | 3 | 0 | 0 | 3 |
| compatibility | 3 | 1 | 0 | 4 |
| input | 3 | 1 | 0 | 4 |
| resolution_dpi | 1 | 1 | 1 | 3 |
| localization | 2 | 1 | 0 | 3 |
| accessibility | 1 | 1 | 1 | 3 |
| version | 2 | 1 | 0 | 3 |
| lifecycle | 3 | 0 | 0 | 3 |
| state_machine | 4 | 0 | 0 | 4 |
| security | 2 | 1 | 0 | 3 |
| recovery | 3 | 1 | 0 | 4 |

## Hotpatch candidate map

All five candidates declared in `kits/map/index.js` are exercised by `hotpatch_cycle` matrix items (apply, idempotent re-apply, effect assertion, auto-rollback and explicit rollback).

| Candidate id | Patch type | Target |
|---|---|---|
| `MAP-HOTPATCH-001` | `config_hot` | `{"kit": "map", "key": "interactionRadiusM"}` |
| `MAP-HOTPATCH-002` | `function_hook` | `{"kit": "map", "method": "map.getRoute", "hook": "map.routeSpeed"}` |
| `MAP-HOTPATCH-003` | `memory_bytes` | `{"kit": "map", "region": "map.render.config", "offset": 0}` |
| `MAP-HOTPATCH-004` | `vtable` | `{"kit": "map", "slot": "map.blip.dispatch"}` |
| `MAP-HOTPATCH-005` | `api_intercept` | `{"kit": "map", "method": "map.getState"}` |

## Uncovered items

| ID | Dimension | Scenario | Reason | Residual risk |
|---|---|---|---|---|
| MAP-PERFORMANCE-003 | performance | Frame-time impact of 64 simultaneous blips on real renderer | No real GPU renderer or frame capture is available in the offline harness. | Unverified in automated harness. |
| MAP-RESOLUTION-003 | resolution_dpi | Real minimap radar projection at non-16:9 aspect ratios | Blip positions are simulated in world coordinates; no GPU map projection exists offline. | Unverified in automated harness. |
| MAP-ACCESSIBILITY-003 | accessibility | Screen-reader announcement of MapKit menu entries | No accessibility tree/OS screen reader bridge exists in the offline harness. | Unverified in automated harness. |

## Manual items

| ID | Dimension | Scenario | Manual steps |
|---|---|---|---|
| MAP-PERFORMANCE-001 | performance | Measure MapKit E-menu open latency at a crowded pickup point on live hardware | Open the phone/pickup area with 20 blips and 5 points nearby and time 100 E presses; record p95 in the local report. |
| MAP-PERFORMANCE-002 | performance | Measure route recomputation frequency during high-speed driving | Drive at top speed with an active destination and observe getRoute/ETA cadence for 60 seconds. |
| MAP-RESOURCE-004 | resource | Observe long-session point/blip memory growth on real hardware | Keep a 2-hour session with repeated order add/remove cycles and check process memory every 15 minutes. |
| MAP-COMPAT-004 | compatibility | Smoke MapKit against a live Larp-City session | Run the order pickup flow on the live title and capture a screenshot with the navigation menu visible. |
| MAP-INPUT-004 | input | Gamepad/keyboard E mapping on real input hardware | Drive to the pickup blip on live hardware, press E and choose with the d-pad/keyboard. |
| MAP-RESOLUTION-002 | resolution_dpi | Map blip icon scaling at 4K and ultrawide resolutions | Open the map at 3840x2160 and 5120x2160 and confirm blip scale and menu hit targets. |
| MAP-LOCALIZATION-003 | localization | Right-to-left and CJK font rendering in live map menu | Run the live overlay with zh-CN and ar-SA labels and inspect rendering. |
| MAP-ACCESSIBILITY-002 | accessibility | High-contrast blip colors and menu readability for low-vision players | Inspect blip contrast on the live minimap and menu at 200% HUD scale. |
| MAP-VERSION-003 | version | Pin a live session and verify MapKit API version 0.1.0 matches the package | Inspect the live module manifest and API version string. |
| MAP-SECURITY-003 | security | Live input injection and tampered bridge payloads against MapKit | Attempt malformed host calls and out-of-range coordinates on a live session and verify errors are contained. |
| MAP-RECOVERY-004 | recovery | Reload/hot-unload the MapKit module mid-order and confirm state cleanup | Unload the module during an active destination on live hardware and verify no stale blips remain after reload. |

## Residual risk statement

Automated items run against the deterministic in-process harness only; live engine/GPU/input/anti-cheat behaviour remains manual or uncovered. ViceKit does not claim 100% coverage.
