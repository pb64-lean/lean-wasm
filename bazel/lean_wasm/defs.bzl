"""Public Bazel API for compiling Lean-generated C to browser WebAssembly."""

load("@rules_lean//lean:defs.bzl", "LeanInfo")
load(":providers.bzl", "LeanWasmBundleInfo")
load(":toolchain.bzl", "LEAN_WASM_TOOLCHAIN_TYPE", _lean_wasm_toolchain = "lean_wasm_toolchain")

lean_wasm_toolchain = _lean_wasm_toolchain

_MIB = 1024 * 1024
_GLUE_SHA256_PLACEHOLDER = "LEAN_WASM_GLUE_SHA256_PLACEHOLDER"
_WASM_SHA256_PLACEHOLDER = "LEAN_WASM_WASM_SHA256_PLACEHOLDER"
_LEAN_TOOLCHAIN_TYPE = "@rules_lean//lean:toolchain_type"
_WASM_LINK_SUFFIXES = [".a", ".bc", ".o", ".obj"]
_DEFAULT_RUNTIME_METHODS = [
    "HEAPU8",
]
_ADAPTER_EXPORT_SIGNATURES = {
    "lean_wasm_abi_version": "() => number",
    "lean_wasm_alloc": "(size: number) => number",
    "lean_wasm_finalize": "() => void",
    "lean_wasm_free": "(pointer: number) => void",
    "lean_wasm_initialize": "() => number",
    "lean_wasm_invoke": "(requestPointer: number, requestLength: number) => number",
    "lean_wasm_result_drop": "(handle: number) => void",
    "lean_wasm_result_len": "(handle: number) => number",
    "lean_wasm_result_ptr": "(handle: number) => number",
    "lean_wasm_result_status": "(handle: number) => number",
}
_CAPABILITIES = {
    "console": True,
    "dom": True,
    "fetch": True,
    "monotonic-clock": True,
    "random": True,
    "storage": True,
    "timer": True,
    "virtual-filesystem": True,
    "worker": True,
}

def _get_toolchain(ctx):
    resolved = ctx.toolchains[LEAN_WASM_TOOLCHAIN_TYPE]
    if not hasattr(resolved, "lean_wasm"):
        fail(
            "selected %s does not provide ToolchainInfo.lean_wasm; " % LEAN_WASM_TOOLCHAIN_TYPE +
            "instantiate lean_wasm_toolchain and register it with a Bazel toolchain() target",
        )
    return resolved.lean_wasm

def _execution_requirements(tc):
    requirements = dict(tc.execution_requirements)
    requirements["block-network"] = "1"
    return requirements

def _host_revision_marker(ctx, tc):
    host = ctx.toolchains[_LEAN_TOOLCHAIN_TYPE].lean_toolchain
    marker = ctx.actions.declare_file(ctx.label.name + ".lean-revision")
    ctx.actions.run_shell(
        command = """
set -eu
actual="$("$1" --githash)"
expected="$2"
if [ "$actual" != "$expected" ]; then
  echo "Lean/Wasm revision mismatch: rules_lean generated C with $actual, but the selected wasm32 runtime was built from $expected" >&2
  exit 1
fi
printf '%s\n' "$actual" > "$3"
""",
        arguments = [host.lean.path, tc.lean_commit, marker.path],
        tools = [host.lean],
        outputs = [marker],
        mnemonic = "LeanWasmRevisionCheck",
        progress_message = "Checking host Lean revision for %s" % ctx.label,
        execution_requirements = _execution_requirements(tc),
    )
    return marker

def _validate_wasm_libraries(files):
    for file in files:
        if file.is_directory or not any([file.basename.endswith(suffix) for suffix in _WASM_LINK_SUFFIXES]):
            fail(
                "lean_wasm_binary.wasm_libraries contains %s; expected an explicit wasm32 .a, .bc, .o, or .obj input" %
                file.path,
            )

def _validate_js_libraries(files):
    for file in files:
        if file.is_directory or not any([file.basename.endswith(suffix) for suffix in [".js", ".mjs"]]):
            fail("lean_wasm_binary.js_libraries contains non-JavaScript input %s" % file.path)

