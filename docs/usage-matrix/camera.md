# CameraKit Usage Matrix

- Kit: `camera` v0.1.0
- Schema version: `1.0`
- Items: **101**
- Coverage: **76 automated (75.2%)**, **15 manual**, **10 uncovered** (not 100%)
- Priority mix: P0=25, P1=48, P2=28

## Coverage border

Automated only through documented cases: kit_sequence (including Vodaka/Larp-City profiles), hotpatch_cycle (config_hot/function_hook/memory_bytes/vtable/api_intercept), sandbox_luau, concurrency and disk_guard. CameraKit is a simulated runtime kit: no real GPU, display, controller/IME, or live game/anti-cheat attach is executed by automated items.

Automated items are defined against the documented automation DSL and executed by the shared data-driven runner (`tests/usage-matrix/matrix-items.test.js` -> `tests/helpers/matrix-cases.js`); see `docs/test-report.md` for the real run results. Schema validation uses `core/schema/validator.js`. Automated execution still targets the harness only and does not claim live-game coverage.

## Summary by dimension

| Dimension | Total | Automated | Manual | Uncovered |
|---|---:|---:|---:|---:|
| accessibility | 3 | 1 | 1 | 1 |
| boundary | 5 | 5 | 0 | 0 |
| compatibility | 4 | 3 | 1 | 0 |
| concurrency | 5 | 4 | 1 | 0 |
| disk | 5 | 4 | 0 | 1 |
| exception | 5 | 5 | 0 | 0 |
| hotpatch | 5 | 5 | 0 | 0 |
| input | 4 | 3 | 1 | 0 |
| lifecycle | 4 | 2 | 1 | 1 |
| localization | 3 | 1 | 1 | 1 |
| normal | 7 | 7 | 0 | 0 |
| performance | 4 | 2 | 1 | 1 |
| permission | 5 | 4 | 1 | 0 |
| recovery | 3 | 2 | 1 | 0 |
| rendering | 4 | 2 | 1 | 1 |
| resolution_dpi | 4 | 2 | 1 | 1 |
| resource | 4 | 2 | 1 | 1 |
| rollback | 5 | 5 | 0 | 0 |
| sandbox | 5 | 4 | 0 | 1 |
| security | 4 | 3 | 1 | 0 |
| state_machine | 5 | 5 | 0 | 0 |
| timing | 4 | 3 | 1 | 0 |
| version | 4 | 2 | 1 | 1 |

## Summary by priority

| Priority | Count |
|---|---:|
| P0 | 25 |
| P1 | 48 |
| P2 | 28 |

## Uncovered items

