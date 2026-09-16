"""Packages wasm32 Lean environment and interpreter artifacts."""

load("@aspect_rules_js//js:libs.bzl", "js_binary_lib")

load("//bazel/lean_wasm:providers.bzl", "LeanWasmModuleInfo")

def _module_bundle_impl(ctx):
    entries = {}
    manifests = []
    for target in ctx.attr.srcs:
        if LeanWasmModuleInfo in target:
            info = target[LeanWasmModuleInfo]
            manifests.append(info.cache_manifest)
            if info.revision != ctx.attr.lean_revision:
                fail("module package revision does not match bundle revision")
            for path, source in info.entries.items():
                if path in entries and entries[path] != source:
                    fail("conflicting module artifact: " + path)
                entries[path] = source
            continue
        for source in target[DefaultInfo].files.to_list():
            marker = "/modules/"
            if marker not in source.path:
                fail("module data must come from a module-data repository, lean_wasm_module_library, or lean_wasm_module_cache")
            path = source.path.split(marker, 1)[1]
            if path in entries and entries[path] != source:
                fail("conflicting module artifact: " + path)
            entries[path] = source
    files = [{"source": source.path, "path": path} for path, source in entries.items()]
    specification = ctx.actions.declare_file(ctx.label.name + ".input.json")
    package = ctx.actions.declare_file(ctx.label.name + ".leanmodules.gz")
    manifest = ctx.actions.declare_file(ctx.label.name + ".json")
    ctx.actions.write(specification, json.encode({"revision": ctx.attr.lean_revision, "files": files, "moduleManifests": [file.path for file in manifests]}))
    js_binary_lib.run_binary_action(
        ctx,
        executable = ctx.attr._pack[DefaultInfo].files_to_run,
        arguments = [specification.path, package.path, manifest.path],
        inputs = depset([specification] + ctx.files.srcs + manifests),
        outputs = [package, manifest],
        mnemonic = "LeanModuleBundle",
        env = {"JS_BINARY__NO_CD_BINDIR": "1"},
        use_default_shell_env = True,
        execution_requirements = {"block-network": "1"},
    )
    return [DefaultInfo(files = depset([package, manifest]))]

lean_wasm_module_bundle = rule(
    implementation = _module_bundle_impl,
    attrs = {
        "srcs": attr.label_list(allow_files = [".olean", ".olean.server", ".olean.private", ".ir.sig", ".ir"], mandatory = True),
        "lean_revision": attr.string(mandatory = True),
        "_pack": attr.label(default = Label("//tools/module_bundle:pack"), executable = True, cfg = "exec"),
    },
)
