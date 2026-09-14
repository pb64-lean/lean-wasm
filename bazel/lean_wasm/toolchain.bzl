"""Toolchain declaration for Lean's wasm32 Emscripten runtime."""

load(":providers.bzl", "LeanWasmToolchainInfo")

LEAN_WASM_TOOLCHAIN_TYPE = Label("//bazel/lean_wasm:toolchain_type")
LEAN_WASM_THREADED_TOOLCHAIN_TYPE = Label("//bazel/lean_wasm:threaded_toolchain_type")
LEAN_WASM_COMPILER_TOOLCHAIN_TYPE = Label("//bazel/lean_wasm:compiler_toolchain_type")

_LINK_INPUT_SUFFIXES = [".a", ".bc", ".o", ".obj"]
_THREAD_FLAG_FRAGMENTS = [
    "-pthread",
    "LEAN_MULTI_THREAD",
    "PTHREAD_POOL_SIZE",
    "PROXY_TO_PTHREAD",
    "SHARED_MEMORY=1",
    "USE_PTHREADS",
]

def _check_nonempty(value, attribute):
    if not value:
        fail("lean_wasm_toolchain.%s must be non-empty" % attribute)

def _validate_link_inputs(files, attribute):
    for file in files:
        if file.is_directory:
            fail(
                "lean_wasm_toolchain.%s must enumerate wasm32 archives/objects; " % attribute +
                "TreeArtifact %s hides their link order" % file.path,
            )
        if not any([file.basename.endswith(suffix) for suffix in _LINK_INPUT_SUFFIXES]):
            fail(
                "lean_wasm_toolchain.%s contains %s; expected a wasm32 .a, .bc, .o, or .obj" %
                (attribute, file.path),
            )

def _include_roots(headers):
    roots = {}
    lean_headers = []
    for header in headers:
        if header.is_directory:
            roots[header.path] = True
        elif header.path.endswith("/lean/lean.h"):
            root = header.path[:-len("/lean/lean.h")]
            roots[root] = True
            lean_headers.append(header)
    if len(lean_headers) != 1:
        fail(
            "lean_wasm_toolchain.headers must contain exactly one <root>/lean/lean.h; found %s" %
            [header.path for header in lean_headers],
        )
    return sorted(roots.keys())

def _validate_single_thread_flags(values, attribute):
    for value in values:
        for fragment in _THREAD_FLAG_FRAGMENTS:
            if fragment in value:
                fail(
                    "lean_wasm_toolchain.%s contains %r, which enables shared-memory " %
                    (attribute, value) +
                    "threading; the selected profile is single_threaded",
                )

def _lean_wasm_toolchain_impl(ctx):
    _check_nonempty(ctx.attr.emscripten_version, "emscripten_version")
    _check_nonempty(ctx.attr.lean_version, "lean_version")
    _check_nonempty(ctx.attr.lean_commit, "lean_commit")
    if len(ctx.attr.lean_commit) != 40:
        fail("lean_wasm_toolchain.lean_commit must be a full 40-character Git commit")
    for index in range(len(ctx.attr.lean_commit)):
        char = ctx.attr.lean_commit[index]
        if char not in "0123456789abcdef":
            fail("lean_wasm_toolchain.lean_commit must contain 40 lowercase hexadecimal characters")
    if ctx.attr.runtime_abi != 1:
        fail("lean_wasm_toolchain.runtime_abi must be 1 for the implemented host adapter")
    if ctx.attr.profile == "single_threaded":
        _validate_single_thread_flags(ctx.attr.compile_opts, "compile_opts")
        _validate_single_thread_flags(ctx.attr.linkopts, "linkopts")

    headers = ctx.files.headers
    init = ctx.files.init
    std = ctx.files.std
    lean = ctx.files.lean
    runtime = ctx.files.runtime
    if not headers:
        fail("lean_wasm_toolchain.headers is empty; generated Lean C requires lean/lean.h and config.h")
    if not init:
        fail("lean_wasm_toolchain.init is empty; provide wasm32 Init objects or libInit.a")
    if not std:
        fail("lean_wasm_toolchain.std is empty; provide wasm32 Std objects or libStd.a")
    if not lean:
        fail("lean_wasm_toolchain.lean is empty; provide wasm32 Lean objects or libLean.a")
    if not runtime:
        fail("lean_wasm_toolchain.runtime is empty; provide the wasm32 Lean runtime, not host libleanrt.a")
    _validate_link_inputs(init, "init")
    _validate_link_inputs(std, "std")
    _validate_link_inputs(lean, "lean")
    _validate_link_inputs(runtime, "runtime")
    for library in ctx.files.js_libraries:
        if library.is_directory or not any([library.basename.endswith(suffix) for suffix in [".js", ".mjs"]]):
            fail("lean_wasm_toolchain.js_libraries contains non-JavaScript input %s" % library.path)

    info = LeanWasmToolchainInfo(
        emcc = ctx.attr.emcc[DefaultInfo].files_to_run,
        sha256sum = ctx.attr.sha256sum[DefaultInfo].files_to_run,
        nm = ctx.attr.nm[DefaultInfo].files_to_run if ctx.attr.nm else None,
        headers = depset(headers),
        include_roots = _include_roots(headers),
        init = depset(init),
        std = depset(std),
        lean = depset(lean),
        runtime = depset(runtime),
        js_libraries = depset(ctx.files.js_libraries),
        compile_opts = list(ctx.attr.compile_opts),
        linkopts = list(ctx.attr.linkopts),
        execution_requirements = dict(ctx.attr.execution_requirements),
        environment = ctx.attr.environment,
        profile = ctx.attr.profile,
        emscripten_version = ctx.attr.emscripten_version,
        lean_version = ctx.attr.lean_version,
        lean_commit = ctx.attr.lean_commit,
        runtime_abi = ctx.attr.runtime_abi,
    )
    return [platform_common.ToolchainInfo(lean_wasm = info)]