| ID | Scenario | Reason | Impact | Workaround | Residual risk |
|---|---|---|---|---|---|
| CAMERA-SANDBOX-005 | Luau VM escape or host filesystem access through camera APIs | CameraKit only returns JSON state; VM/host sandbox escape hardening belongs to the Luau host and package loader test suites, not this kit matrix. | CameraKit exposes no filesystem/native handles; sandbox VM blocks escape attempts | Destroy VM session; no camera state change. | A native Luau host escape would bypass kit-level permissions and is not tested here. |
| CAMERA-PERFORMANCE-004 | GPU frame time impact of DOF, postFx and 4K output | CameraKit only mutates simulated configuration fields; it never touches a real GPU render pipeline or presents frames. | GPU frame time stays within target budget | Disable DOF/postFx and restore 1920x1080 output through a write window. | Real GPU cost of DOF/postFx/resolution changes is unmeasured. |
| CAMERA-RESOURCE-004 | Camera texture/streaming handle cleanup on reset | CameraKit state contains no real GPU/resource handles; CameraKit only resets plain JSON state, so handle cleanup cannot be exercised. | all GPU/render handles are released with no leak count | Reset state; nothing to release in simulation. | A future live bridge that attaches real render handles would need its own resource-leak tests. |
| CAMERA-DISK-005 | Camera photo/screenshot capture persistence to disk | CameraKit has no capture/screenshot API and never writes camera-owned files; persistence belongs to PhoneKit photos/artifact store and is not implemented here. | Capture artifacts are bounded, hashed, and rotated under disk budget | No capture files produced by this kit. | If a future capture API is added, artifact budget and path safety tests must be added. |
| CAMERA-RESOLUTION-004 | Per-monitor DPI awareness and dynamic resolution scaling | CameraKit models resolution as a validated string and aspect enum only; it has no real viewport, swapchain or per-monitor DPI awareness. | camera render targets rescale without blur or misplaced HUD | Reset output to 1920x1080 16:9. | Real OS DPI and swapchain handling is untested by this kit matrix. |
| CAMERA-LOCALIZATION-003 | Locale-specific decimal formatting of FOV/DOF values | CameraKit keeps all values numeric and has no locale formatting layer; UI formatting belongs to a separate HUD component. | Displayed values use locale formatting while state remains numeric | No state change; values remain numeric. | A UI layer might reintroduce parsing/formatting bugs not covered by CameraKit tests. |
| CAMERA-ACCESSIBILITY-003 | High-contrast photo mode HUD and colorblind-safe framing guides | CameraKit has no HUD/rendering/accessibility profile state; these visuals are produced by the game UI or PhoneKit accessibility overlay. | Framing grid and focus indicators remain distinguishable under accessibility modes | Restore default output settings; no camera state change required. | Visual accessibility of camera HUD is outside simulated CameraKit scope. |
| CAMERA-VERSION-004 | Game version drift changes real camera memory layout | Simulated camera.fov.config uses fixed baseAddress/offsets; real game build signature scanning and offset drift are not modeled by CameraKit. | ViceKit detects signature mismatch and refuses memory patch | Rollback memory patch and detach from game process. | Unverified offsets against future game builds are a real hotpatch safety risk. |
| CAMERA-LIFECYCLE-004 | Hot reload of camera kit module across game sessions | GameRuntime registers kits once per runtime instance; module hot reload across live sessions is not supported by the current runtime API. | Kit re-register succeeds cleanly with fresh resource, memory, vtable and hooks | Restart runtime session; no camera module hot reload path exists. | Reloading kit modules in a future runtime version could leak handlers or hooks. |
| CAMERA-RENDERING-004 | Frame capture artifact hash and pixel verification | CameraKit simulates camera parameters only and has no framebuffer capture or image rendering capability. | Render output matches deterministic reference or tolerance threshold | Restore default render settings; no artifacts to delete. | Visual regressions in camera rendering would not be caught by this kit matrix. |

## Manual items

