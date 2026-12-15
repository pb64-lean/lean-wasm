"""Source and prebuilt interpreter packages, separate from host-native libraries."""

load("@aspect_rules_js//js:libs.bzl", "js_binary_lib")
load("@rules_lean//lean:providers.bzl", "LeanInfo", "LeanToolchainInfo")
load("@rules_lean//lean:private/compile.bzl", "compile_lean_sources", "module_name_from_path")
load("//bazel/lean_wasm:providers.bzl", "LeanWasmModuleInfo", "LeanWasmModuleToolchainInfo")

_SUFFIXES = [".olean", ".olean.server", ".olean.private", ".ir.sig", ".ir"]

def _module_toolchain_impl(ctx):
    return [LeanWasmModuleToolchainInfo(
        toolchain = ctx.attr.lean_toolchain[LeanToolchainInfo],
        revision = ctx.attr.lean_revision,
    )]

lean_wasm_module_toolchain = rule(
    implementation = _module_toolchain_impl,
    doc = "Attests a native 32-bit non-GMP compiler; normally provided by the module-data repository.",
    attrs = {
        "lean_toolchain": attr.label(mandatory = True, providers = [LeanToolchainInfo]),
        "lean_revision": attr.string(mandatory = True),
    },
)

def _add_entry(entries, path, file):
    if path in entries and entries[path] != file:
        fail("conflicting module artifact: " + path)
    entries[path] = file

def _run_cache_tool(ctx, mode, specification, inputs, outputs):
    spec = ctx.actions.declare_file(ctx.label.name + ".cache-input.json")
    ctx.actions.write(spec, json.encode(specification))
    js_binary_lib.run_binary_action(
        ctx,
        executable = ctx.attr._pack[DefaultInfo].files_to_run,
        arguments = [mode, spec.path, outputs[0].path],
        inputs = depset([spec] + inputs),
        outputs = outputs,
        mnemonic = "LeanModuleCache",
        env = {"JS_BINARY__NO_CD_BINDIR": "1"},
        use_default_shell_env = True,
        execution_requirements = {"block-network": "1"},
    )

def _library_impl(ctx):
    compiler = ctx.attr.module_toolchain[LeanWasmModuleToolchainInfo]
    entries = {}
    for dependency in ctx.attr.deps:
        info = dependency[LeanWasmModuleInfo]
        if info.revision != compiler.revision:
            fail("module dependency revision does not match the selected wasm32 compiler")
        for path, file in info.entries.items():
            _add_entry(entries, path, file)
    result = compile_lean_sources(
        ctx = ctx,
        toolchain = compiler.toolchain,
        srcs = ctx.files.srcs,
        deps = ctx.attr.deps,
        output_dir = ctx.label.name + ".lib",
        emit_c = False,
        extra_inputs = ctx.files.data,
        extra_tools = ctx.files.compile_tools,
        compile_env = {key: ctx.expand_location(value, targets = ctx.attr.data + ctx.attr.compile_tools) for key, value in ctx.attr.compile_env.items()},
    )
    for file in result.lean_info.transitive_oleans.to_list() + result.lean_info.transitive_module_data.to_list():
        path = file.path.split(".lib/", 1)[1]
        _add_entry(entries, path, file)
    return [result.lean_info] + _compiled_modules(ctx, compiler, entries)

def _compiled_modules(ctx, compiler, entries):
    manifest = ctx.actions.declare_file(ctx.label.name + ".module-cache.json")
    metadata_input = ctx.actions.declare_file(ctx.label.name + ".module-metadata-input.json")
    metadata = ctx.actions.declare_file(ctx.label.name + ".module-metadata.json")
    files = [{"path": path, "source": file.path} for path, file in entries.items()]
    ctx.actions.write(metadata_input, json.encode({"files": files}))
    ctx.actions.run(
        executable = compiler.toolchain.lean,
        arguments = ["--run", ctx.file._metadata_source.path, metadata_input.path, metadata.path],
        inputs = [ctx.file._metadata_source, metadata_input] + entries.values(),
        outputs = [metadata],
        tools = [compiler.toolchain.lean],
        mnemonic = "LeanModuleMetadata",
        use_default_shell_env = True,
    )
    _run_cache_tool(ctx, "--cache-index", {
        "revision": compiler.revision,
        "metadata": metadata.path,
        "files": files,
    }, entries.values() + [metadata], [manifest])
    return [
        DefaultInfo(files = depset(entries.values())),
        LeanWasmModuleInfo(revision = compiler.revision, entries = entries, cache_manifest = manifest),
        OutputGroupInfo(module_data = depset(entries.values()), cache_manifest = depset([manifest])),
    ]

