"""Nix-backed Lean/Wasm toolchain and module-data repositories."""

def _host_lean_expression(ctx, nix_store, prefix):
    # Preserve the producer derivation when available. Importing the exact .drv
    # keeps native toolchain dependencies identical to direct Nix builds instead
    # of replacing them with an unrelated input-source context for the same path.
    deriver = ctx.execute([nix_store, "--query", "--deriver", prefix], timeout = 60)
    if deriver.return_code == 0:
        path = deriver.stdout.strip()
        if path.startswith("/nix/store/") and path.endswith(".drv") and ctx.path(path).exists:
            outputs = ctx.execute([nix_store, "--query", "--outputs", path], timeout = 60)
            if outputs.return_code == 0 and outputs.stdout.strip().split("\n") == [prefix]:
                return "import " + path
    # A substituted toolchain can retain its output after its derivation has been
    # collected; the exact selected store output remains a valid build input.
    return "builtins.storePath " + json.encode(prefix)

def _lean_wasm_nix_runtime_repository_impl(repository_ctx):
    nix_build = repository_ctx.which("nix-build")
    if not nix_build:
        fail(
            "nix-build was not found on PATH; the concrete Lean/Wasm runtime " +
            "repository requires Nix with sandboxed builds enabled",
        )
    nix_store = repository_ctx.which("nix-store")
    if not nix_store:
        fail("nix-store was not found on PATH next to nix-build")

    nix_file = repository_ctx.path(repository_ctx.attr.nix_file)
    repository_ctx.watch(nix_file)
    for dependency in repository_ctx.attr.nix_file_deps:
        repository_ctx.watch(repository_ctx.path(dependency))

    host_lean = repository_ctx.path(repository_ctx.attr.host_lean)
    host_result = repository_ctx.execute(
        [host_lean, "--print-prefix"],
        timeout = 60,
    )
    if host_result.return_code != 0:
        fail("could not resolve the exact host Lean prefix:\n%s" % host_result.stderr)
    host_prefix = host_result.stdout.strip()
    if not host_prefix.startswith("/nix/store/"):
        fail(
            "the concrete Nix runtime requires host_lean from the exact Nix toolchain; got %s" %
            host_prefix,
        )

    gc_root = repository_ctx.path(".lean-wasm-runtime-gc-root")
    repository_ctx.report_progress(
        "Building pinned Lean 4 wasm32 runtime, Init, Std, and Lean with Emscripten",
    )
    result = repository_ctx.execute(
        [
            nix_build,
            str(nix_file),
            "--arg",
            "hostLean",
            _host_lean_expression(repository_ctx, nix_store, host_prefix),
            "--arg",
            "threaded",
            "true" if repository_ctx.attr.profile != "single_threaded" else "false",
            "--arg",
            "compiler",
            "true" if repository_ctx.attr.profile == "compiler" else "false",
            "--out-link",
            str(gc_root),
        ],
        timeout = 8640000,
        quiet = False,
    )
    if result.return_code != 0:
        fail(
            "pinned Lean/Wasm Nix build failed:\n%s\n%s" %
            (result.stdout, result.stderr),
        )
    output = result.stdout.strip().split("\n")[-1]
    closure_result = repository_ctx.execute(
        [nix_store, "--query", "--requisites", output],
        timeout = 600,
    )
    if closure_result.return_code != 0:
        fail("could not inspect the Lean/Wasm Nix closure:\n%s" % closure_result.stderr)
    coreutils = None
    bash = None
    emnm = None
    for line in closure_result.stdout.strip().split("\n"):
        path = repository_ctx.path(line)
        if "-coreutils-" in path.basename and repository_ctx.path(line + "/bin/mktemp").exists:
            coreutils = line
        if "-bash-" in path.basename and "-bash-interactive-" not in path.basename and repository_ctx.path(line + "/bin/bash").exists:
            bash = line
        if repository_ctx.path(line + "/bin/llvm-nm").exists:
            emnm = line + "/bin/llvm-nm"
    if not coreutils or not bash:
        fail(
            "the pinned Emscripten closure did not expose bash and coreutils; " +
            "cannot construct a sandbox-safe emcc launcher",
        )

    for directory in ["bin", "include", "lib"]:
        repository_ctx.symlink(output + "/" + directory, directory)
    for metadata in ["emscripten-version", "lean-revision", "runtime-abi"]:
        repository_ctx.symlink(output + "/" + metadata, metadata)
    repository_ctx.file(
        "emcc",
        content = """#!%s/bin/bash
export PATH=%s/bin
exec %s/bin/emcc "$@"
""" % (bash, coreutils, output),
        executable = True,
    )
    repository_ctx.file(
        "sha256sum",
        content = """#!%s/bin/bash
exec %s/bin/sha256sum "$@"
""" % (bash, coreutils),
        executable = True,
    )
    if not emnm:
        fail("the Emscripten closure does not contain llvm-nm")
    repository_ctx.file("emnm", "#!%s/bin/bash\nexport PATH=%s/bin\nexec %s \"$@\"\n" % (bash, coreutils, emnm), executable = True)

    repository_ctx.file("BUILD.bazel", """# Generated by lean_wasm_nix_runtime_repository.
load("@lean-wasm//bazel/lean_wasm:defs.bzl", "lean_wasm_toolchain")

package(default_visibility = ["//visibility:public"])

exports_files([
    "emcc",
    "sha256sum",
    "emnm",
    "emscripten-version",
    "lean-revision",
    "runtime-abi",
])

filegroup(
    name = "headers",
    srcs = glob(["include/**/*.h"]),
)

lean_wasm_toolchain(
    name = "runtime_impl",
    emcc = "emcc",
    sha256sum = "sha256sum",
    nm = "emnm",
    headers = [":headers"],
    init = ["lib/libInit.a"],
    std = ["lib/libStd.a"],
    lean = ["lib/libLean.a"],
    runtime = [
        "lib/libleancpp.a",
        "lib/libleanrt.a",
        "lib/libuv.a",
    ],
    execution_requirements = {"no-remote": "1"},
    emscripten_version = "6.0.9",
    environment = "web,worker,node",
    lean_version = "4.35.0",
    lean_commit = "eb6cafb7290e8bd5f2937522d8d804f58f02bafc",
    runtime_abi = 1,
    profile = "%s",
)

toolchain(
    name = "toolchain",
    toolchain = ":runtime_impl",
    toolchain_type = "@lean-wasm//bazel/lean_wasm:%s",
)
""" % (repository_ctx.attr.profile, {"single_threaded": "toolchain_type", "threaded": "threaded_toolchain_type", "compiler": "compiler_toolchain_type"}[repository_ctx.attr.profile]))

