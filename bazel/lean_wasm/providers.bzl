"""Providers for Lean/Wasm rules."""

LeanWasmToolchainInfo = provider(
    doc = "A wasm32 Emscripten compiler plus a matching Lean runtime.",
    fields = {
        "emcc": "FilesToRunProvider for the selected Emscripten compiler.",
        "sha256sum": "FilesToRunProvider for a SHA-256 digest tool with coreutils-compatible output.",
        "nm": "Optional llvm-nm FilesToRunProvider for symbol exports.",
        "headers": "depset[File] containing the Lean runtime headers.",
        "include_roots": "List of execution-root paths passed to emcc with -I.",
        "init": "depset[File] containing the wasm32 Init archive or objects.",
        "std": "depset[File] containing the wasm32 Std archive or objects.",
        "lean": "depset[File] containing executable wasm32 Lean library archives or objects.",
        "runtime": "depset[File] containing the wasm32 Lean runtime archives or objects.",
        "js_libraries": "depset[File] containing Emscripten --js-library inputs.",
        "compile_opts": "List of flags used for every generated-C compile.",
        "linkopts": "List of flags used for the final Emscripten link.",
        "execution_requirements": "Execution requirements applied to Emscripten and revision-check actions.",
        "environment": "Emscripten ENVIRONMENT setting.",
        "profile": "Runtime profile: single_threaded, threaded, or compiler.",
        "emscripten_version": "Pinned Emscripten version represented by this toolchain.",
        "lean_version": "Pinned Lean version represented by Init, Std, Lean, and the runtime.",
        "lean_commit": "Exact Lean source commit represented by Init, Std, Lean, and the runtime.",
        "runtime_abi": "Numeric Lean/Wasm host ABI version.",
    },
)

LeanWasmBundleInfo = provider(
    doc = "The deployable outputs of a lean_wasm_binary target.",
    fields = {
        "module": "The generated ECMAScript module (.mjs).",
        "wasm": "The WebAssembly module (.wasm).",
        "types": "TypeScript declarations for the host interface (.d.mts).",
        "manifest": "Machine-readable build and compatibility manifest.",
        "source_map": "The optional WebAssembly source map emitted by a debug build, or None.",
        "build_mode": "Resolved build mode: release or debug.",
        "module_names": "Direct Lean module names on the input target.",
        "lean_commit": "Exact Lean commit used by the runtime.",
        "runtime_abi": "Numeric Lean/Wasm host ABI version.",
        "requires_cross_origin_isolation": "Whether deployment requires cross-origin isolation.",
        "dynamic_libraries": "Side Wasm files whose required symbols were retained at link time.",
    },
)

LeanWasmModuleToolchainInfo = provider(
    doc = "Native compiler emitting wasm32-compatible interpreter modules (32-bit, non-GMP).",
    fields = {
        "toolchain": "LeanToolchainInfo for the native 32-bit compiler.",
        "revision": "Exact Lean source revision.",
    },
)

LeanWasmModuleInfo = provider(
    doc = "Source or cached interpreter modules for a matching wasm32 compiler runtime.",
    fields = {
        "revision": "Exact Lean source revision; all modules are 32-bit, non-GMP.",
        "entries": "Dictionary of canonical module artifact paths to File, including dependencies.",
        "cache_manifest": "Content-addressed cache manifest carrying artifact layout and provenance.",
    },
)