| ID | Scenario | Priority | Steps |
|---|---|---|---|
| CAMERA-CONCURRENCY-005 | Human player and mod worker contend for live camera control | P2 | 1. Attach ViceKit Runtime Agent to a live Vodaka or Larp-City instance. 2. Start a mod task that repeatedly writes camera.setFov and camera.setMode while using mouse/gamepad camera controls. 3. Observe write-window grants, audit log, and visual camera behaviour for stutter or snap-back. |
| CAMERA-TIMING-004 | Frame pacing and interpolation smoothness at 60Hz and 120Hz | P2 | 1. Attach to a live Vodaka/Larp-City game with frame-time overlay enabled. 2. Trigger a 1000ms camera.startTransition and record progress samples across 60Hz and 120Hz displays. 3. Compare visual interpolation smoothness and transition completion timestamps. |
| CAMERA-PERMISSION-005 | Expired task lease revokes active camera write window | P2 | 1. Attach Runtime Agent and submit a camera write task with a short lease TTL. 2. Wait until lease expiry without heartbeat and attempt camera.setFov. 3. Check the command result is LEASE_EXPIRED/WRITE_WINDOW and kernel state did not change. |
| CAMERA-PERFORMANCE-003 | Camera update CPU cost under live game frame loop | P2 | 1. Attach to a live Vodaka/Larp-City instance with a frame-time/metrics overlay. 2. Run a mod workload calling camera.advance and camera.getState each tick for 60 seconds. 3. Record p95 frame time and compare with mod disabled. |
| CAMERA-RESOURCE-003 | Camera render-target VRAM usage under live attach | P2 | 1. Attach to a live game with GPU memory monitoring enabled. 2. Repeatedly change camera.setOutput resolution between 1920x1080 and 3840x2160 and toggle DOF. 3. Observe VRAM usage returning to baseline after each switch. |
| CAMERA-COMPAT-004 | Real Vodaka and Larp-City attach camera smoke test | P2 | 1. Launch or attach to a live Vodaka instance and a Larp-City instance using the ViceKit CLI smoke path. 2. Call camera.getState, camera.listCameras, and camera.setFov({fov:90}) in a write window on each. 3. Confirm returned profile, state values, and absence of launcher crashes or anti-cheat alerts. |
| CAMERA-INPUT-004 | Real mouse/gamepad camera look responsiveness in game | P2 | 1. Attach to a live game instance and set lookSensitivity to 0.1, 1.0 and 5.0 via camera.setInput. 2. Move mouse and right analog stick and observe yaw/pitch response for each setting. 3. Restore lookSensitivity 1.0 and confirm no camera drift. |
| CAMERA-RESOLUTION-003 | Real display modes 4K/1440p/HDR/DPI under attach | P2 | 1. Attach to live game on a 4K HDR display and a 1440p display. 2. Call camera.setOutput for 3840x2160 21:9 and 1920x1080 16:9 while changing Windows DPI scaling. 3. Capture screenshots and verify framing, aspect ratio, and color/HDR presentation. |
| CAMERA-LOCALIZATION-002 | RTL locale camera/photo UI labels render correctly | P2 | 1. Switch the game/overlay locale to ar-SA and he-IL. 2. Open camera controls/photo mode and inspect labels, layout direction, and numeric FOV/DOF formatting. 3. Capture screenshots for truncation or mirroring defects. |
| CAMERA-ACCESSIBILITY-002 | Reduced-motion preference suppresses camera shake in live game | P2 | 1. Enable reduced motion in the game/PhoneKit accessibility settings on a live instance. 2. Trigger camera shake events and observe screen motion intensity. 3. Confirm the HUD remains readable and compare with reduced motion off. |
| CAMERA-VERSION-003 | Kit meta version matches SDK CameraKit.VERSION | P2 | 1. Start a live runtime session and read gameRuntime.getKitApi("camera").version. 2. Run a Luau mod printing CameraKit.VERSION and exercising one read and one write method. 3. Confirm versions and method availability match the documented 0.1.0 contract. |
| CAMERA-LIFECYCLE-003 | Session attach, camera use, detach and fresh session isolation | P2 | 1. Attach a builder session and a write window to a live game instance. 2. Call camera.setFov 95 and apply a camera hotpatch, then detach the session. 3. Attach a second session and confirm version/state isolation and that no patch is replayed. |
| CAMERA-RENDERING-003 | Visual verification of DOF blur, postFx and letterbox bars | P2 | 1. Attach to a live Vodaka/Larp-City instance and open a scene with foreground/background depth. 2. Enable camera.setDof and vary focusDistance/aperture while observing blur. 3. Toggle setOutput postFx and letterbox and capture screenshots to verify visual result. |
| CAMERA-SECURITY-004 | Live attach verifies no real host memory or camera API abuse | P2 | 1. Attach ViceKit to a live Vodaka/Larp-City session with process monitor and anti-cheat logging enabled. 2. Exercise all camera API methods including getRuntimeMemory and reset. 3. Confirm no real camera device handles are opened and no protected host memory is accessed. |
| CAMERA-RECOVERY-003 | Crash recovery rolls back active camera hotpatches | P2 | 1. In a live runtime session apply camera maxFov config_hot and vtable patches with snapshots. 2. Trigger HotpatchManager.recoverAfterCrash or endSession and inspect all patch states. 3. Verify camera.getRuntimeMemory and setFov 110 match pre-patch values. |

## Hotpatch candidates

| Candidate | Patch type | Target | Original -> Patched | Verification | Rollback | Matrix item |
|---|---|---|---|---|---|---|
| camera.fovMax | config_hot | `camera.maxFov` | 120 -> 100 | `setFov(110)` rejected `VK_E_CAMERA_ARG`; `getState().config.maxFov=100` | Rollback restores `maxFov=120`; `setFov(110)` succeeds | CAMERA-HOTPATCH-001 |
| camera.fovBias | function_hook | `camera.getState` via `camera.fovBias` | bias 0 -> bias 5 | `getState().fov=65`, `hook=camera.fovBias`, state fov stays 60 | Override removed; `getState().fov=60` | CAMERA-HOTPATCH-002 |
| camera.fovMemory | memory_bytes | `camera.fov.config` offset 0 | hex `78000000` -> `96000000` | `getRuntimeMemory().maxFov=150` | Region snapshot restored; `maxFov=120` | CAMERA-HOTPATCH-003 |
| camera.updateDispatch | vtable | `camera.update.dispatch` | `0x7ff600301000` -> `0x7ff600301100` | `getState().dispatch=alternate` | Pointer restored; `dispatch=default` | CAMERA-HOTPATCH-004 |
| camera.stateTag | api_intercept | `camera.getState` | tag field `intercepted="camera-tag"` | `getState().intercepted=camera-tag` | Interceptor removed by patch id | CAMERA-HOTPATCH-005 |

