# TextureKit usage matrix

Kit: `texture` (`0.1.0`) — deterministic in-memory texture resource manager.

| Metric | Value |
|---|---|
| Total items | 74 |
| Automated | 62 (83.8%) |
| Manual | 5 |
| Uncovered | 7 |
| P0 / P1 / P2 | 22 / 41 / 10 |
| Public methods covered in `api_refs` | 14 / 14 |

The machine-readable matrix is `docs/usage-matrix/texture.json` (validated against
`sdk/schema/usage-matrix.schema.json`). Automated items use only the automation cases
documented in `docs/usage-matrix/AUTOMATION.md`:

- `kit_sequence` — 44 items (normal, boundary, exception, timing, permission, lifecycle,
  state machine, streaming, security, recovery, compatibility profiles, performance accounting)
- `hotpatch_cycle` — 8 items (config_hot, function_hook, memory_bytes, vtable, api_intercept
  plus three verification-failure rollback scenarios)
- `concurrency` — 4 items (parallel reads, serialized writes, idempotent duplicate, stale read version)
- `sandbox_luau` — 3 items (read, permission denial, permitted write)
- `disk_guard` — 3 items (artifact_budget, rotation, full_dump_denied)

Automated items are expected to run under the shared matrix runner (`matrix:<ID>`).
Unit-level behaviour is additionally covered by `tests/unit/texture-kit.test.js`
(17 subtests, run with `node --test tests/unit/texture-kit.test.js`).

## API summary

Read methods (never mutate): `texture.getState`, `texture.getTexture`,
`texture.getStats`, `texture.getHandleTable`, `texture.validateTexture`,
`texture.getRuntimeMemory`.

Write methods (one `ctx.mutate` per success): `texture.loadTexture`,
`texture.replaceTexture`, `texture.streamTexture`, `texture.unloadTexture`,
`texture.addRef`, `texture.releaseRef`, `texture.setBudget`, `texture.collectGarbage`.

Notes on deterministic semantics:

- `bytes` is the base mip level size. `mipLevels` is validated (1..16) and stored,
  but does not change `bytes`.
- Formats: `rgba8`, `rgb8`, `r8`, `bc1`, `bc5`, `bc7`. BC formats require power-of-two
  dimensions; NPOT BC input fails `VK_E_TEXTURE_ARG`; unknown format fails
  `VK_E_TEXTURE_FORMAT`.
- `loadTexture`/`replaceTexture` enforce `min(config.maxTextureBytes, memory
  region maxTextureBytes at offset 8)`.
- `totalBytes + bytes > budgetBytes` fails `VK_E_TEXTURE_LIMIT` (exact fit is allowed).
- `stats.streaming` counts streaming sessions started (transition from non-streaming
  to streaming). `counts` in `getStats` reflects live records by status.
- `addRef` / `releaseRef` return `{ textureId, refs, handle }`.
- `collectGarbage` returns `{ removed, freedRecords, removedIds }` where the first two
  are counts and `removedIds` lists the deleted texture ids.
- Probes emitted through `ctx.emit`: `texture.load`, `texture.replace`,
  `texture.stream`, `texture.unload`, `texture.handle`, `texture.gc`, `texture.budget`.

## Coverage border

Covered automatically (in-process deterministic runtime):

- Format/dimension validation, byte formulas, budget and record limits, error codes.
- Handle allocation/monotonicity, refcount blocking and forced unload, GC of unloaded records.
- Streaming progress metadata and the `texture.streamChunk` function hook scaling.
- Reads/writes through RuntimeAgent, CommandBus permissions, write-window enforcement,
  request versions and idempotency.
- Hotpatch surfaces: config override (`maxTextureBytes`), `texture.stream.config`
  memory region, `texture.upload.dispatch` vtable, `texture.getStats` interceptor,
  idempotent re-apply, verification-failure auto-rollback and snapshot restore.
