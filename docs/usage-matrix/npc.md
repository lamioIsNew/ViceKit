# NPCKit Usage Matrix

> Enumerates 108 usage possibilities for `kits/npc/index.js` (NPCKit 0.1.0).
> Coverage is **bounded evidence** measured against the deterministic in-process harness — it does not claim complete coverage.

## Summary

| Metric | Value |
| --- | --- |
| Total matrix items | 108 |
| Automated (shared `matrix:<ID>` cases) | 91 (84.3%) |
| Manual (explicit steps, `manual:<ID>`) | 12 (11.1%) |
| Uncovered (explicit reason) | 5 (4.6%) |
| Priority mix | P0=26, P1=51, P2=31 |
| Dimensions covered | 27 |
| Hotpatch candidates exercised in matrix | 16 hotpatch=true items (config_hot, function_hook, memory_bytes, vtable, api_intercept) |

### By dimension

| Dimension | Items | Automated | Manual | Uncovered |
| --- | --- | --- | --- | --- |
| accessibility | 1 | 0 | 1 | 0 |
| boundary | 9 | 9 | 0 | 0 |
| compatibility | 5 | 3 | 1 | 1 |
| concurrency | 4 | 4 | 0 | 0 |
| disk | 4 | 4 | 0 | 0 |
| exception | 6 | 6 | 0 | 0 |
| hotpatch | 9 | 8 | 1 | 0 |
| input | 4 | 3 | 1 | 0 |
| lifecycle | 4 | 3 | 1 | 0 |
| localization | 2 | 1 | 1 | 0 |
| normal | 6 | 6 | 0 | 0 |
| pathfinding | 4 | 3 | 0 | 1 |
| performance | 3 | 2 | 1 | 0 |
| permission | 5 | 5 | 0 | 0 |
| physics | 3 | 3 | 0 | 0 |
| recovery | 4 | 3 | 1 | 0 |
| relationship | 4 | 3 | 0 | 1 |
| rendering | 1 | 0 | 0 | 1 |
| resolution_dpi | 1 | 0 | 1 | 0 |
| resource | 4 | 3 | 1 | 0 |
| rollback | 6 | 5 | 1 | 0 |
| sandbox | 4 | 4 | 0 | 0 |
| security | 5 | 5 | 0 | 0 |
| state_machine | 3 | 3 | 0 | 0 |
| streaming | 1 | 0 | 0 | 1 |
| timing | 3 | 3 | 0 | 0 |
| version | 3 | 2 | 1 | 0 |

## Coverage border

NPCKit coverage is bounded to the deterministic in-process RuntimeKernel harness: simulated NPC population, behaviour/state machine, linear waypoint paths, relationship events, damage/revive, permissions, write windows, probes, Luau sandbox calls and in-memory hotpatches (config, memory bytes, vtable, function hook, api intercept). Real crowd streaming, navmesh pathfinding, animation/voice/ragdoll rendering and live Vodaka/Larp-City process attach are explicitly uncovered or manual.

In scope (harness):

- State model: NPC spawn/despawn, order, `nextNpcId`, stats, bounded event log (`maxEvents`), runtime limits memory region.
- Methods: `npc.getState`, `npc.listNpcs`, `npc.getNpc`, `npc.getEvents`, `npc.getRuntimeMemory`, `npc.spawnNpc`, `npc.despawnNpc`, `npc.setBehavior`, `npc.setRelationship`, `npc.setPath`, `npc.advanceNpc`, `npc.triggerEvent`, `npc.damageNpc`, `npc.reviveNpc`, `npc.clearAllNpcs`.
- Behaviours/states (`idle|wander|patrol|follow|flee|combat|talk|scripted` mapped to `idle|walk|flee|combat|talk|scripted|dead`), linear waypoint movement, path completion and looping, flee direction from origin, combat facing origin.
- Relationship values (-100..100), groups (`civilian|gang|police|friend`), hostile flag, event effects for `greet|provoke|calm|alarm|talk_start|talk_end|combat_start|flee_start|scripted_start`.
- Permission checks (`npc.read`/`npc.write`), orchestrator write windows, stale read versions, idempotency, Luau sandbox calls and host permission denial.
- Hotpatch candidates: `npc.maxNpcs` (config_hot), `npc.speedScale` (function_hook on `npc.advanceNpc`), `npc.limits.config` (memory_bytes), `npc.behavior.dispatch` (vtable), `npc.getState` (api_intercept), plus rollback/auto-rollback.
- Vodaka (`vodaka-series-s`) and Larp-City (`larp-series-s`) harness profiles via `kit_sequence` params; disk guard cases.

Out of scope: real GTA VI crowd streaming/population density, engine navmesh pathfinding and obstacle avoidance, ped animation/voice/ragdoll/model rendering, real gamepad/IME/controller interaction mapping, localized dialogue/voice assets, assistive overlays tied to live rendering, live Vodaka/Larp-City process attach and live memory layout.