def _entry_c_file(info, requested_entry_module):
    entry_module = requested_entry_module
    if not entry_module:
        if len(info.module_names) != 1:
            fail(
                "entry_module is required when the Lean target has %d direct modules: %s" %
                (len(info.module_names), sorted(info.module_names)),
            )
        entry_module = info.module_names[0]
    if entry_module not in info.module_names:
        fail(
            "entry_module %r is not a direct module of %s; direct modules are %s" %
            (entry_module, "LeanInfo", sorted(info.module_names)),
        )
    suffix = "/" + entry_module.replace(".", "/") + ".c"
    matches = [file for file in info.c_files.to_list() if ("/" + file.path).endswith(suffix)]
    if len(matches) != 1:
        fail(
            "entry_module %r must select exactly one direct generated C file ending in %r; found %s" %
            (entry_module, suffix, [file.path for file in matches]),
        )
    return struct(module_name = entry_module, file = matches[0])

def _c_identifier(symbol):
    if not symbol:
        return False
    for index in range(len(symbol)):
        char = symbol[index]
        if not ((char >= "a" and char <= "z") or (char >= "A" and char <= "Z") or (char >= "0" and char <= "9") or char == "_"):
            return False
    return not (symbol[0] >= "0" and symbol[0] <= "9")

def _normalize_exports(ctx):
    symbols = {symbol: True for symbol in _ADAPTER_EXPORT_SIGNATURES.keys()}
    for symbol in ctx.attr.exported_functions + list(ctx.attr.export_signatures.keys()):
        normalized = symbol[1:] if symbol.startswith("_") else symbol
        if not _c_identifier(normalized):
            fail("invalid C symbol %r in lean_wasm_binary exports" % symbol)
        symbols[normalized] = True
    return sorted(symbols.keys())

def _initializer_symbol(ctx, entry_module):
    if ctx.attr.initializer_symbol:
        if not _c_identifier(ctx.attr.initializer_symbol):
            fail("initializer_symbol must be a C identifier, got %r" % ctx.attr.initializer_symbol)
        return ctx.attr.initializer_symbol
    output = "initialize_"
    for index in range(len(entry_module)):
        char = entry_module[index]
        if char == ".":
            output += "_"
        elif char == "_":
            output += "__"
        elif ((char >= "a" and char <= "z") or (char >= "A" and char <= "Z") or (char >= "0" and char <= "9")):
            output += char
        else:
            fail(
                "cannot derive the C initializer for module %r; set initializer_symbol " %
                entry_module +
                "to the LEAN_EXPORT initialize_* name in its generated C",
            )
    return output

