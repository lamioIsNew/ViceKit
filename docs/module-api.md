# ViceKit Module API Reference

This reference aligns with the live kit API catalog produced by
`node tools/api-dump/dump.js` (8 kits, 209 public methods) and the Node
implementations in `core/`. Field names and enums match
`protocols/*.proto` and `sdk/schema/*.schema.json`.

## Conventions

- **Method names:** every kit method is `<kit>.<method>` (for example
  `phone.renderFrame`, `camera.getState`). Luau bindings expose the same methods
  as `PhoneKit.renderFrame({...})` etc., calling the whitelisted host API.
- **Kinds:** `read` methods require `<kit>.read`; `write` methods require
  `<kit>.write` and must execute inside an active global write window with
  `write_intent=true`. Readiness and permissions are re-checked by
  `RuntimeAgent`/`CommandBus`.
- **Permissions:** exact match, `<namespace>.*`, prefix wildcard, or `*`.
  Kit permissions are `<kit>.read` and `<kit>.write`; admin permissions are
  `analysis.probe`, `hotpatch.apply`, `hotpatch.verify`, `hotpatch.rollback`,
  `runtime.snapshot`, `artifact.write`, `artifact.read`, `orchestrator.submit`,
  `orchestrator.start`, `orchestrator.control`, `orchestrator.complete`,
  `checkpoint.commit`, `write.window`, `disk.admin`.
- **Resource versions:** each kit has a monotonically increasing integer
  version. Every state mutation via `kernel.mutate` bumps the version by 1.
  Write results include `resource_version`; reads return version inside `value`
  where documented. `read_version` may be a scalar for the kit or a map
  `{kit: version}`; mismatch fails with `VK_E_READ_VERSION`.
- **Error envelope:** every failure crossing a public boundary is
  `ViceKitError { code: "VK_E_*", message, details }` serialized to
  `{ "code": "...", "message": "...", "details": {...} }`. Unknown errors are
  normalized to `VK_E_CONFLICT`. Command results on success are
  `{ ok: true, command_id, method, kit, kind, value, resource_version,
  read_version, trace_id }` and values are deep-cloned.
- **Common command errors:** `VK_E_PERMISSION`, `VK_E_WRITE_WINDOW`,
  `VK_E_READ_VERSION`, `VK_E_TIMEOUT`, `VK_E_NOT_FOUND`, `VK_E_ARG`.
- **Domain errors:** each kit declares its own `VK_E_<KIT>_*` codes listed
  below; handlers may also return generic `VK_E_ARG`/`VK_E_NOT_FOUND`.

---

## Kit API tables

### phone

Permissions: `phone.read`, `phone.write`. Error codes: `VK_E_PHONE_STATE`,
`VK_E_PHONE_ARG`, `VK_E_PHONE_NOT_FOUND`, `VK_E_PHONE_AUTH`,
`VK_E_PHONE_CRASHED`, `VK_E_PHONE_UNSUPPORTED`, `VK_E_PHONE_BUSY`.
Probe points: `phone.frame`, `phone.ui`, `phone.input`, `phone.power`,
`phone.simulate`, `phone.resource`. Config: `renderBudgetMs`, `updateHz`,
`maxNotifications`, `maxMessageLength`, `appSwitchDelayMs`. Memory region:
`phone.render.config` (16 bytes). Vtable: `phone.render.dispatch`.

