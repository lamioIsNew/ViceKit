# PhoneKit Usage-Possibility Matrix

Machine-readable source: `docs/usage-matrix/phone.json` (schema `sdk/schema/usage-matrix.schema.json`, schema_version `1.0`).
Kit source: `kits/phone/index.js` (v0.1.0). Luau bindings: `sdk/luau/phonekit.luau`, `sdk/luau/vicekit.luau`.

## Overview

- **Total items:** 212
- **Automated:** 175 (executed by the shared data-driven runner through kit_sequence, sandbox_luau, hotpatch_cycle, concurrency and disk_guard cases)
- **Manual:** 20 (real Vodaka/Larp-City, GPU/display, audio, hardware input, IME/clipboard, screenshot, version drift)
- **Uncovered:** 17 (P2 items with explicit reason and residual risk; coverage is deliberately not claimed at 100%)
- **Public PhoneKit methods covered in api_refs:** 43/43
- **Automation cases used:** kit_sequence=139, sandbox_luau=16, concurrency=6, disk_guard=6, hotpatch_cycle=8

### Coverage border

Automated items exercise the deterministic in-process PhoneKit kernel, CommandBus permissions/write windows, sandboxed Luau host (nil OS/IO globals, VM budget/memory limits), hotpatch snapshots/rollback, concurrency, and DiskGuard. Simulated phone state includes UI state machine, render profile/arithmetic, simulated input, props/notifications/messages, network/latency flags and crash/recovery. NOT covered by automation: real Vodaka/Larp-City attach, GPU HDR/DPI/font/emoji/RTL rendering, real audio mixer, real OS IME/clipboard, touch/gamepad hardware, screenshot/recording, anti-cheat, 8K/exotic displays, future game versions, and real OS process/memory/disk failures (manual or uncovered items).

- **Automated simulation scope:** in-process `RuntimeKernel` phone state, CommandBus permission/write-window enforcement and versioning, Luau sandbox VM (host globals nil, instruction budget, memory limit, SDK host-call errors), HotpatchManager snapshots/rollback for all 5 patch types, concurrency serialization/idempotency/stale versions, and DiskGuard budgets/rotation/full-dump/spill denial.
- **Simulated phone states explicitly exercised:** off, boot, lock, home, app foreground, app_switcher, notification_center, control_center, incoming_call, app_crash, recovery, suspend/resume, split-screen and PiP (Vodaka profile), orientation, loading/empty/error states (photos empty, new thread empty, weather error, browser error/timeout/offline), covered app ids messages/camera/map/browser/music/settings/photos/weather/phone.
- **Manual-only:** real Vodaka in-game rendering/input, actual GPU HDR/colorSpace/DPI/vsync, font/emoji/RTL shaping and overflow, real audio mixer, real OS IME/clipboard, real touch/gamepad hardware, screenshot/recording, Larp-City real window/fullscreen/multi-monitor, game-version drift beyond 1.0.2.1, real probe-based fps/jank, launcher process restart recovery, real incoming call UI.
- **Uncovered:** see table below (anti-cheat, real device APIs forbidden by design, 8K/ultrawide, exotic locales, complex bidi/emoji fallback, OS IME protocol, stylus, GPU device-lost, audio routing, production OOM, host disk failures, live network/TLS, cross-process hotpatch ledger, future Larp profiles, vsync tearing, OS accessibility sync, hardware power button).

## Coverage counts

### By coverage status

| Status | Count |
|---|---|
| automated | 175 |
| manual | 20 |
| uncovered | 17 |
| **Total** | **212** |

### By priority

| Priority | Automated | Manual | Uncovered | Total |
|---|---|---|---|---|
| P0 | 71 | 0 | 0 | 71 |
| P1 | 100 | 15 | 0 | 115 |
| P2 | 4 | 5 | 17 | 26 |
| **Total** | **175** | **20** | **17** | **212** |

### By dimension (schema enum)

| Dimension | Automated | Manual | Uncovered | Total |
|---|---|---|---|---|
| accessibility | 3 | 1 | 1 | 5 |
| boundary | 13 | 0 | 0 | 13 |
| compatibility | 5 | 3 | 1 | 9 |
| concurrency | 6 | 0 | 0 | 6 |
| disk | 6 | 0 | 1 | 7 |
| exception | 13 | 0 | 0 | 13 |
| hotpatch | 6 | 0 | 1 | 7 |
| input | 12 | 3 | 2 | 17 |
| lifecycle | 0 | 1 | 1 | 2 |
| localization | 4 | 1 | 2 | 7 |
| normal | 25 | 1 | 0 | 26 |
| performance | 3 | 1 | 0 | 4 |
| permission | 5 | 0 | 0 | 5 |
| platform | 4 | 1 | 1 | 6 |
| recovery | 4 | 1 | 0 | 5 |
| rendering | 5 | 3 | 2 | 10 |
| resolution_dpi | 4 | 1 | 1 | 6 |
| resource | 7 | 1 | 1 | 9 |
| rollback | 2 | 0 | 0 | 2 |
| sandbox | 12 | 0 | 1 | 13 |
| security | 5 | 0 | 1 | 6 |
| state_machine | 8 | 0 | 0 | 8 |
| timing | 8 | 0 | 1 | 9 |
| ui_state | 11 | 1 | 0 | 12 |
| version | 4 | 1 | 0 | 5 |
| **Total** | **175** | **20** | **17** | **212** |

## Hotpatch candidate map

All five candidates declared in `kits/phone/index.js` meta.hotpatchCandidates are automated with `hotpatch: true`, `requires_write_window: true` and case `hotpatch_cycle`. Each verifies apply, idempotent re-apply, effect assertions and post-rollback restoration.

| Candidate id | patch_type | Target | Primary matrix item(s) | Notes |
|---|---|---|---|---|
| `phone.renderBudget` | `config_hot` | `{kit:"phone",key:"renderBudgetMs"}` | PHONE-HOTPATCH-001 | HOTPATCH-006 (8 -> 2), ROLLBACK-001 (verify fail auto-rollback) |
| `phone.renderThrottle` | `function_hook` | `{kit:"phone",method:"phone.renderFrame",hook:"phone.renderBudget"}` | PHONE-HOTPATCH-002 | hook implementation keyed as hooks["phone.renderBudget"] targeting phone.renderFrame |
| `phone.renderMemoryBudget` | `memory_bytes` | `{kit:"phone",region:"phone.render.config",offset:0}` | PHONE-HOTPATCH-003 | 0x08 -> 0x10 little-endian at offset 0 |
| `phone.renderDispatch` | `vtable` | `{kit:"phone",slot:"phone.render.dispatch"}` | PHONE-HOTPATCH-004 | pointer 0x7ff600201000 -> 0x7ff600201100; ROLLBACK-002 (verify check fail auto-rollback) |
| `phone.renderMetricsTag` | `api_intercept` | `{kit:"phone",method:"phone.getRenderMetrics"}` | PHONE-HOTPATCH-005 | mode tag field patched_by value api_intercept |

Automated hotpatch items: PHONE-HOTPATCH-001, PHONE-HOTPATCH-002, PHONE-HOTPATCH-003, PHONE-HOTPATCH-004, PHONE-HOTPATCH-005, PHONE-HOTPATCH-006, PHONE-ROLLBACK-001, PHONE-ROLLBACK-002.

## Uncovered items

