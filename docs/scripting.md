# ViceKit Scripting (Luau SDK) Deep Dive

ViceKit mods are UTF-8 Luau source files (`.vck`) executed inside an isolated
native Luau 0.751 host process. This document describes the sandbox, SDK
prelude, lifecycle, host bridge, error handling, write-window semantics,
budgets, examples and limitations. It is based on the implementation in
`core/vm/`, `core/sandbox/sdk-loader.js`, `sdk/luau/` and `core/loader/loader.js`.

## 1. VM and sandbox properties

Each loaded mod gets its own `LuauProcessVm`:

- **Separate process:** `core/vm/luau-process-vm.js` spawns
  `core/vm/native/bin/vicekit-luau-host.exe` with piped stdin/stdout. One host
  process hosts exactly one mod VM. Destroying or crashing one VM does not
  disturb another; a timed-out request kills the host process.
- **Official Luau 0.751:** the host embeds vendored Luau source from
  `third_party/luau` and uses nlohmann json 3.11.3 for JSON.
  `init` returns `luau: "0.751"`, `memory_limit`, and `memory_used`.
- **Memory ceiling:** the host installs a custom `lua_Alloc` with a hard limit
  (`memoryBytes`, default 8 MiB in `ModLoader`; allowed range 1 MiB..64 MiB).
  Allocation beyond the limit fails, producing `VK_E_VM_MEMORY`. The VM remains
  usable for later calls if the script catches/handles nothing and the error is
  contained; the host resets to the saved stack top after a call.
- **Instruction budget:** `lua_Callbacks::interrupt` increments safepoint ticks
  and raises `VK_E_BUDGET: instruction budget exceeded` deterministically when
  the budget is exceeded (infinite loops, deep recursion). Default budgets:
  load 300000 (via `ModLoader.loadPackage`), `callMod`/call 100000, `on_tick`
  50000. A budget error maps to `VK_E_VM_BUDGET`.
- **Removed globals:** the host opens only base, coroutine, table, string,
  math, utf8, bit32, buffer and vector libraries, then explicitly removes
  `getfenv`, `setfenv`, `newproxy`, `gcinfo`, `loadstring`, `load`, `dofile`,
  `loadfile`, `require`, `collectgarbage`, `os`, `io`, `debug`, `package` and
  `warn`. `os`, `io`, `debug`, `package`, `require`, `dofile`, `loadfile`,
  `load`, `loadstring`, `getfenv`, `setfenv`, `newproxy`, `collectgarbage` are
  `nil` in scripts. There is no file, process, network, native handle or dynamic
  library access.
- **Captured `print`:** the host replaces `print` with `capturePrint`, which
  converts arguments with `luaL_tolstring` joined by tabs and stores them in the
  call result `logs` array. Per call the capture is bounded to 256 entries and
  64 KiB total. Prints are never written to stdout/stderr or disk. On errors,
  up to 12 stack trace frames are appended to the same bounded log buffer.
- **Host bridge:** the only host capability is the global C function
  `__vicekit_host_call(method, argsJson)`. The SDK never exposes it directly to
  untrusted logic; scripts use `ViceKit.invoke`, `ViceKit.call` or kit bindings.
  Calls are synchronous request/response over stdin/stdout JSON lines:
  child sends `{"type":"host_call","seq":N,"method":"kit.method","args":[...]}`,
  parent responds `{"type":"host_result","seq":N,"ok":true,"value":...}` or
  `{"ok":false,"error":{"code":"VK_E_*","message":"...","details":{...}}}`.
  `RuntimeAgent.invokeFromVm` validates the method name, looks up the kernel
  handler, and routes reads through `CommandBus`/`RuntimeAgent.execute_read`
  and writes through `execute_write` (permissions, version, idempotency, audit,
  write window).
- **Sandbox limits in numbers:** `ModLoader` defaults: max 16 mods, 100 MiB
  configured mod RAM, 2 MiB base + 0.5 MiB per VM virtualization overhead
  budget capped at 10 MiB. Exceeding aggregate budgets throws
  `VK_E_VM_BUDGET_RAM` or `VK_E_VM_BUDGET_OVERHEAD` at load time.

## 2. Lifecycle: `on_load` and `on_tick`

`ModLoader.loadPackage` validates the package, builds source as
`sdk prelude + "\n-- @@mod\n" + entry source`, initializes the VM, and runs the
chunk under the load budget (`load`, default 300000 ticks, 8 s timeout). Top-level
code executes during this phase.

Then:

