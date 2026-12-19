# Examples

| File | Purpose | Permissions | Writes game state? | Disk impact |
| --- | --- | --- | --- | --- |
| `phone-basic.vck` | Read PhoneKit state, render metrics and one simulated frame | `phone.read` | No | None |
| `phone-write-window.vck` | Boot/unlock the phone and open Messages through a real orchestrator write window | `phone.read`, `phone.write` + active write window | Yes, memory-only harness state | None |
| `scenarios.js` | Runnable demos: `analyze demo`, `hotpatch demo`, `orchestrate demo` (SA-1→SA-4) | Admin harness permissions | Yes (hotpatch demos apply + roll back in memory) | Bounded by DiskGuard, temp dirs cleaned up |
| `../mods/example-mod/` | Packaged read-only PhoneKit example | `phone.read` | No | None |

Run the packaged example:

```powershell
node tools/vicekit-cli/bin/vicekit.js pack mods/example-mod -o dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js verify-package dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js run dist/example-mod.vckpkg --ticks 3
```

Run the demos against the deterministic compatibility-layer harness:

```powershell
node tools/vicekit-cli/bin/vicekit.js analyze demo
node tools/vicekit-cli/bin/vicekit.js hotpatch demo
node tools/vicekit-cli/bin/vicekit.js orchestrate demo
```

The write-window example is intended to be loaded by the test/loader flow with a task-bound session; see `docs/docs.md` §10 and `docs/scripting.md`.
