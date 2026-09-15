"""Builds Lean code as an Emscripten side module."""

load("@aspect_rules_js//js:libs.bzl", "js_binary_lib")
load("@rules_lean//lean:defs.bzl", "LeanInfo")
load("//bazel/lean_wasm:providers.bzl", "LeanWasmBundleInfo")
load("//bazel/lean_wasm:toolchain.bzl", "LEAN_WASM_COMPILER_TOOLCHAIN_TYPE")
load(":side_module_provider.bzl", "LeanWasmSideLibraryInfo", "LeanWasmSideModuleInfo")

_LEAN_TOOLCHAIN_TYPE = "@rules_lean//lean:toolchain_type"
_SIDE_EXPORTS = [
    "lean_wasm_side_abi_version",
    "lean_wasm_side_alloc",
    "lean_wasm_side_dispose",
    "lean_wasm_side_free",
    "lean_wasm_side_initialize",
    "lean_wasm_side_invoke",
    "lean_wasm_side_result_drop",
    "lean_wasm_side_result_len",
    "lean_wasm_side_result_ptr",
    "lean_wasm_side_result_status",
]

def _execution_requirements(tc):
    requirements = dict(tc.execution_requirements)
    requirements["block-network"] = "1"
    return requirements

def _toolchain(ctx):
    resolved = ctx.toolchains[LEAN_WASM_COMPILER_TOOLCHAIN_TYPE]
    if not hasattr(resolved, "lean_wasm"):
        fail("selected compiler toolchain does not provide ToolchainInfo.lean_wasm")
    tc = resolved.lean_wasm
    if tc.profile != "compiler":
        fail("lean_wasm_side_module requires the compiler/development toolchain profile")
    return tc

def _c_identifier(value, attribute):
    if not value:
        fail("lean_wasm_side_module.%s must not be empty" % attribute)
    for index in range(len(value)):
        char = value[index]
        if not ((char >= "a" and char <= "z") or (char >= "A" and char <= "Z") or (char >= "0" and char <= "9") or char == "_"):
            fail("lean_wasm_side_module.%s must be a C identifier, got %r" % (attribute, value))
    if value[0] >= "0" and value[0] <= "9":
        fail("lean_wasm_side_module.%s must be a C identifier, got %r" % (attribute, value))
    return value

def _module_id(ctx):
    value = ctx.attr.module_id
    if not value:
        parts = []
        if ctx.label.workspace_name:
            parts.append(ctx.label.workspace_name)
        if ctx.label.package:
            parts.append(ctx.label.package.replace("/", "."))
        parts.append(ctx.label.name)
        value = ".".join(parts)
    if len(value) > 128:
        fail("lean_wasm_side_module.module_id must contain at most 128 characters")
    for index in range(len(value)):
        char = value[index]
        valid = ((char >= "a" and char <= "z") or (char >= "A" and char <= "Z") or
                 (char >= "0" and char <= "9") or char in [".", "_", "-"])
        if not valid or (index == 0 and not ((char >= "a" and char <= "z") or (char >= "A" and char <= "Z") or (char >= "0" and char <= "9"))):
            fail("lean_wasm_side_module.module_id contains unsupported characters: %r" % value)
    return value

def _entry(info, requested):
    module = requested
    if not module:
        if len(info.module_names) != 1:
            fail("entry_module is required when the Lean target has multiple direct modules: %s" % sorted(info.module_names))
        module = info.module_names[0]
    if module not in info.module_names:
        fail("entry_module %r is not a direct module; expected one of %s" % (module, sorted(info.module_names)))
    return module

def _initializer(module):
    result = "initialize_"
    for index in range(len(module)):
        char = module[index]
        if char == ".":
            result += "_"
        elif char == "_":
            result += "__"
        elif ((char >= "a" and char <= "z") or (char >= "A" and char <= "Z") or (char >= "0" and char <= "9")):
            result += char
        else:
            fail("cannot derive a C initializer for entry_module %r; set initializer_symbol" % module)
    return result