- `loader.callMod(modId, "on_load", [])` invokes the global `on_load` function
  with the call budget (default 100000) and timeout (default 8 s). Its return
  value is JSON-converted (depth limit 24) and returned in `res.value`; logs and
  memory/budget stats are returned alongside. A missing export fails with
  `VK_E_VM_EXPORT`. Release checks the result and exits non-zero if `on_load`
  fails.
- `loader.tickMods({ dtMs = 16.6667, budget = 50000 })` calls `on_tick` with one
  argument `{ dtMs, tick }`, where `tick` is the kernel tick count + 1. If
  `on_tick` is not defined, the loader reports
  `{ export: "on_tick", ok: true, skipped: true, reason: "no on_tick export" }`
  instead of failing. Otherwise its return value/logs/stats are recorded.
- `vm.load` and `vm.call` return `{ ok, value?, error?, logs, stats }` where
  `error` has `{ code, host_code, message, details }` (`host_code` is the raw
  host code such as `VK_E_NO_EXPORT`/`VK_E_BUDGET`, mapped to `VK_E_VM_EXPORT`/
  `VK_E_VM_BUDGET` etc. by `mapHostErrorToCode`). `stats` includes `memory_used`,
  `memory_peak`, `memory_limit`, `safepoint_ticks`, `budget`, and
  `alloc_failures` for calls.
- `loader.unloadMod(modId)`/`unloadAll()` destroys the VM process and detaches
  the mod's RuntimeAgent session.

## 3. SDK prelude order and metatable kit bindings

`core/sandbox/sdk-loader.js` defines `SDK_FILES` in this exact order:

1. `vicekit.luau`
2. `phonekit.luau`
3. `camerakit.luau`
4. `vehiclekit.luau`
5. `texturekit.luau`
6. `characterkit.luau`
7. `npckit.luau`
8. `mapkit.luau`
9. `gamekit.luau`

Each file is prefixed with a comment marker (`-- @@sdk <file>`) and concatenated
with the mod source after `-- @@mod`. The prelude is cached per SDK directory
and file list; `clearSdkCache()` resets it. `sdkLineOffset()` gives the line
offset for diagnostics.

`vicekit.luau` defines:

- `ViceKit.VERSION = "0.1.0"`, `ViceKit.API_VERSION = "1.0"`.
- `ViceKit.array(t)`: tags a table with a private metatable (`arrayMt`) so the
  JSON encoder emits `[...]`. Tables are otherwise encoded as arrays only if
  they have consecutive integer keys `1..n` (`n > 0`); empty or mixed tables
  encode as objects.
- `ViceKit._json` (`VKJson.encode` / `VKJson.decode`): pure-Luau JSON encoder and
  decoder used by the host bridge.
- `ViceKit.invoke(method, args)` and `ViceKit.call(method, args)`.
- `ViceKit.log(...)` (alias for `print`), `ViceKit.version()`.

Each kit binding is a table with a metatable:

```lua
PhoneKit = setmetatable({}, {
    __index = function(_, key)
        return function(args)
            return ViceKit.call("phone." .. tostring(key), args or {})
        end
    end,
})
PhoneKit.KIT = "phone"
PhoneKit.VERSION = "0.1.0"
```

So any `PhoneKit.<method>(argsTable)` (and similarly `CameraKit`, `VehicleKit`,
`TextureKit`, `CharacterKit`, `NPCKit`) dynamically resolves to the host API
`<kit>.<method>`. Unknown methods reach the host and fail with `VK_E_NOT_FOUND`.
Passing a non-table argument to a kit method (for example
`PhoneKit.openApp("messages")`) fails at the host with `VK_E_ARG` (the runtime
requires an object/table argument). Every call is checked by `RuntimeAgent` and
`CommandBus` against the mod session's permissions and write-window rules.

The SDK itself has no hardcoded method list; the authoritative API catalog is
available from `node tools/vicekit-cli/bin/vicekit.js api dump` (and documented
in `docs/function.md` and `docs/module-api.md`). Kit globals are named exactly
`PhoneKit`, `CameraKit`, `VehicleKit`, `TextureKit`, `CharacterKit`, `NPCKit`, `MapKit` and `GameKit`.
The `mods/vibay` marketplace mod is the end-to-end example that composes all of them.

## 4. JSON bridge details

- **Host call arguments:** `ViceKit.invoke/call(method, args)` requires `method`
  to be a non-empty string (otherwise a Lua error `VK_E_ARG`); `args` defaults
  to `{}`. The args table is JSON-encoded by the SDK (`VKJson.encode(args or {})`)
  and passed as a string to `__vicekit_host_call`. The host parses it as JSON;
  if it is not an array it wraps it as `[args]`, and the parent uses the first
  element as the method argument object.