- Luau sandbox binding via `TextureKit.*` for read, denied write and permitted write.
- DiskGuard artifact budget, log rotation and full-memory dump denial.
- Vodaka (`vodaka-series-s`) and Larp-City (`larp-series-s`) in-process profiles.

Outside the automated border:

- No real GPU allocation, upload, sampling, BC1/BC5/BC7 hardware decode or VRAM
  measurement. No real texture file IO (data is optional base64 in memory).
- No live Vodaka/Larp-City process attach, anti-cheat or real launcher version drift.
- No wall-clock timing or real asynchronous chunked streaming.
- Input, localization and accessibility surfaces do not apply to raw texture metadata.

## Uncovered items and residual risks

| ID | Dimension | Reason |
|---|---|---|
| TEXTURE-PERFORMANCE-002 | performance | No GPU allocation; real upload throughput/VRAM requires live launcher + GPU profiler. |
| TEXTURE-RESOURCE-003 | resource | Logical bytes only; no VRAM allocator telemetry or pressure behaviour. |
| TEXTURE-STREAMING-003 | streaming | `streamTexture` stores progress metadata; no real IO/chunk decode/upload callbacks. |
| TEXTURE-RENDERING-002 | rendering | No compressed block decode; hardware BC1/BC5/BC7 visual correctness needs a GPU. |
| TEXTURE-INPUT-001 | input | TextureKit has no input surface; input belongs to the phone kit. |
| TEXTURE-LOCALIZATION-001 | localization | No localized UI strings, RTL layout or locale formatting in texture metadata. |
| TEXTURE-ACCESSIBILITY-001 | accessibility | No screen-reader/contrast/motion semantics in raw texture records. |

Manual items (need live environment; `manual_steps` in JSON):

- `TEXTURE-BOUNDARY-006` — 64-record limit end-to-end sequence (also covered by unit test).
- `TEXTURE-COMPAT-003` — live Vodaka attach load/replace/unload.
- `TEXTURE-RESOLUTION-001` — 4K/8K texture upload and DPI scaling on real GPU/display.
- `TEXTURE-VERSION-001` — version/offset drift check against live game build.
- `TEXTURE-RENDERING-001` — real GPU upload and rendered pixel verification.

Residual risks:

- Hotpatching is limited to simulated kernel structures; real game memory offsets can
  drift between builds and must be re-verified (see `TEXTURE-VERSION-001`).
- The simulated byte budget is not a memory-safety boundary; oversized payloads are
  rejected by count checks before any buffer allocation of texture pixels occurs.
- `streamChunkBytes` in the memory region is config metadata; patching it does not
  throttle real IO because no real streaming exists in the kit.
- Sandbox write items assume the matrix runner binds the Luau VM session to the same
  task/ai as the opened write window.

## Hotpatch candidates

| Candidate | Type | Target | Effect | Rollback |
|---|---|---|---|---|
| `texture.maxTextureBytes` | `config_hot` | `{kit:'texture', key:'maxTextureBytes'}` | Lower per-texture byte ceiling (e.g. 33554432 -> 1048576 makes 1024x1024 rgba8 fail `VK_E_TEXTURE_LIMIT`). | Remove config override; default ceiling restored. |
| `texture.streamChunk` | `function_hook` | method `texture.streamTexture`, hook `texture.streamChunk` | Scales progress by `params.scale` (default 0.5), adds `hook` and `originalProgress` to result. | Handler override removed from snapshot. |
| `texture.streamChunkMemory` | `memory_bytes` | region `texture.stream.config`, offset 0 | Patches LE `streamChunkBytes` word. Original hex `00001000` = 1048576; patched hex `00000800` = 524288 (LE bytes `00 00 08 00`, i.e. 0x00080000). | Region hex restored from snapshot. |
| `texture.uploadDispatch` | `vtable` | slot `texture.upload.dispatch` | Pointer `0x7ff600501000` -> `0x7ff600501100` makes `getState().uploadDispatch` report `alternate`. | Pointer restored to `0x7ff600501000` (`default`). |
| `texture.statsTag` | `api_intercept` | method `texture.getStats` | Tag mode adds `intercepted: 'texture-tag'` to stats result. | Interceptor removed by patch id. |

