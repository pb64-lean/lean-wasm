"""Provider used internally by the Lean/Wasm dynamic-module rule."""

LeanWasmSideLibraryInfo = provider(
    doc = "A linked Emscripten side library and the main-module symbols it requires.",
    fields = {
        "wasm": "The Emscripten SIDE_MODULE=2 WebAssembly file.",
        "required_exports": "JSON file containing Emscripten main-module exports required by this library.",
        "required_symbols": "Newline-delimited raw symbols imported from the main module.",
        "source_map": "The optional source map emitted for a debug build, or None.",
        "build_mode": "Resolved build mode: release or debug.",
        "entry_module": "Lean entry module initialized after dynamic linking.",
        "dispatch_mode": "Whether the side dispatcher returns String or IO String.",
        "module_names": "Direct Lean module names in the side module.",
        "emscripten_version": "Exact Emscripten version required by the side library.",
        "lean_version": "Lean version required by the side library.",
        "lean_commit": "Exact Lean revision required by the compatible main runtime.",
        "runtime_abi": "Lean/Wasm adapter ABI required by the side module.",
    },
)

LeanWasmSideModuleInfo = provider(
    doc = "A separately deployable Lean WebAssembly side module bound to a dynamic or development runtime.",
    fields = {
        "wasm": "The Emscripten SIDE_MODULE=2 WebAssembly file.",
        "manifest": "The authenticated side-module compatibility manifest.",
        "source_map": "The optional source map emitted for a debug build, or None.",
        "build_mode": "Resolved build mode: release or debug.",
        "module_names": "Direct Lean module names in the side module.",
        "lean_commit": "Exact Lean revision required by the compatible main runtime.",
        "runtime_abi": "Lean/Wasm adapter ABI required by the side module.",
    },
)