- **Encoding:** booleans, numbers (integral values within `1e15` encoded as
  integers; non-finite numbers become `null`), strings (escaped, control chars
  as `\uXXXX`), tables. Object keys must be strings or numbers; keys are sorted
  for deterministic output; values equal to `nil` are omitted. Circular tables
  raise `VK_E_ARG`. Maximum encode depth is 40; exceeding raises `VK_E_ARG`.
- **Decoding host responses:** the raw response is parsed with `VKJson.decode`.
  Max decode depth in the C++ host for values passed into Lua is 48
  (`pushJson`); host responses nested deeper than 48 become `nil` at that depth.
  Supported escapes are `\" \\ \/ \b \f \n \r \t \uXXXX`; invalid JSON/escape
  yields `VK_E_PROTOCOL`. Numbers use a simple decimal/exponent pattern.
- **Return values:** a Lua function return value is converted by `luaToJson`
  (depth limit 24): `nil` → `null`, boolean, number, string, tables (arrays if
  all keys are consecutive integers `1..n`, otherwise objects with string or
  number keys). Unsupported Lua types (functions, userdata, threads) become
  `null`.
- **Result envelope:** a host response is decoded into a table; if decoding
  fails or the result is not a table, `ViceKit.invoke` returns
  `false, { code = "VK_E_PROTOCOL", message = "invalid host response" }`.
  On `res.ok == true` it returns `true, res.value`; otherwise
  `false, res.error` (or a synthetic `VK_E_SCRIPT` error).

## 5. Error handling via `ViceKit.invoke` vs `ViceKit.call`

`ViceKit.invoke(method, args)`:

```lua
local ok, res = ViceKit.invoke("phone.openApp", { appId = "messages" })
if not ok then
    print("denied:", res.code, res.message)
    return
end
-- res is the returned value table
```

Returns `true, value` on success and `false, errorTable` where `errorTable`
contains `code` (a stable `VK_E_*` code such as `VK_E_PERMISSION`,
`VK_E_WRITE_WINDOW`, `VK_E_ARG`, `VK_E_NOT_FOUND`), `message`, and optional
`details`. No Lua error is raised on host-side failure.

`ViceKit.call(method, args)`:

```lua
local ok, err = pcall(function()
    return PhoneKit.powerOn()
end)
if not ok then
    -- err is a string like "VK_E_WRITE_WINDOW: ..."
    print("write rejected:", tostring(err))
end
```

Returns `value` directly on success; on failure raises a Lua error formatted as
`"<code>: <message>"` at level 2. The kit metatable bindings use
`ViceKit.call`, so `PhoneKit.*`/`CameraKit.*`/... throw on host errors unless
wrapped in `pcall`. Because the error is raised from the SDK, the VM call result
has top-level `ok = false` with `error.code = "VK_E_VM_SCRIPT"` and the host
error code embedded in the message (for example
`VK_E_PERMISSION: permission denied: phone.powerOn requires 'phone.write'`).
`ViceKit.invoke` is therefore preferable for expected/authorization failures or
when you want structured codes without throwing.

## 6. Write-window semantics in Lua

A write method (any `<kit>.write` API such as `phone.powerOn`, `camera.setFov`,
`vehicle.spawnVehicle`, `texture.loadTexture`, `character.damage`,
`npc.spawnNpc`) is checked in this order:

1. The session must have the method's permission (for example `phone.write`);
   otherwise `VK_E_PERMISSION` is returned/thrown.
2. The command envelope must carry `write_intent = true` (the runtime sets this
   for VM calls to write methods).
3. A write-window validator must be installed (`Orchestrator` installs it; with
   no validator the bus fails closed with `VK_E_WRITE_WINDOW`).
4. The active write window must exist, its `window_id` must match the envelope,
   its `task_id` and `ai_id` must match the session, its `resources` must
   include the target kit, the task must still be `RUNNING`, and the task lease
   must be valid. Otherwise `VK_E_WRITE_WINDOW`.
5. Writes are serialised through a single promise chain on the CommandBus; each
   write bumps the kit resource version and is audited/emitted as an event.

How a Lua VM session gets bound:

- A VM session is created by `RuntimeAgent.attach_session({ ai_id, role,
  permissions, task_id, write_window_id, trace_id })`. A mod loaded via
  `ModLoader.loadPackage(..., { task_id, ai_id })` attaches with those values
  (`ai_id` defaults to `mod:<manifest.id>` if omitted).
