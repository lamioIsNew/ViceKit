# Third-party components

ViceKit vendors only the following upstream components so the project can be built offline without a package manager:

| Component | Version | Location | License | Purpose |
| --- | --- | --- | --- | --- |
| Luau (VM, Compiler, Ast, Bytecode, Common) | 0.751 (tag `0.751`, official `luau-lang/luau`) | `third_party/luau/` | MIT (`third_party/luau/LICENSE.txt`, Lua-derived parts under `lua_LICENSE.txt`) | Embedded sandboxed scripting VM compiled into the native host `core/vm/native/vicekit-luau-host.exe` |
| nlohmann/json | 3.11.3 (single header) | `third_party/json/json.hpp` | MIT (header contains SPDX/license notice) | JSON parsing/serialisation for the VM host-call protocol |

Only the directories required to build the native host are vendored (`Ast`, `Bytecode`, `Common`, `Compiler`, `VM`); tests, CLI tools and fuzzers from the Luau repository are not included.

No native game binaries, no mod executables and no code from other modding frameworks are included in this repository or its release assets.

The built host binary is not committed (`core/vm/native/bin/` is gitignored); rebuild it locally with `npm run build:native` (MSVC Build Tools required).