## Uncovered items and residual risks

| ID | Dimension | Priority | Scenario | Uncovered reason | Residual risk |
| --- | --- | --- | --- | --- | --- |
| NPC-COMPAT-005 | compatibility | P2 | Live Vodaka/Larp-City process attach for NPC hotpatch verification | Real live Vodaka/Larp-City attach requires a running game process and is not available in the deterministic harness; automated hotpatch tests target in-process simulated memory only. | Unverified in real game runtime; residual risk remains. |
| NPC-PATH-004 | pathfinding | P2 | Real navmesh pathfinding and obstacle avoidance | NPCKit only simulates linear waypoint interpolation; real navmesh generation, dynamic obstacle avoidance and crowd steering are live-engine subsystems not available in the harness. | Unverified in real game runtime; residual risk remains. |
| NPC-RELATION-004 | relationship | P2 | Continuous relationship decay over game time | relationshipDecay config key is reserved at default 0 and advanceNpc does not implement decay; verified only as existing config surface, not runtime decay behaviour. | Unverified in real game runtime; residual risk remains. |
| NPC-STREAMING-001 | streaming | P2 | Real crowd population streaming and density management | NPCKit manages an in-memory simulated population capped by maxNpcs; real GTA crowd streaming, density budgets and entity streaming are engine-side and unavailable in the harness. | Unverified in real game runtime; residual risk remains. |
| NPC-RENDERING-001 | rendering | P2 | Real ped animation, voice, ragdoll and model rendering | NPCKit models behaviours and states as data only; real animation clips, voice playback, ragdoll physics and ped rendering are not implemented or exercised. | Unverified in real game runtime; residual risk remains. |

Residual risks:

- **Harness only:** all automated NPC items execute against the deterministic in-process `RuntimeKernel`; they do not prove behaviour inside a live GTA VI/compatibility process.
- **Reserved config:** `relationshipDecay` defaults to `0.0` and `advanceNpc` does not decay relationships; `npc.limits.config` memory words are read by `getRuntimeMemory` but `spawnNpc` enforces the config override `maxNpcs` only (memory patch is observable through `getRuntimeMemory`).
- **Simple movement:** paths are linear waypoint interpolation without collision, navmesh, crowd avoidance, slopes or gravity; `waitUntilMs` is stored as `null` and not used by advance.
- **Spawn state mapping:** `follow` starts in `idle` when spawned without a path, whereas `setBehavior follow` maps to `walk` per contract; movement with an empty path performs no motion.
- **Event/behaviour coverage:** only the 9 documented events and 8 documented behaviours are modeled; real animation/audio/sound cues are absent.
- **Hotpatch scope:** memory/vtable patches target simulated in-process numbers/addresses, not real game memory; live attach and real anti-cheat/version drift remain unverified.
- **Profiles:** Vodaka and Larp-City items share the same kernel with only profile metadata differences; backend/renderer differences are not simulated.

## Manual items