def _host_revision_marker(ctx, tc):
    host = ctx.toolchains[_LEAN_TOOLCHAIN_TYPE].lean_toolchain
    marker = ctx.actions.declare_file(ctx.label.name + ".lean-revision")
    ctx.actions.run_shell(
        command = """
set -eu
actual="$($1 --githash)"
if [ "$actual" != "$2" ]; then
  echo "Lean/Wasm side-module revision mismatch: host generated C with $actual, compiler runtime expects $2" >&2
  exit 1
fi
printf '%s\n' "$actual" > "$3"
""",
        arguments = [host.lean.path, tc.lean_commit, marker.path],
        tools = [host.lean],
        outputs = [marker],
        mnemonic = "LeanWasmSideRevisionCheck",
        execution_requirements = _execution_requirements(tc),
    )
    return marker

def _adapter_source(initializer, dispatch, dispatch_mode, dispatch_type, runtime_abi):
    if dispatch_mode == "io":
        dispatch_call = """lean_object *dispatch_result = %s(request);
        if (lean_io_result_is_error(dispatch_result)) {
            lean_io_result_show_error(dispatch_result);
            lean_dec_ref(dispatch_result);
            return lean_wasm_side_error(2, "Lean IO dispatcher failed; see stderr for the Lean exception");
        }
        response = lean_io_result_get_value(dispatch_result);
        lean_inc(response);
        lean_dec_ref(dispatch_result);""" % dispatch
    else:
        dispatch_call = "response = %s(request);" % dispatch
    if dispatch_type == "bytes":
        request_create = """request = lean_alloc_sarray(1, request_length, request_length);
    if (request_length != 0) memcpy(lean_sarray_cptr(request), (const void *)(uintptr_t)request_pointer, request_length);"""
        response_size = "lean_sarray_size(response)"
        response_data = "lean_sarray_cptr(response)"
    else:
        request_create = "request = lean_mk_string_from_bytes((const char *)(uintptr_t)request_pointer, request_length);"
        response_size = "lean_string_size(response) - 1"
        response_data = "lean_string_cstr(response)"
    return """/* Generated by lean_wasm_side_module. */
#include <lean/lean.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct lean_wasm_side_result {
    uint32_t status;
    uint32_t length;
    uint8_t *data;
} lean_wasm_side_result;

extern "C" {
extern lean_object *%s(uint8_t builtin);
extern lean_object *%s(lean_object *request);

static uint8_t lean_wasm_side_state = 0;

static uint32_t lean_wasm_side_result_new(uint32_t status, const uint8_t *data, uint32_t length) {
    lean_wasm_side_result *result = (lean_wasm_side_result *)malloc(sizeof(lean_wasm_side_result));
    if (result == NULL) return 0;
    result->status = status;
    result->length = length;
    result->data = NULL;
    if (length != 0) {
        result->data = (uint8_t *)malloc(length);
        if (result->data == NULL) { free(result); return 0; }
        memcpy(result->data, data, length);
    }
    return (uint32_t)(uintptr_t)result;
}

static uint32_t lean_wasm_side_error(uint32_t status, const char *message) {
    return lean_wasm_side_result_new(status, (const uint8_t *)message, (uint32_t)strlen(message));
}

LEAN_EXPORT uint32_t lean_wasm_side_abi_version(void) { return %d; }

LEAN_EXPORT uint32_t lean_wasm_side_initialize(void) {
    if (lean_wasm_side_state == 1) return lean_wasm_side_result_new(0, NULL, 0);
    if (lean_wasm_side_state != 0) return lean_wasm_side_error(1, "Lean side module cannot be initialized in its current state");
    lean_object *result = %s(0 /* dynamically loaded module */);
    if (lean_io_result_is_error(result)) {
        lean_io_result_show_error(result);
        lean_dec_ref(result);
        lean_wasm_side_state = 3;
        return lean_wasm_side_error(2, "Lean side-module initialization failed; see stderr for the Lean exception");
    }
    lean_dec_ref(result);
    lean_wasm_side_state = 1;
    return lean_wasm_side_result_new(0, NULL, 0);
}

LEAN_EXPORT uint32_t lean_wasm_side_alloc(uint32_t size) {
    return (uint32_t)(uintptr_t)malloc(size == 0 ? 1 : size);
}

LEAN_EXPORT void lean_wasm_side_free(uint32_t pointer) {
    free((void *)(uintptr_t)pointer);
}

LEAN_EXPORT uint32_t lean_wasm_side_invoke(uint32_t request_pointer, uint32_t request_length) {
    if (lean_wasm_side_state != 1) return lean_wasm_side_error(1, "Lean side module is not initialized");
    if (request_pointer == 0 && request_length != 0) return lean_wasm_side_error(2, "request pointer is null");
    lean_object *request;
    %s
    lean_object *response;
    %s
    uint32_t response_length = (uint32_t)(%s);
    uint32_t handle = lean_wasm_side_result_new(0, (const uint8_t *)%s, response_length);
    lean_dec_ref(response);
    return handle;
}

LEAN_EXPORT uint32_t lean_wasm_side_result_status(uint32_t handle) {
    return handle == 0 ? 2 : ((lean_wasm_side_result *)(uintptr_t)handle)->status;
}
LEAN_EXPORT uint32_t lean_wasm_side_result_ptr(uint32_t handle) {
    return handle == 0 ? 0 : (uint32_t)(uintptr_t)((lean_wasm_side_result *)(uintptr_t)handle)->data;
}
LEAN_EXPORT uint32_t lean_wasm_side_result_len(uint32_t handle) {
    return handle == 0 ? 0 : ((lean_wasm_side_result *)(uintptr_t)handle)->length;
}
LEAN_EXPORT void lean_wasm_side_result_drop(uint32_t handle) {
    if (handle == 0) return;
    lean_wasm_side_result *result = (lean_wasm_side_result *)(uintptr_t)handle;
    free(result->data);
    free(result);
}
LEAN_EXPORT void lean_wasm_side_dispose(void) {
    if (lean_wasm_side_state == 1) lean_wasm_side_state = 2;
}
} /* extern C */
""" % (initializer, dispatch, runtime_abi, initializer, request_create, dispatch_call, response_size, response_data)

