"""Public Lean/Wasm Bazel rules."""

load("@rules_lean//lean:defs.bzl", "LeanInfo")
load(":providers.bzl", "LeanWasmBundleInfo")
load(":toolchain.bzl", "LEAN_WASM_TOOLCHAIN_TYPE", "LEAN_WASM_THREADED_TOOLCHAIN_TYPE", "LEAN_WASM_COMPILER_TOOLCHAIN_TYPE", _lean_wasm_toolchain = "lean_wasm_toolchain")

load("//bazel/lean_wasm/private:module_bundle.bzl", _lean_wasm_module_bundle = "lean_wasm_module_bundle")
load("//bazel/lean_wasm/private:side_module.bzl", _lean_wasm_side_module = "lean_wasm_side_module")
load("//bazel/lean_wasm/private:side_module.bzl", _lean_wasm_side_library = "lean_wasm_side_library")
load("//bazel/lean_wasm/private:side_module_provider.bzl", "LeanWasmSideLibraryInfo")

lean_wasm_toolchain = _lean_wasm_toolchain
lean_wasm_module_bundle = _lean_wasm_module_bundle
lean_wasm_side_module = _lean_wasm_side_module
lean_wasm_side_library = _lean_wasm_side_library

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
    "lean_wasm_dispatch_type": "() => number",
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
    "websocket": True,
    "files": True,
    "monotonic-clock": True,
    "random": True,
    "storage": True,
    "timer": True,
    "virtual-filesystem": True,
    "worker": True,
}

def _get_toolchain(ctx):
    resolved = ctx.toolchains[ctx.attr._wasm_toolchain]
    if not hasattr(resolved, "lean_wasm"):
        fail(
            "selected %s does not provide ToolchainInfo.lean_wasm; " % LEAN_WASM_TOOLCHAIN_TYPE +
            "instantiate lean_wasm_toolchain and register it with a Bazel toolchain() target",
        )
    if resolved.lean_wasm.profile != ctx.attr._toolchain_profile:
        fail("expected %s Lean/Wasm toolchain, received %s" % (ctx.attr._toolchain_profile, resolved.lean_wasm.profile))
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

def _adapter_source(ctx, initializer, tc):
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
    if ctx.attr.dispatch_type == "bytes":
        request_create = """request = lean_alloc_sarray(1, request_length, request_length);
    if (request_length != 0) memcpy(lean_sarray_cptr(request), (const void *)(uintptr_t)request_pointer, request_length);"""
        response_size = "lean_sarray_size(response)"
        response_data = "lean_sarray_cptr(response)"
    else:
        request_create = "request = lean_mk_string_from_bytes((const char *)(uintptr_t)request_pointer, request_length);"
        response_size = "lean_string_size(response) - 1"
        response_data = "lean_string_cstr(response)"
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
    %s;
    lean_wasm_state = 1;
    return lean_wasm_result_new(0, NULL, 0);
}

LEAN_EXPORT uint32_t lean_wasm_alloc(uint32_t size) {
    return (uint32_t)(uintptr_t)malloc(size == 0 ? 1 : size);
}

LEAN_EXPORT void lean_wasm_free(uint32_t pointer) {
    free((void *)(uintptr_t)pointer);
}

LEAN_EXPORT uint32_t lean_wasm_dispatch_type(void) { return %d; }