- `RuntimeAgent.execute_write` uses `session.write_window_id` if set; if it is
  not set, it auto-binds the currently active window only when
  `active.task_id === session.task_id` and `active.ai_id === session.ai_id`. The
  VM host router (`invokeFromVm`) calls `execute_write` with the session id (and
  optionally an explicit `write_window_id` if the VM context carries one).
- Therefore, to perform writes from Lua:
  1. Submit a task with `write_resources` including the kit and
     `allow_state_change: true`.
  2. `start_task(task_id, { ai_id, lease_ttl_ms })` (acquires the lease and
     read locks).
  3. `request_write_window(task_id, ['phone'], { timeout_ms, ttl_ms })`.
  4. Attach the VM session with the same `ai_id` and `task_id` (and/or the
     explicit `write_window_id`); keep the lease alive with `heartbeat` if the
     work is long.
  5. Execute writes. On completion release the window (or let task completion
     close it) and complete the task.
- Having `phone.write` permission alone is not sufficient: without an active
  matching window the call fails with `VK_E_WRITE_WINDOW` and state is
  unchanged. A task with `allow_state_change: false` cannot request a window
  (`VK_E_APPROVAL_REQUIRED`). The CLI `vicekit run` opens no task/window, so
  write mods fail there even with `--grant phone.write`.

Example error handling for writes from Lua:

```lua
function on_tick(ctx)
    local ok, res = ViceKit.invoke("phone.powerOn", {})
    if not ok then
        if res.code == "VK_E_WRITE_WINDOW" then
            return { tick = ctx.tick, waiting_for_window = true }
        elseif res.code == "VK_E_PERMISSION" then
            return { tick = ctx.tick, denied = "permission" }
        end
        return { tick = ctx.tick, error = res.code }
    end
    return { tick = ctx.tick, power = res.power, ui = res.uiState }
end
```

## 7. Budgets and memory

| Limit | Default | Where / error |
| --- | --- | --- |
| Per-VM memory | 8 MiB (`memoryBytes`, 1 MiB..64 MiB) | `LuauProcessVm`/`ModLoader`, `VK_E_VM_MEMORY` |
| Load instruction budget | 300000 safepoint ticks | `loadPackage`/`vm.load`, `VK_E_VM_BUDGET` |
| Call/export budget | 100000 ticks | `callMod` default, `VK_E_VM_BUDGET` |
| Tick budget | 50000 ticks | `tickMods` default, `VK_E_VM_BUDGET` |
| Init timeout | 5 s | `vm.init`, `VK_E_VM_TIMEOUT` |
| Load/call timeout | 8 s | `vm.load`/`vm.call`, kills VM and yields `VK_E_VM_TIMEOUT` |
| Max loaded mods | 16 | `ModLoader`, `VK_E_VM_BUDGET_OVERHEAD` |
| Aggregate mod RAM | 100 MiB | `ModLoader`, `VK_E_VM_BUDGET_RAM` |
| Virtualization overhead | 10 MiB (2 MiB base + 0.5 MiB/VM) | `ModLoader`, `VK_E_VM_BUDGET_OVERHEAD` |
| Logs per call | 256 entries / 64 KiB | native host capture |
| JSON encode/decode/return depth | 40 / 48 / 24 | SDK / host conversion |

Scripts should keep per-tick work small, avoid unbounded tables/strings, and
use `ViceKit.invoke` to handle failures without aborting the tick. Recovery
after a budget/memory error is containment: the error is returned, the VM
stack is reset, and the host process remains isolated; the parent may continue
calling unless the process timed out and was killed.

## 8. Example mods

### Read-only example (`examples/phone-basic.vck`)

```lua
--!nocheck
-- PhoneKit sandbox example: read-only inspection (works with phone.read only).
function on_load()
    local st = PhoneKit.getState()
    local metrics = PhoneKit.getRenderMetrics()
    local frame = PhoneKit.renderFrame({ frameMs = 12 })
    print("phone power=" .. tostring(st.power) .. " ui=" .. tostring(st.ui.state) .. " fps=" .. tostring(metrics.render.fps))
    return { power = st.power, ui = st.ui.state, budget = frame.budget_ms, frame = frame.frame_ms }
end
```

Manifest permissions: `["phone.read"]`, `kits: ["phone"]`. With the Vodaka
harness profile, `phone.renderFrame({ frameMs = 12 })` returns `frame_ms: 8`
(render budget 8). Running `vicekit run` on the packed example prints `on_load`
with `power: "off"`, logs and stats.

### Write-window example (`examples/phone-write-window.vck`)