def _adapter_source(ctx, initializer):
    dispatch = ctx.attr.dispatch_function
    if not _c_identifier(dispatch):
        fail("dispatch_function must be a C identifier, got %r" % dispatch)
    initialize = "lean_initialize" if ctx.attr.uses_lean_api else "lean_initialize_runtime_module"
    initializer_declarations = "extern lean_object *%s(uint8_t builtin);" % initializer
    initializer_call = "%s(1 /* builtin */)" % initializer
    if not ctx.attr.initializer_symbol:
        runtime_initializer = "runtime_" + initializer
        initializer_declarations += "\nextern lean_object *%s(uint8_t builtin) __attribute__((weak));" % runtime_initializer
        initializer_call = "(%s != NULL ? %s(1 /* builtin */) : %s(1 /* builtin */))" % (
            runtime_initializer,
            runtime_initializer,
            initializer,
        )
    if ctx.attr.dispatch_mode == "io":
        dispatch_call = """lean_object *dispatch_result = %s(request);
    if (lean_io_result_is_error(dispatch_result)) {
        lean_io_result_show_error(dispatch_result);
        lean_dec_ref(dispatch_result);
        return lean_wasm_error(2, "Lean IO dispatcher failed; see stderr for the Lean exception");
    }
    response = lean_io_result_get_value(dispatch_result);
    lean_inc(response);
    lean_dec_ref(dispatch_result);""" % dispatch
    else:
        dispatch_call = "response = %s(request);" % dispatch
    return """/* Generated by lean_wasm_binary. */
#include <lean/lean.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <exception>

typedef struct lean_wasm_result {
    uint32_t status;
    uint32_t length;
    uint8_t *data;
} lean_wasm_result;

extern "C" {

extern void %s(void);
%s
extern lean_object *%s(lean_object *request);

static uint8_t lean_wasm_state = 0;

static uint32_t lean_wasm_result_new(uint32_t status, const uint8_t *data, uint32_t length) {
    lean_wasm_result *result = (lean_wasm_result *)malloc(sizeof(lean_wasm_result));
    if (result == NULL) return 0;
    result->status = status;
    result->length = length;
    result->data = NULL;
    if (length != 0) {
        result->data = (uint8_t *)malloc(length);
        if (result->data == NULL) {
            free(result);
            return 0;
        }
        memcpy(result->data, data, length);
    }
    return (uint32_t)(uintptr_t)result;
}

static uint32_t lean_wasm_error(uint32_t status, const char *message) {
    return lean_wasm_result_new(status, (const uint8_t *)message, (uint32_t)strlen(message));
}

LEAN_EXPORT uint32_t lean_wasm_abi_version(void) { return %d; }

LEAN_EXPORT uint32_t lean_wasm_initialize(void) {
    lean_object *result;
    if (lean_wasm_state == 1) return lean_wasm_result_new(0, NULL, 0);
    if (lean_wasm_state != 0) return lean_wasm_error(1, "Lean runtime cannot be initialized in its current state");
    try {
        %s();
        result = %s;
    } catch (const std::exception &exception) {
        lean_wasm_state = 3;
        return lean_wasm_error(2, exception.what());
    } catch (...) {
        lean_wasm_state = 3;
        return lean_wasm_error(2, "Lean runtime initialization threw an unknown native exception");
    }
    lean_io_mark_end_initialization();
    if (lean_io_result_is_error(result)) {
        lean_io_result_show_error(result);
        lean_dec_ref(result);
        lean_wasm_state = 3;
        return lean_wasm_error(2, "Lean module initialization failed; see stderr for the Lean exception");
    }
    lean_dec_ref(result);
    lean_init_task_manager();
    lean_wasm_state = 1;
    return lean_wasm_result_new(0, NULL, 0);
}

LEAN_EXPORT uint32_t lean_wasm_alloc(uint32_t size) {
    return (uint32_t)(uintptr_t)malloc(size == 0 ? 1 : size);
}

LEAN_EXPORT void lean_wasm_free(uint32_t pointer) {
    free((void *)(uintptr_t)pointer);
}

LEAN_EXPORT uint32_t lean_wasm_invoke(uint32_t request_pointer, uint32_t request_length) {
    lean_object *request;
    lean_object *response;
    uint32_t response_length;
    uint32_t handle;
    if (lean_wasm_state != 1) return lean_wasm_error(1, "Lean runtime is not initialized");
    if (request_pointer == 0 && request_length != 0) return lean_wasm_error(2, "request pointer is null");
    request = lean_mk_string_from_bytes((const char *)(uintptr_t)request_pointer, request_length);
    %s
    response_length = (uint32_t)(lean_string_size(response) - 1);
    handle = lean_wasm_result_new(0, (const uint8_t *)lean_string_cstr(response), response_length);
    lean_dec_ref(response);
    return handle;
}

LEAN_EXPORT uint32_t lean_wasm_result_status(uint32_t handle) {
    return handle == 0 ? 2 : ((lean_wasm_result *)(uintptr_t)handle)->status;
}

LEAN_EXPORT uint32_t lean_wasm_result_ptr(uint32_t handle) {
    return handle == 0 ? 0 : (uint32_t)(uintptr_t)((lean_wasm_result *)(uintptr_t)handle)->data;
}

LEAN_EXPORT uint32_t lean_wasm_result_len(uint32_t handle) {
    return handle == 0 ? 0 : ((lean_wasm_result *)(uintptr_t)handle)->length;
}

LEAN_EXPORT void lean_wasm_result_drop(uint32_t handle) {
    lean_wasm_result *result;
    if (handle == 0) return;
    result = (lean_wasm_result *)(uintptr_t)handle;
    free(result->data);
    free(result);
}

LEAN_EXPORT void lean_wasm_finalize(void) {
    if (lean_wasm_state != 1) return;
    lean_finalize_task_manager();
    lean_wasm_state = 2;
}

} /* extern "C" */
""" % (initialize, initializer_declarations, dispatch, 1, initialize, initializer_call, dispatch_call)

def _normalize_runtime_methods(ctx):
    methods = {}
    for method in _DEFAULT_RUNTIME_METHODS + ctx.attr.exported_runtime_methods:
        if not _c_identifier(method):
            fail("invalid Emscripten runtime method %r" % method)
        methods[method] = True
    return sorted(methods.keys())