LEAN_EXPORT uint32_t lean_wasm_invoke(uint32_t request_pointer, uint32_t request_length) {
    lean_object *request;
    lean_object *response;
    uint32_t response_length;
    uint32_t handle;
    if (lean_wasm_state != 1) return lean_wasm_error(1, "Lean runtime is not initialized");
    if (request_pointer == 0 && request_length != 0) return lean_wasm_error(2, "request pointer is null");
    %s
    %s
    response_length = (uint32_t)(%s);
    handle = lean_wasm_result_new(0, (const uint8_t *)%s, response_length);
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
""" % (initialize, initializer_declarations, dispatch, 1, initialize, initializer_call, "lean_init_task_manager()" if tc.profile == "single_threaded" else "lean_init_task_manager_using(%d)" % ctx.attr.worker_count, 1 if ctx.attr.dispatch_type == "bytes" else 0, request_create, dispatch_call, response_size, response_data)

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
        name = capability.split(":", 1)[-1]
        alpha = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
        extension = (capability.startswith("extension:") or capability.startswith("computation:")) and name and len(name) <= 128 and name[0] in alpha and all([
            char in alpha + "0123456789_.-" for char in name.elems()
        ])
        if capability not in _CAPABILITIES and not extension:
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
    if tc.profile != "single_threaded":
        args.add("-pthread")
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
  mainScriptUrlOrBlob?: string | Blob;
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
        "profile": ctx.attr._deployment_profile,
        "dispatchType": ctx.attr.dispatch_type,
        "emscriptenVersion": tc.emscripten_version,
        "checksOleanRevision": ctx.attr._deployment_profile == "development",
        "useGmp": False,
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
            "threads": tc.profile != "single_threaded",
            "exceptions": "wasm",
        },
        "capabilities": capabilities,
        "entryModule": entry_module,
        "modules": sorted(info.module_names),
        "exports": ["_" + symbol for symbol in exports],
    }) + "\n"

def _interpreter_exports(ctx, tc, exports, objects):
    if not tc.nm:
        fail("the compiler toolchain must provide llvm-nm")
    base = ctx.actions.declare_file(ctx.label.name + ".adapter.exports")
    raw = ctx.actions.declare_file(ctx.label.name + ".archive.symbols")
    output = ctx.actions.declare_file(ctx.label.name + ".interpreter.exports.json")
    candidates = ctx.actions.declare_file(ctx.label.name + ".interpreter.candidates")
    ctx.actions.write(base, "\n".join(exports) + "\n")
    libraries = tc.init.to_list() + tc.std.to_list() + tc.lean.to_list() + tc.runtime.to_list() + objects if ctx.attr._deployment_profile == "development" else []
    if libraries:
        host = ctx.toolchains[_LEAN_TOOLCHAIN_TYPE].lean_toolchain
        ctx.actions.run_shell(
            command = 'set -eu; sysroot="$("$1" --print-prefix)"; "$2" "$sysroot" "$3"',
            arguments = [host.lean.path, ctx.executable._interpreter_symbols.path, candidates.path],
            tools = [host.lean, ctx.attr._interpreter_symbols[DefaultInfo].files_to_run],
            outputs = [candidates],
            mnemonic = "LeanInterpreterDeclarations",
            execution_requirements = _execution_requirements(tc),
        )
    else:
        ctx.actions.write(candidates, "")
    required = [library[LeanWasmSideLibraryInfo].required_symbols for library in ctx.attr.dynamic_libraries]
    ctx.actions.run_shell(
        command = """
set -eu
nm="$1"; base="$2"; raw="$3"; output="$4"; count="$5"; library_count="$6"; candidates="$7"
shift 7
required=("${@:1:$count}")
shift "$count"
if (( library_count > 0 )); then "$nm" -g --defined-only -j "$@" > "$raw"; else : > "$raw"; fi
declare -A seen=()
declare -A candidate=()
while IFS= read -r symbol; do
  if [[ -n "$symbol" ]]; then candidate[$symbol]=1; fi
done < "$candidates"
first=1
printf '[' > "$output"
for file in "$base" "${required[@]}" "$raw"; do
  while IFS= read -r symbol; do
    if [[ -z "$symbol" ]]; then continue; fi
    case "$symbol" in *[!a-zA-Z0-9_]*) continue ;; esac
    if [[ "$file" == "$raw" ]]; then
      if [[ -z "${candidate[$symbol]:-}" ]]; then continue; fi
    fi
    if [[ -n "${seen[$symbol]:-}" ]]; then continue; fi
    seen[$symbol]=1
    if [[ "$first" == 0 ]]; then printf ',' >> "$output"; fi
    printf '"_%s"' "$symbol" >> "$output"
    first=0
  done < "$file"