| ID | Dimension | Priority | Scenario | Manual steps |
| --- | --- | --- | --- | --- |
| NPC-HOTPATCH-009 | hotpatch | P1 | config_hot precondition mismatch rejects apply without mutation | Create a patch config_hot target {kit:"npc",key:"maxNpcs"} original {value:99} patched {value:1} through discover/analyze/propose/approve. ; Call apply in an approved write window. ; Assert VK_E_PATCH_PRECONDITION and verify npc.spawnNpc still allows 16 NPCs. |
| NPC-ROLLBACK-006 | rollback | P2 | Hot-unload and crash recovery endSession roll back all active NPC patches | Apply a config_hot maxNpcs patch and verify spawn limit is 2. ; Call hotUnload(patchId) and confirm maxNpcs returns 16. ; Apply a memory_bytes patch, call endSession, and confirm getRuntimeMemory maxNpcs is 16. ; Export ledger and confirm active=false and replay_blocked=true. |
| NPC-PERFORMANCE-003 | performance | P2 | Live crowd of 200+ NPCs meets frame budget under real streaming | Attach runtime probes to npc.advance and npc.spawn in the live compatibility layer. ; Drive 200 NPC spawns and one advance tick per frame for 600 frames. ; Record frame time and compare with baseline; verify memory remains bounded. |
| NPC-RESOURCE-004 | resource | P2 | Long soak of 10000 spawn/despawn cycles does not leak state or handles | Run a script that spawns and despawns one NPC 10000 times through the command bus. ; Record process heap before and after and verify stats.despawned is 10000. ; Confirm order and npcs are empty and events length bounded. |
| NPC-COMPAT-004 | compatibility | P1 | Manual smoke of NPCKit API on live Vodaka compatibility session | Start the title under Vodaka and configure VICEKIT_BRIDGE_ENDPOINT. ; Attach a session with npc.read/npc.write and open a write window for npc. ; Run spawnNpc, advanceNpc, getState and despawnNpc and capture probe/log evidence. |
| NPC-INPUT-004 | input | P2 | Real gamepad/keyboard player interaction mapping to NPC events | Verify input mapping is not simulated by the harness (only event names are modeled). ; In live session press interact on a civilian and confirm greet/talk_start probe. ; Press attack/aim and confirm provoke probe and hostile flag. |
| NPC-RESOLUTION-001 | resolution_dpi | P2 | Crowd visibility and LOD culling at 1080p, 4K and high DPI | Run live harness at each resolution and DPI scale. ; Compare npc.getState counts and advance results across settings. ; Inspect visually that crowd LOD/culling is renderer-driven, not NPCKit-driven. |
| NPC-LOCALIZATION-002 | localization | P2 | Localized NPC dialogue, subtitles and voice lines | Switch game language between en-US, zh-CN and ar-SA. ; Trigger greet/provoke on an NPC and verify subtitle direction and voice localization. ; Confirm no localized dialogue strings are stored by NPCKit state. |
| NPC-ACCESSIBILITY-001 | accessibility | P2 | Assistive overlays consume stable NPC state and event names | Configure an assistive overlay that reads npc.getEvents and npc.getState. ; Trigger each documented event and confirm readable mapping for combat/flee/talk states. ; Verify no visual-only cues are required to interpret state transitions in harness. |
| NPC-VERSION-003 | version | P2 | Kit version 0.1.0 compatibility with future game/compat drift | Record game_version and profile from getState. ; Run spawn/getState/advance smoke calls and compare schema fields. ; Report any drift in memory region layout or schema fields. |
| NPC-LIFECYCLE-004 | lifecycle | P1 | Live bridge session disconnect and reconnect leaves NPCKit state consistent | Spawn an NPC in a live write window and note version. ; Detach/disconnect the runtime-agent session and attempt a write (expect failure). ; Reconnect and confirm npc.getState still lists the NPC and version is consistent. |
| NPC-RECOVERY-004 | recovery | P2 | Crash recovery restores active NPC hotpatches after simulated fault | Apply a config_hot maxNpcs patch and confirm spawn limit is 2. ; Trigger recoverAfterCrash and confirm it reports rolledBack 1. ; Verify getConfig maxNpcs 16, getRuntimeMemory maxNpcs 16 and vtable default. |

## Hotpatch candidates

| Candidate | patch_type | Target | Description | Matrix items |
| --- | --- | --- | --- | --- |
| npc.maxNpcs | config_hot | `{ kit: "npc", key: "maxNpcs" }` | Change the simulated crowd population cap (16 -> 2 verified). | NPC-HOTPATCH-001, NPC-ROLLBACK-001, NPC-HOTPATCH-009 |
| npc.speedScale | function_hook | `{ kit: "npc", method: "npc.advanceNpc", hook: "npc.speedScale" }` | Scale advanceNpc dtMs by params.scale (default 0.5); returns hook field. | NPC-HOTPATCH-003, NPC-ROLLBACK-004 |
| npc.limitsMemory | memory_bytes | `{ kit: "npc", region: "npc.limits.config", offset: 0 }` | Patch maxNpcs uint32 LE word 0x10 -> 0x08 in runtime memory. | NPC-HOTPATCH-004, NPC-ROLLBACK-002 |
| npc.behaviorDispatch | vtable | `{ kit: "npc", slot: "npc.behavior.dispatch" }` | Swap dispatch pointer 0x7ff600701000 -> 0x7ff600701100; getState reports alternate. | NPC-HOTPATCH-005, NPC-ROLLBACK-003 |
| npc.getStateIntercept | api_intercept | `{ kit: "npc", method: "npc.getState" }` | Tag or override getState result through kernel interceptor. | NPC-HOTPATCH-006, NPC-HOTPATCH-007, NPC-ROLLBACK-005 |
| (additional config_hot) | config_hot | `{ kit: "npc", key: "pathSpeed" / "maxEvents" / "defaultSpeed" }` | Additional config hotpatch cycles for timing, event retention and spawn defaults. | NPC-TIMING-002, NPC-HOTPATCH-002, NPC-HOTPATCH-008 |

## Full matrix table