def _validate_single_thread_options(ctx):
    for attribute, values in [("copts", ctx.attr.copts), ("linkopts", ctx.attr.linkopts)]:
        for value in values:
            for fragment in ["-pthread", "LEAN_MULTI_THREAD", "PTHREAD_POOL_SIZE", "PROXY_TO_PTHREAD", "SHARED_MEMORY=1", "USE_PTHREADS"]:
                if fragment in value:
                    fail(
                        "lean_wasm_binary.%s contains %r, which conflicts with the " %
                        (attribute, value) +
                        "single_threaded/unshared toolchain profile",
                    )

def _bundle_id(ctx):
    raw = ctx.attr.bundle_id
    if not raw:
        parts = []
        if ctx.label.workspace_name:
            parts.append(ctx.label.workspace_name)
        if ctx.label.package:
            parts.append(ctx.label.package.replace("/", "."))
        parts.append(ctx.label.name)
        raw = ".".join(parts)
    if not raw:
        fail("lean_wasm_binary.bundle_id must not be empty")
    if len(raw) > 128:
        fail("lean_wasm_binary.bundle_id must contain at most 128 characters")
    first = raw[0]
    if not ((first >= "a" and first <= "z") or (first >= "A" and first <= "Z") or (first >= "0" and first <= "9")):
        fail("lean_wasm_binary.bundle_id must begin with an ASCII letter or digit")
    for index in range(len(raw)):
        char = raw[index]
        if not ((char >= "a" and char <= "z") or (char >= "A" and char <= "Z") or (char >= "0" and char <= "9") or char in [".", "_", "-"]):
            fail(
                "lean_wasm_binary.bundle_id contains invalid character %r; " % char +
                "use only ASCII letters, digits, '.', '_', and '-'",
            )
    return raw

def _capabilities(ctx):
    values = {}
    for capability in ctx.attr.capabilities:
        if capability not in _CAPABILITIES:
            fail(
                "unknown browser capability %r; expected one of %s" %
                (capability, sorted(_CAPABILITIES.keys())),
            )
        values[capability] = True
    return sorted(values.keys())

def _resolved_build_settings(ctx):
    build_mode = ctx.attr.build_mode
    if build_mode == "auto":
        build_mode = "debug" if ctx.var.get("COMPILATION_MODE") == "dbg" else "release"
    optimization = ctx.attr.optimization
    if not optimization:
        optimization = "0" if build_mode == "debug" else "3"
    for attribute, values in [("copts", ctx.attr.copts), ("linkopts", ctx.attr.linkopts)]:
        for value in values:
            if "-gsource-map" in value:
                fail(
                    "lean_wasm_binary.%s contains %r; use build_mode = \"debug\" " %
                    (attribute, value) +
                    "so the generated source map is declared as a Bazel output",
                )
            if build_mode == "debug" and ("-DNDEBUG" in value or "-flto" in value):
                fail(
                    "lean_wasm_binary.%s contains %r, which conflicts with the debug build profile" %
                    (attribute, value),
                )
    return struct(mode = build_mode, optimization = optimization)

def _compile_object(ctx, tc, source, index, settings):
    object_file = ctx.actions.declare_file(
        "%s.objs/%d_%s.o" % (ctx.label.name, index, source.basename[:-2]),
    )
    args = ctx.actions.args()
    args.add("-c")
    args.add(source)
    args.add("-o")
    args.add(object_file)
    args.add_all(tc.compile_opts)
    args.add_all(ctx.attr.copts)
    # Profile-defining flags come last so a target cannot silently weaken the
    # exception, ownership, or optimization contract through a duplicate option.
    profile_opts = [
        "-O%s" % settings.optimization,
        "-DLEAN_EMSCRIPTEN",
        "-fwasm-exceptions",
        "-ffp-contract=off",
        "-fPIC",
    ]
    if settings.mode == "debug":
        profile_opts.extend([
            "-gsource-map=inline",
            "-fdebug-compilation-dir=.",
        ])
    else:
        profile_opts.extend([
            "-DNDEBUG",
            "-flto",
            "-ffunction-sections",
            "-fdata-sections",
        ])
    args.add_all(profile_opts)
    for include_root in tc.include_roots:
        args.add("-I" + include_root)
    ctx.actions.run(
        executable = tc.emcc,
        arguments = [args],
        inputs = depset([source], transitive = [tc.headers]),
        outputs = [object_file],
        mnemonic = "LeanWasmCompile",
        progress_message = "Compiling Lean module %s for wasm32" % source.short_path,
        execution_requirements = _execution_requirements(tc),
    )
    return object_file