def _compile(ctx, tc, source, index, mode):
    suffix = source.basename[:-2] if source.basename.endswith(".c") else source.basename[:-4]
    output = ctx.actions.declare_file("%s.side-objs/%d_%s.o" % (ctx.label.name, index, suffix))
    args = ctx.actions.args()
    args.add_all(["-c", source, "-o", output])
    args.add_all(tc.compile_opts)
    args.add_all(ctx.attr.copts)
    args.add_all([
        "-pthread",
        "-O0" if mode == "debug" else "-O3",
        "-DLEAN_EMSCRIPTEN",
        "-fwasm-exceptions",
        "-ffp-contract=off",
        "-fPIC",
    ])
    if mode == "debug":
        args.add_all(["-gsource-map=inline", "-fdebug-compilation-dir=."])
    else:
        args.add_all(["-DNDEBUG", "-ffunction-sections", "-fdata-sections"])
    for root in tc.include_roots:
        args.add("-I" + root)
    ctx.actions.run(
        executable = tc.emcc,
        arguments = [args],
        inputs = depset([source], transitive = [tc.headers]),
        outputs = [output],
        mnemonic = "LeanWasmSideCompile",
        progress_message = "Compiling Lean side-module source %s" % source.short_path,
        execution_requirements = _execution_requirements(tc),
    )
    return output