lean_wasm_toolchain = rule(
    implementation = _lean_wasm_toolchain_impl,
    doc = """Declares an Emscripten toolchain paired with wasm32 Lean library/runtime artifacts.

The Init, Std, Lean, and runtime inputs must be compiled from the same Lean
commit, with the same pointer width, allocator, threading mode, exception
model, and runtime ABI.
The SHA-256 executable is part of the execution toolchain so manifests can
bind the final Wasm bytes without relying on an undeclared host utility.
Native Lean installation archives are deliberately rejected only by suffix and
will otherwise fail at emcc's architecture check; callers should expose explicit
wasm32 targets rather than a host Lean toolchain's lib directory.
""",
    attrs = {
        "nm": attr.label(executable = True, cfg = "exec", allow_files = True),
        "emcc": attr.label(
            executable = True,
            cfg = "exec",
            mandatory = True,
            allow_files = True,
            doc = "emcc executable; its runfiles or immutable host closure must include the complete SDK/sysroot.",
        ),
        "sha256sum": attr.label(
            executable = True,
            cfg = "exec",
            mandatory = True,
            allow_files = True,
            doc = "Hermetic SHA-256 executable using coreutils sha256sum output format.",
        ),
        "headers": attr.label_list(
            allow_files = True,
            mandatory = True,
            doc = "Lean headers, including exactly one <root>/lean/lean.h and the matching config.h.",
        ),
        "init": attr.label_list(
            allow_files = True,
            mandatory = True,
            doc = "wasm32 Init archive(s) or objects, in link order.",
        ),
        "std": attr.label_list(
            allow_files = True,
            mandatory = True,
            doc = "wasm32 Std archive(s) or objects, in link order.",
        ),
        "lean": attr.label_list(
            allow_files = True,
            mandatory = True,
            doc = "wasm32 executable Lean library archive(s) or objects, in link order.",
        ),
        "runtime": attr.label_list(
            allow_files = True,
            mandatory = True,
            doc = "wasm32 Lean runtime/C++ support archives or objects, in link order.",
        ),
        "js_libraries": attr.label_list(
            allow_files = [".js", ".mjs"],
            doc = "Emscripten JavaScript libraries that implement browser host primitives.",
        ),
        "compile_opts": attr.string_list(
            doc = "Extra options that affect every generated-C compilation.",
        ),
        "linkopts": attr.string_list(
            doc = "Extra final-link options required by this exact runtime build.",
        ),
        "execution_requirements": attr.string_dict(
            doc = "Bazel execution requirements for compiler/linker actions; use no-remote for host-local SDK closures.",
        ),
        "environment": attr.string(
            default = "web,worker,node",
            doc = "Value passed to Emscripten's ENVIRONMENT setting.",
        ),
        "profile": attr.string(
            default = "single_threaded",
            values = ["single_threaded", "threaded", "compiler"],
            doc = "Runtime archive threading mode; applications must select the matching toolchain.",
        ),
        "emscripten_version": attr.string(mandatory = True),
        "lean_version": attr.string(mandatory = True),
        "lean_commit": attr.string(mandatory = True),
        "runtime_abi": attr.int(
            mandatory = True,
            doc = "Numeric host adapter ABI version; currently 1.",
        ),
    },
)