def _typescript_declarations(ctx, exports, runtime_methods, tc):
    properties = []
    for symbol in exports:
        signature = _ADAPTER_EXPORT_SIGNATURES.get(symbol, ctx.attr.export_signatures.get(symbol, ctx.attr.export_signatures.get("_" + symbol, "(...args: number[]) => number")))
        properties.append("  readonly _%s: %s;" % (symbol, signature))
    for method in runtime_methods:
        if method != "HEAPU8":
            properties.append("  readonly %s: unknown;" % method)
    return """// Generated by lean_wasm_binary. Do not edit.
export interface LeanWasmModuleOptions {
  arguments?: string[];
  locateFile?: (path: string, scriptDirectory: string) => string;
  noInitialRun?: boolean;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
  preRun?: Array<() => void>;
  onAbort?: (reason: unknown) => void;
  onExit?: (status: number) => void;
  onRuntimeInitialized?: () => void;
  wasmBinary?: ArrayBuffer | Uint8Array;
}

export interface LeanWasmModule {
  readonly HEAPU8: Uint8Array;
%s
}

/** Lean %s (%s), Emscripten %s, runtime ABI %s. */
export default function createLeanWasmModule(options?: LeanWasmModuleOptions): Promise<LeanWasmModule>;
""" % ("\n".join(properties), tc.lean_version, tc.lean_commit, tc.emscripten_version, tc.runtime_abi)

def _manifest(ctx, tc, info, outputs, exports, entry_module, bundle_id, capabilities):
    return json.encode_indent({
        "schemaVersion": 1,
        "runtimeAbi": tc.runtime_abi,
        "id": bundle_id,
        "leanVersion": tc.lean_version,
        "leanRevision": tc.lean_commit,
        "target": "wasm32-emscripten",
        "wordBits": 32,
        "profile": "application",
        "files": {
            "glue": outputs.module.basename,
            "wasm": outputs.wasm.basename,
            "types": outputs.types.basename,
        },
        "sha256": {
            "glue": _GLUE_SHA256_PLACEHOLDER,
            "wasm": _WASM_SHA256_PLACEHOLDER,
        },
        "features": {
            "memoryGrowth": ctx.attr.allow_memory_growth,
            "threads": False,
            "exceptions": "wasm",
        },
        "capabilities": capabilities,
        "entryModule": entry_module,
        "modules": sorted(info.module_names),
        "exports": ["_" + symbol for symbol in exports],
    }) + "\n"