lean_wasm_nix_runtime_repository = repository_rule(
    implementation = _lean_wasm_nix_runtime_repository_impl,
    attrs = {
        "profile": attr.string(default = "single_threaded", values = ["single_threaded", "threaded", "compiler"]),
        "nix_file": attr.label(
            mandatory = True,
            allow_single_file = [".nix"],
        ),
        "nix_file_deps": attr.label_list(allow_files = True),
        "host_lean": attr.label(
            mandatory = True,
            allow_single_file = True,
            doc = "Exact Nix-provided host Lean used by the maintained Init/Std/Lean source build.",
        ),
    },
    environ = ["PATH"],
    local = False,
)

def _native_module_repository_impl(ctx):
    nix_build = ctx.which("nix-build")
    nix_store = ctx.which("nix-store")
    if not nix_build or not nix_store:
        fail("native module data requires nix-build and nix-store")
    ctx.watch(ctx.path(ctx.attr.nix_file))
    for dependency in ctx.attr.nix_file_deps:
        ctx.watch(ctx.path(dependency))
    host = ctx.execute([ctx.path(ctx.attr.host_lean), "--print-prefix"], timeout = 60)
    if host.return_code or not host.stdout.strip().startswith("/nix/store/"):
        fail("module data requires the pinned Nix Lean toolchain")
    result = ctx.execute([
        nix_build,
        str(ctx.path(ctx.attr.nix_file)),
        "--arg", "hostLean", _host_lean_expression(ctx, nix_store, host.stdout.strip()),
        "--out-link", str(ctx.path(".native32-gc-root")),
    ], timeout = 86400, quiet = False)
    if result.return_code:
        fail("32-bit Lean build failed:\n" + result.stderr)
    output = result.stdout.strip().split("\n")[-1]
    ctx.symlink(output + "/lib/lean", "modules")
    for directory in ["bin", "include", "lib"]:
        ctx.symlink(output + "/" + directory, directory)
    revision = ctx.execute([output + "/bin/lean", "--githash"], timeout = 60)
    version = ctx.execute([output + "/bin/lean", "--version"], timeout = 60)
    if revision.return_code or version.return_code:
        fail("could not inspect the native32 module compiler")
    ctx.file("BUILD.bazel", """
load(%r, "lean_toolchain")
load(%r, "lean_wasm_module_toolchain", "lean_wasm_toolchain_modules")
package(default_visibility = ["//visibility:public"])
lean_toolchain(
    name = "native32",
    lean = "bin/lean",
    leanc = "bin/leanc",
    lake = "bin/lake",
    lean_path = "lib/lean",
    lean_include = "include",
    lean_lib = "lib/lean",
    libleanshared = "lib/lean/libleanshared.so",
    runtime_headers = ":headers",
    toolchain_root = %r,
    version = %r,
)
filegroup(name = "headers", srcs = glob(["include/lean/**/*.h"]))
lean_wasm_module_toolchain(
    name = "toolchain",
    lean_toolchain = ":native32",
    lean_revision = %r,
)
lean_wasm_toolchain_modules(
    name = "init",
    module_toolchain = ":toolchain",
    srcs = glob([
        "modules/Init.olean",
        "modules/Init.olean.server",
        "modules/Init.olean.private",
        "modules/Init.ir.sig",
        "modules/Init.ir",
        "modules/Init/**/*.olean",
        "modules/Init/**/*.olean.server",
        "modules/Init/**/*.olean.private",
        "modules/Init/**/*.ir.sig",
        "modules/Init/**/*.ir",
    ]),
)
lean_wasm_toolchain_modules(
    name = "std",
    module_toolchain = ":toolchain",
    srcs = glob([
        "modules/Std.olean",
        "modules/Std.olean.server",
        "modules/Std.olean.private",
        "modules/Std.ir.sig",
        "modules/Std.ir",
        "modules/Std/**/*.olean",
        "modules/Std/**/*.olean.server",
        "modules/Std/**/*.olean.private",
        "modules/Std/**/*.ir.sig",
        "modules/Std/**/*.ir",
    ]),
)
lean_wasm_toolchain_modules(
    name = "lean",
    module_toolchain = ":toolchain",
    srcs = glob([
        "modules/Lean.olean",
        "modules/Lean.olean.server",
        "modules/Lean.olean.private",
        "modules/Lean.ir.sig",
        "modules/Lean.ir",
        "modules/Lean/**/*.olean",
        "modules/Lean/**/*.olean.server",
        "modules/Lean/**/*.olean.private",
        "modules/Lean/**/*.ir.sig",
        "modules/Lean/**/*.ir",
    ]),
)
""" % (
        str(Label("@rules_lean//lean:toolchain.bzl")),
        str(Label("//bazel/lean_wasm/private:module_library.bzl")),
        output,
        version.stdout.strip(),
        revision.stdout.strip(),
    ))

lean_wasm_module_repository = repository_rule(
    implementation = _native_module_repository_impl,
    attrs = {
        "nix_file": attr.label(mandatory = True, allow_single_file = [".nix"]),
        "nix_file_deps": attr.label_list(allow_files = True),
        "host_lean": attr.label(mandatory = True, allow_single_file = True),
    },
    environ = ["PATH"],
)