| ID | Dimension | Scenario | Reason | Impact / residual risk | Workaround / follow-up |
|---|---|---|---|---|---|
| PHONE-SECURITY-006 | security | Real anti-cheat detection or ban risk when attaching ViceKit runtime | No game binary or anti-cheat service is present in the repository/CI environment; testing would risk third-party account bans. | High: real anti-cheat behavior and policy compliance cannot be verified by automated offline tests. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-PLATFORM-004 | platform | Real device APIs (camera hardware, telephony/SIM, Wi-Fi/Bluetooth radios) invocation | PhoneKit deliberately forbids real device APIs (capabilities.realDeviceApis=false); verifying absence on real hardware is out of scope for CI. | A future launcher bridge could still map simulated controls to real APIs without PhoneKit changes. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-RESOLUTION-006 | resolution_dpi | 8K, ultrawide and >3840px display resolutions | PhoneKit validates width/height up to 3840 and test environment has no 8K/ultrawide hardware. | High-resolution real rendering and memory behavior remain unverified. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-LOCALIZATION-006 | localization | Exotic locales and regional variants outside the 8 supported locales | Only en-US, zh-CN, ar-SA, he-IL, ja-JP, de-DE, es-ES, fr-FR are modeled; exotic locale rendering requires real fonts and launcher. | Unsupported locale handling in live launcher may differ from simulated rejection. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-LOCALIZATION-007 | localization | Complex Unicode bidi, combining marks and emoji ZWJ sequence font fallback | PhoneKit does not rasterize text; complex shaping depends on real renderer/fonts unavailable in CI. | Visual localization defects are not detectable by the simulated matrix. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-INPUT-016 | input | Real OS virtual keyboard candidate window and IME protocol details | The sandbox host has no real OS virtual keyboard/IME bridge. | Real IME protocol edge cases are untested. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-INPUT-017 | input | Stylus/pen pressure, hover tilt and exotic multitouch gestures | INPUT_TYPES supports touch/mouse/gamepad/keyboard/gesture/multitouch/hover/focus/ime/paste/drag but no stylus fields exist; hardware unavailable. | Stylus input is not modeled and may conflict with future launcher input bridges. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-RENDERING-009 | rendering | Real GPU driver crash and DXGI device-lost recovery | GPU device-lost cannot be safely induced in offline CI and PhoneKit has no renderer device objects. | Real graphics failure handling is entirely outside PhoneKit simulation. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-RESOURCE-009 | resource | Real audio device change and Bluetooth audio routing | Requires real OS audio devices and game mixer; PhoneKit models only counters. | Audio routing defects are not covered by simulated tests. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-SANDBOX-013 | sandbox | Production-sized Luau mod memory pressure and host OOM behavior | Matrix memory tests use small 1-8 MiB limits; production memory pressure and OS OOM killer behavior are environment-specific. | Large-scale multi-mod memory behavior is unverified. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-DISK-007 | disk | Host disk full, read-only filesystem and permission-denied write failures | Repository temp directories always writable; inducing OS ENOSPC/ACL failures is not part of the shared disk_guard runner. | OS-level filesystem failures bypass logical budget checks. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-TIMING-009 | timing | Real network captive portal, TLS errors and variable latency in game browser | PhoneKit browser never accesses real network; completeLoad/error states are driven externally by the game bridge. | Real network failure classification is untested. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-HOTPATCH-007 | hotpatch | Hotpatch persistence and reattach behavior across real launcher process restarts | Process-restart ledger import is generic kernel behavior not exercised by kit-level hotpatch_cycle in the phone matrix. | Cross-session hotpatch state on live launcher is unverified. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-COMPAT-009 | compatibility | Future Larp-City versions adding split-screen or PiP support | Profile gating checks ctx.kernel.profile.includes("larp"); future launcher profiles and feature support are unknown. | Compatibility gating may drift with new launcher profile names or capabilities. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-RENDERING-010 | rendering | VSync tearing, frame limiter and HDR tone mapping on real display pipeline | Requires real GPU present mode and display; not observable by kernel simulation. | Present-mode behavior depends on launcher/driver and remains unverified. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-ACCESSIBILITY-005 | accessibility | Synchronization with OS-level accessibility settings and focus rings | PhoneKit accessibility state is manual/simulated; no OS accessibility API bridge exists. | OS-level assistive integration is untested. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |
| PHONE-LIFECYCLE-002 | lifecycle | Real hardware power button suspend and battery saver throttling | Hardware power events are not exposed in the test harness; only simulate suspend/resume is modeled. | Hardware suspend/power policies may differ from simulated suspend event. | Manual verification on live Vodaka/Larp-City target hardware or dedicated lab environment; not automated in CI. |

## Manual items

| ID | Dimension | Scenario | Manual steps |
|---|---|---|---|
| PHONE-PLATFORM-003 | platform | Real Vodaka in-game phone UI rendering and input interaction | 1. Build native host with npm run build:native and start Vodaka with the ViceKit example mod installed. 2. Attach runtime via tools/vicekit-cli/bin/vicekit.js smoke --launcher vodaka and confirm instance profile. 3. Open the in-game phone, perform 10 taps/swipes and open camera, messages and settings. 4. Call phone.getState from the session and confirm ui.state, appId and input.seq match observed UI. |
| PHONE-RENDERING-006 | rendering | Actual GPU HDR and colorSpace output fidelity on Vodaka renderer | 1. Start Vodaka with ViceKit attached and open the phone on an HDR display. 2. Set phone.setRenderProfile({hdr:true,colorSpace:"display-p3"}) and inspect highlights and saturation. 3. Switch colorSpace to rec2020 and srgb and compare screenshots at each step. 4. Revert with phone.setRenderProfile({hdr:false,colorSpace:"srgb"}) and confirm baseline appearance. |
| PHONE-RENDERING-007 | rendering | Real screenshot and screen recording capture of phone UI states | 1. Use phone APIs to drive home, browser loading, browser error, weather error, app_crash and recovery states. 2. Capture a PNG screenshot for each state with the OS screenshot shortcut. 3. Record a 10 second clip during transition_start/transition_end and app_switcher. 4. Review captures for missing overlays, flicker or corrupted text. |
| PHONE-RESOLUTION-005 | resolution_dpi | Real display DPI and resolution scaling on hardware display | 1. Launch Vodaka at 100% OS scaling and open the phone UI. 2. Switch phone profiles between 1080x2400/420, 1440x3200/480 and 1920x1080/320. 3. Dispatch touch coordinates at adjusted boundaries and verify hit targets align with rendered pixels. 4. Repeat at 150% OS scaling and record any offset or blur. |
| PHONE-INPUT-013 | input | Real touch hardware taps, swipes and multitouch latency | 1. Start Vodaka with ViceKit attached and open phone home. 2. Perform 20 taps, 10 swipes in each direction and 5 two-finger pinches while observing ui.state and input.seq. 3. Measure response latency between physical touch and UI change using a stopwatch or high-speed capture. 4. Record any gestures dropped or misclassified. |
| PHONE-INPUT-014 | input | Real gamepad hardware mapping and focus navigation | 1. Connect gamepad and open the phone UI in Vodaka. 2. Navigate home, app gaps and overlays with d-pad/stick and activate with A/Enter. 3. Verify getInputState mode gamepad, button and focusedElement match presses. 4. Unplug gamepad mid-navigation and check for stuck input state. |
| PHONE-INPUT-015 | input | Real host IME composition and clipboard paste through game bridge | 1. Copy known text "VICEKIT-CLIP" to host clipboard and open a phone text field in Vodaka. 2. Enable Chinese IME and type "你好" verifying composing events reach ui.ime. 3. Press Ctrl+V and call phone.getClipboard to confirm only pasted text is stored. 4. Change OS clipboard externally and confirm PhoneKit clipboard does not change until paste. |
| PHONE-LOCALIZATION-005 | localization | Real font shaping, emoji, RTL layout and long text overflow rendering | 1. Set phone.setLanguage({locale:"ar-SA"}) and open Messages; verify right-to-left layout and mirrored back button. 2. Send a 500-character message with emoji and verify ellipsis, clip and wrap overflow modes. 3. Switch fonts default/sans/serif/mono/rounded and confirm each renders distinctly. 4. Switch to ja-JP and zh-CN and check CJK glyph coverage. |
| PHONE-ACCESSIBILITY-004 | accessibility | Real accessibility font scale, high contrast, reduced motion and screen reader behavior | 1. Enable phone.setAccessibility({fontScale:2.0,highContrast:true,reducedMotion:true,screenReader:true}). 2. Navigate home, notifications and messages observing text clipping, contrast and transition animations. 3. With OS Narrator enabled, traverse phone controls and confirm announcements. 4. Reset options and confirm UI returns to baseline. |
| PHONE-RESOURCE-008 | resource | Real audio playback, pause, volume and mute through game audio mixer | 1. Play a test track with phone.playMusic and confirm audible output from the game. 2. Set volume 1.0, 0.5, 0.0 and verify mixer response and mute. 3. Pause and confirm silence, then resume and check track position. 4. Call getAudioState and compare with observed mixer output. |
| PHONE-COMPAT-006 | compatibility | Larp-City real windowed mode rendering and input behavior | 1. Launch game with Larp-City in windowed 1600x900 mode and attach ViceKit. 2. Read phone.getState confirming profile larp-series-s. 3. Open camera, messages and notification center and interact with mouse/keyboard. 4. Resize window to 1280x720 and verify UI and input mapping remain aligned. |
| PHONE-COMPAT-007 | compatibility | Larp-City real fullscreen mode and resolution switch behavior | 1. Start Larp-City fullscreen at 1920x1080 and open the phone UI. 2. Switch to 2560x1440 and back to windowed mode. 3. Click and hover controls and verify input coordinates match UI. 4. Check phone.renderFrame outputs and logs for errors during switches. |
| PHONE-COMPAT-008 | compatibility | Larp-City multi-monitor and mixed-DPI setup | 1. Configure primary 100% DPI and secondary 150% DPI monitors. 2. Move Larp-City window to secondary monitor and open phone UI. 3. Set render profile 1080x2400/420dpi and verify centering and scale. 4. Move back to primary and check for leftover offset or scale drift. |
| PHONE-VERSION-005 | version | Game version differences beyond 1.0.2.1 compatibility check | 1. Record target game build version from launcher. 2. Attach ViceKit and call phone.getState confirming profile and version metadata. 3. Run boot, unlock, openApp messages, playMusic and renderFrame frameMs 12. 4. Compare outputs against 1.0.2.1 baseline and log any differences. |
| PHONE-PERFORMANCE-004 | performance | Real frame pacing, fps, jank and probe-based metrics capture | 1. Register probes on phone.frame and phone.ui with sample_limit 500 using an analysis session. 2. Open phone UI and run through app switches and browser load for 60 seconds. 3. Collect probe samples and compare frame intervals with renderFrame output and fps setting. 4. Check probe sink failure handling does not disrupt the phone UI. |
| PHONE-RECOVERY-005 | recovery | Real phone app crash and recovery across launcher restart | 1. Boot game, attach ViceKit and drive phone.simulate app_crash then recover. 2. Confirm recovery screen shown and openApp works after recovery. 3. Terminate game process and restart; verify no pending write window or active patch remains. 4. Reattach and call phone.getState confirming clean initial state. |
| PHONE-LIFECYCLE-001 | lifecycle | Real suspend/resume lifecycle when launcher backgrounds or minimizes game | 1. Open music playing in phone UI. 2. Minimize game and wait 30 seconds, then restore. 3. Inspect audio output and call phone.getState/getAudioState. 4. Repeat 5 times and check for leaked audio or UI state drift. |
| PHONE-UI-012 | ui_state | Real incoming call overlay integration with game phone UI | 1. Boot phone and open an app in Vodaka. 2. Use phone.receiveCall and also trigger a game-native call if available. 3. Answer, minimize, end and decline calls and compare UI with call state. 4. Verify notification center and app restored after call end. |
| PHONE-NORMAL-026 | normal | Real in-game browser error pages and offline/timeout UX rendering | 1. Open phone browser and navigate to https://unreachable.invalid. 2. Disable game network and navigate again; verify offline error state and retry control. 3. Re-enable network, trigger retry and confirm page loads to ready state. 4. Capture screenshots of loading, error and recovered states. |
| PHONE-RENDERING-008 | rendering | Real in-game hotpatch renderBudgetMs effect on phone UI frame pacing under Vodaka | 1. Open phone UI and start a recording while using default renderBudgetMs 8. 2. Apply config_hot patch renderBudgetMs=4 through the hotpatch workflow and record the same interaction. 3. Verify through phone.getRenderMetrics and visual capture that frame pacing changed. 4. Roll back the patch and confirm renderBudgetMs is 8 and visuals return to baseline. |