| Method | Kind | Permission | Key args / returns / behavior | Error codes |
|---|---|---|---|---|
| `phone.getState` | read | `phone.read` | Returns complete simulated phone state, resource version and capability flags. | `VK_E_PHONE_*` |
| `phone.listApps` | read | `phone.read` | Lists installed simulated apps with foreground/background state. | `VK_E_PHONE_*` |
| `phone.getNotifications` | read | `phone.read` | Returns notification-center entries. | `VK_E_PHONE_*` |
| `phone.getThreads` | read | `phone.read` | Returns simulated message threads. | `VK_E_PHONE_*` |
| `phone.getRenderMetrics` | read | `phone.read` | Returns render profile, counters and latest frame metrics. | `VK_E_PHONE_*` |
| `phone.getResourceReport` | read | `phone.read` | Returns simulated resource handle counts (textures, fonts, audio, handles). | `VK_E_PHONE_*` |
| `phone.getInputState` | read | `phone.read` | Returns input mode, pointer, focus and IME state. | `VK_E_PHONE_*` |
| `phone.getAudioState` | read | `phone.read` | Returns simulated audio playback state. | `VK_E_PHONE_*` |
| `phone.getClipboard` | read | `phone.read` | Returns the simulated in-phone clipboard only. | `VK_E_PHONE_*` |
| `phone.getAccessibility` | read | `phone.read` | Returns font scale, contrast, reduced motion, screen reader options. | `VK_E_PHONE_*` |
| `phone.getLocalization` | read | `phone.read` | Returns locale, text direction and time format. | `VK_E_PHONE_*` |
| `phone.renderFrame` | read | `phone.read` | `{frameMs?}`; computes one simulated frame from runtime render budget, memory word and dispatch vtable. | `VK_E_PHONE_*` |
| `phone.powerOn` | write | `phone.write` | Powers on and enters boot state. | `VK_E_PHONE_*` |
| `phone.finishBoot` | write | `phone.write` | Finishes boot and shows lock screen. | `VK_E_PHONE_*` |
| `phone.powerOff` | write | `phone.write` | Powers off from any powered state. | `VK_E_PHONE_*` |
| `phone.lock` | write | `phone.write` | Locks and returns to lock screen. | `VK_E_PHONE_*` |
| `phone.unlock` | write | `phone.write` | `{pin?, method?}`; simulated passcode `1234`, simulated biometric; no real auth API. | `VK_E_PHONE_AUTH`, `VK_E_PHONE_*` |
| `phone.openApp` | write | `phone.write` | `{appId}`; opens one of messages, camera, map, browser, music, settings, photos, weather, phone. | `VK_E_PHONE_NOT_FOUND`, `VK_E_PHONE_*` |
| `phone.closeApp` | write | `phone.write` | Closes foreground app and returns home. | `VK_E_PHONE_*` |
| `phone.showAppSwitcher` | write | `phone.write` | Shows app switcher from an app or home. | `VK_E_PHONE_*` |
| `phone.switchApp` | write | `phone.write` | `{appId}`; switches from switcher or directly while an app is open. | `VK_E_PHONE_*` |
| `phone.goHome` | write | `phone.write` | Returns home, closing overlays and foreground app. | `VK_E_PHONE_*` |
| `phone.showNotificationCenter` | write | `phone.write` | Opens notification center overlay (or empty state). | `VK_E_PHONE_*` |
| `phone.showControlCenter` | write | `phone.write` | Opens simulated control center; never toggles real radios. | `VK_E_PHONE_*` |
| `phone.hideOverlay` | write | `phone.write` | Closes notification/control center and restores previous app/home. | `VK_E_PHONE_*` |
| `phone.setControl` | write | `phone.write` | `{key, value}`; simulated toggles wifi/bluetooth/brightness/volume/airplaneMode/doNotDisturb. | `VK_E_PHONE_*` |
| `phone.receiveCall` | write | `phone.write` | `{from}`; simulates incoming call overlay. | `VK_E_PHONE_*` |
| `phone.answerCall` | write | `phone.write` | Answers ringing simulated call. | `VK_E_PHONE_*` |
| `phone.declineCall` | write | `phone.write` | Declines ringing simulated call. | `VK_E_PHONE_*` |
| `phone.endCall` | write | `phone.write` | Ends active simulated call. | `VK_E_PHONE_*` |
| `phone.openMessages` | write | `phone.write` | `{threadId}`; opens Messages on a simulated thread. | `VK_E_PHONE_*` |
| `phone.sendMessage` | write | `phone.write` | `{threadId, text}`; sends simulated message (queued offline). | `VK_E_PHONE_*` |
| `phone.setMapDestination` | write | `phone.write` | `{x, y, label?}`; opens map and sets simulated marker. | `VK_E_PHONE_*` |
| `phone.navigateBrowser` | write | `phone.write` | `{url}`; opens simulated browser (no real network). | `VK_E_PHONE_*` |
| `phone.completeLoad` | write | `phone.write` | `{ok, title?, error?}`; completes/fails pending simulated load. | `VK_E_PHONE_*` |
| `phone.retryLoad` | write | `phone.write` | Retries failed simulated load. | `VK_E_PHONE_*` |
| `phone.playMusic` | write | `phone.write` | `{track}`; opens music app and plays simulated track. | `VK_E_PHONE_*` |
| `phone.pauseMusic` | write | `phone.write` | Pauses simulated audio. | `VK_E_PHONE_*` |
| `phone.setLanguage` | write | `phone.write` | `{locale}`; sets locale/direction (`ar-SA`/`he-IL` RTL). | `VK_E_PHONE_*` |
| `phone.setAccessibility` | write | `phone.write` | `{fontScale?, highContrast?, reducedMotion?, screenReader?}`; fontScale 0.8..2.0. | `VK_E_PHONE_*` |
| `phone.setRenderProfile` | write | `phone.write` | `{...profile}`; resolution, DPI, scale, HDR, colorSpace, fps, vsync, antialias, blur, shadows, transparency, overflow, emoji, font. | `VK_E_PHONE_*` |
| `phone.dispatchInput` | write | `phone.write` | `{type, ...fields}`; simulated touch/mouse/gamepad/keyboard/gesture/multitouch/ime/etc.; never reads devices. | `VK_E_PHONE_*` |
| `phone.simulate` | write | `phone.write` | `{event, ...fields}`; timing, network, crash, orientation, split-screen, PiP, notification simulations. | `VK_E_PHONE_*` |

### camera

Permissions: `camera.read`, `camera.write`. Error codes: `VK_E_CAMERA_STATE`,
`VK_E_CAMERA_ARG`, `VK_E_CAMERA_NOT_FOUND`, `VK_E_CAMERA_UNSUPPORTED`.
Probe points: `camera.fov`, `camera.transition`, `camera.follow`,
`camera.position`, `camera.frame`. Config: `minFov`, `maxFov`,
`defaultTransitionMs`, `shakeDecay`, `cutsceneLocked`, `maxPitch`. Memory
region: `camera.fov.config` (16 bytes). Vtable: `camera.update.dispatch`.