## Matrix items

| ID | Dim | Scenario | Priority | Status | api_refs | test_ids |
|---|---|---|---|---|---|---|
| CAMERA-NORMAL-001 | normal | Read default camera state through camera.getState | P0 | automated | camera.getState | matrix:CAMERA-NORMAL-001 |
| CAMERA-NORMAL-002 | normal | Switch camera mode to cinematic and set a valid FOV | P0 | automated | camera.setMode, camera.setFov | matrix:CAMERA-NORMAL-002 |
| CAMERA-NORMAL-003 | normal | Place, move and rotate the camera | P0 | automated | camera.setPosition, camera.movePosition, camera.setRotation | matrix:CAMERA-NORMAL-003 |
| CAMERA-NORMAL-004 | normal | Attach follow rig to target then clear follow | P1 | automated | camera.followTarget, camera.clearFollow | matrix:CAMERA-NORMAL-004 |
| CAMERA-NORMAL-005 | normal | List camera rigs and read transition snapshot | P1 | automated | camera.listCameras, camera.getTransition | matrix:CAMERA-NORMAL-005 |
| CAMERA-NORMAL-006 | normal | Configure DOF, add shake and complete a photo transition | P1 | automated | camera.setDof, camera.addShake, camera.startTransition, camera.advance | matrix:CAMERA-NORMAL-006 |
| CAMERA-NORMAL-007 | normal | Read FOV config backing memory | P1 | automated | camera.getRuntimeMemory | matrix:CAMERA-NORMAL-007 |
| CAMERA-BOUNDARY-001 | boundary | FOV inclusive boundaries 20..120 and rejection outside | P0 | automated | camera.setFov | matrix:CAMERA-BOUNDARY-001 |
| CAMERA-BOUNDARY-002 | boundary | Rotation clamp and yaw normalization boundaries | P1 | automated | camera.setRotation | matrix:CAMERA-BOUNDARY-002 |
| CAMERA-BOUNDARY-003 | boundary | Transition duration and advance dt boundaries 0..60000 | P1 | automated | camera.startTransition, camera.advance, camera.cancelTransition | matrix:CAMERA-BOUNDARY-003 |
| CAMERA-BOUNDARY-004 | boundary | Sensitivity, DOF and shake inclusive range boundaries | P1 | automated | camera.setInput, camera.setDof, camera.addShake | matrix:CAMERA-BOUNDARY-004 |
| CAMERA-BOUNDARY-005 | boundary | Output resolution regex and aspect enum boundaries | P1 | automated | camera.setOutput | matrix:CAMERA-BOUNDARY-005 |
| CAMERA-EXCEPTION-001 | exception | Invalid position and move argument types rejected | P0 | automated | camera.setPosition, camera.movePosition | matrix:CAMERA-EXCEPTION-001 |
| CAMERA-EXCEPTION-002 | exception | Unknown mode and unknown transition target rejected | P0 | automated | camera.setMode, camera.startTransition | matrix:CAMERA-EXCEPTION-002 |
| CAMERA-EXCEPTION-003 | exception | Invalid followTarget targetId, damping and offset | P1 | automated | camera.followTarget | matrix:CAMERA-EXCEPTION-003 |
| CAMERA-EXCEPTION-004 | exception | Invalid DOF argument types and ranges | P1 | automated | camera.setDof | matrix:CAMERA-EXCEPTION-004 |
| CAMERA-EXCEPTION-005 | exception | Non-numeric or missing FOV rejected | P1 | automated | camera.setFov | matrix:CAMERA-EXCEPTION-005 |
| CAMERA-CONCURRENCY-001 | concurrency | Concurrent parallel reads of camera state | P1 | automated | camera.getState | matrix:CAMERA-CONCURRENCY-001 |
| CAMERA-CONCURRENCY-002 | concurrency | Serialized concurrent writes to camera.setFov | P1 | automated | camera.setFov | matrix:CAMERA-CONCURRENCY-002 |
| CAMERA-CONCURRENCY-003 | concurrency | Idempotent duplicate camera writes share one result | P1 | automated | camera.setFov | matrix:CAMERA-CONCURRENCY-003 |
| CAMERA-CONCURRENCY-004 | concurrency | Stale read version rejected after camera write | P1 | automated | camera.getState, camera.setFov | matrix:CAMERA-CONCURRENCY-004 |
| CAMERA-CONCURRENCY-005 | concurrency | Human player and mod worker contend for live camera control | P2 | manual | camera.getState, camera.setMode, camera.setFov | manual:CAMERA-CONCURRENCY-005 |
| CAMERA-TIMING-001 | timing | Transition advances proportionally and completes at duration | P0 | automated | camera.startTransition, camera.advance | matrix:CAMERA-TIMING-001 |
| CAMERA-TIMING-002 | timing | Zero-duration transition completes on zero-dt advance | P1 | automated | camera.startTransition, camera.advance | matrix:CAMERA-TIMING-002 |
| CAMERA-TIMING-003 | timing | Transition can be cancelled mid-flight and restarted | P1 | automated | camera.startTransition, camera.advance, camera.cancelTransition | matrix:CAMERA-TIMING-003 |
| CAMERA-TIMING-004 | timing | Frame pacing and interpolation smoothness at 60Hz and 120Hz | P2 | manual | camera.advance, camera.getTransition | manual:CAMERA-TIMING-004 |
| CAMERA-PERMISSION-001 | permission | Read-only session can read camera but cannot write | P0 | automated | camera.getState, camera.setFov | matrix:CAMERA-PERMISSION-001 |
| CAMERA-PERMISSION-002 | permission | Write permission without write window is rejected | P0 | automated | camera.setFov | matrix:CAMERA-PERMISSION-002 |
| CAMERA-PERMISSION-003 | permission | Authorized write window allows camera writes | P0 | automated | camera.setFov | matrix:CAMERA-PERMISSION-003 |
| CAMERA-PERMISSION-004 | permission | Missing camera.read permission denied on state read | P1 | automated | camera.getState | matrix:CAMERA-PERMISSION-004 |
| CAMERA-PERMISSION-005 | permission | Expired task lease revokes active camera write window | P2 | manual | camera.setFov | manual:CAMERA-PERMISSION-005 |
| CAMERA-SANDBOX-001 | sandbox | Luau mod with camera.read cannot write FOV | P1 | automated | camera.setFov | matrix:CAMERA-SANDBOX-001 |
| CAMERA-SANDBOX-002 | sandbox | Luau mod with camera.read reads camera state | P1 | automated | camera.getState | matrix:CAMERA-SANDBOX-002 |
| CAMERA-SANDBOX-003 | sandbox | Luau mod with write window sets camera FOV | P1 | automated | camera.setFov | matrix:CAMERA-SANDBOX-003 |
| CAMERA-SANDBOX-004 | sandbox | Luau mod calling unknown camera API fails closed | P1 | automated | camera.getState | matrix:CAMERA-SANDBOX-004 |
| CAMERA-SANDBOX-005 | sandbox | Luau VM escape or host filesystem access through camera APIs | P2 | uncovered | camera.getState |  |
| CAMERA-HOTPATCH-001 | hotpatch | Hotpatch camera maxFov config to 100 and verify setFov rejects 110 | P0 | automated | camera.setFov, camera.getState | matrix:CAMERA-HOTPATCH-001 |
| CAMERA-HOTPATCH-002 | hotpatch | Function hook camera.fovBias adds +5 to camera.getState fov | P0 | automated | camera.getState | matrix:CAMERA-HOTPATCH-002 |
| CAMERA-HOTPATCH-003 | hotpatch | Memory bytes patch maxFov word in camera.fov.config to 150 | P1 | automated | camera.getRuntimeMemory | matrix:CAMERA-HOTPATCH-003 |
| CAMERA-HOTPATCH-004 | hotpatch | Vtable patch camera.update.dispatch pointer to alternate dispatch | P1 | automated | camera.getState | matrix:CAMERA-HOTPATCH-004 |
| CAMERA-HOTPATCH-005 | hotpatch | API intercept tags camera.getState result with intercepted=camera-tag | P1 | automated | camera.getState | matrix:CAMERA-HOTPATCH-005 |
| CAMERA-ROLLBACK-001 | rollback | Rollback function hook fovBias restores unbiased getState | P0 | automated | camera.getState | matrix:CAMERA-ROLLBACK-001 |
| CAMERA-ROLLBACK-002 | rollback | Rollback maxFov config patch restores FOV ceiling | P0 | automated | camera.setFov, camera.getState | matrix:CAMERA-ROLLBACK-002 |
| CAMERA-ROLLBACK-003 | rollback | Rollback memory bytes patch at offset 4 restores minFov word | P1 | automated | camera.getRuntimeMemory | matrix:CAMERA-ROLLBACK-003 |
| CAMERA-ROLLBACK-004 | rollback | Rollback vtable patch restores default dispatch | P1 | automated | camera.getState | matrix:CAMERA-ROLLBACK-004 |
| CAMERA-ROLLBACK-005 | rollback | Rollback api_intercept removes result tag | P1 | automated | camera.getState | matrix:CAMERA-ROLLBACK-005 |
| CAMERA-PERFORMANCE-001 | performance | Parallel camera state reads scale without serialization | P1 | automated | camera.getState | matrix:CAMERA-PERFORMANCE-001 |
| CAMERA-PERFORMANCE-002 | performance | Serialized movePosition write burst keeps version linear | P1 | automated | camera.movePosition | matrix:CAMERA-PERFORMANCE-002 |
| CAMERA-PERFORMANCE-003 | performance | Camera update CPU cost under live game frame loop | P2 | manual | camera.advance, camera.getState, camera.setFov | manual:CAMERA-PERFORMANCE-003 |
| CAMERA-PERFORMANCE-004 | performance | GPU frame time impact of DOF, postFx and 4K output | P2 | uncovered | camera.setDof, camera.setOutput |  |
| CAMERA-RESOURCE-001 | resource | Camera statistics counters track position, FOV and transitions | P1 | automated | camera.movePosition, camera.setFov, camera.startTransition, camera.advance, camera.getState | matrix:CAMERA-RESOURCE-001 |
| CAMERA-RESOURCE-002 | resource | Runtime FOV memory region remains fixed-size and stable across reads | P1 | automated | camera.getRuntimeMemory | matrix:CAMERA-RESOURCE-002 |
| CAMERA-RESOURCE-003 | resource | Camera render-target VRAM usage under live attach | P2 | manual | camera.setOutput, camera.setDof | manual:CAMERA-RESOURCE-003 |
| CAMERA-RESOURCE-004 | resource | Camera texture/streaming handle cleanup on reset | P2 | uncovered | camera.reset, camera.getState |  |
| CAMERA-DISK-001 | disk | DiskGuard denies full memory dump while inspecting camera region | P1 | automated | camera.getRuntimeMemory | matrix:CAMERA-DISK-001 |
| CAMERA-DISK-002 | disk | Artifact budget rejects oversized camera analysis artifacts | P1 | automated | camera.getState | matrix:CAMERA-DISK-002 |
| CAMERA-DISK-003 | disk | DiskGuard log rotation under maxLogFiles | P2 | automated | camera.getState | matrix:CAMERA-DISK-003 |
| CAMERA-DISK-004 | disk | Expired camera analysis artifacts are cleaned up | P2 | automated | camera.getState | matrix:CAMERA-DISK-004 |
| CAMERA-DISK-005 | disk | Camera photo/screenshot capture persistence to disk | P2 | uncovered | camera.getState, camera.setOutput |  |
| CAMERA-COMPAT-001 | compatibility | Vodaka Series S profile exposes profile and camera writes | P0 | automated | camera.getState, camera.setFov | matrix:CAMERA-COMPAT-001 |
| CAMERA-COMPAT-002 | compatibility | Larp-City profile exposes larp-series-s and basic camera writes | P0 | automated | camera.getState, camera.setFov, camera.setOutput | matrix:CAMERA-COMPAT-002 |
| CAMERA-COMPAT-003 | compatibility | Larp-City profile completes camera transition | P1 | automated | camera.startTransition, camera.advance | matrix:CAMERA-COMPAT-003 |
| CAMERA-COMPAT-004 | compatibility | Real Vodaka and Larp-City attach camera smoke test | P2 | manual | camera.getState, camera.setFov, camera.listCameras | manual:CAMERA-COMPAT-004 |
| CAMERA-INPUT-001 | input | Look sensitivity boundaries accepted and out-of-range rejected | P0 | automated | camera.setInput | matrix:CAMERA-INPUT-001 |
| CAMERA-INPUT-002 | input | Look rotation input clamps pitch and normalizes yaw/roll | P1 | automated | camera.setRotation | matrix:CAMERA-INPUT-002 |
| CAMERA-INPUT-003 | input | Relative movement input updates position and counter | P1 | automated | camera.setPosition, camera.movePosition | matrix:CAMERA-INPUT-003 |
| CAMERA-INPUT-004 | input | Real mouse/gamepad camera look responsiveness in game | P2 | manual | camera.setInput, camera.setRotation | manual:CAMERA-INPUT-004 |
| CAMERA-RESOLUTION-001 | resolution_dpi | Configure 4K ultrawide output with postFx off and letterbox on | P0 | automated | camera.setOutput | matrix:CAMERA-RESOLUTION-001 |
| CAMERA-RESOLUTION-002 | resolution_dpi | Resolution pattern boundaries and all aspect enums | P1 | automated | camera.setOutput | matrix:CAMERA-RESOLUTION-002 |
| CAMERA-RESOLUTION-003 | resolution_dpi | Real display modes 4K/1440p/HDR/DPI under attach | P2 | manual | camera.setOutput | manual:CAMERA-RESOLUTION-003 |
| CAMERA-RESOLUTION-004 | resolution_dpi | Per-monitor DPI awareness and dynamic resolution scaling | P2 | uncovered | camera.setOutput, camera.getState |  |
| CAMERA-LOCALIZATION-001 | localization | Unicode target identifiers accepted in follow rig | P2 | automated | camera.followTarget | matrix:CAMERA-LOCALIZATION-001 |
| CAMERA-LOCALIZATION-002 | localization | RTL locale camera/photo UI labels render correctly | P2 | manual | camera.getState, camera.setMode | manual:CAMERA-LOCALIZATION-002 |
| CAMERA-LOCALIZATION-003 | localization | Locale-specific decimal formatting of FOV/DOF values | P2 | uncovered | camera.getState, camera.setFov |  |
| CAMERA-ACCESSIBILITY-001 | accessibility | Lowest look sensitivity, zero shake and no post effects for comfort | P1 | automated | camera.setInput, camera.addShake, camera.setOutput | matrix:CAMERA-ACCESSIBILITY-001 |
| CAMERA-ACCESSIBILITY-002 | accessibility | Reduced-motion preference suppresses camera shake in live game | P2 | manual | camera.addShake, camera.getState | manual:CAMERA-ACCESSIBILITY-002 |
| CAMERA-ACCESSIBILITY-003 | accessibility | High-contrast photo mode HUD and colorblind-safe framing guides | P2 | uncovered | camera.setOutput, camera.setDof |  |
| CAMERA-VERSION-001 | version | Resource version increments on successful camera write | P1 | automated | camera.getState, camera.setFov | matrix:CAMERA-VERSION-001 |
| CAMERA-VERSION-002 | version | Validation failures do not bump camera resource version | P1 | automated | camera.getState, camera.setFov | matrix:CAMERA-VERSION-002 |
| CAMERA-VERSION-003 | version | Kit meta version matches SDK CameraKit.VERSION | P2 | manual | camera.getState | manual:CAMERA-VERSION-003 |
| CAMERA-VERSION-004 | version | Game version drift changes real camera memory layout | P2 | uncovered | camera.getRuntimeMemory |  |
| CAMERA-LIFECYCLE-001 | lifecycle | Full camera rig lifecycle follow, transition, reset | P1 | automated | camera.followTarget, camera.clearFollow, camera.startTransition, camera.advance, camera.reset, camera.getState | matrix:CAMERA-LIFECYCLE-001 |
| CAMERA-LIFECYCLE-002 | lifecycle | Cancel interrupted transition and start a new one | P1 | automated | camera.startTransition, camera.advance, camera.cancelTransition | matrix:CAMERA-LIFECYCLE-002 |
| CAMERA-LIFECYCLE-003 | lifecycle | Session attach, camera use, detach and fresh session isolation | P2 | manual | camera.getState, camera.setFov, camera.reset | manual:CAMERA-LIFECYCLE-003 |
| CAMERA-LIFECYCLE-004 | lifecycle | Hot reload of camera kit module across game sessions | P2 | uncovered | camera.getState, camera.getRuntimeMemory |  |
| CAMERA-STATE-001 | state_machine | All six allowed camera modes accepted | P0 | automated | camera.setMode | matrix:CAMERA-STATE-001 |
| CAMERA-STATE-002 | state_machine | Invalid mode does not disturb existing mode | P0 | automated | camera.setMode, camera.getState | matrix:CAMERA-STATE-002 |
| CAMERA-STATE-003 | state_machine | Follow mode state machine transitions between free and follow | P0 | automated | camera.followTarget, camera.clearFollow | matrix:CAMERA-STATE-003 |
| CAMERA-STATE-004 | state_machine | Completed transitions update mode and active camera id cumulatively | P1 | automated | camera.startTransition, camera.advance, camera.getState | matrix:CAMERA-STATE-004 |
| CAMERA-STATE-005 | state_machine | Cutscene lock config patch blocks camera writes with CAMERA_STATE | P1 | automated | camera.setFov, camera.getState | matrix:CAMERA-STATE-005 |
| CAMERA-RENDERING-001 | rendering | DOF and post-processing render settings stored | P0 | automated | camera.setDof, camera.setOutput | matrix:CAMERA-RENDERING-001 |
| CAMERA-RENDERING-002 | rendering | FOV and rotation composition reflected in render state | P1 | automated | camera.setFov, camera.setRotation, camera.getState | matrix:CAMERA-RENDERING-002 |
| CAMERA-RENDERING-003 | rendering | Visual verification of DOF blur, postFx and letterbox bars | P2 | manual | camera.setDof, camera.setOutput | manual:CAMERA-RENDERING-003 |
| CAMERA-RENDERING-004 | rendering | Frame capture artifact hash and pixel verification | P2 | uncovered | camera.getState, camera.setOutput |  |
| CAMERA-SECURITY-001 | security | Unauthorized write is rejected before touching state | P0 | automated | camera.setFov, camera.getState | matrix:CAMERA-SECURITY-001 |
| CAMERA-SECURITY-002 | security | Write without active write window is rejected | P0 | automated | camera.setFov, camera.getState | matrix:CAMERA-SECURITY-002 |
| CAMERA-SECURITY-003 | security | Injection-like inputs rejected without state poisoning | P1 | automated | camera.setFov, camera.setOutput, camera.followTarget, camera.getState | matrix:CAMERA-SECURITY-003 |
| CAMERA-SECURITY-004 | security | Live attach verifies no real host memory or camera API abuse | P2 | manual | camera.getState, camera.getRuntimeMemory, camera.reset | manual:CAMERA-SECURITY-004 |
| CAMERA-RECOVERY-001 | recovery | camera.reset restores factory defaults after heavy mutation | P0 | automated | camera.reset, camera.setMode, camera.setPosition, camera.movePosition, camera.setRotation, camera.setFov, camera.addShake, camera.setDof, camera.startTransition, camera.advance, camera.setOutput, camera.setInput, camera.getState | matrix:CAMERA-RECOVERY-001 |
| CAMERA-RECOVERY-002 | recovery | Cancel transition recovers idle camera state and allows writes | P1 | automated | camera.startTransition, camera.advance, camera.cancelTransition, camera.getState, camera.setFov | matrix:CAMERA-RECOVERY-002 |
| CAMERA-RECOVERY-003 | recovery | Crash recovery rolls back active camera hotpatches | P2 | manual | camera.getState, camera.setFov, camera.getRuntimeMemory | manual:CAMERA-RECOVERY-003 |