## Implementation notes / gaps observed

These are observations from reading `kits/phone/index.js`; kit code was not modified.

1. **renderFrame metrics not persisted:** `baseRenderFrame` returns computed fields and emits a probe, but never increments `render.frameCount`, `render.lastFrameMs`, `render.droppedFrames` or `metrics.last_frame_ms` / `metrics.frames_sampled`. Covered by PHONE-RENDERING-003.
2. **getRenderMetrics.renderBudgetMs ignores memory_bytes patches:** it reports `ctx.cfg("renderBudgetMs")` (config default/override) rather than the effective memory-backed budget, so a `memory_bytes` patch to 16 leaves `renderBudgetMs` at 8 while `renderFrame.budget_ms` is 16.
3. **Orientation only partially applied:** `simulate orientation` returns swapped `render.width/height` for landscape values and stores `render.orientation`/`ui.orientation`, but does not update `render.width/height`; subsequent `dispatchInput` bounds still use the old dimensions.
4. **transition_end to app without appId:** `simulate transition_end` with `to:"app"` and no open app sets `ui.state="app"` while `ui.appId` stays null and `appState` becomes `"ready"` (PHONE-TIMING-004).
5. **Crashed-app branches appear unreachable:** `app_crash` sets `ui.state="app_crash"` and app status `"crashed"`, but `openApp`/`switchApp` reject on `ui.state==="app_crash"` before reaching the `app.status==="crashed"` check.
6. **Recovery screen dead-end for app launch:** after `recover` without `restartApp`, `ui.state="recovery"` is not accepted by `openApp`/`switchApp`/`showAppSwitcher`; only `goHome` (or another boot/unlock path) exits it.
7. **Lock does not clear call.from/startedAt:** locking while a call is ringing resets `call.state` to idle but leaves `call.from` and `call.startedAt` populated (PHONE-UI-010 checks only state).
8. **virtual_keyboard "no focused field" unreachable:** `ui.focus` is initialized and reset to home by goHome/unlock, so `dispatchInput virtual_keyboard open` never hits the `!d.ui.focus` error path.
9. **Auth loophole for biometric:** `unlock({method:"biometric"})` succeeds unless `success:false` is explicitly passed; empty/omitted pin also succeeds unless a wrong pin is supplied.
10. **Unlock-independent settings writes:** `setLanguage`, `setAccessibility` and `setRenderProfile` do not call `requireUnlocked` (unlike `setControl`); state can be changed while powered off/locked if the caller has phone.write and a write window.
11. **Schema wildcard nuance:** the kit supports grant pattern `phone.*`, but `sdk/schema/usage-matrix.schema.json` only accepts `*` or `<ns>.<suffix>` in item.permissions; PHONE-PERMISSION-004 documents the item permissions as phone.read/phone.write while automation params grants `phone.*`.
12. **Input focus history vs ui.focus:** `dispatchInput` focus updates both `input.focusedElement` and `ui.focus`; `openApp` overwrites `ui.focus` but not `input.focusedElement`, so the two can diverge.

## Full item table