| Method | Kind | Permission | Key args / returns / behavior | Error codes |
|---|---|---|---|---|
| `camera.getState` | read | `camera.read` | Returns complete simulated camera state, dispatch variant, version, profile. | `VK_E_CAMERA_*` |
| `camera.listCameras` | read | `camera.read` | Lists rigs and active camera id. | `VK_E_CAMERA_*` |
| `camera.getTransition` | read | `camera.read` | Returns transition (nested+flat), mode and active camera id. | `VK_E_CAMERA_*` |
| `camera.getRuntimeMemory` | read | `camera.read` | Returns simulated FOV config region words and raw hex. | `VK_E_CAMERA_*` |
| `camera.setMode` | write | `camera.write` | `{mode}`: free, follow, cinematic, firstPerson, photo, scripted. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.setPosition` | write | `camera.write` | `{x,y,z}` finite world position. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.movePosition` | write | `camera.write` | `{dx,dy,dz}` relative offset; increments positionUpdates. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.setRotation` | write | `camera.write` | `{pitch?,yaw?,roll?}`; pitch clamped to constraints, yaw normalized (-180,180], roll -180..180. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.setFov` | write | `camera.write` | `{fov}` within constraints/effective maxFov; increments fovUpdates. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.followTarget` | write | `camera.write` | `{targetId, offset?, damping?}`. | `VK_E_CAMERA_*` |
| `camera.clearFollow` | write | `camera.write` | Detaches follow target; returns free mode if follow active. | `VK_E_CAMERA_*` |
| `camera.setDof` | write | `camera.write` | `{enabled, focusDistance? (0.1..100), aperture? (1.2..22)}`. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.addShake` | write | `camera.write` | `{amount}` 0..1, capped at 1. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.startTransition` | write | `camera.write` | `{to, durationMs?}`; fails `VK_E_CAMERA_STATE` if transition active. | `VK_E_CAMERA_STATE`, `VK_E_CAMERA_*` |
| `camera.advance` | write | `camera.write` | `{dtMs}` 0..60000; completes transition at progress 1. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.cancelTransition` | write | `camera.write` | Cancels active transition; fails `VK_E_CAMERA_STATE` if none. | `VK_E_CAMERA_STATE`, `VK_E_CAMERA_*` |
| `camera.setOutput` | write | `camera.write` | `{resolution?, aspect?, postFx?, letterbox?}`. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.setInput` | write | `camera.write` | `{lookSensitivity}` 0.1..5. | `VK_E_CAMERA_ARG`, `VK_E_CAMERA_*` |
| `camera.reset` | write | `camera.write` | Restores factory defaults; allowed even when cutscene-locked. | `VK_E_CAMERA_*` |

### vehicle

Permissions: `vehicle.read`, `vehicle.write`. Error codes: `VK_E_VEHICLE_ARG`,
`VK_E_VEHICLE_NOT_FOUND`, `VK_E_VEHICLE_STATE`, `VK_E_VEHICLE_LIMIT`.
Probe points: `vehicle.spawn`, `vehicle.despawn`, `vehicle.step`,
`vehicle.control`, `vehicle.seat`, `vehicle.damage`, `vehicle.property`,
`vehicle.door`, `vehicle.radio`, `vehicle.player`, `vehicle.reset`. Config:
`maxVehicles`, `maxSpeedKmh`, `controlResponse`, `fuelBurnPerSec`, `stepMaxMs`,
`maxMods`. Memory region: `vehicle.physics.config` (16 bytes). Vtable:
`vehicle.physics.dispatch`.

| Method | Kind | Permission | Key args / returns / behavior | Error codes |
|---|---|---|---|---|
| `vehicle.getState` | read | `vehicle.read` | Returns fleet state, version and physics dispatch kind. | `VK_E_VEHICLE_*` |
| `vehicle.listVehicles` | read | `vehicle.read` | Lists spawned vehicles in spawn order. | `VK_E_VEHICLE_*` |
| `vehicle.getVehicle` | read | `vehicle.read` | `{vehicleId}`; returns one vehicle record. | `VK_E_VEHICLE_NOT_FOUND`, `VK_E_VEHICLE_*` |
| `vehicle.getTelemetry` | read | `vehicle.read` | `{vehicleId}`; telemetry including configured max speed. | `VK_E_VEHICLE_NOT_FOUND`, `VK_E_VEHICLE_*` |
| `vehicle.getRuntimeMemory` | read | `vehicle.read` | Returns physics config word and raw hex. | `VK_E_VEHICLE_*` |
| `vehicle.spawnVehicle` | write | `vehicle.write` | `{vehicleId?, model, position?, rotation?, color?, plate?}` validated. | `VK_E_VEHICLE_ARG`, `VK_E_VEHICLE_LIMIT`, `VK_E_VEHICLE_*` |
| `vehicle.despawnVehicle` | write | `vehicle.write` | `{vehicleId, force?}`; player vehicle requires `force=true`. | `VK_E_VEHICLE_STATE`, `VK_E_VEHICLE_*` |
| `vehicle.setVehicleProperty` | write | `vehicle.write` | `{vehicleId, property, value}`: color, plate, engineOn, lights, health, fuel, radio, mods. | `VK_E_VEHICLE_ARG`, `VK_E_VEHICLE_STATE`, `VK_E_VEHICLE_*` |
| `vehicle.setSeat` | write | `vehicle.write` | `{vehicleId, seat 0..3, occupant}`; same occupant removed from other seats. | `VK_E_VEHICLE_ARG`, `VK_E_VEHICLE_*` |
| `vehicle.setControl` | write | `vehicle.write` | `{vehicleId, throttle?, brake?, steer?, handbrake?, gear?}`; requires normal vehicle, driver seat 0, engine on for throttle/brake. | `VK_E_VEHICLE_STATE`, `VK_E_VEHICLE_ARG`, `VK_E_VEHICLE_*` |
| `vehicle.stepVehicle` | write | `vehicle.write` | `{vehicleId, dtMs}` 0..1000; config-driven kinematics/fuel/steering. | `VK_E_VEHICLE_ARG`, `VK_E_VEHICLE_*` |
| `vehicle.setPlayerVehicle` | write | `vehicle.write` | `{vehicleId|null}`. | `VK_E_VEHICLE_NOT_FOUND`, `VK_E_VEHICLE_*` |
| `vehicle.repairVehicle` | write | `vehicle.write` | `{vehicleId}`; health 100, fuel 100, state normal. | `VK_E_VEHICLE_NOT_FOUND`, `VK_E_VEHICLE_*` |
| `vehicle.setDoor` | write | `vehicle.write` | `{vehicleId, door: fl\|fr\|rl\|rr\|hood\|trunk, open}`. | `VK_E_VEHICLE_ARG`, `VK_E_VEHICLE_*` |
| `vehicle.setRadio` | write | `vehicle.write` | `{vehicleId, station: 1..64 chars or null}`. | `VK_E_VEHICLE_ARG`, `VK_E_VEHICLE_*` |
| `vehicle.resetVehicles` | write | `vehicle.write` | Clears fleet, order, player selection, counters and id sequence. | `VK_E_VEHICLE_*` |

### texture

Permissions: `texture.read`, `texture.write`. Error codes: `VK_E_TEXTURE_ARG`,
`VK_E_TEXTURE_FORMAT`, `VK_E_TEXTURE_LIMIT`, `VK_E_TEXTURE_STATE`,
`VK_E_TEXTURE_NOT_FOUND`, `VK_E_TEXTURE_HANDLE`. Probe points: `texture.load`,
`texture.replace`, `texture.stream`, `texture.unload`, `texture.handle`,
`texture.gc`, `texture.budget`. Config: `budgetBytes`, `maxTextureBytes`,
`maxTextures`, `defaultMipLevels`, `streamChunkBytes`. Memory region:
`texture.stream.config` (16 bytes). Vtable: `texture.upload.dispatch`.

| Method | Kind | Permission | Key args / returns / behavior | Error codes |
|---|---|---|---|---|
| `texture.getState` | read | `texture.read` | Returns texture state, upload dispatch mode and runtime config. | `VK_E_TEXTURE_*` |
| `texture.getTexture` | read | `texture.read` | `{textureId}`; one texture record. | `VK_E_TEXTURE_NOT_FOUND`, `VK_E_TEXTURE_*` |
| `texture.getStats` | read | `texture.read` | `{includeHandles?}`; counts, aggregates, byte/handle totals, effective maxTextureBytes. | `VK_E_TEXTURE_*` |
| `texture.getHandleTable` | read | `texture.read` | Returns handle entries `{handle, textureId, refs, status}`. | `VK_E_TEXTURE_*` |
| `texture.validateTexture` | read | `texture.read` | `{width, height, format}`; computes base-level bytes without mutation. | `VK_E_TEXTURE_ARG`, `VK_E_TEXTURE_FORMAT`, `VK_E_TEXTURE_*` |
| `texture.getRuntimeMemory` | read | `texture.read` | Returns streaming config region words and hex. | `VK_E_TEXTURE_*` |
| `texture.loadTexture` | write | `texture.write` | `{textureId, name?, width, height, format, mipLevels?, dataBase64?}`; creates record/handle and accounts bytes. | `VK_E_TEXTURE_ARG`, `VK_E_TEXTURE_FORMAT`, `VK_E_TEXTURE_LIMIT`, `VK_E_TEXTURE_*` |
| `texture.replaceTexture` | write | `texture.write` | `{textureId, width?, height?, format?, mipLevels?, dataBase64?}`; keeps id/handle/refs, updates bytes/checksum. | `VK_E_TEXTURE_STATE`, `VK_E_TEXTURE_*` |
| `texture.streamTexture` | write | `texture.write` | `{textureId, progress 0..1}`; progress 1 promotes to loaded. | `VK_E_TEXTURE_ARG`, `VK_E_TEXTURE_*` |
| `texture.unloadTexture` | write | `texture.write` | `{textureId, force?}`; frees handle/releases bytes unless referenced (or forced). | `VK_E_TEXTURE_STATE`, `VK_E_TEXTURE_HANDLE`, `VK_E_TEXTURE_*` |
| `texture.addRef` | write | `texture.write` | `{textureId}`; increments refs of loaded/streaming texture. | `VK_E_TEXTURE_STATE`, `VK_E_TEXTURE_*` |
| `texture.releaseRef` | write | `texture.write` | `{textureId}`; decrements refs; fails at zero. | `VK_E_TEXTURE_STATE`, `VK_E_TEXTURE_HANDLE`, `VK_E_TEXTURE_*` |
| `texture.setBudget` | write | `texture.write` | `{budgetBytes}` integer 1..268435456, not below current totalBytes. | `VK_E_TEXTURE_ARG`, `VK_E_TEXTURE_LIMIT`, `VK_E_TEXTURE_*` |
| `texture.collectGarbage` | write | `texture.write` | Removes unloaded records with null handle. | `VK_E_TEXTURE_*` |

### character

Permissions: `character.read`, `character.write`. Error codes:
`VK_E_CHARACTER_ARG`, `VK_E_CHARACTER_NOT_FOUND`, `VK_E_CHARACTER_STATE`,
`VK_E_CHARACTER_UNSUPPORTED`. Probe points: `character.animation`,
`character.health`, `character.damage`, `character.equipment`,
`character.state`, `character.step`, `character.position`. Config:
`maxHealth`, `maxArmor`, `moveSpeed`, `damageScale`, `animationSpeedScale`,
`ragdollMs`, `maxWantedLevel`. Memory region: `character.stats.config` (16
bytes LE). Vtable: `character.anim.dispatch`.

| Method | Kind | Permission | Key args / returns / behavior | Error codes |
|---|---|---|---|---|
| `character.getState` | read | `character.read` | Full state incl. protagonist snapshot and `animationDispatch` tag (`default`/`alternate`). | `VK_E_CHARACTER_*` |
| `character.getInventory` | read | `character.read` | Inventory (weapons/items) and equipped weapon. | `VK_E_CHARACTER_*` |
| `character.getAppearance` | read | `character.read` | Hair, skin, outfit. | `VK_E_CHARACTER_*` |
| `character.getRuntimeMemory` | read | `character.read` | Decodes `character.stats.config` (maxHealth, maxArmor, damageScaleBp, maxWantedLevel) + hex. | `VK_E_CHARACTER_*` |
| `character.setModel` | write | `character.write` | `{model}` string 1..64 chars. | `VK_E_CHARACTER_ARG` |
| `character.setPosition` | write | `character.write` | `{x,y,z}` finite numbers. | `VK_E_CHARACTER_ARG` |
| `character.setRotation` | write | `character.write` | `{yaw?,pitch?,roll?}`; yaw normalized, pitch/roll clamped; finite values. | `VK_E_CHARACTER_ARG` |
| `character.playAnimation` | write | `character.write` | `{name, speed? 0.1..3, loop? bool}`; name regex `^[a-z][a-z0-9_]{1,31}$`; fails while downed/ragdoll/cutscene; increments animationsPlayed. | `VK_E_CHARACTER_ARG`, `VK_E_CHARACTER_STATE` |
| `character.stopAnimation` | write | `character.write` | Stops current animation; idempotent. | `VK_E_CHARACTER_*` |
| `character.setHealth` | write | `character.write` | `{health}` 0..maxHealth; 0 forces downed and stops animation; >0 while downed returns onFoot. | `VK_E_CHARACTER_ARG` |
| `character.heal` | write | `character.write` | `{amount}` >0..1000 capped at maxHealth; returns `{health, healed, state}`. | `VK_E_CHARACTER_ARG` |
| `character.damage` | write | `character.write` | `{amount 0..1000, source? 1..128 chars}`; effective = amount × config damageScale; armor absorbs min(armor, effective×0.5); health loses remainder; ignored when invincible; health 0 forces downed/stops animation/zeroes velocity; returns `{health, armor, applied, absorbedByArmor, state, ignored}`. | `VK_E_CHARACTER_ARG` |
| `character.revive` | write | `character.write` | `{health? default 50}` must be 1..maxHealth; only from downed (`VK_E_CHARACTER_STATE` otherwise); armor kept; state onFoot. | `VK_E_CHARACTER_STATE`, `VK_E_CHARACTER_ARG` |
| `character.setArmor` | write | `character.write` | `{armor}` 0..maxArmor. | `VK_E_CHARACTER_ARG` |
| `character.equip` | write | `character.write` | `{item}` from fist, pistol, rifle, shotgun, bat, knife, camera, phone; fails downed; unknown -> NOT_FOUND; adds to inventory. | `VK_E_CHARACTER_ARG`, `VK_E_CHARACTER_NOT_FOUND`, `VK_E_CHARACTER_STATE` |
| `character.unequip` | write | `character.write` | `{slot: weapon\|outfit\|accessories}`; weapon -> fist, outfit -> casual, accessories -> []. | `VK_E_CHARACTER_ARG` |
| `character.setOutfit` | write | `character.write` | `{outfit}` casual/formal/street/beach/tactical/default; updates equipment and appearance. | `VK_E_CHARACTER_ARG` |
| `character.setStat` | write | `character.write` | `{stat: strength\|driving\|shooting\|stamina, value 0..100}`. | `VK_E_CHARACTER_ARG` |
| `character.setState` | write | `character.write` | `{state}` onFoot/ragdoll/downed/cutscene/recovering; `inVehicle` reserved -> STATE; ragdoll arms `ragdollRemainingMs`. | `VK_E_CHARACTER_ARG`, `VK_E_CHARACTER_STATE` |
| `character.setInvincible` | write | `character.write` | `{enabled}` boolean. | `VK_E_CHARACTER_ARG` |
| `character.setWantedLevel` | write | `character.write` | `{level}` integer 0..maxWantedLevel. | `VK_E_CHARACTER_ARG` |
| `character.stepCharacter` | write | `character.write` | `{dtMs 0..1000}`; ragdoll countdown/recovery, onFoot velocity integration/decay, stamina drain/recovery; returns `{position, velocity, state, stamina, animation, ragdollRemainingMs}`. | `VK_E_CHARACTER_ARG` |
| `character.resetCharacter` | write | `character.write` | Resets protagonist defaults (health 100, onFoot, fist/casual, empty lastDamage, zero counters). | `VK_E_CHARACTER_*` |

### npc

Permissions: `npc.read`, `npc.write`. Error codes: `VK_E_NPC_ARG`,
`VK_E_NPC_NOT_FOUND`, `VK_E_NPC_STATE`, `VK_E_NPC_LIMIT`, `VK_E_NPC_PATH`.
Probe points: `npc.spawn`, `npc.despawn`, `npc.behavior`,
`npc.relationship`, `npc.path`, `npc.event`, `npc.damage`, `npc.advance`.
Config: `maxNpcs`, `pathSpeed`, `relationshipDecay`, `maxEvents`,
`defaultSpeed`, `maxHealth`. Memory region: `npc.limits.config` (16 bytes).
Vtable: `npc.behavior.dispatch`.

| Method | Kind | Permission | Key args / returns / behavior | Error codes |
|---|---|---|---|---|
| `npc.getState` | read | `npc.read` | Returns NPC state, stats, version, behaviour dispatch mode. | `VK_E_NPC_*` |
| `npc.listNpcs` | read | `npc.read` | Lists spawned NPCs in spawn order. | `VK_E_NPC_*` |
| `npc.getNpc` | read | `npc.read` | `{npcId}`; one NPC record. | `VK_E_NPC_NOT_FOUND`, `VK_E_NPC_*` |
| `npc.getEvents` | read | `npc.read` | `{limit? default 50}`; recent events, newest last. | `VK_E_NPC_*` |
| `npc.getRuntimeMemory` | read | `npc.read` | Returns limits region words and hex. | `VK_E_NPC_*` |
| `npc.spawnNpc` | write | `npc.write` | `{npcId?, model, role?, position?, relationship?, behavior?, speed?, health?, path?}`. | `VK_E_NPC_ARG`, `VK_E_NPC_LIMIT`, `VK_E_NPC_PATH`, `VK_E_NPC_*` |
| `npc.despawnNpc` | write | `npc.write` | `{npcId}`; removes NPC. | `VK_E_NPC_NOT_FOUND` |
| `npc.setBehavior` | write | `npc.write` | `{npcId, behavior}`; derives matching state. | `VK_E_NPC_ARG`, `VK_E_NPC_STATE`, `VK_E_NPC_*` |
| `npc.setRelationship` | write | `npc.write` | `{npcId, value? -100..100, group?, hostile?}`. | `VK_E_NPC_ARG`, `VK_E_NPC_*` |
| `npc.setPath` | write | `npc.write` | `{npcId, waypoints 1..64, loop?}`. | `VK_E_NPC_PATH`, `VK_E_NPC_*` |
| `npc.advanceNpc` | write | `npc.write` | `{npcId, dtMs 0..1000}`; follow path, flee, face combat or idle. | `VK_E_NPC_ARG`, `VK_E_NPC_*` |
| `npc.triggerEvent` | write | `npc.write` | `{npcId, event: greet\|provoke\|calm\|alarm\|talk_start\|talk_end\|combat_start\|flee_start\|scripted_start, data?}`. | `VK_E_NPC_ARG`, `VK_E_NPC_*` |
| `npc.damageNpc` | write | `npc.write` | `{npcId, amount}`; lethal kills, non-lethal makes idle-like NPCs flee. | `VK_E_NPC_ARG`, `VK_E_NPC_*` |
| `npc.reviveNpc` | write | `npc.write` | `{npcId, health? default 50}`. | `VK_E_NPC_STATE`, `VK_E_NPC_*` |
| `npc.clearAllNpcs` | write | `npc.write` | Despawns every NPC. | `VK_E_NPC_*` |

---

## Orchestrator API

Class `Orchestrator` in `core/orchestrator/orchestrator.js`. Error codes:
`VK_E_ARG`, `VK_E_CONFLICT`, `VK_E_NOT_FOUND`, `VK_E_TASK_STATE`,
`VK_E_TASK_BLOCKED`, `VK_E_DEPENDENCY`, `VK_E_DEPENDENCY_CONSUME`,
`VK_E_LEASE_EXPIRED`, `VK_E_LEASE_INVALID`, `VK_E_HEARTBEAT`,
`VK_E_LOCK_TIMEOUT`, `VK_E_DEADLOCK`, `VK_E_DEADLOCK_VICTIM`,
`VK_E_WRITE_WINDOW`, `VK_E_APPROVAL_REQUIRED`, `VK_E_CHECKPOINT`,
`VK_E_ARTIFACT_NOT_FOUND`, `VK_E_ARTIFACT_HASH`, `VK_E_TIMEOUT`.

| Method | Signature | Returns / semantics |
|---|---|---|
| `submit_task` | `submit_task(declaration)` | Creates task in `BLOCKED` or `READY`; returns task view. |
| `start_task` | `async start_task(task_id, {ai_id?, lease_ttl_ms?, lease_id?})` | Validates readiness/locks/lease, binds upstream artifacts, sets `RUNNING`, returns view. |
| `complete_task` | `async complete_task(task_id, {artifact_ids?, verification?, summary?})` | Requires consumed inputs + passing verification; marks `SUCCEEDED`. |
| `fail_task` | `async fail_task(task_id, {reason?, code?, cancel_downstream?})` | Aborts to `FAILED`, rolls back task patches (default no downstream cascade). |
| `cancel_task` | `async cancel_task(task_id, {reason?, cancel_downstream?, code?})` | Aborts to `CANCELLED`, default cancels downstream non-running tasks. |
| `get_status` | `get_status(task_id?)` | Per-task `{task, checkpoint, patches, lease, write_window}` or global status. |
| `subscribe_events` | `subscribe_events(topicOrFn, fn?, options?)` | Proxies `EventBus.subscribe`; returns unsubscribe. |
| `acquire_lease` | `acquire_lease(ai_id, task_id, {ttl_ms?})` | Leases READY/RUNNING task; returns lease record. |
| `heartbeat` | `heartbeat(lease_id, {ai_id?, ttl_ms?})` | Extends lease; validates owner/expiry. |
| `release_lease` | `release_lease(lease_id, {reason?})` | Releases lease; releasing a RUNNING task's lease aborts task. |
| `request_write_window` | `async request_write_window(task_id, resources?, {timeout_ms?, lease_id?, ttl_ms?})` | Grants exclusive locks + single global window; queues by priority; rejects on timeout/validation. |
| `release_write_window` | `release_write_window(window_id, {reason?})` | Releases active window write locks; pumps pending queue. |
| `commit_checkpoint` | `commit_checkpoint(task_id, {artifact_ids?, cursor?, resource_versions?, summary?})` | Validates artifacts/expected types; returns checkpoint. |
| `consume_artifact` | `consume_artifact(task_id, artifact_id)` | Records consumed upstream input; verifies hash/readability. |
| `rollback` | `async rollback(id, {reason?})` | Rolls back patch by id or all patches of a task; returns `{target, ...}`. |
| `approve_patch` | `approve_patch(patch_id, {approver?, note?})` | Patch gateway; owning task must be RUNNING; returns descriptor. |
| `reject_patch` | `reject_patch(patch_id, {approver?, reason?})` | Moves PROPOSED patch to FAILED; returns descriptor. |
| `tick` | `tick(now?)` | Sweeps leases/windows/deadlines, resolves deadlocks, pumps windows, recomputes readiness. |
| `detect_deadlock` | `detect_deadlock()` | Returns cycle task-id array or `null`. |
| `get_wait_graph` | `get_wait_graph()` | Returns `{task: [waitedForTasks]}` map. |

camelCase aliases: `submitTask`, `startTask`, `completeTask`, `failTask`,
`cancelTask`, `getStatus`, `subscribeEvents`, `acquireLease`, `releaseLease`,
`heartbeatLease`, `requestWriteWindow`, `releaseWriteWindow`,
`commitCheckpoint`, `consumeArtifact`, `approvePatch`, `rejectPatch`.

---

## RuntimeAgent API

Class `RuntimeAgent` in `core/runtime/runtime-agent.js`. Error codes include
`VK_E_ARG`, `VK_E_CONFLICT`, `VK_E_NOT_ATTACHED`, `VK_E_PERMISSION`,
`VK_E_NOT_FOUND`, `VK_E_WRITE_WINDOW`, `VK_E_FULL_DUMP_DENIED`,
`VK_E_SNAPSHOT_DENIED`, `VK_E_PATCH_STATE`, `VK_E_PATCH_NOT_FOUND`,
`VK_E_PATCH_TARGET`, `VK_E_PATCH_FAILED`, plus handler/bus errors.

| Method | Signature | Permission | Returns / semantics |
|---|---|---|---|
| `attach_session` | `attach_session({session_id?, ai_id?, role?, permissions?, task_id?, write_window_id?, trace_id?})` | — | Creates session; fixed permission set; returns session. |
| `detach_session` | `detach_session(session_id)` | — | Removes session and publishes event; `{session_id, detached:true}`. |
| `getSession` / `listSessions` | `getSession(session_id)`, `listSessions()` | — | Cloned session view(s). |
| `register_probe` | `register_probe({session_id?, probe_id?, task_id?, kit?, point, filter?, sample_limit?, trace_id?})` | `analysis.probe` if session | Registers bounded probe via `ProbeRegistry`. |
| `unregister_probe` | `unregister_probe({session_id?, probe_id})` | `analysis.probe` if session | Removes probe; returns sample count/dropped. |
| `read_state` | `read_state(session_id, kit)` | `<kit>.read` | Returns `{kit, state, version, cursor, read_at}`. |
| `execute_read` | `async execute_read({session_id, method, args?, read_version?, idempotency_key?, timeout_ms?, priority?})` | method permission | Dispatches through `CommandBus`; returns command result. |
| `execute_write` | `async execute_write({session_id, method, args?, idempotency_key?, timeout_ms?, priority?, write_intent?, write_window_id?, command_id?, resource_set?})` | method permission | Dispatches with write intent; auto-binds session/active window when omitted. |
| `apply_hotpatch` | `async apply_hotpatch({session_id, patch_id, write_window_id?, task_id?})` | `hotpatch.apply` | Requires matching active window covering target kit; calls `HotpatchManager.apply`. |
| `verify_hotpatch` | `async verify_hotpatch({session_id, patch_id, passed?, metrics?, checks?, errors?})` | `hotpatch.verify` | Requires task match; calls `HotpatchManager.verify` (auto-rollback on failure). |
| `revert_hotpatch` | `async revert_hotpatch({session_id, patch_id, reason?})` | `hotpatch.rollback` | Calls `HotpatchManager.rollback`. |
| `snapshot_memory` | `async snapshot_memory({session_id?, kits?, memory_regions?, reason?, task_id?, spill?, full_memory?, full_dump?, max_bytes?})` | `runtime.snapshot` if session | Minimal scoped snapshot; full dumps always denied. |
| `restore_memory` | `async restore_memory({session_id?, snapshot_id})` | `hotpatch.rollback` if session | Restores scoped resources/memory from snapshot. |
| `invokeFromVm` | `async invokeFromVm(vmContext, method, args)` | session permissions | Script host-call entrypoint; never throws; returns `{ok,value}` or `{ok:false,error}`. |
| `configureScriptVm` | `configureScriptVm({vmFactory, sdkPrelude?})` | — | Configures VM factory for `script_inject`. |
| `install` | `install({patchId, target, patched, record})` | installer (trusted) | Creates script VM/session/tick hook for `script_inject`; returns handle with `ready` promise. |
| `uninstall` | `uninstall(patchId)` | installer (trusted) | Removes tick hook, destroys VM, removes session. |

`RuntimeAgent` also exposes `setVmFactory` and internal `getSession`/`_*`
helpers used by `GameRuntime.attachVm` and the loader.

---

## Wire field tables

### CommandEnvelope (`core/command-bus/command-bus.js`, `protocols/orchestrator.proto`)

| Field | Type | Meaning |
|---|---|---|
| `session_id` | string \| null | Runtime session identity. |
| `task_id` | string \| null | Owning orchestration task. |
| `ai_id` | string | Worker identity (default `anonymous`). |
| `role` | string | Worker role (default `script`). |
| `command_id` | string | Command correlation id (generated `cmd_*`). |
| `idempotency_key` | string | Duplicate key returns first result; defaults to command id. |
| `method` | string | Kit API method, e.g. `camera.setFov`. |
| `kit` | string | Resource kit namespace (inferred from method prefix if absent). |
| `args` | object | Method arguments table. |
| `resource_set` | string[] | Resources touched; always includes `kit`. |
| `read_version` | number \| object \| null | Expected resource version scalar or `{kit: version}` map. |
| `write_intent` | boolean | Must be true for write methods. |
| `patch_type` | string \| null | Patch type or `state_write` (runtime agent). |
| `timeout_ms` | number | Positive timeout, default 2000. |
| `priority` | number | Default 5 (lower number = higher priority in windows). |
| `permissions` | string[] | Grants checked against the handler permission. |
| `trace_id` | string | Correlation id. |
| `disk_budget` | object \| null | Optional bounded-output budget metadata. |
| `write_window` | string \| null | Active window id for write commands. |

### TaskDeclaration / TaskView

| Field | Meaning |
|---|---|
| `task_id`, `ai_id`, `role` | Task identity and assigned worker role. |
| `priority`, `deadline` | Priority 1..10, optional ISO/epoch deadline. |
| `read_resources`, `write_resources` | Lockable resource names (kit or scoped `kit:suffix`). |
| `dependencies` | Upstream task ids required SUCCEEDED with verified checkpoint/artifacts/no version drift. |
| `permissions`, `patch_type`, `expected_artifacts` | Session grants, patch mechanism, artifact types required at checkpoint. |
| `success_criteria`, `failure_criteria`, `rollback_strategy`, `snapshot_scope` | Declarative plans. |
| `allow_state_change`, `disk_budget`, `trace_id` | Write approval gate, disk budget, correlation id. |
| `status`, `status_reason`, `blocked_reasons`, `failure` | Lifecycle state (`BLOCKED|READY|RUNNING|SUCCEEDED|FAILED|CANCELLED|TIMED_OUT`) and reasons. |
| `created_at`, `updated_at`, `started_at`, `finished_at` | Epoch-millisecond timestamps (JSON wire) or opaque values on adapters. |
| `lease_id`, `lease_expires_at`, `write_window_id` | Active lease/window binding. |
| `read_versions`, `context_cursor` | Resource versions and event cursor captured at start. |
| `input_artifacts`, `consumed_artifacts`, `upstream_checkpoint_ids` | Upstream artifacts and consumption proof. |
| `checkpoint_id`, `verification`, `summary` | Committed checkpoint reference and completion data. |
| `checkpoint` | Attached checkpoint view (in `_taskView`). |

### PatchDescriptor

Key fields: `patch_id`, `task_id`, `target` (`kit`, optional `method`, `key`,
`region`, `slot`, `hook`, `offset`), `patch_type` (7 values), `original`,
`patched`, `original_bytes`, `patched_bytes`, `original_pointer`,
`patched_pointer`, `preconditions`, `verification_plan` (>=1),
`rollback_plan`, `resource_versions`, `created_at`, `updated_at`, `hash`,
`matrix_item_id`, `evidence_artifact_ids` (>=1), `idempotency_key`,
`disk_budget`, `state` (10 values), `snapshot_id`, `approved_by`,
`approved_at`, `proposed_by`, `proposed_at`, `approval_note`, `applied_at`,
`applied_hash`, `verified_at`, `rolled_back_at`, `rollback_reason`, `failure`,
`verification`, `trace_id`, `description`, `idempotent_replays`,
`resource_versions_after`, `history[]` (`state`, `at`, optional `reason`,
`by`, `hash`, `snapshot_id`, `window_id`, `trace_id`), `imported_from_session`,
`active`, `replay_blocked`.

### Artifact metadata

`artifact_id` (`^art_[a-z0-9]+$`), `task_id` (string|null), `type` (14 enum
values), `schema_version`, `resource_versions` (kit→int map), `created_at`,
`hash` (sha256 hex), `storage_uri` (`artifact://artifacts/...`), `size`
(uncompressed bytes), `stored_size`, `compression` (`gzip|none`), `retention`,
`trace_id`.

