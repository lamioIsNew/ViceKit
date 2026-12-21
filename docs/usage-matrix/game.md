# GameKit Usage-Possibility Matrix

Machine-readable source: `docs/usage-matrix/game.json` (schema `sdk/schema/usage-matrix.schema.json`, schema_version `1.0`).
Kit source: `kits/game/index.js` (v0.1.0). Luau binding: `sdk/luau/gamekit.luau`.

## Overview

- **Total items:** 94
- **Automated:** 80
- **Manual:** 11
- **Uncovered:** 3 (explicit reason and residual risk)
- **Border:** Covers the deterministic in-process GameKit simulator: clock/day rollover, BuckMe/Cash accounts, registration fee 2-5% with automatic keys, wanted/crime memory, airport weapon and owned-aircraft exemptions, weapon/armor inventory, subtitles, Accept(SPACE)/Decline(R) prompts, property ledger, hotpatch surfaces, permissions, sandbox, concurrency and disk guard. Excludes real engine HUD rendering, live wallet/native memory and anti-cheat behaviour.

## Coverage by dimension

| Dimension | Automated | Manual | Uncovered | Total |
|---|---:|---:|---:|---:|
| normal | 13 | 0 | 0 | 13 |
| boundary | 8 | 0 | 0 | 8 |
| exception | 7 | 0 | 0 | 7 |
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

All five candidates declared in `kits/game/index.js` are exercised by `hotpatch_cycle` matrix items (apply, idempotent re-apply, effect assertion, auto-rollback and explicit rollback).

| Candidate id | Patch type | Target |
|---|---|---|
| `GAME-HOTPATCH-001` | `config_hot` | `{"kit": "game", "key": "registrationFeeBps"}` |
| `GAME-HOTPATCH-002` | `function_hook` | `{"kit": "game", "method": "game.computeRegistrationFee", "hook": "game.feeRate"}` |
| `GAME-HOTPATCH-003` | `memory_bytes` | `{"kit": "game", "region": "game.economy.config", "offset": 0}` |
| `GAME-HOTPATCH-004` | `vtable` | `{"kit": "game", "slot": "game.law.dispatch"}` |
| `GAME-HOTPATCH-005` | `api_intercept` | `{"kit": "game", "method": "game.getState"}` |

## Uncovered items

| ID | Dimension | Scenario | Reason | Residual risk |
|---|---|---|---|---|
| GAME-PERFORMANCE-003 | performance | Frame-time cost of real subtitle/HUD rendering in-engine | GameKit stores subtitle/prompt text; in-engine rendering performance is outside the offline harness. | Unverified in automated harness. |
| GAME-RESOLUTION-003 | resolution_dpi | Engine subtitle safe-area behavior on ultrawide displays | GameKit only stores subtitle/prompt state; real safe-area rendering is outside the harness. | Unverified in automated harness. |
| GAME-ACCESSIBILITY-003 | accessibility | Screen reader narration of subtitles and prompts | No OS accessibility bridge exists in the offline harness. | Unverified in automated harness. |

## Manual items

| ID | Dimension | Scenario | Manual steps |
|---|---|---|---|
| GAME-PERFORMANCE-001 | performance | Measure GameKit debit/register latency in a live purchase loop | Run 200 purchase/register cycles in the live runtime and record p95 latency. |
| GAME-PERFORMANCE-002 | performance | Measure GameKit prompt render/callback latency on live HUD | Trigger the Accept/Decline prompt in the live game and measure input-to-response time. |
| GAME-RESOURCE-004 | resource | Long-session GameKit ledger memory growth under repeated purchases | Run 500 purchases/prompts over two hours and record process memory growth. |
| GAME-COMPAT-004 | compatibility | Smoke GameKit wallet, subtitle and prompt on a live Larp-City session | Run the weapon handover dialogue on the live title and verify the exact subtitle and Accept/Decline prompt. |
| GAME-INPUT-004 | input | Physical SPACE and R key presses on live hardware | Drive to the military base NPC and press physical SPACE/R to accept and decline the weapon offer. |
| GAME-RESOLUTION-002 | resolution_dpi | Subtitle and prompt box legibility at 720p, 1080p, 1440p and 4K | Trigger the weapon dialogue at each resolution and capture screenshots. |
| GAME-LOCALIZATION-003 | localization | Right-to-left subtitle/prompt layout on live HUD | Show the weapon dialogue in ar-SA/he-IL locales and inspect layout. |
| GAME-ACCESSIBILITY-002 | accessibility | Subtitle contrast and prompt readability with color-vision deficiency | Inspect the dialogue box under live HUD color settings and high-contrast mode. |
| GAME-VERSION-003 | version | Confirm GameKit API version 0.1.0 and permission catalog on a live deployment | Inspect the loaded module manifest and granted permissions. |
| GAME-SECURITY-003 | security | Live GameKit wallet tampering attempt via malformed bridge calls | Send malformed debit payloads to a live session and verify rejection without balance changes. |
| GAME-RECOVERY-004 | recovery | Reload GameKit after abrupt live script unload and verify no stale prompts remain | Unload/reload the module mid-prompt and confirm historical state and cleanup behavior. |

## Residual risk statement

Automated items run against the deterministic in-process harness only; live engine/GPU/input/anti-cheat behaviour remains manual or uncovered. ViceKit does not claim 100% coverage.