def _lean_wasm_binary_impl(ctx):
    tc = _get_toolchain(ctx)
    revision_marker = _host_revision_marker(ctx, tc)
    _validate_single_thread_options(ctx)
    settings = _resolved_build_settings(ctx)
    bundle_id = _bundle_id(ctx)
    capabilities = _capabilities(ctx)
    info = ctx.attr.lean[LeanInfo]
    wasm_libraries = ctx.files.wasm_libraries
    js_libraries = tc.js_libraries.to_list() + ctx.files.js_libraries
    _validate_wasm_libraries(wasm_libraries)
    _validate_js_libraries(ctx.files.js_libraries)
    sources = info.transitive_c_files.to_list()
    if not sources:
        fail(
            "%s has no LeanInfo.transitive_c_files; lean_wasm_binary requires the pinned " % ctx.attr.lean.label +
            "pb64 rules_lean revision with generated C enabled (lean_library/lean_binary emit_c = True)",
        )
    non_c = [file.path for file in sources if not file.basename.endswith(".c")]
    if non_c:
        fail("LeanInfo.transitive_c_files contains non-C inputs: %s" % non_c)
    entry = _entry_c_file(info, ctx.attr.entry_module)

    if ctx.attr.initial_memory_mb < ctx.attr.stack_size_mb + 16:
        fail("initial_memory_mb must leave at least 16 MiB beyond stack_size_mb")
    if ctx.attr.maximum_memory_mb < ctx.attr.initial_memory_mb:
        fail("maximum_memory_mb must be >= initial_memory_mb")
    if ctx.attr.maximum_memory_mb > 4096:
        fail("maximum_memory_mb cannot exceed wasm32's 4096 MiB address space")
    if ctx.attr.stack_size_mb < 1:
        fail("stack_size_mb must be >= 1")

    adapter = ctx.actions.declare_file(ctx.label.name + ".adapter.cpp")
    ctx.actions.write(adapter, _adapter_source(ctx, _initializer_symbol(ctx, entry.module_name)))
    compilation_sources = sources + [adapter]
    objects = [_compile_object(ctx, tc, source, index, settings) for index, source in enumerate(compilation_sources)]
    module = ctx.actions.declare_file(ctx.label.name + ".mjs")
    wasm = ctx.actions.declare_file(ctx.label.name + ".wasm")
    types = ctx.actions.declare_file(ctx.label.name + ".d.mts")
    manifest = ctx.actions.declare_file(ctx.label.name + ".manifest.json")
    source_map = ctx.actions.declare_file(ctx.label.name + ".wasm.map") if settings.mode == "debug" else None
    outputs = struct(module = module, wasm = wasm, types = types, manifest = manifest, source_map = source_map)
    exports = _normalize_exports(ctx)
    runtime_methods = _normalize_runtime_methods(ctx)

    args = ctx.actions.args()
    args.add("-o")
    args.add(module)
    args.add_all(objects)
    args.add("-Wl,--start-group")
    args.add_all(tc.init)
    args.add_all(tc.std)
    args.add_all(tc.lean)
    args.add_all(wasm_libraries)
    args.add_all(tc.runtime)
    args.add("-Wl,--end-group")
    for library in js_libraries:
        args.add("--js-library")
        args.add(library)
    args.add_all(tc.linkopts)
    args.add_all(ctx.attr.linkopts)
    # These are the public profile invariants. Keep them after extension options
    # so duplicate Emscripten/wasm-ld settings cannot disable strict linking.
    profile_linkopts = [
        "-O%s" % settings.optimization,
        "-fwasm-exceptions",
        "-Wl,--fatal-warnings",
        "-sWASM=1",
        "-sMODULARIZE=1",
        "-sEXPORT_ES6=1",
        "-sEXPORT_NAME=createLeanWasmModule",
        # The loader authenticates the Wasm bytes before instantiation. Emscripten 6 no longer
        # accepts wasmBinary through its default incoming Module API, so opt it back in explicitly
        # and preserve the other default inputs exposed by the generated factory.
        "-sINCOMING_MODULE_JS_API=%s" % json.encode([
            "ENVIRONMENT",
            "arguments",
            "canvas",
            "dynamicLibraries",
            "elementPointerLock",
            "instantiateWasm",
            "locateFile",
            "monitorRunDependencies",
            "noExitRuntime",
            "noInitialRun",
            "onAbort",
            "onExit",
            "onRuntimeInitialized",
            "postRun",
            "preInit",
            "preRun",
            "print",
            "printErr",
            "setStatus",
            "statusMessage",
            "stderr",
            "stdin",
            "stdout",
            "thisProgram",
            "wasm",
            "wasmBinary",
            "websocket",
        ]),
        "-sENVIRONMENT=%s" % tc.environment,
        "-sINVOKE_RUN=0",
        "-sEXIT_RUNTIME=0",
        "-sERROR_ON_UNDEFINED_SYMBOLS=1",
        "-sSHARED_MEMORY=0",
        "-sDEFAULT_TO_CXX=1",
        "-sALLOW_MEMORY_GROWTH=%d" % (1 if ctx.attr.allow_memory_growth else 0),
        "-sINITIAL_MEMORY=%d" % (ctx.attr.initial_memory_mb * _MIB),
        "-sMAXIMUM_MEMORY=%d" % (ctx.attr.maximum_memory_mb * _MIB),
        "-sSTACK_SIZE=%d" % (ctx.attr.stack_size_mb * _MIB),
        "-sEXPORTED_FUNCTIONS=%s" % json.encode(["_" + symbol for symbol in exports]),
        "-sEXPORTED_RUNTIME_METHODS=%s" % json.encode(runtime_methods),
        "-lstdc++",
        "-lm",
    ]
    if settings.mode == "debug":
        profile_linkopts.extend([
            "-gsource-map=inline",
            "-sASSERTIONS=2",
            "-sSTACK_OVERFLOW_CHECK=2",
        ])
    else:
        profile_linkopts.extend([
            "-flto",
            "-Wl,--gc-sections",
        ])
    args.add_all(profile_linkopts)

    debug_sources = compilation_sources if settings.mode == "debug" else []
    debug_transitive_inputs = [tc.headers] if settings.mode == "debug" else []
    ctx.actions.run(
        executable = tc.emcc,
        arguments = [args],
        inputs = depset(
            objects + wasm_libraries + ctx.files.js_libraries + [revision_marker] + debug_sources,
            transitive = [tc.init, tc.std, tc.lean, tc.runtime, tc.js_libraries] + debug_transitive_inputs,
        ),
        outputs = [module, wasm] + ([source_map] if source_map else []),
        mnemonic = "LeanWasmLink",
        progress_message = "Linking Lean WebAssembly bundle %s" % ctx.label,
        execution_requirements = _execution_requirements(tc),
    )
    ctx.actions.write(types, _typescript_declarations(ctx, exports, runtime_methods, tc))
    manifest_template = ctx.actions.declare_file(ctx.label.name + ".manifest.template.json")
    ctx.actions.write(manifest_template, _manifest(ctx, tc, info, outputs, exports, entry.module_name, bundle_id, capabilities))
    ctx.actions.run_shell(
        command = """
set -eu
hash_file() {
  hash_result="$("$1" "$2")"
  hash_digest="${hash_result%%[[:space:]]*}"
  case "$hash_digest" in
    ""|*[!0-9a-f]*)
      echo "SHA-256 tool returned an invalid digest for $2: $hash_digest" >&2
      exit 1
      ;;
  esac
  if [ "${#hash_digest}" -ne 64 ]; then
    echo "SHA-256 tool returned a digest with ${#hash_digest} characters for $2; expected 64" >&2
    exit 1
  fi
  printf '%s' "$hash_digest"
}
glue_digest="$(hash_file "$1" "$2")"
wasm_digest="$(hash_file "$1" "$3")"
glue_placeholder="$6"
wasm_placeholder="$7"
glue_found=0
wasm_found=0
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    *"$glue_placeholder"*)
      if [ "$glue_found" -ne 0 ]; then
        echo "manifest template contains more than one glue SHA-256 placeholder" >&2
        exit 1
      fi
      line="${line/"$glue_placeholder"/$glue_digest}"
      case "$line" in
        *"$glue_placeholder"*)
          echo "manifest template contains more than one glue SHA-256 placeholder" >&2
          exit 1
          ;;
      esac
      glue_found=1
      ;;
  esac
  case "$line" in
    *"$wasm_placeholder"*)
      if [ "$wasm_found" -ne 0 ]; then
        echo "manifest template contains more than one Wasm SHA-256 placeholder" >&2
        exit 1
      fi
      line="${line/"$wasm_placeholder"/$wasm_digest}"
      case "$line" in
        *"$wasm_placeholder"*)
          echo "manifest template contains more than one Wasm SHA-256 placeholder" >&2
          exit 1
          ;;
      esac
      wasm_found=1
      ;;
  esac
  printf '%s\n' "$line"
done < "$4" > "$5"
if [ "$glue_found" -ne 1 ] || [ "$wasm_found" -ne 1 ]; then
  echo "manifest template must contain exactly one glue and one Wasm SHA-256 placeholder" >&2
  exit 1
fi
""",
        arguments = [
            tc.sha256sum.executable.path,
            module.path,
            wasm.path,
            manifest_template.path,
            manifest.path,
            _GLUE_SHA256_PLACEHOLDER,
            _WASM_SHA256_PLACEHOLDER,
        ],
        inputs = [module, wasm, manifest_template],
        tools = [tc.sha256sum],
        outputs = [manifest],
        mnemonic = "LeanWasmManifest",
        progress_message = "Hashing Lean WebAssembly bundle %s" % ctx.label,
        execution_requirements = _execution_requirements(tc),
    )

    return [
        DefaultInfo(files = depset([module, wasm, types, manifest] + ([source_map] if source_map else []))),
        OutputGroupInfo(
            module = depset([module]),
            wasm = depset([wasm]),
            types = depset([types]),
            manifest = depset([manifest]),
            source_map = depset([source_map] if source_map else []),
        ),
        LeanWasmBundleInfo(
            module = module,
            wasm = wasm,
            types = types,
            manifest = manifest,
            source_map = source_map,
            build_mode = settings.mode,
            module_names = sorted(info.module_names),
            lean_commit = tc.lean_commit,
            runtime_abi = tc.runtime_abi,
            requires_cross_origin_isolation = False,
        ),
    ]