def _side_library_impl(ctx):
    tc = _toolchain(ctx)
    info = ctx.attr.lean[LeanInfo]
    base = ctx.attr.base_lean[LeanInfo]
    base_paths = {file.path: True for file in base.transitive_c_files.to_list()}
    sources = [file for file in info.transitive_c_files.to_list() if file.path not in base_paths]
    if not sources:
        fail("lean_wasm_side_module has no generated C outside base_lean; provide a Lean target containing the dynamic module")
    non_c = [file.path for file in sources if not file.basename.endswith(".c")]
    if non_c:
        fail("LeanInfo.transitive_c_files contains non-C side-module inputs: %s" % non_c)

    entry = _entry(info, ctx.attr.entry_module)
    initializer = _c_identifier(ctx.attr.initializer_symbol, "initializer_symbol") if ctx.attr.initializer_symbol else _initializer(entry)
    dispatch = _c_identifier(ctx.attr.dispatch_function, "dispatch_function")
    mode = ctx.attr.build_mode
    if mode == "auto":
        mode = "debug" if ctx.var.get("COMPILATION_MODE") == "dbg" else "release"
    revision = _host_revision_marker(ctx, tc)
    adapter = ctx.actions.declare_file(ctx.label.name + ".side-adapter.cpp")
    ctx.actions.write(adapter, _adapter_source(initializer, dispatch, ctx.attr.dispatch_mode, ctx.attr.dispatch_type, tc.runtime_abi))
    compilation_sources = sources + [adapter]
    objects = [_compile(ctx, tc, source, index, mode) for index, source in enumerate(compilation_sources)]

    wasm = ctx.actions.declare_file(ctx.label.name + ".side.wasm")
    source_map = ctx.actions.declare_file(ctx.label.name + ".side.wasm.map") if mode == "debug" else None
    args = ctx.actions.args()
    args.add_all(["-o", wasm])
    args.add_all(objects)
    args.add_all(tc.linkopts)
    args.add_all(ctx.attr.linkopts)
    args.add_all([
        "-pthread",
        "-O0" if mode == "debug" else "-O3",
        "-fwasm-exceptions",
        "-sSIDE_MODULE=2",
        "-Wl,--experimental-pic",
        "-Wl,--fatal-warnings",
        "-Wl,--gc-sections",
    ])
    for symbol in _SIDE_EXPORTS:
        args.add("-Wl,--export=" + symbol)
    if mode == "debug":
        args.add_all(["-gsource-map=inline", "-sASSERTIONS=2", "-sSTACK_OVERFLOW_CHECK=2"])
    ctx.actions.run(
        executable = tc.emcc,
        arguments = [args],
        inputs = depset(objects + [revision] + (compilation_sources if mode == "debug" else [])),
        outputs = [wasm] + ([source_map] if source_map else []),
        mnemonic = "LeanWasmSideLink",
        progress_message = "Linking Lean WebAssembly side module %s" % ctx.label,
        execution_requirements = _execution_requirements(tc),
    )

    raw_symbols = ctx.actions.declare_file(ctx.label.name + ".side.required-symbols")
    required_exports = ctx.actions.declare_file(ctx.label.name + ".side.required-exports.json")
    js_binary_lib.run_binary_action(
        ctx,
        executable = ctx.attr._imports_tool[DefaultInfo].files_to_run,
        arguments = [wasm.path, raw_symbols.path, required_exports.path],
        inputs = [wasm],
        outputs = [raw_symbols, required_exports],
        mnemonic = "LeanWasmSideImports",
        progress_message = "Deriving main-module exports required by %s" % ctx.label,
        env = {"JS_BINARY__NO_CD_BINDIR": "1"},
        use_default_shell_env = True,
        execution_requirements = _execution_requirements(tc),
    )
    return [
        DefaultInfo(files = depset([wasm, required_exports, raw_symbols] + ([source_map] if source_map else []))),
        OutputGroupInfo(
            wasm = depset([wasm]),
            required_exports = depset([required_exports]),
            required_symbols = depset([raw_symbols]),
            source_map = depset([source_map] if source_map else []),
        ),
        LeanWasmSideLibraryInfo(
            wasm = wasm,
            required_exports = required_exports,
            required_symbols = raw_symbols,
            source_map = source_map,
            build_mode = mode,
            entry_module = entry,
            dispatch_mode = ctx.attr.dispatch_mode,
            dispatch_type = ctx.attr.dispatch_type,
            module_names = sorted(info.module_names),
            emscripten_version = tc.emscripten_version,
            lean_version = tc.lean_version,
            lean_commit = tc.lean_commit,
            runtime_abi = tc.runtime_abi,
        ),
    ]