def _toolchain_modules_impl(ctx):
    compiler = ctx.attr.module_toolchain[LeanWasmModuleToolchainInfo]
    prefix = compiler.toolchain.lean.owner.workspace_root + "/modules/"
    entries = {}
    for file in ctx.files.srcs:
        if not file.path.startswith(prefix):
            fail("expected module data from the compiler repository: " + file.path)
        _add_entry(entries, file.path[len(prefix):], file)
    return _compiled_modules(ctx, compiler, entries)

lean_wasm_toolchain_modules = rule(
    implementation = _toolchain_modules_impl,
    doc = "Indexes Init, Std or Lean from the native32 compiler repository.",
    attrs = {
        "srcs": attr.label_list(mandatory = True, allow_files = _SUFFIXES),
        "module_toolchain": attr.label(mandatory = True, providers = [LeanWasmModuleToolchainInfo]),
        "_metadata_source": attr.label(default = Label("//tools/module_bundle:ModuleMetadata.lean"), allow_single_file = True),
        "_pack": attr.label(default = Label("//tools/module_bundle:pack"), executable = True, cfg = "exec"),
    },
)

lean_wasm_module_library = rule(
    implementation = _library_impl,
    doc = "Compiles Lean sources with the native wasm32 module compiler; supports generated sources and transitive source/cache dependencies.",
    attrs = {
        "srcs": attr.label_list(mandatory = True, allow_files = [".lean"]),
        "deps": attr.label_list(providers = [LeanInfo, LeanWasmModuleInfo]),
        "module_toolchain": attr.label(mandatory = True, providers = [LeanWasmModuleToolchainInfo]),
        "strip_module_prefix": attr.string(),
        "data": attr.label_list(allow_files = True),
        "compile_tools": attr.label_list(allow_files = True, cfg = "exec"),
        "compile_env": attr.string_dict(),
        "_metadata_source": attr.label(default = Label("//tools/module_bundle:ModuleMetadata.lean"), allow_single_file = True),
        "_pack": attr.label(default = Label("//tools/module_bundle:pack"), executable = True, cfg = "exec"),
    },
)

def _cache_impl(ctx):
    entries = {}
    inputs = []
    files = []
    prefix = ctx.attr.strip_prefix.strip("/")
    if prefix:
        prefix += "/"
    for source in ctx.files.srcs:
        path = source.short_path
        if path.startswith("../"):
            path = path[3:].split("/", 1)[1]
        if not path.startswith(prefix):
            fail("cached artifact is outside strip_prefix: " + path)
        path = path[len(prefix):]
        if not any([path.endswith(suffix) for suffix in _SUFFIXES]):
            fail("not a Lean module artifact: " + path)
        output = ctx.actions.declare_file(ctx.label.name + ".lib/" + path)
        _add_entry(entries, path, output)
        inputs.append(source)
        files.append({"source": source.path, "path": path, "destination": output.path})
    manifest = ctx.actions.declare_file(ctx.label.name + ".module-cache.json")
    _run_cache_tool(ctx, "--cache-import", {
        "revision": ctx.attr.lean_revision,
        "manifest": ctx.file.manifest.path,
        "files": files,
    }, inputs + [ctx.file.manifest], [manifest] + entries.values())
    oleans = [file for path, file in entries.items() if path.endswith(".olean")]
    sidecars = [file for path, file in entries.items() if not path.endswith(".olean")]
    info = LeanInfo(
        olean_files = depset(oleans), ilean_files = depset(), source_files = depset(),
        c_files = depset(), o_files = depset(),
        transitive_oleans = depset(oleans), transitive_ileans = depset(), transitive_sources = depset(),
        transitive_module_data = depset(sidecars), transitive_c_files = depset(), transitive_o_files = depset(),
        module_names = [module_name_from_path(path[:-6] + ".lean") for path in entries if path.endswith(".olean")],
        lean_path_entries = depset([ctx.bin_dir.path + "/" + (ctx.label.workspace_root + "/" if ctx.label.workspace_root else "") + (ctx.label.package + "/" if ctx.label.package else "") + ctx.label.name + ".lib"]),
        transitive_import_dirs = depset(),
    )
    return [
        DefaultInfo(files = depset(entries.values())), info,
        LeanWasmModuleInfo(revision = ctx.attr.lean_revision, entries = entries, cache_manifest = manifest),
        OutputGroupInfo(module_data = depset(entries.values()), cache_manifest = depset([manifest])),
    ]

lean_wasm_module_cache = rule(
    implementation = _cache_impl,
    doc = "Imports cached wasm32 artifacts with their producer manifest, verifying exact revision, layout, paths and content hashes before downstream compilation.",
    attrs = {
        "srcs": attr.label_list(mandatory = True, allow_files = _SUFFIXES),
        "manifest": attr.label(mandatory = True, allow_single_file = [".json"]),
        "strip_prefix": attr.string(mandatory = True),
        "lean_revision": attr.string(mandatory = True),
        "_pack": attr.label(default = Label("//tools/module_bundle:pack"), executable = True, cfg = "exec"),
    },
)