### Event / AuditEntry / Snapshot

- **Event:** `event_id`, `topic`, `resource`, `version`, `payload`, `timestamp`,
  `trace_id`, `cursor`.
- **AuditEntry:** `audit_id`, `who`, `role`, `ai_id`, `session_id`, `task_id`,
  `when`, `resource`, `action`, `permission`, `result`, `rollback_point`,
  `disk_bytes`, `trace_id`, `details`.
- **Snapshot:** `snapshot_id`, `task_id`, `patch_id`, `scope` (kits and/or
  `memory:<region>`), `resource_versions`, `created_at`, `reason`,
  `restore_semantics`, `persisted`, `size`, `stored_size`, `sha256`,
  `storage_uri` (`snapshot://snapshots/...` when persisted).

---

## CLI command reference

Entry point: `node tools/vicekit-cli/bin/vicekit.js` (package bin `vicekit`).

| Command | Flags / args | Behavior |
|---|---|---|
| `doctor` | — | JSON environment report: version, Node, platform, native Luau host presence/hash, usage matrix status, loaded kits, both launcher adapter discoveries, disk guard default/budget categories. Exit 1 if native host missing. |
| `discover` | — | Prints read-only discovery JSON for Vodaka and Larp-City. |
| `smoke` | `--launcher <vodaka\|larp-city>` (default `vodaka`), `--json` | Runs discovery, synthetic install-dir guard check, optional live attach (SKIPPED when unavailable), harness compatibility smoke; prints summary; exit 1 only on FAIL. |
| `pack` | `<mod-dir> -o <out.vckpkg>` | Packs and validates a package via `packDirectory`. |
| `inspect` | `<pkg>` | Prints manifest, files, metadata, summary. |
| `verify-package` | `<pkg>` | Validates full safety/manifest rules; prints id/version/hash/files. |
| `run` | `<pkg> [--grant a,b] [--ticks N] [--memory N] [--launcher ...] [--package <pkg>]` | Loads package into sandboxed harness runtime with all kits, calls `on_load`, ticks, prints JSON, unloads. |
| `analyze demo` | — | Runs closed-loop read-only probe/trace/diff/artifact demo. |
| `hotpatch demo` | — | Runs hotpatch lifecycle demo (discover/analyze/propose/approve/window/apply/verify/complete/revert). |
| `orchestrate demo` | — | Runs SA-1 → SA-2 → SA-3 → SA-4 orchestration demo on one instance. |
| `matrix validate` | — | Runs `validateAll` (schema, P0/P1, API traceability). |
| `matrix coverage` | — | Regenerates `coverage-report.md`. |
| `api dump` | — | Prints kit API catalog JSON. |
| `disk status` | `[--dir <path>]` | Prints DiskGuard status (default data dir). |
| `disk cleanup` | `[--dir <path>]` | Removes expired files and prints `{cleaned, status}`. |
| `coverage` | — | Prints per-kit matrix coverage JSON (`runKitCoverage`); exit 1 if invalid or P0/P1 uncovered. |
| `test report` | — | Runs full `node --test` suite via TAP, writes `docs/test-report.md`; exit 1 on failures. |
| `version` | — | Prints package version. |
| `help` | — | Prints usage text. |

