"""Packages matching wasm32 Lean environment and interpreter artifacts."""

load("@aspect_rules_js//js:libs.bzl", "js_binary_lib")

def _module_bundle_impl(ctx):
    files = []
    for source in ctx.files.srcs:
        marker = "/modules/"
        if marker not in source.path:
            fail("module data must come from a lean_wasm.module_data repository")
        files.append({"source": source.path, "path": source.path.split(marker, 1)[1]})
    specification = ctx.actions.declare_file(ctx.label.name + ".input.json")
    package = ctx.actions.declare_file(ctx.label.name + ".leanmodules.gz")
    manifest = ctx.actions.declare_file(ctx.label.name + ".json")
    ctx.actions.write(specification, json.encode({"revision": ctx.attr.lean_revision, "files": files}))
    js_binary_lib.run_binary_action(
        ctx,
        executable = ctx.attr._pack[DefaultInfo].files_to_run,
        arguments = [specification.path, package.path, manifest.path],
        inputs = depset([specification] + ctx.files.srcs),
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
        "srcs": attr.label_list(allow_files = [".olean", ".ir"], mandatory = True),
        "lean_revision": attr.string(mandatory = True),
        "_pack": attr.label(default = Label("//tools/module_bundle:pack"), executable = True, cfg = "exec"),
    },
)