Memory region `texture.stream.config` (base `0x7ff600500000`, 16 bytes):

| Offset | Field | Default | Hex (LE) |
|---|---|---|---|
| 0 | `streamChunkBytes` | 1048576 | `00001000` |
| 4 | `maxStreams` | 2 | `02000000` |
| 8 | `maxTextureBytes` | 33554432 | `00000002` |
| 12 | reserved | 0 | `00000000` |

Full region hex: `00001000020000000000000200000000`.

## Coverage by dimension

| Dimension | Items | Automated | Manual | Uncovered |
|---|---|---|---|---|
| normal | 7 | 7 | 0 | 0 |
| boundary | 7 | 6 | 1 | 0 |
| exception | 6 | 6 | 0 | 0 |
| concurrency | 4 | 4 | 0 | 0 |
| timing | 2 | 2 | 0 | 0 |
| permission | 4 | 4 | 0 | 0 |
| sandbox | 3 | 3 | 0 | 0 |
| hotpatch | 5 | 5 | 0 | 0 |
| rollback | 3 | 3 | 0 | 0 |
| performance | 2 | 1 | 0 | 1 |
| resource | 3 | 2 | 0 | 1 |
| disk | 3 | 3 | 0 | 0 |
| compatibility | 3 | 2 | 1 | 0 |
| input | 1 | 0 | 0 | 1 |
| resolution_dpi | 1 | 0 | 1 | 0 |
| localization | 1 | 0 | 0 | 1 |
| accessibility | 1 | 0 | 0 | 1 |
| version | 1 | 0 | 1 | 0 |
| lifecycle | 3 | 3 | 0 | 0 |
| state_machine | 3 | 3 | 0 | 0 |
| streaming | 4 | 3 | 0 | 1 |
| rendering | 2 | 0 | 1 | 1 |
| security | 3 | 3 | 0 | 0 |
| recovery | 2 | 2 | 0 | 0 |

## Full matrix