done
if (( ${#seen[@]} >= 99000 )); then
  echo "compiler symbol exports exceed the supported browser budget" >&2
  exit 1
fi
printf ']\n' >> "$output"
""",
        arguments = [tc.nm.executable.path, base.path, raw.path, output.path, str(len(required)), str(len(libraries)), candidates.path] + [file.path for file in required] + [file.path for file in libraries],
        inputs = [base, candidates] + libraries + required,
        tools = [tc.nm],
        outputs = [raw, output],
        mnemonic = "LeanInterpreterSymbols",
        execution_requirements = _execution_requirements(tc),
    )
    return output

def _lean_wasm_binary_impl(ctx):
    tc = _get_toolchain(ctx)
    if ctx.attr._deployment_profile == "development" and not ctx.attr.uses_lean_api:
        fail("lean_wasm_compiler_binary requires uses_lean_api = True")
    if ctx.attr.dynamic_libraries and tc.profile != "compiler":
        fail("dynamic_libraries requires lean_wasm_dynamic_binary or lean_wasm_compiler_binary")
    revision_marker = _host_revision_marker(ctx, tc)
    if tc.profile == "single_threaded":
        _validate_single_thread_options(ctx)
    elif ctx.attr.worker_count < 1 or ctx.attr.worker_count > 8:
        fail("worker_count must be between 1 and 8")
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
    ctx.actions.write(adapter, _adapter_source(ctx, _initializer_symbol(ctx, entry.module_name), tc))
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
    if tc.profile != "single_threaded" and "PThread" not in runtime_methods:
        runtime_methods.append("PThread")
    if tc.profile == "compiler":
        objects.append(_compile_object(ctx, tc, ctx.file._platform, len(objects), settings))
    interpreter_exports = _interpreter_exports(ctx, tc, exports, objects) if tc.profile == "compiler" else None
    if tc.profile == "compiler" and "FS" not in runtime_methods:
        runtime_methods.append("FS")
    if tc.profile == "compiler" and "loadDynamicLibrary" not in runtime_methods:
        runtime_methods.append("loadDynamicLibrary")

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
    if tc.profile == "compiler":
        args.add("-sMAIN_MODULE=2")
        args.add("-Wl,--experimental-pic")
    if tc.profile != "single_threaded":
        args.add_all([
            "-pthread",
            "-sPTHREAD_POOL_SIZE=%d" % ctx.attr.worker_count,
            "-sPTHREAD_POOL_SIZE_STRICT=2",
            "-sDEFAULT_PTHREAD_STACK_SIZE=%d" % (ctx.attr.stack_size_mb * _MIB),
            "-sALLOW_BLOCKING_ON_MAIN_THREAD=0",
        ])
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
            "mainScriptUrlOrBlob",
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
        "-sSHARED_MEMORY=%d" % (0 if tc.profile == "single_threaded" else 1),
        "-sDEFAULT_TO_CXX=1",
        "-sALLOW_MEMORY_GROWTH=%d" % (1 if ctx.attr.allow_memory_growth else 0),
        "-sINITIAL_MEMORY=%d" % (ctx.attr.initial_memory_mb * _MIB),
        "-sMAXIMUM_MEMORY=%d" % (ctx.attr.maximum_memory_mb * _MIB),
        "-sSTACK_SIZE=%d" % (ctx.attr.stack_size_mb * _MIB),
        "-sEXPORTED_FUNCTIONS=%s" % ("@" + interpreter_exports.path if interpreter_exports else json.encode(["_" + symbol for symbol in exports])),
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
            objects + wasm_libraries + ctx.files.js_libraries + [revision_marker] + debug_sources + ([interpreter_exports] if interpreter_exports else []),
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
            requires_cross_origin_isolation = tc.profile != "single_threaded",
        ),
    ]

_BINARY_DOC = """Builds a browser module from rules_lean generated C.

The selected toolchain recompiles all transitive C with Emscripten and rejects
a host Lean revision that differs from its wasm32 runtime. Host-native objects
are ignored.

Outputs are `<name>.mjs`, `<name>.wasm`, `<name>.d.mts`, and
`<name>.manifest.json`, plus `<name>.wasm.map` in debug mode.
"""

_BINARY_ATTRS = {
        "lean": attr.label(
            mandatory = True,
            providers = [LeanInfo],
            doc = "lean_library or lean_binary supplying generated C through LeanInfo.",
        ),
        "entry_module": attr.string(
            doc = "Direct module to initialize; inferred only when there is one.",
        ),
        "initializer_symbol": attr.string(
            doc = "Exact initializer C symbol. The default supports runtime_initialize_* and legacy initialize_* forms.",
        ),
        "dispatch_function": attr.string(
            default = "lean_wasm_dispatch",
            doc = "C symbol with owned lean_object* -> lean_object* ABI; its result follows dispatch_mode.",
        ),
        "dispatch_mode": attr.string(
            default = "pure",
            values = ["pure", "io"],
            doc = "Whether dispatch_function is pure or returns IO.",
        ),
        "dispatch_type": attr.string(
            default = "text",
            values = ["text", "bytes"],
            doc = "Lean dispatcher input and result type: String or ByteArray.",
        ),
        "uses_lean_api": attr.bool(
            default = True,
            doc = "Call lean_initialize before the module initializer. Disable for applications that need only generated code and the core runtime; Lean.* imports alone do not require the native kernel API.",
        ),
        "bundle_id": attr.string(
            doc = "Stable manifest identity; defaults to the workspace, package, and target name.",
        ),
        "capabilities": attr.string_list(
            doc = "Browser capabilities required by the application adapter.",
        ),
        "exported_functions": attr.string_list(
            doc = "Additional C symbols to expose (leading underscore is optional).",
        ),
        "export_signatures": attr.string_dict(
            doc = "C symbol to TypeScript signature mapping; each key is exported.",
        ),
        "exported_runtime_methods": attr.string_list(
            doc = "Additional Emscripten runtime methods.",
        ),
        "build_mode": attr.string(
            default = "auto",
            values = ["auto", "release", "debug"],
            doc = "Output mode; auto follows Bazel -c dbg and otherwise uses release.",
        ),
        "optimization": attr.string(
            values = ["", "0", "1", "2", "3", "s", "z"],
            doc = "Emscripten optimization level; defaults to 0 for debug and 3 for release.",
        ),
        "copts": attr.string_list(doc = "Additional generated-C compile options."),
        "linkopts": attr.string_list(doc = "Additional final Emscripten link options."),
        "wasm_libraries": attr.label_list(
            allow_files = [".a", ".bc", ".o", ".obj"],
            doc = "Target-local wasm32 FFI archives or objects.",
        ),
        "js_libraries": attr.label_list(
            allow_files = [".js", ".mjs"],
            doc = "Emscripten JavaScript libraries implementing host imports.",
        ),
        "allow_memory_growth": attr.bool(default = True),
        "initial_memory_mb": attr.int(default = 64),
        "maximum_memory_mb": attr.int(default = 2048),
        "stack_size_mb": attr.int(default = 8),
    }

def _binary_rule(toolchain, toolchain_profile, profile = "application"):
    return rule(
        implementation = _lean_wasm_binary_impl,
        doc = _BINARY_DOC,
        attrs = dict(_BINARY_ATTRS,
            _wasm_toolchain = attr.string(default = str(toolchain)),
            _toolchain_profile = attr.string(default = toolchain_profile),
            _deployment_profile = attr.string(default = profile),
            worker_count = attr.int(default = 2),
            dynamic_libraries = attr.label_list(providers = [LeanWasmSideLibraryInfo]),
            _platform = attr.label(default = Label("//bazel/lean_wasm/private:platform.cpp"), allow_single_file = True),
            _interpreter_symbols = attr.label(default = Label("//tools/interpreter_symbols:interpreter_symbols"), executable = True, cfg = "exec"),
        ),
        toolchains = [toolchain, _LEAN_TOOLCHAIN_TYPE],
        provides = [DefaultInfo, LeanWasmBundleInfo],
    )

lean_wasm_binary = _binary_rule(LEAN_WASM_TOOLCHAIN_TYPE, "single_threaded")
lean_wasm_threaded_binary = _binary_rule(LEAN_WASM_THREADED_TOOLCHAIN_TYPE, "threaded")
lean_wasm_compiler_binary = _binary_rule(LEAN_WASM_COMPILER_TOOLCHAIN_TYPE, "compiler", "development")
lean_wasm_dynamic_binary = _binary_rule(LEAN_WASM_COMPILER_TOOLCHAIN_TYPE, "compiler", "dynamic")