lean_wasm_binary = rule(
    implementation = _lean_wasm_binary_impl,
    doc = """Links rules_lean generated C with wasm32 Lean libraries and runtime artifacts.

The `lean` target must provide the pb64 rules_lean `LeanInfo`; all direct and
transitive generated C is recompiled with Emscripten. Host-native `.o` and `.a`
outputs from rules_lean are intentionally ignored. The selected WebAssembly
toolchain supplies separately built wasm32 Init, Std, Lean, and runtime
archives. A revision-check action rejects generated C from a different host
Lean commit before the final link.

The result is `<name>.mjs`, `<name>.wasm`, `<name>.d.mts`, and
`<name>.manifest.json`; debug builds also declare `<name>.wasm.map`. The module
factory does not invoke Lean automatically; after awaiting it, use the generated
`_lean_wasm_initialize` and result-handle adapter through the typed browser loader.
""",
    attrs = {
        "lean": attr.label(
            mandatory = True,
            providers = [LeanInfo],
            doc = "lean_library or lean_binary whose LeanInfo supplies generated C.",
        ),
        "entry_module": attr.string(
            doc = "Direct Lean module whose generated initializer starts the transitive graph; inferred only for one direct module.",
        ),
        "initializer_symbol": attr.string(
            doc = "Override for the exact generated initializer C symbol. By default the adapter prefers runtime_initialize_* for a phased `module` and falls back to initialize_* for a legacy module.",
        ),
        "dispatch_function": attr.string(
            default = "lean_wasm_dispatch",
            doc = "C symbol with owned `lean_object* -> lean_object*` ABI. Its result follows dispatch_mode.",
        ),
        "dispatch_mode": attr.string(
            default = "pure",
            values = ["pure", "io"],
            doc = "Whether dispatch_function returns String directly or IO String as an IO.Result object.",
        ),
        "uses_lean_api": attr.bool(
            default = True,
            doc = "Call lean_initialize before the entry initializer, which links Lean's kernel and compiler initialization closure. Set False for a verified statically linked application that only needs the core runtime; importing Lean.* modules alone does not require the native kernel API.",
        ),
        "bundle_id": attr.string(
            doc = "Stable deployment identity written to the manifest; defaults to a valid dot-separated workspace/package/target name.",
        ),
        "capabilities": attr.string_list(
            doc = "Browser capabilities required by the application adapter.",
        ),
        "exported_functions": attr.string_list(
            doc = "Additional C symbols to expose (leading underscore is optional).",
        ),
        "export_signatures": attr.string_dict(
            doc = "Optional C symbol to TypeScript call-signature mapping; also exports each key.",
        ),
        "exported_runtime_methods": attr.string_list(
            doc = "Additional Emscripten runtime methods; stable adapter methods are always exported.",
        ),
        "build_mode": attr.string(
            default = "auto",
            values = ["auto", "release", "debug"],
            doc = "Release or debug output; auto follows Bazel -c dbg and otherwise selects release.",
        ),
        "optimization": attr.string(
            values = ["", "0", "1", "2", "3", "s", "z"],
            doc = "Emscripten optimization level; defaults to 0 in debug builds and 3 in release builds.",
        ),
        "copts": attr.string_list(doc = "Additional generated-C compile options."),
        "linkopts": attr.string_list(doc = "Additional final Emscripten link options."),
        "wasm_libraries": attr.label_list(
            allow_files = [".a", ".bc", ".o", ".obj"],
            doc = "Target-local wasm32 native FFI archives or objects, linked with Init, Std, Lean, and the runtime.",
        ),
        "js_libraries": attr.label_list(
            allow_files = [".js", ".mjs"],
            doc = "Target-local Emscripten JavaScript libraries implementing imported host primitives.",
        ),
        "allow_memory_growth": attr.bool(default = True),
        "initial_memory_mb": attr.int(default = 64),
        "maximum_memory_mb": attr.int(default = 2048),
        "stack_size_mb": attr.int(default = 8),
    },
    toolchains = [LEAN_WASM_TOOLCHAIN_TYPE, _LEAN_TOOLCHAIN_TYPE],
    provides = [DefaultInfo, LeanWasmBundleInfo],
)