| ID | Dimension | Priority | Status | Scenario | API refs | Test IDs | Hotpatch | Write window |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| NPC-NORMAL-001 | normal | P0 | automated | Fresh getState reports empty crowds, counters and default behaviour dispatch | npc.getState | matrix:NPC-NORMAL-001 | no | no |
| NPC-NORMAL-002 | normal | P0 | automated | spawnNpc with model only creates npc_1 with documented defaults | npc.spawnNpc, npc.getState | matrix:NPC-NORMAL-002 | no | yes |
| NPC-NORMAL-003 | normal | P0 | automated | spawnNpc with explicit id and all optional fields persists them | npc.spawnNpc, npc.getNpc | matrix:NPC-NORMAL-003 | no | yes |
| NPC-NORMAL-004 | normal | P0 | automated | despawnNpc removes an NPC and updates order and stats | npc.spawnNpc, npc.despawnNpc, npc.getState | matrix:NPC-NORMAL-004 | no | yes |
| NPC-NORMAL-005 | normal | P0 | automated | triggerEvent greet/provoke/calm/alarm adjusts relationship values | npc.triggerEvent, npc.getEvents | matrix:NPC-NORMAL-005 | no | yes |
| NPC-NORMAL-006 | normal | P1 | automated | getRuntimeMemory exposes limits region words and hex | npc.getRuntimeMemory | matrix:NPC-NORMAL-006 | no | no |
| NPC-BOUNDARY-001 | boundary | P1 | automated | Spawn accepts model length 64, role length 32, speed 0.1/10 and health 1 | npc.spawnNpc | matrix:NPC-BOUNDARY-001 | no | yes |
| NPC-BOUNDARY-002 | boundary | P0 | automated | Default maxNpcs 16 allows 16 spawns and rejects the 17th with NPC_LIMIT | npc.spawnNpc, npc.getState | matrix:NPC-BOUNDARY-002 | no | yes |
| NPC-BOUNDARY-003 | boundary | P1 | automated | setPath accepts exactly 64 waypoints and rejects 65 or empty arrays | npc.setPath | matrix:NPC-BOUNDARY-003 | no | yes |
| NPC-BOUNDARY-004 | boundary | P1 | automated | spawnNpc rejects patrol without path and malformed paths | npc.spawnNpc, npc.getState | matrix:NPC-BOUNDARY-004 | no | yes |
| NPC-BOUNDARY-005 | boundary | P1 | automated | Relationship bounds -100/100 accepted and out-of-range/non-integer rejected | npc.setRelationship, npc.getNpc | matrix:NPC-BOUNDARY-005 | no | yes |
| NPC-BOUNDARY-006 | boundary | P1 | automated | advanceNpc accepts dtMs 0 and 1000 and rejects -1 and 1001 | npc.spawnNpc, npc.advanceNpc | matrix:NPC-BOUNDARY-006 | no | yes |
| NPC-BOUNDARY-007 | boundary | P2 | automated | getEvents limit 0 returns empty and limit above maxEvents is rejected | npc.triggerEvent, npc.getEvents | matrix:NPC-BOUNDARY-007 | no | yes |
| NPC-BOUNDARY-008 | boundary | P1 | automated | reviveNpc accepts health 1 and 100 and rejects 0 and 101 | npc.reviveNpc, npc.damageNpc | matrix:NPC-BOUNDARY-008 | no | yes |
| NPC-BOUNDARY-009 | boundary | P2 | automated | reviveNpc rejects health 0 and 101 with NPC_ARG | npc.reviveNpc, npc.damageNpc | matrix:NPC-BOUNDARY-009 | no | yes |
| NPC-EXCEPTION-001 | exception | P0 | automated | spawnNpc rejects invalid model, id, position, speed, health and behaviour with NPC_ARG | npc.spawnNpc, npc.getState | matrix:NPC-EXCEPTION-001 | no | yes |
| NPC-EXCEPTION-002 | exception | P0 | automated | Duplicate explicit npcId fails with NPC_STATE without modifying the first NPC | npc.spawnNpc, npc.getNpc | matrix:NPC-EXCEPTION-002 | no | yes |
| NPC-EXCEPTION-003 | exception | P0 | automated | Missing npcId fails with NPC_NOT_FOUND across all NPC-targeted methods | npc.getNpc, npc.despawnNpc, npc.setBehavior, npc.setRelationship, npc.setPath, npc.advanceNpc, npc.triggerEvent, npc.damageNpc, npc.reviveNpc | matrix:NPC-EXCEPTION-003 | no | yes |
| NPC-EXCEPTION-004 | exception | P1 | automated | Unknown behaviour, event, relationship group and loop type fail with NPC_ARG | npc.setBehavior, npc.triggerEvent, npc.setRelationship, npc.setPath | matrix:NPC-EXCEPTION-004 | no | yes |
| NPC-EXCEPTION-005 | exception | P1 | automated | Dead NPCs reject setBehavior, setPath, triggerEvent, damage and second revive | npc.damageNpc, npc.setBehavior, npc.setPath, npc.triggerEvent, npc.reviveNpc | matrix:NPC-EXCEPTION-005 | no | yes |
| NPC-EXCEPTION-006 | exception | P1 | automated | Invalid damage amount and event limit errors are classified | npc.damageNpc, npc.getEvents | matrix:NPC-EXCEPTION-006 | no | yes |
| NPC-CONCURRENCY-001 | concurrency | P1 | automated | Eight parallel getState reads observe one consistent resource version | npc.getState | matrix:NPC-CONCURRENCY-001 | no | no |
| NPC-CONCURRENCY-002 | concurrency | P0 | automated | Five concurrent spawnNpc writes serialize and bump version five times | npc.spawnNpc | matrix:NPC-CONCURRENCY-002 | no | yes |
| NPC-CONCURRENCY-003 | concurrency | P1 | automated | Duplicate idempotency key spawnNpc executes once | npc.spawnNpc | matrix:NPC-CONCURRENCY-003 | no | yes |
| NPC-CONCURRENCY-004 | concurrency | P1 | automated | Stale read_version after a spawn is rejected with READ_VERSION | npc.getState, npc.spawnNpc | matrix:NPC-CONCURRENCY-004 | no | yes |
| NPC-TIMING-001 | timing | P1 | automated | Small partial dtMs advances accumulate along a path | npc.spawnNpc, npc.advanceNpc | matrix:NPC-TIMING-001 | no | yes |
| NPC-TIMING-002 | timing | P2 | automated | config_hot pathSpeed doubles per-step movement and rollback restores base timing | npc.spawnNpc, npc.advanceNpc | matrix:NPC-TIMING-002 | yes | yes |
| NPC-TIMING-003 | timing | P2 | automated | advanceNpc at dtMs 1000 maximum step reaches a waypoint exactly when within tolerance | npc.spawnNpc, npc.advanceNpc | matrix:NPC-TIMING-003 | no | yes |
| NPC-PERMISSION-001 | permission | P0 | automated | Read session with npc.read can call read methods | npc.getState, npc.listNpcs, npc.getRuntimeMemory | matrix:NPC-PERMISSION-001 | no | no |
| NPC-PERMISSION-002 | permission | P0 | automated | Read-only session cannot spawnNpc (permission denied) | npc.spawnNpc | matrix:NPC-PERMISSION-002 | no | no |
| NPC-PERMISSION-003 | permission | P0 | automated | Session with npc.write but no write window is rejected with WRITE_WINDOW | npc.spawnNpc | matrix:NPC-PERMISSION-003 | no | no |
| NPC-PERMISSION-004 | permission | P1 | automated | Session without npc.read cannot read NPC state | npc.getState, npc.listNpcs | matrix:NPC-PERMISSION-004 | no | no |
| NPC-PERMISSION-005 | permission | P1 | automated | Write with npc.write permission inside approved window succeeds and bumps version once | npc.spawnNpc, npc.setRelationship, npc.getState | matrix:NPC-PERMISSION-005 | no | yes |
| NPC-SANDBOX-001 | sandbox | P0 | automated | Luau sandbox with npc.read can call NPCKit.getState | npc.getState | matrix:NPC-SANDBOX-001 | no | no |
| NPC-SANDBOX-002 | sandbox | P0 | automated | Luau sandbox without write permission cannot spawnNpc | npc.spawnNpc | matrix:NPC-SANDBOX-002 | no | no |
| NPC-SANDBOX-003 | sandbox | P1 | automated | Luau sandbox with write window can spawnNpc and returns id | npc.spawnNpc | matrix:NPC-SANDBOX-003 | no | yes |
| NPC-SANDBOX-004 | sandbox | P1 | automated | Luau sandbox can triggerEvent and read getEvents within grants | npc.spawnNpc, npc.triggerEvent, npc.getEvents | matrix:NPC-SANDBOX-004 | no | yes |
| NPC-HOTPATCH-001 | hotpatch | P0 | automated | config_hot maxNpcs 16 -> 2 limits spawns and rollback restores the cap | npc.spawnNpc | matrix:NPC-HOTPATCH-001 | yes | yes |
| NPC-HOTPATCH-002 | hotpatch | P1 | automated | config_hot maxEvents 100 -> 2 trims event log and rollback restores retention | npc.triggerEvent, npc.getEvents | matrix:NPC-HOTPATCH-002 | yes | yes |
| NPC-HOTPATCH-003 | hotpatch | P0 | automated | function_hook npc.speedScale scales advanceNpc dtMs by 0.5 and rollback restores base | npc.advanceNpc | matrix:NPC-HOTPATCH-003 | yes | yes |
| NPC-HOTPATCH-004 | hotpatch | P0 | automated | memory_bytes patches maxNpcs word 16 -> 8 and rollback restores bytes | npc.getRuntimeMemory | matrix:NPC-HOTPATCH-004 | yes | yes |
| NPC-HOTPATCH-005 | hotpatch | P0 | automated | vtable npc.behavior.dispatch alternate pointer switches getState behaviorDispatch | npc.getState | matrix:NPC-HOTPATCH-005 | yes | yes |
| NPC-HOTPATCH-006 | hotpatch | P0 | automated | api_intercept tag mode adds intercepted field to getState | npc.getState | matrix:NPC-HOTPATCH-006 | yes | yes |
| NPC-HOTPATCH-007 | hotpatch | P1 | automated | api_intercept override replaces getState result and rollback restores it | npc.getState | matrix:NPC-HOTPATCH-007 | yes | yes |
| NPC-HOTPATCH-008 | hotpatch | P2 | automated | config_hot defaultSpeed 1.4 -> 3 changes spawned default speed and rollback restores 1.4 | npc.spawnNpc | matrix:NPC-HOTPATCH-008 | yes | yes |
| NPC-HOTPATCH-009 | hotpatch | P1 | manual | config_hot precondition mismatch rejects apply without mutation | npc.spawnNpc | manual:NPC-HOTPATCH-009 | yes | yes |
| NPC-ROLLBACK-001 | rollback | P0 | automated | Failed verification auto-rolls back config_hot maxNpcs patch | npc.spawnNpc | matrix:NPC-ROLLBACK-001 | yes | yes |
| NPC-ROLLBACK-002 | rollback | P1 | automated | memory_bytes rollback restores maxNpcs 16 hex | npc.getRuntimeMemory | matrix:NPC-ROLLBACK-002 | yes | yes |
| NPC-ROLLBACK-003 | rollback | P1 | automated | vtable rollback restores default behaviour dispatch | npc.getState | matrix:NPC-ROLLBACK-003 | yes | yes |
| NPC-ROLLBACK-004 | rollback | P1 | automated | function_hook speedScale rollback restores unscaled advanceNpc | npc.advanceNpc | matrix:NPC-ROLLBACK-004 | yes | yes |
| NPC-ROLLBACK-005 | rollback | P1 | automated | api_intercept tag rollback removes intercepted field | npc.getState | matrix:NPC-ROLLBACK-005 | yes | yes |
| NPC-ROLLBACK-006 | rollback | P2 | manual | Hot-unload and crash recovery endSession roll back all active NPC patches | npc.getState, npc.spawnNpc | manual:NPC-ROLLBACK-006 | no | yes |
| NPC-PERFORMANCE-001 | performance | P2 | automated | Full crowd of 16 NPCs advances one tick within harness budget | npc.spawnNpc, npc.advanceNpc, npc.getState | matrix:NPC-PERFORMANCE-001 | no | yes |
| NPC-PERFORMANCE-002 | performance | P2 | automated | 64-waypoint looping path advances without degradation | npc.setPath, npc.advanceNpc | matrix:NPC-PERFORMANCE-002 | no | yes |
| NPC-PERFORMANCE-003 | performance | P2 | manual | Live crowd of 200+ NPCs meets frame budget under real streaming | npc.getState, npc.advanceNpc | manual:NPC-PERFORMANCE-003 | no | yes |
| NPC-RESOURCE-001 | resource | P1 | automated | clearAllNpcs removes every NPC and reports removed count | npc.spawnNpc, npc.clearAllNpcs, npc.getState | matrix:NPC-RESOURCE-001 | no | yes |
| NPC-RESOURCE-002 | resource | P2 | automated | Despawn frees limit slots for further spawns while nextNpcId keeps increasing | npc.spawnNpc, npc.despawnNpc, npc.getState | matrix:NPC-RESOURCE-002 | no | yes |
| NPC-RESOURCE-003 | resource | P2 | automated | Memory region is exactly 16 bytes and tracks config defaults | npc.getRuntimeMemory | matrix:NPC-RESOURCE-003 | no | no |
| NPC-RESOURCE-004 | resource | P2 | manual | Long soak of 10000 spawn/despawn cycles does not leak state or handles | npc.spawnNpc, npc.despawnNpc, npc.getState | manual:NPC-RESOURCE-004 | no | yes |
| NPC-DISK-001 | disk | P1 | automated | Full memory dump snapshot is denied by disk guard | npc.getState | matrix:NPC-DISK-001 | no | no |
| NPC-DISK-002 | disk | P1 | automated | Oversized snapshot spill for npc kit is denied with SNAPSHOT_DENIED | npc.getState | matrix:NPC-DISK-002 | no | no |
| NPC-DISK-003 | disk | P1 | automated | Artifact writes for NPC evidence respect disk budget | npc.getState | matrix:NPC-DISK-003 | no | no |
| NPC-DISK-004 | disk | P2 | automated | NPC trace/log rotation keeps bounded log files | npc.getState | matrix:NPC-DISK-004 | no | no |
| NPC-COMPAT-001 | compatibility | P1 | automated | Vodaka profile spawns and advances NPC with vodaka-series-s profile | npc.spawnNpc, npc.advanceNpc, npc.getState | matrix:NPC-COMPAT-001 | no | yes |
| NPC-COMPAT-002 | compatibility | P1 | automated | Larp-City profile spawns and advances NPC with larp-series-s profile | npc.spawnNpc, npc.advanceNpc, npc.getState | matrix:NPC-COMPAT-002 | no | yes |
| NPC-COMPAT-003 | compatibility | P2 | automated | Larp-City read-only getState matches default dispatch mode | npc.getState | matrix:NPC-COMPAT-003 | no | no |
| NPC-COMPAT-004 | compatibility | P1 | manual | Manual smoke of NPCKit API on live Vodaka compatibility session | npc.getState, npc.spawnNpc, npc.advanceNpc, npc.despawnNpc | manual:NPC-COMPAT-004 | no | yes |
| NPC-COMPAT-005 | compatibility | P2 | uncovered | Live Vodaka/Larp-City process attach for NPC hotpatch verification | npc.getState | — | yes | yes |
| NPC-INPUT-001 | input | P1 | automated | Unicode model, role and event payload are stored verbatim | npc.spawnNpc, npc.triggerEvent, npc.getEvents | matrix:NPC-INPUT-001 | no | yes |
| NPC-INPUT-002 | input | P1 | automated | Malformed argument types are rejected with ARG or NPC_PATH | npc.spawnNpc, npc.setPath, npc.triggerEvent, npc.getState | matrix:NPC-INPUT-002 | no | yes |
| NPC-INPUT-003 | input | P2 | automated | Arbitrary event data object is persisted in the event log | npc.triggerEvent, npc.getEvents, npc.getNpc | matrix:NPC-INPUT-003 | no | yes |
| NPC-INPUT-004 | input | P2 | manual | Real gamepad/keyboard player interaction mapping to NPC events | npc.triggerEvent | manual:NPC-INPUT-004 | no | yes |
| NPC-RESOLUTION-001 | resolution_dpi | P2 | manual | Crowd visibility and LOD culling at 1080p, 4K and high DPI | npc.getState, npc.listNpcs | manual:NPC-RESOLUTION-001 | no | no |
| NPC-LOCALIZATION-001 | localization | P2 | automated | Event metadata preserves locale tag and localized note | npc.triggerEvent, npc.getEvents | matrix:NPC-LOCALIZATION-001 | no | yes |
| NPC-LOCALIZATION-002 | localization | P2 | manual | Localized NPC dialogue, subtitles and voice lines | npc.triggerEvent, npc.getEvents | manual:NPC-LOCALIZATION-002 | no | no |
| NPC-ACCESSIBILITY-001 | accessibility | P2 | manual | Assistive overlays consume stable NPC state and event names | npc.getState, npc.getEvents | manual:NPC-ACCESSIBILITY-001 | no | no |
| NPC-VERSION-001 | version | P1 | automated | Resource version starts at 1 and bumps exactly once per successful write | npc.getState, npc.spawnNpc, npc.setRelationship | matrix:NPC-VERSION-001 | no | yes |
| NPC-VERSION-002 | version | P2 | automated | Dead advanceNpc returns unchanged without resource version increment | npc.advanceNpc, npc.damageNpc, npc.getState | matrix:NPC-VERSION-002 | no | yes |
| NPC-VERSION-003 | version | P2 | manual | Kit version 0.1.0 compatibility with future game/compat drift | npc.getState, npc.getRuntimeMemory | manual:NPC-VERSION-003 | no | no |
| NPC-LIFECYCLE-001 | lifecycle | P0 | automated | Full lifecycle spawn -> path -> advance -> damage -> dead -> revive | npc.spawnNpc, npc.setPath, npc.advanceNpc, npc.damageNpc, npc.reviveNpc, npc.getState | matrix:NPC-LIFECYCLE-001 | no | yes |
| NPC-LIFECYCLE-002 | lifecycle | P1 | automated | Despawn allows respawn with next auto id npc_2 | npc.spawnNpc, npc.despawnNpc, npc.getState | matrix:NPC-LIFECYCLE-002 | no | yes |
| NPC-LIFECYCLE-003 | lifecycle | P1 | automated | clearAllNpcs preserves nextNpcId, event counters and stats | npc.spawnNpc, npc.triggerEvent, npc.clearAllNpcs, npc.getState | matrix:NPC-LIFECYCLE-003 | no | yes |
| NPC-LIFECYCLE-004 | lifecycle | P1 | manual | Live bridge session disconnect and reconnect leaves NPCKit state consistent | npc.getState, npc.spawnNpc, npc.despawnNpc | manual:NPC-LIFECYCLE-004 | no | yes |
| NPC-STATE-001 | state_machine | P1 | automated | talk_end outside talk logs event without changing state | npc.triggerEvent, npc.getState | matrix:NPC-STATE-001 | no | yes |
| NPC-STATE-002 | state_machine | P1 | automated | Non-lethal damage keeps combat and scripted behaviours unchanged | npc.spawnNpc, npc.damageNpc, npc.triggerEvent | matrix:NPC-STATE-002 | no | yes |
| NPC-STATE-003 | state_machine | P1 | automated | Non-lethal damage on talk NPC switches to flee and lowers relationship | npc.spawnNpc, npc.damageNpc, npc.getNpc | matrix:NPC-STATE-003 | no | yes |
| NPC-PATH-001 | pathfinding | P0 | automated | setPath resets pathIndex and state to walk even when behaviour was idle | npc.setPath, npc.advanceNpc, npc.getNpc | matrix:NPC-PATH-001 | no | yes |
| NPC-PATH-002 | pathfinding | P0 | automated | Non-looping path completion clears path and sets state idle | npc.spawnNpc, npc.advanceNpc, npc.getNpc | matrix:NPC-PATH-002 | no | yes |
| NPC-PATH-003 | pathfinding | P1 | automated | Looping path wraps pathIndex to zero after last waypoint | npc.setPath, npc.advanceNpc | matrix:NPC-PATH-003 | no | yes |
| NPC-PATH-004 | pathfinding | P2 | uncovered | Real navmesh pathfinding and obstacle avoidance | npc.setPath, npc.advanceNpc | — | no | no |
| NPC-RELATION-001 | relationship | P0 | automated | setRelationship updates only provided fields and validates each field | npc.setRelationship, npc.getNpc | matrix:NPC-RELATION-001 | no | yes |
| NPC-RELATION-002 | relationship | P1 | automated | Relationship values clamp at 100 and -100 across events | npc.setRelationship, npc.triggerEvent, npc.getNpc | matrix:NPC-RELATION-002 | no | yes |
| NPC-RELATION-003 | relationship | P1 | automated | calm clears hostile only when value reaches -20 or above | npc.spawnNpc, npc.setRelationship, npc.triggerEvent | matrix:NPC-RELATION-003 | no | yes |
| NPC-RELATION-004 | relationship | P2 | uncovered | Continuous relationship decay over game time | npc.advanceNpc, npc.setRelationship | — | no | no |
| NPC-PHYSICS-001 | physics | P1 | automated | advanceNpc integrates speed * dtSec along path segments | npc.spawnNpc, npc.advanceNpc | matrix:NPC-PHYSICS-001 | no | yes |
| NPC-PHYSICS-002 | physics | P1 | automated | Combat behaviour faces origin without moving | npc.spawnNpc, npc.advanceNpc, npc.getNpc | matrix:NPC-PHYSICS-002 | no | yes |
| NPC-PHYSICS-003 | physics | P2 | automated | Flee at origin uses +x direction and scales with speed | npc.spawnNpc, npc.advanceNpc | matrix:NPC-PHYSICS-003 | no | yes |
| NPC-SECURITY-001 | security | P0 | automated | Read session cannot invoke write API | npc.spawnNpc, npc.clearAllNpcs | matrix:NPC-SECURITY-001 | no | no |
| NPC-SECURITY-002 | security | P1 | automated | Write permission without write window cannot mutate NPC state | npc.spawnNpc | matrix:NPC-SECURITY-002 | no | no |
| NPC-SECURITY-003 | security | P1 | automated | Rejected writes do not bump resource version | npc.spawnNpc, npc.getState | matrix:NPC-SECURITY-003 | no | yes |
| NPC-SECURITY-004 | security | P1 | automated | Luau sandbox cannot bypass npc.write permission | npc.spawnNpc | matrix:NPC-SECURITY-004 | no | no |
| NPC-SECURITY-005 | security | P2 | automated | Model and role strings are treated as inert data | npc.spawnNpc, npc.getNpc | matrix:NPC-SECURITY-005 | no | yes |
| NPC-RECOVERY-001 | recovery | P1 | automated | reviveNpc restores dead NPC to idle with default health 50 | npc.spawnNpc, npc.damageNpc, npc.reviveNpc | matrix:NPC-RECOVERY-001 | no | yes |
| NPC-RECOVERY-002 | recovery | P1 | automated | clearAllNpcs recovers from maxNpcs limit and allows spawning again | npc.spawnNpc, npc.clearAllNpcs, npc.getState | matrix:NPC-RECOVERY-002 | no | yes |
| NPC-RECOVERY-003 | recovery | P2 | automated | Dead NPC advance returns unchanged and can be revived afterwards | npc.damageNpc, npc.advanceNpc, npc.reviveNpc | matrix:NPC-RECOVERY-003 | no | yes |
| NPC-RECOVERY-004 | recovery | P2 | manual | Crash recovery restores active NPC hotpatches after simulated fault | npc.getState, npc.spawnNpc, npc.getRuntimeMemory | manual:NPC-RECOVERY-004 | no | yes |
| NPC-STREAMING-001 | streaming | P2 | uncovered | Real crowd population streaming and density management | npc.spawnNpc, npc.listNpcs | — | no | no |
| NPC-RENDERING-001 | rendering | P2 | uncovered | Real ped animation, voice, ragdoll and model rendering | npc.spawnNpc, npc.setBehavior, npc.triggerEvent | — | no | no |