lean_wasm_side_library = rule(
    implementation = _side_library_impl,
    doc = "Builds Lean code as SIDE_MODULE=2 and derives the exact main-module symbols it imports.",
    attrs = {
        "lean": attr.label(mandatory = True, providers = [LeanInfo]),
        "base_lean": attr.label(mandatory = True, providers = [LeanInfo], doc = "Lean graph already linked into main; its generated C is excluded from the side module."),
        "entry_module": attr.string(),
        "initializer_symbol": attr.string(),
        "dispatch_function": attr.string(default = "lean_wasm_side_dispatch"),
        "dispatch_mode": attr.string(default = "pure", values = ["pure", "io"]),
        "dispatch_type": attr.string(default = "text", values = ["text", "bytes"]),
        "build_mode": attr.string(default = "auto", values = ["auto", "release", "debug"]),
        "copts": attr.string_list(),
        "linkopts": attr.string_list(),
        "_imports_tool": attr.label(default = Label("//tools/side_manifest:imports"), executable = True, cfg = "exec"),
    },
    toolchains = [LEAN_WASM_COMPILER_TOOLCHAIN_TYPE, _LEAN_TOOLCHAIN_TYPE],
    provides = [DefaultInfo, LeanWasmSideLibraryInfo],
)

def _side_module_impl(ctx):
    library = ctx.attr.library[LeanWasmSideLibraryInfo]
    main = ctx.attr.main[LeanWasmBundleInfo]
    if main.lean_commit != library.lean_commit or main.runtime_abi != library.runtime_abi:
        fail("main bundle and side library must use the same Lean revision and runtime ABI")
    if not main.requires_cross_origin_isolation:
        fail("lean_wasm_side_module main must be a threaded development/compiler bundle")
    module_id = _module_id(ctx)
    manifest = ctx.actions.declare_file(ctx.label.name + ".side.manifest.json")
    specification = ctx.actions.declare_file(ctx.label.name + ".side-manifest.input.json")
    ctx.actions.write(specification, json.encode({
        "schemaVersion": 1,
        "runtimeAbi": library.runtime_abi,
        "id": module_id,
        "leanVersion": library.lean_version,
        "leanRevision": library.lean_commit,
        "emscriptenVersion": library.emscripten_version,
        "target": "wasm32-emscripten",
        "wordBits": 32,
        "profile": "dynamic",
        "file": library.wasm.basename,
        "features": {"threads": True, "exceptions": "wasm", "useGmp": False},
        "entryModule": library.entry_module,
        "modules": library.module_names,
        "exports": _SIDE_EXPORTS,
        "dispatchMode": library.dispatch_mode,
        "dispatchType": library.dispatch_type,
    }))
    js_binary_lib.run_binary_action(
        ctx,
        executable = ctx.attr._manifest_tool[DefaultInfo].files_to_run,
        arguments = [specification.path, main.manifest.path, library.wasm.path, manifest.path],
        inputs = [specification, main.manifest, library.wasm],
        outputs = [manifest],
        mnemonic = "LeanWasmSideManifest",
        progress_message = "Authenticating Lean WebAssembly side module %s" % ctx.label,
        env = {"JS_BINARY__NO_CD_BINDIR": "1"},
        use_default_shell_env = True,
        execution_requirements = {"block-network": "1"},
    )
    return [
        DefaultInfo(files = depset([library.wasm, manifest] + ([library.source_map] if library.source_map else []))),
        OutputGroupInfo(
            wasm = depset([library.wasm]),
            manifest = depset([manifest]),
            source_map = depset([library.source_map] if library.source_map else []),
        ),
        LeanWasmSideModuleInfo(
            wasm = library.wasm,
            manifest = manifest,
            source_map = library.source_map,
            build_mode = library.build_mode,
            module_names = library.module_names,
            lean_commit = library.lean_commit,
            runtime_abi = library.runtime_abi,
        ),
    ]

lean_wasm_side_module = rule(
    implementation = _side_module_impl,
    doc = "Binds a side library to an exact dynamic or development main bundle for separate deployment.",
    attrs = {
        "library": attr.label(mandatory = True, providers = [LeanWasmSideLibraryInfo]),
        "main": attr.label(mandatory = True, providers = [LeanWasmBundleInfo]),
        "module_id": attr.string(),
        "_manifest_tool": attr.label(default = Label("//tools/side_manifest:pack"), executable = True, cfg = "exec"),
    },
    provides = [DefaultInfo, LeanWasmSideModuleInfo],
)