| ID | Dimension | Priority | Status | Test IDs | Scenario |
|---|---|---|---|---|---|
| TEXTURE-NORMAL-001 | normal | P0 | automated | matrix:TEXTURE-NORMAL-001 | Load an rgba8 texture and read it back with state and handle table |
| TEXTURE-NORMAL-002 | normal | P0 | automated | matrix:TEXTURE-NORMAL-002 | Load rgb8 texture with base64 data then replace it keeping handle stable |
| TEXTURE-NORMAL-003 | normal | P1 | automated | matrix:TEXTURE-NORMAL-003 | Aggregate stats and handle table across multiple loaded textures |
| TEXTURE-NORMAL-004 | normal | P1 | automated | matrix:TEXTURE-NORMAL-004 | validateTexture reports bytes and reasons for common formats |
| TEXTURE-NORMAL-005 | normal | P1 | automated | matrix:TEXTURE-NORMAL-005 | Read runtime memory region and initial config defaults |
| TEXTURE-NORMAL-006 | normal | P1 | automated | matrix:TEXTURE-NORMAL-006 | Lower the texture budget within range and observe stats |
| TEXTURE-NORMAL-007 | normal | P1 | automated | matrix:TEXTURE-NORMAL-007 | Load BC1, BC5 and BC7 textures and sum block-aligned bytes |
| TEXTURE-BOUNDARY-001 | boundary | P0 | automated | matrix:TEXTURE-BOUNDARY-001 | 8192 dimension boundary accepted, 8193 rejected |
| TEXTURE-BOUNDARY-002 | boundary | P1 | automated | matrix:TEXTURE-BOUNDARY-002 | Minimum dimensions 1x1 accepted and zero rejected |
| TEXTURE-BOUNDARY-003 | boundary | P0 | automated | matrix:TEXTURE-BOUNDARY-003 | Exact budget fit is accepted and one extra byte is rejected |
| TEXTURE-BOUNDARY-004 | boundary | P1 | automated | matrix:TEXTURE-BOUNDARY-004 | setBudget range 1..268435456 and below-totalBytes rejection |
| TEXTURE-BOUNDARY-005 | boundary | P0 | automated | matrix:TEXTURE-BOUNDARY-005 | Exact maxTextureBytes (32MB) texture loads and consumes entire default budget |
| TEXTURE-BOUNDARY-006 | boundary | P1 | manual | manual:TEXTURE-BOUNDARY-006 | Max texture record limit 64 rejects 65th record until garbage collection |
| TEXTURE-BOUNDARY-007 | boundary | P1 | automated | matrix:TEXTURE-BOUNDARY-007 | dataBase64 payload exactly equal to base-level bytes is accepted, one byte over is rejected |
| TEXTURE-EXCEPTION-001 | exception | P0 | automated | matrix:TEXTURE-EXCEPTION-001 | Unsupported texture format is rejected with VK_E_TEXTURE_FORMAT |
| TEXTURE-EXCEPTION-002 | exception | P0 | automated | matrix:TEXTURE-EXCEPTION-002 | Non-power-of-two BC dimensions are rejected |
| TEXTURE-EXCEPTION-003 | exception | P0 | automated | matrix:TEXTURE-EXCEPTION-003 | Duplicate textureId while loaded fails TEXTURE_STATE without consuming handle |
| TEXTURE-EXCEPTION-004 | exception | P0 | automated | matrix:TEXTURE-EXCEPTION-004 | Operations on an unknown textureId fail VK_E_TEXTURE_NOT_FOUND |
| TEXTURE-EXCEPTION-005 | exception | P1 | automated | matrix:TEXTURE-EXCEPTION-005 | Invalid textureId, width, mipLevels, progress and missing validate args fail ARG |
| TEXTURE-EXCEPTION-006 | exception | P1 | automated | matrix:TEXTURE-EXCEPTION-006 | Malformed or empty dataBase64 payloads are rejected |
| TEXTURE-CONCURRENCY-001 | concurrency | P1 | automated | matrix:TEXTURE-CONCURRENCY-001 | Parallel read calls return the same resource version |
| TEXTURE-CONCURRENCY-002 | concurrency | P1 | automated | matrix:TEXTURE-CONCURRENCY-002 | Concurrent serialized writes increment resource version per write |
| TEXTURE-CONCURRENCY-003 | concurrency | P1 | automated | matrix:TEXTURE-CONCURRENCY-003 | Duplicate idempotent loadTexture executes once |
| TEXTURE-CONCURRENCY-004 | concurrency | P1 | automated | matrix:TEXTURE-CONCURRENCY-004 | Stale read_version is rejected after a write |
| TEXTURE-TIMING-001 | timing | P1 | automated | matrix:TEXTURE-TIMING-001 | Streaming progress progresses 0 to 1 through intermediate states |
| TEXTURE-TIMING-002 | timing | P2 | automated | matrix:TEXTURE-TIMING-002 | Two concurrent streaming sessions are counted independently |
| TEXTURE-PERMISSION-001 | permission | P0 | automated | matrix:TEXTURE-PERMISSION-001 | Read-only session cannot call loadTexture |
| TEXTURE-PERMISSION-002 | permission | P0 | automated | matrix:TEXTURE-PERMISSION-002 | Write permission without an open write window is denied |
| TEXTURE-PERMISSION-003 | permission | P1 | automated | matrix:TEXTURE-PERMISSION-003 | Write-only session cannot call read methods |
| TEXTURE-PERMISSION-004 | permission | P1 | automated | matrix:TEXTURE-PERMISSION-004 | Authorized read/write session completes load, read and unload |
| TEXTURE-SANDBOX-001 | sandbox | P1 | automated | matrix:TEXTURE-SANDBOX-001 | Luau script with texture.read reads state through TextureKit binding |
| TEXTURE-SANDBOX-002 | sandbox | P1 | automated | matrix:TEXTURE-SANDBOX-002 | Luau script without texture.write is denied loadTexture |
| TEXTURE-SANDBOX-003 | sandbox | P2 | automated | matrix:TEXTURE-SANDBOX-003 | Luau script with write window loads a texture |
| TEXTURE-HOTPATCH-001 | hotpatch | P0 | automated | matrix:TEXTURE-HOTPATCH-001 | config_hot maxTextureBytes rejects 4MB texture while patched and restores after rollback |
| TEXTURE-HOTPATCH-002 | hotpatch | P0 | automated | matrix:TEXTURE-HOTPATCH-002 | function_hook texture.streamChunk scales stream progress by 0.5 |
| TEXTURE-HOTPATCH-003 | hotpatch | P1 | automated | matrix:TEXTURE-HOTPATCH-003 | memory_bytes patches streamChunkBytes word at region offset 0 |
| TEXTURE-HOTPATCH-004 | hotpatch | P1 | automated | matrix:TEXTURE-HOTPATCH-004 | vtable patch switches uploadDispatch between default and alternate |
| TEXTURE-HOTPATCH-005 | hotpatch | P1 | automated | matrix:TEXTURE-HOTPATCH-005 | api_intercept tags texture.getStats results |
| TEXTURE-ROLLBACK-001 | rollback | P0 | automated | matrix:TEXTURE-ROLLBACK-001 | Failed verification auto-rolls back config_hot maxTextureBytes |
| TEXTURE-ROLLBACK-002 | rollback | P1 | automated | matrix:TEXTURE-ROLLBACK-002 | Failed verification auto-rolls back memory_bytes streamChunkBytes patch |
| TEXTURE-ROLLBACK-003 | rollback | P1 | automated | matrix:TEXTURE-ROLLBACK-003 | Failed verification auto-rolls back streamChunk function hook |
| TEXTURE-PERFORMANCE-001 | performance | P2 | automated | matrix:TEXTURE-PERFORMANCE-001 | Bulk load eight textures accumulates peak bytes and handles |
| TEXTURE-PERFORMANCE-002 | performance | P2 | uncovered |  | Real GPU upload throughput and VRAM footprint measurement |
| TEXTURE-RESOURCE-001 | resource | P0 | automated | matrix:TEXTURE-RESOURCE-001 | Handles are monotonic and freed handles are not reused |
| TEXTURE-RESOURCE-002 | resource | P1 | automated | matrix:TEXTURE-RESOURCE-002 | Referenced texture blocks unload unless force=true |
| TEXTURE-RESOURCE-003 | resource | P2 | uncovered |  | Real VRAM allocator accounting and GPU memory pressure |
| TEXTURE-DISK-001 | disk | P1 | automated | matrix:TEXTURE-DISK-001 | Artifact writes hit the disk guard budget or rotation |
| TEXTURE-DISK-002 | disk | P1 | automated | matrix:TEXTURE-DISK-002 | Log rotation keeps artifact/log file count bounded |
| TEXTURE-DISK-003 | disk | P0 | automated | matrix:TEXTURE-DISK-003 | Full-memory dump request is denied |
| TEXTURE-COMPAT-001 | compatibility | P0 | automated | matrix:TEXTURE-COMPAT-001 | Larp-City profile supports load, replace and unload semantics |
| TEXTURE-COMPAT-002 | compatibility | P1 | automated | matrix:TEXTURE-COMPAT-002 | Vodaka profile exposes expected memory region and BC1 loading |
| TEXTURE-COMPAT-003 | compatibility | P1 | manual | manual:TEXTURE-COMPAT-003 | Live Vodaka attach loads, replaces and unloads a texture through Runtime Agent |
| TEXTURE-INPUT-001 | input | P2 | uncovered |  | Direct user input surfaces for texture management |
| TEXTURE-RESOLUTION-001 | resolution_dpi | P2 | manual | manual:TEXTURE-RESOLUTION-001 | High-resolution 4K/8K texture upload at real display DPI |
| TEXTURE-LOCALIZATION-001 | localization | P2 | uncovered |  | Localized text, RTL layout and locale-sensitive formatting in texture records |
| TEXTURE-ACCESSIBILITY-001 | accessibility | P2 | uncovered |  | Accessibility features (screen reader, contrast, reduced motion) on texture APIs |
| TEXTURE-VERSION-001 | version | P1 | manual | manual:TEXTURE-VERSION-001 | Version drift between TextureKit memory layout and live game build |
| TEXTURE-LIFECYCLE-001 | lifecycle | P0 | automated | matrix:TEXTURE-LIFECYCLE-001 | Load, unload, reload same id with new handle, then garbage collect |
| TEXTURE-LIFECYCLE-002 | lifecycle | P1 | automated | matrix:TEXTURE-LIFECYCLE-002 | Garbage collection removes only unloaded records and preserves loaded ones |
| TEXTURE-LIFECYCLE-003 | lifecycle | P1 | automated | matrix:TEXTURE-LIFECYCLE-003 | Budget persists across GC and handle counter stays monotonic |
| TEXTURE-STATE-001 | state_machine | P0 | automated | matrix:TEXTURE-STATE-001 | Texture transitions loaded -> streaming -> loaded -> replaced -> unloaded |
| TEXTURE-STATE-002 | state_machine | P0 | automated | matrix:TEXTURE-STATE-002 | Unloaded texture rejects unload, refs, replace and stream operations |
| TEXTURE-STATE-003 | state_machine | P1 | automated | matrix:TEXTURE-STATE-003 | Reference count machine enforces non-negative refs and blocks unload |
| TEXTURE-STREAMING-001 | streaming | P0 | automated | matrix:TEXTURE-STREAMING-001 | Background texture streaming from half progress to loaded |
| TEXTURE-STREAMING-002 | streaming | P1 | automated | matrix:TEXTURE-STREAMING-002 | Streaming progress endpoint 0.999 stays streaming and 0 starts a new streaming session |
| TEXTURE-STREAMING-003 | streaming | P2 | uncovered |  | Real async stream decoding, chunk throttling and upload callbacks |
| TEXTURE-STREAMING-004 | streaming | P1 | automated | matrix:TEXTURE-STREAMING-004 | Invalid streaming progress values and unknown ids are rejected |
| TEXTURE-RENDERING-001 | rendering | P1 | manual | manual:TEXTURE-RENDERING-001 | Real GPU texture upload and rendered pixel verification |
| TEXTURE-RENDERING-002 | rendering | P2 | uncovered |  | Hardware BC1/BC5/BC7 block decode visual correctness |
| TEXTURE-SECURITY-001 | security | P0 | automated | matrix:TEXTURE-SECURITY-001 | Path-like and oversized texture ids are rejected |
| TEXTURE-SECURITY-002 | security | P1 | automated | matrix:TEXTURE-SECURITY-002 | Payload checksum integrity and tampered-size rejection |
| TEXTURE-SECURITY-003 | security | P1 | automated | matrix:TEXTURE-SECURITY-003 | Budget and size limits cannot be bypassed by extreme values |
| TEXTURE-RECOVERY-001 | recovery | P1 | automated | matrix:TEXTURE-RECOVERY-001 | Forced unload of referenced texture clears handles and allows live reload |
| TEXTURE-RECOVERY-002 | recovery | P1 | automated | matrix:TEXTURE-RECOVERY-002 | Recovery after forced unload, GC and lowered budget reloads and streams texture |