| ID | Dimension | Scenario | Priority | Status | api_refs | test_ids |
|---|---|---|---|---|---|---|
| PHONE-NORMAL-001 | normal | Cold boot: power on, finish boot, unlock with passcode 1234 to home | P0 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.unlock`, `phone.getState` | `matrix:PHONE-NORMAL-001` |
| PHONE-NORMAL-002 | normal | Power off from home resets foreground app, keyboard and overlays | P0 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.unlock`, `phone.openApp`, `phone.powerOff`, `phone.getState` | `matrix:PHONE-NORMAL-002` |
| PHONE-NORMAL-003 | normal | Lock from foreground app returns to lock screen and clears foreground app | P0 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.unlock`, `phone.openApp`, `phone.lock`, `phone.getState` | `matrix:PHONE-NORMAL-003` |
| PHONE-NORMAL-004 | normal | Unlock is an idempotent no-op when phone is already unlocked | P1 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-NORMAL-004` |
| PHONE-NORMAL-005 | normal | App inventory, foreground tracking and message thread unread reset | P0 | automated | `phone.listApps`, `phone.openMessages`, `phone.getThreads`, `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-NORMAL-005` |
| PHONE-NORMAL-006 | normal | Open and close foreground app returns to home | P0 | automated | `phone.openApp`, `phone.closeApp`, `phone.getState` | `matrix:PHONE-NORMAL-006` |
| PHONE-NORMAL-007 | normal | App switcher shows running apps and switches between apps | P0 | automated | `phone.showAppSwitcher`, `phone.switchApp`, `phone.openApp` | `matrix:PHONE-NORMAL-007` |
| PHONE-NORMAL-008 | normal | goHome closes foreground app and clears overlays | P1 | automated | `phone.openApp`, `phone.goHome`, `phone.getState` | `matrix:PHONE-NORMAL-008` |
| PHONE-NORMAL-009 | normal | Weather app opens in error state with app_error marker | P0 | automated | `phone.openApp`, `phone.getState` | `matrix:PHONE-NORMAL-009` |
| PHONE-NORMAL-010 | normal | Photos app opens in empty state | P0 | automated | `phone.openApp`, `phone.getState` | `matrix:PHONE-NORMAL-010` |
| PHONE-NORMAL-011 | normal | Browser loads URL into loading state then completes with title | P0 | automated | `phone.navigateBrowser`, `phone.completeLoad`, `phone.getState` | `matrix:PHONE-NORMAL-011` |
| PHONE-NORMAL-012 | normal | Browser load error then retryLoad and successful completion | P0 | automated | `phone.navigateBrowser`, `phone.completeLoad`, `phone.retryLoad`, `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-NORMAL-012` |
| PHONE-NORMAL-013 | normal | Map destination sets marker and foreground map app | P0 | automated | `phone.setMapDestination`, `phone.getState` | `matrix:PHONE-NORMAL-013` |
| PHONE-NORMAL-014 | normal | Music play and pause updates audio state | P0 | automated | `phone.playMusic`, `phone.pauseMusic`, `phone.getAudioState` | `matrix:PHONE-NORMAL-014` |
| PHONE-NORMAL-015 | normal | Empty new message thread allows sending first message | P0 | automated | `phone.openMessages`, `phone.sendMessage`, `phone.getState` | `matrix:PHONE-NORMAL-015` |
| PHONE-NORMAL-016 | normal | Sending a message while offline queues it as pending | P1 | automated | `phone.simulate`, `phone.openMessages`, `phone.sendMessage`, `phone.getState` | `matrix:PHONE-NORMAL-016` |
| PHONE-NORMAL-017 | normal | Notification center shows seeded notification then empty state after clear | P0 | automated | `phone.showNotificationCenter`, `phone.hideOverlay`, `phone.simulate`, `phone.getNotifications` | `matrix:PHONE-NORMAL-017` |
| PHONE-NORMAL-018 | normal | Post notification and read notification center list | P1 | automated | `phone.simulate`, `phone.getNotifications` | `matrix:PHONE-NORMAL-018` |
| PHONE-NORMAL-019 | normal | Control center opens and toggles simulated settings | P0 | automated | `phone.showControlCenter`, `phone.setControl`, `phone.hideOverlay` | `matrix:PHONE-NORMAL-019` |
| PHONE-NORMAL-020 | normal | Incoming call answered unmuted and ended | P1 | automated | `phone.receiveCall`, `phone.answerCall`, `phone.endCall`, `phone.getState` | `matrix:PHONE-NORMAL-020` |
| PHONE-NORMAL-021 | normal | Incoming call declined restores home state | P1 | automated | `phone.receiveCall`, `phone.declineCall` | `matrix:PHONE-NORMAL-021` |
| PHONE-NORMAL-022 | normal | Render metrics defaults and renderFrame budgets work without configuration | P0 | automated | `phone.getRenderMetrics`, `phone.renderFrame` | `matrix:PHONE-NORMAL-022` |
| PHONE-NORMAL-023 | normal | Read APIs expose initial resource, input, clipboard, accessibility and localization state | P0 | automated | `phone.getResourceReport`, `phone.getInputState`, `phone.getClipboard`, `phone.getAccessibility`, `phone.getLocalization` | `matrix:PHONE-NORMAL-023` |
| PHONE-NORMAL-024 | normal | Changing simulated volume control updates audio volume and persists through playback | P1 | automated | `phone.setControl`, `phone.playMusic`, `phone.getAudioState` | `matrix:PHONE-NORMAL-024` |
| PHONE-NORMAL-025 | normal | Airplane mode turns off wifi and bluetooth; enabling wifi disables airplane mode | P1 | automated | `phone.setControl`, `phone.getState` | `matrix:PHONE-NORMAL-025` |
| PHONE-UI-001 | ui_state | Off state rejects power-dependent actions and input | P0 | automated | `phone.getState`, `phone.powerOff`, `phone.lock`, `phone.unlock`, `phone.openApp`, `phone.dispatchInput`, `phone.simulate` | `matrix:PHONE-UI-001` |
| PHONE-UI-002 | ui_state | Boot state rejects input, unlock and lock until finishBoot | P1 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.lock`, `phone.unlock`, `phone.openApp`, `phone.dispatchInput`, `phone.simulate` | `matrix:PHONE-UI-002` |
| PHONE-UI-003 | ui_state | Lock screen blocks input, simulation and app opening | P0 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.dispatchInput`, `phone.simulate`, `phone.openApp`, `phone.showNotificationCenter` | `matrix:PHONE-UI-003` |
| PHONE-UI-004 | ui_state | app_crash state blocks openApp, switchApp and goHome until recover | P0 | automated | `phone.openApp`, `phone.switchApp`, `phone.goHome`, `phone.simulate`, `phone.getState` | `matrix:PHONE-UI-004` |
| PHONE-UI-005 | ui_state | Orientation simulation swaps reported dimensions and updates render orientation | P0 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-UI-005` |
| PHONE-UI-006 | ui_state | Split screen and picture-in-picture enter/exit under default Vodaka profile | P1 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-UI-006` |
| PHONE-UI-007 | ui_state | Background and foreground simulation moves app between home and app states | P1 | automated | `phone.openApp`, `phone.simulate`, `phone.getState` | `matrix:PHONE-UI-007` |
| PHONE-UI-008 | ui_state | App async start/completion drives loading to ready UI state | P1 | automated | `phone.openApp`, `phone.simulate`, `phone.getState` | `matrix:PHONE-UI-008` |
| PHONE-UI-009 | ui_state | Incoming call answered while locked is minimized to lock screen | P1 | automated | `phone.receiveCall`, `phone.answerCall`, `phone.endCall`, `phone.simulate`, `phone.getState` | `matrix:PHONE-UI-009` |
| PHONE-UI-010 | ui_state | Locking while call is ringing cancels ringing call | P1 | automated | `phone.receiveCall`, `phone.lock`, `phone.getState` | `matrix:PHONE-UI-010` |
| PHONE-UI-011 | ui_state | Every installed app can be opened by id and enters foreground app state | P1 | automated | `phone.openApp`, `phone.listApps` | `matrix:PHONE-UI-011` |
| PHONE-RENDERING-001 | rendering | setRenderProfile updates all supported render profile fields | P0 | automated | `phone.setRenderProfile`, `phone.getState` | `matrix:PHONE-RENDERING-001` |
| PHONE-RENDERING-002 | rendering | renderFrame clamps work to render budget and reports throttle/drop fields | P0 | automated | `phone.renderFrame` | `matrix:PHONE-RENDERING-002` |
| PHONE-RENDERING-003 | rendering | renderFrame does not persist frameCount/lastFrameMs into render state | P1 | automated | `phone.renderFrame`, `phone.getRenderMetrics` | `matrix:PHONE-RENDERING-003` |
| PHONE-RENDERING-004 | rendering | setAccessibility mirrors fontScale, highContrast and reducedMotion into render profile | P1 | automated | `phone.setAccessibility`, `phone.getState` | `matrix:PHONE-RENDERING-004` |
| PHONE-RENDERING-005 | rendering | Alternative render profile enum values are accepted and preserved | P1 | automated | `phone.setRenderProfile`, `phone.getState` | `matrix:PHONE-RENDERING-005` |
| PHONE-INPUT-001 | input | Touch tap/down/move/up updates pointer, mode and sequence | P0 | automated | `phone.dispatchInput`, `phone.getInputState` | `matrix:PHONE-INPUT-001` |
| PHONE-INPUT-002 | input | Out-of-bounds touch coordinates are rejected with VK_E_PHONE_ARG | P0 | automated | `phone.dispatchInput`, `phone.getInputState` | `matrix:PHONE-INPUT-002` |
| PHONE-INPUT-003 | input | Mouse, gamepad, keyboard and shortcut inputs update input modes | P0 | automated | `phone.dispatchInput`, `phone.getInputState` | `matrix:PHONE-INPUT-003` |
| PHONE-INPUT-004 | input | Swipe up gesture from home opens notification center; non-up swipe stays home | P0 | automated | `phone.dispatchInput`, `phone.getState` | `matrix:PHONE-INPUT-004` |
| PHONE-INPUT-005 | input | Invalid gestures and directions are rejected | P1 | automated | `phone.dispatchInput` | `matrix:PHONE-INPUT-005` |
| PHONE-INPUT-006 | input | Multitouch requires 2..5 fingers and valid action | P1 | automated | `phone.dispatchInput`, `phone.getInputState` | `matrix:PHONE-INPUT-006` |
| PHONE-INPUT-007 | input | Hover, focus and drag input update pointer/focus state | P1 | automated | `phone.dispatchInput`, `phone.getInputState` | `matrix:PHONE-INPUT-007` |
| PHONE-INPUT-008 | input | Virtual keyboard opens and closes for focused field | P1 | automated | `phone.dispatchInput`, `phone.getState` | `matrix:PHONE-INPUT-008` |
| PHONE-INPUT-009 | input | IME composition stores text, language and composing flag | P1 | automated | `phone.dispatchInput`, `phone.getState` | `matrix:PHONE-INPUT-009` |
| PHONE-INPUT-010 | input | Paste updates simulated in-phone clipboard and drafts into IME when keyboard open | P1 | automated | `phone.dispatchInput`, `phone.getClipboard`, `phone.getState` | `matrix:PHONE-INPUT-010` |
| PHONE-INPUT-011 | input | Input is rejected while phone is off, booting or locked | P0 | automated | `phone.dispatchInput`, `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-INPUT-011` |
| PHONE-INPUT-012 | input | Unsupported input type and malformed input payloads are rejected | P1 | automated | `phone.dispatchInput` | `matrix:PHONE-INPUT-012` |
| PHONE-BOUNDARY-001 | boundary | Render profile minimum and maximum numeric boundaries are accepted | P1 | automated | `phone.setRenderProfile` | `matrix:PHONE-BOUNDARY-001` |
| PHONE-BOUNDARY-002 | boundary | Render profile rejects values just outside numeric boundaries | P1 | automated | `phone.setRenderProfile` | `matrix:PHONE-BOUNDARY-002` |
| PHONE-BOUNDARY-003 | boundary | Render profile rejects unknown keys and invalid enum/type values | P1 | automated | `phone.setRenderProfile` | `matrix:PHONE-BOUNDARY-003` |
| PHONE-BOUNDARY-004 | boundary | Accessibility fontScale boundaries 0.8..2.0 and boolean type checks | P1 | automated | `phone.setAccessibility` | `matrix:PHONE-BOUNDARY-004` |
| PHONE-BOUNDARY-005 | boundary | Notification title length boundary 1..120 and body truncation at 512 | P1 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-BOUNDARY-005` |
| PHONE-BOUNDARY-006 | boundary | Message length boundary maxMessageLength 2000 | P1 | automated | `phone.sendMessage`, `phone.openMessages` | `matrix:PHONE-BOUNDARY-006` |
| PHONE-BOUNDARY-007 | boundary | renderFrame frameMs boundaries 0..1000 and invalid types | P1 | automated | `phone.renderFrame` | `matrix:PHONE-BOUNDARY-007` |
| PHONE-BOUNDARY-008 | boundary | Network latency boundaries 0..60000 ms | P1 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-BOUNDARY-008` |
| PHONE-BOUNDARY-009 | boundary | Caller id must be 1..80 characters string | P1 | automated | `phone.receiveCall`, `phone.declineCall`, `phone.getState` | `matrix:PHONE-BOUNDARY-009` |
| PHONE-BOUNDARY-010 | boundary | Transition duration and animation progress boundaries | P1 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-BOUNDARY-010` |
| PHONE-BOUNDARY-011 | boundary | rapid_switch appIds array boundary 2..16 and state requirements | P1 | automated | `phone.simulate`, `phone.openApp` | `matrix:PHONE-BOUNDARY-011` |
| PHONE-BOUNDARY-012 | boundary | IME and paste length boundaries 512 and 4096 characters | P1 | automated | `phone.dispatchInput` | `matrix:PHONE-BOUNDARY-012` |
| PHONE-BOUNDARY-013 | boundary | Touch coordinates at inclusive bounds 0 and 1080x2400 are accepted | P2 | automated | `phone.dispatchInput` | `matrix:PHONE-BOUNDARY-013` |
| PHONE-EXCEPTION-001 | exception | Wrong passcode and failed biometric unlock return VK_E_PHONE_AUTH | P0 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.unlock`, `phone.getState` | `matrix:PHONE-EXCEPTION-001` |
| PHONE-EXCEPTION-002 | exception | Permission denied: read grant cannot execute write method | P0 | automated | `phone.getState`, `phone.powerOn`, `phone.setLanguage` | `matrix:PHONE-EXCEPTION-002` |
| PHONE-EXCEPTION-003 | exception | Write grant without write window fails VK_E_WRITE_WINDOW | P0 | automated | `phone.powerOn`, `phone.setLanguage`, `phone.getState` | `matrix:PHONE-EXCEPTION-003` |
| PHONE-EXCEPTION-004 | exception | Unknown app and unknown message thread return VK_E_PHONE_NOT_FOUND | P0 | automated | `phone.openApp`, `phone.switchApp`, `phone.openMessages`, `phone.simulate` | `matrix:PHONE-EXCEPTION-004` |
| PHONE-EXCEPTION-005 | exception | Invalid state transitions return VK_E_PHONE_STATE | P0 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.closeApp`, `phone.hideOverlay`, `phone.showNotificationCenter`, `phone.showAppSwitcher`, `phone.powerOff`, `phone.lock` | `matrix:PHONE-EXCEPTION-005` |
| PHONE-EXCEPTION-006 | exception | Call state errors and busy call rejection | P0 | automated | `phone.receiveCall`, `phone.answerCall`, `phone.declineCall`, `phone.endCall`, `phone.getState` | `matrix:PHONE-EXCEPTION-006` |
| PHONE-EXCEPTION-007 | exception | Offline network produces app error state for network-dependent app | P0 | automated | `phone.simulate`, `phone.openApp`, `phone.getState` | `matrix:PHONE-EXCEPTION-007` |
| PHONE-EXCEPTION-008 | exception | simulate rejects unknown events and invalid event preconditions | P0 | automated | `phone.simulate` | `matrix:PHONE-EXCEPTION-008` |
| PHONE-EXCEPTION-009 | exception | Map, browser and music argument and offline validation errors | P1 | automated | `phone.setMapDestination`, `phone.navigateBrowser`, `phone.completeLoad`, `phone.playMusic`, `phone.pauseMusic`, `phone.simulate`, `phone.getState` | `matrix:PHONE-EXCEPTION-009` |
| PHONE-EXCEPTION-010 | exception | Control center argument validation errors | P1 | automated | `phone.setControl` | `matrix:PHONE-EXCEPTION-010` |
| PHONE-EXCEPTION-011 | exception | sendMessage requires existing thread and Messages foreground | P1 | automated | `phone.sendMessage`, `phone.openMessages`, `phone.goHome` | `matrix:PHONE-EXCEPTION-011` |
| PHONE-EXCEPTION-012 | exception | Unsupported locale returns VK_E_PHONE_UNSUPPORTED | P1 | automated | `phone.setLanguage`, `phone.getLocalization` | `matrix:PHONE-EXCEPTION-012` |
| PHONE-EXCEPTION-013 | exception | Crash and recover argument and state errors | P1 | automated | `phone.simulate`, `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-EXCEPTION-013` |
| PHONE-PERMISSION-001 | permission | Read-only permission allows all read methods but denies writes | P0 | automated | `phone.listApps`, `phone.getRenderMetrics`, `phone.getLocalization`, `phone.powerOn`, `phone.setLanguage` | `matrix:PHONE-PERMISSION-001` |
| PHONE-PERMISSION-002 | permission | Session with no grants cannot read phone state | P0 | automated | `phone.getState` | `matrix:PHONE-PERMISSION-002` |
| PHONE-PERMISSION-003 | permission | Phone write-only grant cannot read state | P1 | automated | `phone.getState`, `phone.setLanguage` | `matrix:PHONE-PERMISSION-003` |
| PHONE-PERMISSION-004 | permission | Wildcard permission phone.* allows read and write within a write window | P1 | automated | `phone.setLanguage`, `phone.getState` | `matrix:PHONE-PERMISSION-004` |
| PHONE-PERMISSION-005 | permission | Read calls with write window open still work and do not bump version | P1 | automated | `phone.getState`, `phone.renderFrame`, `phone.getNotifications` | `matrix:PHONE-PERMISSION-005` |
| PHONE-SANDBOX-001 | sandbox | Luau sandbox exposes no os/io/debug/dofile/loadstring/getfenv/require/load globals | P0 | automated | — | `matrix:PHONE-SANDBOX-001` |
| PHONE-SANDBOX-002 | sandbox | Sandbox PhoneKit write call without write permission fails VK_E_PERMISSION inside script error | P0 | automated | `phone.powerOn` | `matrix:PHONE-SANDBOX-002` |
| PHONE-SANDBOX-003 | sandbox | Infinite loop in Luau script is terminated by instruction budget | P0 | automated | — | `matrix:PHONE-SANDBOX-003` |
| PHONE-SANDBOX-004 | sandbox | Memory blowup in Luau script is terminated by memory limit | P0 | automated | — | `matrix:PHONE-SANDBOX-004` |
| PHONE-SANDBOX-005 | sandbox | Unknown PhoneKit method throws VK_E_NOT_FOUND from host in Luau | P0 | automated | — | `matrix:PHONE-SANDBOX-005` |
| PHONE-SANDBOX-006 | sandbox | ViceKit.invoke on missing API returns false and VK_E_NOT_FOUND error table | P0 | automated | — | `matrix:PHONE-SANDBOX-006` |
| PHONE-SANDBOX-007 | sandbox | Read-only script with phone.write grant cannot write without write window | P0 | automated | `phone.powerOn` | `matrix:PHONE-SANDBOX-007` |
| PHONE-SANDBOX-008 | sandbox | Read-only PhoneKit getState works from Luau and returns expected state fields | P1 | automated | `phone.getState` | `matrix:PHONE-SANDBOX-008` |
| PHONE-SANDBOX-009 | sandbox | PhoneKit.getRenderMetrics and renderFrame are callable from Luau SDK | P1 | automated | `phone.getRenderMetrics`, `phone.renderFrame` | `matrix:PHONE-SANDBOX-009` |
| PHONE-SANDBOX-010 | sandbox | Runtime script error propagates as VK_E_VM_SCRIPT | P1 | automated | — | `matrix:PHONE-SANDBOX-010` |
| PHONE-SANDBOX-011 | sandbox | SDK constants match kit version and API version in Luau | P1 | automated | — | `matrix:PHONE-SANDBOX-011` |
| PHONE-SANDBOX-012 | sandbox | Invalid host API method name via ViceKit.invoke returns VK_E_ARG error envelope | P1 | automated | — | `matrix:PHONE-SANDBOX-012` |
| PHONE-TIMING-001 | timing | App async error then retry then complete restores ready state | P1 | automated | `phone.openApp`, `phone.simulate`, `phone.getState` | `matrix:PHONE-TIMING-001` |
| PHONE-TIMING-002 | timing | Async load timeout is retryable and retry succeeds | P1 | automated | `phone.openApp`, `phone.simulate`, `phone.getState` | `matrix:PHONE-TIMING-002` |
| PHONE-TIMING-003 | timing | Network offline/online transitions and latency reset on reconnect | P0 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-TIMING-003` |
| PHONE-TIMING-004 | timing | Transition double start fails busy, animation can interrupt, transition_end applies target | P0 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-TIMING-004` |
| PHONE-TIMING-005 | timing | rapid_switch cycles through apps and updates background flags and transitionSeq | P1 | automated | `phone.openApp`, `phone.simulate`, `phone.getState` | `matrix:PHONE-TIMING-005` |
| PHONE-TIMING-006 | timing | Suspend and resume preserve foreground app state | P1 | automated | `phone.openApp`, `phone.simulate`, `phone.getState` | `matrix:PHONE-TIMING-006` |
| PHONE-TIMING-007 | timing | Browser load timeout followed by phone.retryLoad and completion | P1 | automated | `phone.navigateBrowser`, `phone.simulate`, `phone.retryLoad`, `phone.completeLoad` | `matrix:PHONE-TIMING-007` |
| PHONE-TIMING-008 | timing | Two async start events increment loading attempt counter | P1 | automated | `phone.simulate`, `phone.getState`, `phone.openApp` | `matrix:PHONE-TIMING-008` |
| PHONE-CONCURRENCY-001 | concurrency | 8 parallel reads of phone.getState return same resource version | P0 | automated | `phone.getState` | `matrix:PHONE-CONCURRENCY-001` |
| PHONE-CONCURRENCY-002 | concurrency | Serialized writes of phone.setLanguage execute in order and bump version by count | P0 | automated | `phone.setLanguage` | `matrix:PHONE-CONCURRENCY-002` |
| PHONE-CONCURRENCY-003 | concurrency | Duplicate idempotency key on phone.setLanguage bumps version once | P0 | automated | `phone.setLanguage` | `matrix:PHONE-CONCURRENCY-003` |
| PHONE-CONCURRENCY-004 | concurrency | Stale read_version fails after intervening write | P0 | automated | `phone.getState`, `phone.setLanguage` | `matrix:PHONE-CONCURRENCY-004` |
| PHONE-CONCURRENCY-005 | concurrency | 6 parallel reads of phone.listApps return stable app inventory | P1 | automated | `phone.listApps` | `matrix:PHONE-CONCURRENCY-005` |
| PHONE-CONCURRENCY-006 | concurrency | Serialized writes of phone.setAccessibility bump version by count | P1 | automated | `phone.setAccessibility` | `matrix:PHONE-CONCURRENCY-006` |
| PHONE-PERFORMANCE-001 | performance | Repeated renderFrame calls with heavy work clamp to 8ms budget | P1 | automated | `phone.renderFrame` | `matrix:PHONE-PERFORMANCE-001` |
| PHONE-PERFORMANCE-002 | performance | Frame under budget is not throttled and reports no drops | P1 | automated | `phone.renderFrame` | `matrix:PHONE-PERFORMANCE-002` |
| PHONE-PERFORMANCE-003 | performance | Render budget reported by metrics matches renderFrame clamping before hotpatch | P1 | automated | `phone.renderFrame`, `phone.getRenderMetrics` | `matrix:PHONE-PERFORMANCE-003` |
| PHONE-RESOURCE-001 | resource | Notification limit maxNotifications 32 rejects 33rd with VK_E_LIMIT then clear resets | P0 | automated | `phone.simulate`, `phone.getNotifications`, `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-RESOURCE-001` |
| PHONE-RESOURCE-002 | resource | Resource report stays bounded and exposes leakedHandles/loadedAudio | P1 | automated | `phone.getResourceReport`, `phone.playMusic`, `phone.openApp`, `phone.getState` | `matrix:PHONE-RESOURCE-002` |
| PHONE-RESOURCE-003 | resource | Map marker history is capped at 16 entries via slice(-15)+current | P1 | automated | `phone.setMapDestination`, `phone.getState` | `matrix:PHONE-RESOURCE-003` |
| PHONE-RESOURCE-004 | resource | Browser history is capped at 20 entries | P1 | automated | `phone.navigateBrowser`, `phone.getState` | `matrix:PHONE-RESOURCE-004` |
| PHONE-RESOURCE-005 | resource | Music playlist is capped at 20 entries | P1 | automated | `phone.playMusic`, `phone.getState` | `matrix:PHONE-RESOURCE-005` |
| PHONE-RESOURCE-006 | resource | Input focus history is capped at 32 entries | P1 | automated | `phone.dispatchInput`, `phone.getState` | `matrix:PHONE-RESOURCE-006` |
| PHONE-RESOURCE-007 | resource | Browser attempts counter increments across repeated failed loads | P1 | automated | `phone.navigateBrowser`, `phone.completeLoad`, `phone.retryLoad`, `phone.getState` | `matrix:PHONE-RESOURCE-007` |
| PHONE-DISK-001 | disk | Disk guard artifact budget rejects or rotates bounded artifacts | P1 | automated | — | `matrix:PHONE-DISK-001` |
| PHONE-DISK-002 | disk | Disk guard rotates log files under maxLogFiles | P1 | automated | — | `matrix:PHONE-DISK-002` |
| PHONE-DISK-003 | disk | Full memory dump snapshot is denied with VK_E_FULL_DUMP_DENIED | P1 | automated | — | `matrix:PHONE-DISK-003` |
| PHONE-DISK-004 | disk | Oversized snapshot spill is denied with VK_E_SNAPSHOT_DENIED | P1 | automated | — | `matrix:PHONE-DISK-004` |
| PHONE-DISK-005 | disk | Disk guard cleanupExpired removes expired artifacts | P2 | automated | — | `matrix:PHONE-DISK-005` |
| PHONE-DISK-006 | disk | Phone analysis evidence artifacts stay within DiskGuard artifact budget | P1 | automated | — | `matrix:PHONE-DISK-006` |
| PHONE-COMPAT-001 | compatibility | Larp-City profile supports general phone state reads | P0 | automated | `phone.getState`, `phone.getRenderMetrics`, `phone.getLocalization` | `matrix:PHONE-COMPAT-001` |
| PHONE-COMPAT-002 | compatibility | Larp-City profile rejects PiP enter with VK_E_PHONE_UNSUPPORTED | P0 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-COMPAT-002` |
| PHONE-COMPAT-003 | compatibility | Larp-City profile rejects split-screen enable with VK_E_PHONE_UNSUPPORTED | P0 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-COMPAT-003` |
| PHONE-COMPAT-004 | compatibility | Larp-City profile still allows render profile, input and frame budget simulation | P1 | automated | `phone.setRenderProfile`, `phone.dispatchInput`, `phone.renderFrame`, `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-COMPAT-004` |
| PHONE-COMPAT-005 | compatibility | Vodaka default profile allows split screen and PiP capabilities | P1 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-COMPAT-005` |
| PHONE-RESOLUTION-001 | resolution_dpi | Resolution, DPI and scale profile updates are persisted in state | P0 | automated | `phone.setRenderProfile`, `phone.getState` | `matrix:PHONE-RESOLUTION-001` |
| PHONE-RESOLUTION-002 | resolution_dpi | Input bounds follow updated render profile width/height | P1 | automated | `phone.setRenderProfile`, `phone.dispatchInput`, `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-RESOLUTION-002` |
| PHONE-RESOLUTION-003 | resolution_dpi | Width/height must be integers while DPI/scale accept fractional numbers in range | P1 | automated | `phone.setRenderProfile` | `matrix:PHONE-RESOLUTION-003` |
| PHONE-RESOLUTION-004 | resolution_dpi | HDR and colorSpace profile combinations validate and persist | P1 | automated | `phone.setRenderProfile`, `phone.getState` | `matrix:PHONE-RESOLUTION-004` |
| PHONE-LOCALIZATION-001 | localization | RTL locales ar-SA and he-IL set rtl true while others false | P0 | automated | `phone.setLanguage`, `phone.getLocalization`, `phone.getState` | `matrix:PHONE-LOCALIZATION-001` |
| PHONE-LOCALIZATION-002 | localization | All eight supported locales are accepted | P1 | automated | `phone.setLanguage` | `matrix:PHONE-LOCALIZATION-002` |
| PHONE-LOCALIZATION-003 | localization | IME defaults to configured phone language | P1 | automated | `phone.setLanguage`, `phone.dispatchInput`, `phone.getState` | `matrix:PHONE-LOCALIZATION-003` |
| PHONE-LOCALIZATION-004 | localization | RTL flag persists across app switches and is reported by getLocalization | P2 | automated | `phone.setLanguage`, `phone.openApp`, `phone.getLocalization` | `matrix:PHONE-LOCALIZATION-004` |
| PHONE-ACCESSIBILITY-001 | accessibility | Accessibility options update state and mirror to render profile | P0 | automated | `phone.setAccessibility`, `phone.getAccessibility`, `phone.getState` | `matrix:PHONE-ACCESSIBILITY-001` |
| PHONE-ACCESSIBILITY-002 | accessibility | Partial accessibility update preserves unspecified fields | P1 | automated | `phone.setAccessibility`, `phone.getAccessibility` | `matrix:PHONE-ACCESSIBILITY-002` |
| PHONE-ACCESSIBILITY-003 | accessibility | Accessibility toggles back to default false and scale 1.0 | P1 | automated | `phone.setAccessibility`, `phone.getState` | `matrix:PHONE-ACCESSIBILITY-003` |
| PHONE-VERSION-001 | version | Write methods increment resource version once; reads and no-op unlock do not | P0 | automated | `phone.getState`, `phone.powerOn`, `phone.finishBoot`, `phone.unlock` | `matrix:PHONE-VERSION-001` |
| PHONE-VERSION-002 | version | Failed writes do not increment resource version | P1 | automated | `phone.getState`, `phone.openApp`, `phone.setRenderProfile`, `phone.setLanguage` | `matrix:PHONE-VERSION-002` |
| PHONE-VERSION-003 | version | getState.resource_version matches kernel resource version snapshot | P1 | automated | `phone.getState`, `phone.setLanguage` | `matrix:PHONE-VERSION-003` |
| PHONE-VERSION-004 | version | Luau SDK version constants match kit metadata and API version | P1 | automated | — | `matrix:PHONE-VERSION-004` |
| PHONE-HOTPATCH-001 | hotpatch | config_hot renderBudgetMs 8 -> 4 clamps renderFrame to 4ms and rollback restores 8ms | P0 | automated | `phone.renderFrame`, `phone.getRenderMetrics` | `matrix:PHONE-HOTPATCH-001` |
| PHONE-HOTPATCH-002 | hotpatch | function_hook phone.renderBudget with scale 0.25 reduces frame work to 5ms and rollback restores default | P0 | automated | `phone.renderFrame` | `matrix:PHONE-HOTPATCH-002` |
| PHONE-HOTPATCH-003 | hotpatch | memory_bytes patch of phone.render.config offset 0 8 -> 16 raises effective budget and rollback restores 8 | P0 | automated | `phone.renderFrame` | `matrix:PHONE-HOTPATCH-003` |
| PHONE-HOTPATCH-004 | hotpatch | vtable patch phone.render.dispatch swaps to alternate pointer and rollback restores default dispatch | P0 | automated | `phone.renderFrame` | `matrix:PHONE-HOTPATCH-004` |
| PHONE-HOTPATCH-005 | hotpatch | api_intercept tag on phone.getRenderMetrics adds patched_by field and rollback clears interceptor | P0 | automated | `phone.getRenderMetrics` | `matrix:PHONE-HOTPATCH-005` |
| PHONE-HOTPATCH-006 | hotpatch | config_hot renderBudgetMs 8 -> 2 extreme budget and idempotent reapply | P1 | automated | `phone.renderFrame`, `phone.getRenderMetrics` | `matrix:PHONE-HOTPATCH-006` |
| PHONE-ROLLBACK-001 | rollback | Verification failure auto-rolls back config_hot renderBudgetMs to 8 | P0 | automated | `phone.renderFrame`, `phone.getRenderMetrics` | `matrix:PHONE-ROLLBACK-001` |
| PHONE-ROLLBACK-002 | rollback | Verification check failure auto-rolls back vtable dispatch patch | P1 | automated | `phone.renderFrame` | `matrix:PHONE-ROLLBACK-002` |
| PHONE-STATE-001 | state_machine | Full UI state machine walk off -> boot -> lock -> home -> app -> switcher -> app -> home -> lock -> off | P0 | automated | `phone.powerOn`, `phone.finishBoot`, `phone.unlock`, `phone.openApp`, `phone.showAppSwitcher`, `phone.switchApp`, `phone.goHome`, `phone.lock`, `phone.powerOff`, `phone.getState` | `matrix:PHONE-STATE-001` |
| PHONE-STATE-002 | state_machine | getState advertises simulated-only capabilities and kernel profile | P1 | automated | `phone.getState` | `matrix:PHONE-STATE-002` |
| PHONE-STATE-003 | state_machine | showAppSwitcher allowed from home but not from overlay; openApp works from app_switcher | P1 | automated | `phone.showAppSwitcher`, `phone.openApp`, `phone.showNotificationCenter`, `phone.hideOverlay`, `phone.switchApp` | `matrix:PHONE-STATE-003` |
| PHONE-STATE-004 | state_machine | Opening a second app backgrounds the first and tracks previousAppId | P1 | automated | `phone.openApp`, `phone.getState` | `matrix:PHONE-STATE-004` |
| PHONE-STATE-005 | state_machine | Overlay opened from app hides and restores foreground app | P1 | automated | `phone.openApp`, `phone.showNotificationCenter`, `phone.showControlCenter`, `phone.hideOverlay` | `matrix:PHONE-STATE-005` |
| PHONE-STATE-006 | state_machine | goHome clears weather error marker and overlay | P1 | automated | `phone.openApp`, `phone.showNotificationCenter`, `phone.goHome`, `phone.getState` | `matrix:PHONE-STATE-006` |
| PHONE-STATE-007 | state_machine | Locking clears keyboardOpen and foreground app fields | P1 | automated | `phone.openApp`, `phone.dispatchInput`, `phone.lock`, `phone.getState` | `matrix:PHONE-STATE-007` |
| PHONE-STATE-008 | state_machine | goHome from recovery screen recovers UI to home | P2 | automated | `phone.simulate`, `phone.goHome`, `phone.getState` | `matrix:PHONE-STATE-008` |
| PHONE-RECOVERY-001 | recovery | App crash then recover shows recovery screen, marks app ready, increments attempts | P0 | automated | `phone.openApp`, `phone.simulate`, `phone.getState` | `matrix:PHONE-RECOVERY-001` |
| PHONE-RECOVERY-002 | recovery | Crash recovery with restartApp true relaunches crashed app | P1 | automated | `phone.openApp`, `phone.simulate`, `phone.getState` | `matrix:PHONE-RECOVERY-002` |
| PHONE-RECOVERY-003 | recovery | Recovery attempts counter accumulates across two crash/recover cycles | P1 | automated | `phone.simulate`, `phone.openApp`, `phone.getState` | `matrix:PHONE-RECOVERY-003` |
| PHONE-RECOVERY-004 | recovery | Crash default appId uses foreground app or phone when none open | P1 | automated | `phone.simulate`, `phone.getState` | `matrix:PHONE-RECOVERY-004` |
| PHONE-API-001 | platform | All read-only phone API methods are callable and return documented shapes | P0 | automated | `phone.getState`, `phone.listApps`, `phone.getNotifications`, `phone.getThreads`, `phone.getRenderMetrics`, `phone.getResourceReport`, `phone.getInputState`, `phone.getAudioState`, `phone.getClipboard`, `phone.getAccessibility`, `phone.getLocalization`, `phone.renderFrame` | `matrix:PHONE-API-001` |
| PHONE-API-002 | platform | Missing required arguments fail with PhoneKit-specific codes | P1 | automated | `phone.openApp`, `phone.receiveCall`, `phone.dispatchInput`, `phone.setControl`, `phone.sendMessage` | `matrix:PHONE-API-002` |
| PHONE-PLATFORM-001 | platform | Simulated airplane mode and controls never touch real device radios; capabilities stay simulatedOnly | P1 | automated | `phone.setControl`, `phone.getState` | `matrix:PHONE-PLATFORM-001` |
| PHONE-PLATFORM-002 | platform | Launcher profile and simulated-only capabilities are surfaced through getState | P1 | automated | `phone.getState` | `matrix:PHONE-PLATFORM-002` |
| PHONE-SECURITY-001 | security | Sandbox explicitly rejects scripts if os/io/debug/dofile/loadstring/getfenv globals exist | P0 | automated | — | `matrix:PHONE-SECURITY-001` |
| PHONE-SECURITY-002 | security | Sandbox cannot write phone state without phone.write permission | P0 | automated | `phone.setLanguage` | `matrix:PHONE-SECURITY-002` |
| PHONE-SECURITY-003 | security | In-phone clipboard is isolated from host clipboard and only updated by paste input | P0 | automated | `phone.getClipboard`, `phone.dispatchInput`, `phone.getState` | `matrix:PHONE-SECURITY-003` |
| PHONE-SECURITY-004 | security | ViceKit.invoke rejects malformed method names with VK_E_ARG envelope | P1 | automated | — | `matrix:PHONE-SECURITY-004` |
| PHONE-SECURITY-005 | security | Unlock passcode check rejects wrong pin before mutating state | P1 | automated | `phone.unlock`, `phone.getState` | `matrix:PHONE-SECURITY-005` |
| PHONE-PLATFORM-003 | platform | Real Vodaka in-game phone UI rendering and input interaction | P1 | manual | `phone.getState`, `phone.openApp`, `phone.dispatchInput` | `manual:PHONE-PLATFORM-003` |
| PHONE-RENDERING-006 | rendering | Actual GPU HDR and colorSpace output fidelity on Vodaka renderer | P1 | manual | `phone.setRenderProfile` | `manual:PHONE-RENDERING-006` |
| PHONE-RENDERING-007 | rendering | Real screenshot and screen recording capture of phone UI states | P1 | manual | `phone.openApp`, `phone.simulate`, `phone.getState` | `manual:PHONE-RENDERING-007` |
| PHONE-RESOLUTION-005 | resolution_dpi | Real display DPI and resolution scaling on hardware display | P1 | manual | `phone.setRenderProfile`, `phone.dispatchInput` | `manual:PHONE-RESOLUTION-005` |
| PHONE-INPUT-013 | input | Real touch hardware taps, swipes and multitouch latency | P1 | manual | `phone.dispatchInput`, `phone.getInputState` | `manual:PHONE-INPUT-013` |
| PHONE-INPUT-014 | input | Real gamepad hardware mapping and focus navigation | P1 | manual | `phone.dispatchInput`, `phone.getInputState` | `manual:PHONE-INPUT-014` |
| PHONE-INPUT-015 | input | Real host IME composition and clipboard paste through game bridge | P1 | manual | `phone.dispatchInput`, `phone.getClipboard`, `phone.getState` | `manual:PHONE-INPUT-015` |
| PHONE-LOCALIZATION-005 | localization | Real font shaping, emoji, RTL layout and long text overflow rendering | P1 | manual | `phone.setLanguage`, `phone.setRenderProfile`, `phone.openMessages` | `manual:PHONE-LOCALIZATION-005` |
| PHONE-ACCESSIBILITY-004 | accessibility | Real accessibility font scale, high contrast, reduced motion and screen reader behavior | P1 | manual | `phone.setAccessibility`, `phone.getAccessibility` | `manual:PHONE-ACCESSIBILITY-004` |
| PHONE-RESOURCE-008 | resource | Real audio playback, pause, volume and mute through game audio mixer | P1 | manual | `phone.playMusic`, `phone.pauseMusic`, `phone.setControl`, `phone.getAudioState` | `manual:PHONE-RESOURCE-008` |
| PHONE-COMPAT-006 | compatibility | Larp-City real windowed mode rendering and input behavior | P1 | manual | `phone.getState`, `phone.openApp`, `phone.dispatchInput` | `manual:PHONE-COMPAT-006` |
| PHONE-COMPAT-007 | compatibility | Larp-City real fullscreen mode and resolution switch behavior | P1 | manual | `phone.getState`, `phone.dispatchInput`, `phone.renderFrame` | `manual:PHONE-COMPAT-007` |
| PHONE-COMPAT-008 | compatibility | Larp-City multi-monitor and mixed-DPI setup | P2 | manual | `phone.setRenderProfile`, `phone.getState` | `manual:PHONE-COMPAT-008` |
| PHONE-VERSION-005 | version | Game version differences beyond 1.0.2.1 compatibility check | P1 | manual | `phone.getState`, `phone.renderFrame`, `phone.openApp` | `manual:PHONE-VERSION-005` |
| PHONE-PERFORMANCE-004 | performance | Real frame pacing, fps, jank and probe-based metrics capture | P1 | manual | `phone.renderFrame`, `phone.getRenderMetrics` | `manual:PHONE-PERFORMANCE-004` |
| PHONE-RECOVERY-005 | recovery | Real phone app crash and recovery across launcher restart | P1 | manual | `phone.simulate`, `phone.getState` | `manual:PHONE-RECOVERY-005` |
| PHONE-LIFECYCLE-001 | lifecycle | Real suspend/resume lifecycle when launcher backgrounds or minimizes game | P2 | manual | `phone.simulate`, `phone.getState`, `phone.getAudioState` | `manual:PHONE-LIFECYCLE-001` |
| PHONE-UI-012 | ui_state | Real incoming call overlay integration with game phone UI | P2 | manual | `phone.receiveCall`, `phone.answerCall`, `phone.declineCall` | `manual:PHONE-UI-012` |
| PHONE-NORMAL-026 | normal | Real in-game browser error pages and offline/timeout UX rendering | P2 | manual | `phone.navigateBrowser`, `phone.completeLoad`, `phone.retryLoad` | `manual:PHONE-NORMAL-026` |
| PHONE-RENDERING-008 | rendering | Real in-game hotpatch renderBudgetMs effect on phone UI frame pacing under Vodaka | P2 | manual | `phone.renderFrame`, `phone.getRenderMetrics` | `manual:PHONE-RENDERING-008` |
| PHONE-SECURITY-006 | security | Real anti-cheat detection or ban risk when attaching ViceKit runtime | P2 | uncovered | — | — |
| PHONE-PLATFORM-004 | platform | Real device APIs (camera hardware, telephony/SIM, Wi-Fi/Bluetooth radios) invocation | P2 | uncovered | `phone.setControl`, `phone.openApp` | — |
| PHONE-RESOLUTION-006 | resolution_dpi | 8K, ultrawide and >3840px display resolutions | P2 | uncovered | `phone.setRenderProfile` | — |
| PHONE-LOCALIZATION-006 | localization | Exotic locales and regional variants outside the 8 supported locales | P2 | uncovered | `phone.setLanguage` | — |
| PHONE-LOCALIZATION-007 | localization | Complex Unicode bidi, combining marks and emoji ZWJ sequence font fallback | P2 | uncovered | `phone.setLanguage`, `phone.setRenderProfile` | — |
| PHONE-INPUT-016 | input | Real OS virtual keyboard candidate window and IME protocol details | P2 | uncovered | `phone.dispatchInput` | — |
| PHONE-INPUT-017 | input | Stylus/pen pressure, hover tilt and exotic multitouch gestures | P2 | uncovered | `phone.dispatchInput` | — |
| PHONE-RENDERING-009 | rendering | Real GPU driver crash and DXGI device-lost recovery | P2 | uncovered | `phone.renderFrame` | — |
| PHONE-RESOURCE-009 | resource | Real audio device change and Bluetooth audio routing | P2 | uncovered | `phone.playMusic`, `phone.setControl` | — |
| PHONE-SANDBOX-013 | sandbox | Production-sized Luau mod memory pressure and host OOM behavior | P2 | uncovered | — | — |
| PHONE-DISK-007 | disk | Host disk full, read-only filesystem and permission-denied write failures | P2 | uncovered | — | — |
| PHONE-TIMING-009 | timing | Real network captive portal, TLS errors and variable latency in game browser | P2 | uncovered | `phone.navigateBrowser`, `phone.completeLoad`, `phone.retryLoad` | — |
| PHONE-HOTPATCH-007 | hotpatch | Hotpatch persistence and reattach behavior across real launcher process restarts | P2 | uncovered | — | — |
| PHONE-COMPAT-009 | compatibility | Future Larp-City versions adding split-screen or PiP support | P2 | uncovered | `phone.simulate`, `phone.getState` | — |
| PHONE-RENDERING-010 | rendering | VSync tearing, frame limiter and HDR tone mapping on real display pipeline | P2 | uncovered | `phone.setRenderProfile`, `phone.renderFrame` | — |
| PHONE-ACCESSIBILITY-005 | accessibility | Synchronization with OS-level accessibility settings and focus rings | P2 | uncovered | `phone.setAccessibility`, `phone.getAccessibility` | — |
| PHONE-LIFECYCLE-002 | lifecycle | Real hardware power button suspend and battery saver throttling | P2 | uncovered | `phone.simulate`, `phone.getState` | — |