```lua
--!nocheck
-- PhoneKit sandbox example that WRITES game state. It only succeeds when the
-- host loads it with phone.write permission AND binds its session to a task
-- holding an approved write window (see docs/docs.md).
function on_load()
    PhoneKit.powerOn()
    PhoneKit.finishBoot()
    PhoneKit.unlock()
    PhoneKit.openApp({ appId = "messages" })
    local st = PhoneKit.getState()
    print("phone ui=" .. tostring(st.ui.state) .. " app=" .. tostring(st.ui.appId))
    return { ui = st.ui.state, app = st.ui.appId }
end
```

To run it successfully you need an orchestrator task with
`allow_state_change: true`, an active write window on `phone`, and a session
bound to that task and AI. Typical programmatic flow (see
`tests/sandbox/vm-sandbox.test.js` and `tests/helpers/harness.js`):

```js
const task_id = 'mod-write-task';
runtime.orchestrator.submit_task({
  task_id, ai_id: 'mod-ai', role: 'builder',
  read_resources: ['phone'], write_resources: ['phone'],
  permissions: ['phone.read', 'phone.write'],
  patch_type: 'read_only_analysis', allow_state_change: true,
});
await runtime.orchestrator.start_task(task_id, { ai_id: 'mod-ai', lease_ttl_ms: 10000 });
const win = await runtime.orchestrator.request_write_window(task_id, ['phone'], { timeout_ms: 1000, ttl_ms: 5000 });
const loaded = await loader.loadPackage(pkgPath, {
  grantedPermissions: ['phone.read', 'phone.write'],
  task_id, ai_id: 'mod-ai',
});
await loader.callMod(loaded.mod_id, 'on_load', []);
// ... complete task / release window ...
```

(Or `runtime.runtimeAgent.attach_session({ ..., write_window_id: win.window_id })`
for a manually attached VM.) Without this, `PhoneKit.powerOn()` fails with
`VK_E_WRITE_WINDOW`.

### A full example mod with both endpoints

```lua
--!nocheck
-- scripts/main.vck
-- manifest: kits ["phone"], permissions ["phone.read"] (read-only)
local loadCount = 0

function on_load()
    local ok, st = ViceKit.invoke("phone.getState", {})
    if not ok then return { ok = false, error = st.code } end
    print("loaded", "power=" .. tostring(st.power), "profile=" .. tostring(st.profile))
    return { ok = true, power = st.power, profile = st.profile, sdk = ViceKit.VERSION }
end

function on_tick(ctx)
    loadCount = loadCount + 1
    local total = 0
    for _, work in ipairs(ViceKit.array({ 12, 12, 14 })) do
        local frame = PhoneKit.renderFrame({ frameMs = work })
        total = total + frame.frame_ms
    end
    return { tick = ctx.tick, calls = loadCount, totalFrameMs = total }
end
```

## 9. Limitations and caveats

- **No files, network or processes:** there is no `require`/module loader, no
  file I/O, no sockets and no native access. Packages cannot carry native
  libraries; resource files are listed/hashed and exposed as metadata only
  (`resource_files`), not readable from Lua by a file API.
- **Synchronous host calls:** every `ViceKit.call/invoke` is a synchronous
  JSON round-trip to the parent process. The host C function blocks reading the
  response; coroutines exist as a Luau library, but yielding across a host call
  is not supported (a host call cannot suspend the C boundary). Long host
  operations count against VM timeouts only at the process level; the parent
  enforces CommandBus timeouts per command.
- **Simulated kits only:** all six kits are in-memory simulations. There are no
  real device APIs, GPU uploads, audio output, engine physics, animations or
  crowd streaming; those live behaviours are manual/uncovered.
- **Write access needs a window:** permission grants alone cannot mutate state;
  an active orchestrator write window bound to the task/AI/kit is mandatory and
  is validated on every write.
- **Logging is bounded:** `print` output is truncated/omitted past 256 entries
  or 64 KiB per call; use artifact writes (if permitted) or return values for
  structured results.
- **Error codes inside Lua:** `ViceKit.call` collapses host failures into a Lua
  error string (`"<code>: <message>"`), so the outer VM result reports
  `VK_E_VM_SCRIPT`; use `ViceKit.invoke` when you need machine-readable codes
  inside the script.
- **No persistence across VM recreation:** script globals live only for the VM
  lifetime; hotpatch `script_inject` patches run in their own VM/session and are
  uninstalled on rollback. There is no cross-session patch replay.
- **Package resources:** only listed/hashed resource files are accepted and
  delivered as metadata via `ModLoader.loadPackage` (`resource_files`); there is
  no general resource loader API in the SDK.