NPM scripts (`package.json`): `build:native`, `test`, `test:unit`,
`test:coverage`, `matrix:validate`, `matrix:coverage`, `api:dump`,
`pack:example`, `docs:check`, `smoke:vodaka`, `smoke:larp-city`,
`release:assets`, `release:verify` (plus `tools/release/publish.js`).

---

## Schema and protocol files

| File | Purpose | Required root fields / messages |
|---|---|---|
| `sdk/schema/mod.schema.json` | Mod manifest | `id, name, version, api_version, entry, description, author, kits, permissions, files`; kit/permission enums; safe paths; file kinds script/resource/bytecode/manifest. |
| `sdk/schema/permissions.schema.json` | Permission grant set | `permissions`; optional `kits`; catalog enum, unique entries, no wildcards. |
| `sdk/schema/task.schema.json` | TaskDeclaration | `task_id, ai_id, role, read_resources, write_resources, permissions, patch_type, expected_artifacts, allow_state_change`; priority 1..10, deadline, dependencies, plans, disk budget. |
| `sdk/schema/patch.schema.json` | PatchDescriptor | `patch_id, task_id, target, patch_type, original, patched, preconditions, verification_plan, rollback_plan, resource_versions, created_at, hash, matrix_item_id, evidence_artifact_ids, state`; lifecycle fields; history. |
| `sdk/schema/artifact.schema.json` | Artifact metadata | `artifact_id, task_id, type, schema_version, resource_versions, created_at, hash, storage_uri, size, stored_size, compression, retention, trace_id`. |
| `sdk/schema/usage-matrix.schema.json` | One usage-matrix item | `id, kit, dimension, scenario, preconditions, input, expected, failure_modes, permissions, api_refs, read_only, requires_write_window, hotpatch, rollback, test_ids, priority, coverage_status, residual_risk`; conditional automation/manual/uncovered fields. |
| `protocols/orchestrator.proto` | Orchestrator wire contract (17 RPCs) | `CommandEnvelope`, `TaskDeclaration`, `TaskView`, `Lease`, `WriteWindow`, `Checkpoint`, `Artifact`, request/response messages, `TaskStatus`. |
| `protocols/runtime-agent.proto` | Runtime Agent wire contract (12 RPCs) | Session/probe/read/write/hotpatch/snapshot messages plus `HostCallRequest`/`HostCallResult`. |
| `protocols/hotpatch.proto` | Hotpatch wire contract | `PatchState`, `PatchType`, `PatchTarget`, `PatchHistoryEntry`, `PatchDescriptor`, `Snapshot`, discover/analyze/propose/apply/verify/rollback/ledger messages. |
| `protocols/events.proto` | Events/audit wire contract | `Event`, `TaskEvent`, `ResourceUpdated`, `HotpatchEvent`, `ProbeSample`, `ArtifactEvent`, `AuditEntry`, `EventSubscribeRequest`. |

`core/protocol/codec.js` exposes the JSON-lines encoders/validators and field
lists that mirror these definitions; `core/schema/validator.js` validates the
JSON schemas without external dependencies.
