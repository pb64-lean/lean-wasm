"""Hermetic browser-test support for lean-wasm's own integration suite."""

load("@aspect_rules_js//js:defs.bzl", "js_test")

def _browser_repository_impl(ctx):
    nix_build = ctx.which("nix-build")
    if not nix_build:
        fail("lean-wasm browser tests require nix-build on PATH")
    nix_file = ctx.path(ctx.attr.nix_file)
    ctx.watch(nix_file)
    for dependency in ctx.attr.nix_file_deps:
        ctx.watch(ctx.path(dependency))

    paths = []
    attributes = ["playwright-driver", "playwright-driver.browsers"]
    if ctx.os.name == "linux":
        attributes.append("mesa.drivers")
    for attribute in attributes:
        result = ctx.execute([
            nix_build,
            "-I",
            "nixpkgs=" + str(nix_file),
            "-E",
            "import <nixpkgs> { config = {}; overlays = []; }",
            "-A",
            attribute,
            "--out-link",
            str(ctx.path("." + attribute)),
        ], timeout = 3600, quiet = True)
        if result.return_code:
            fail("pinned browser build failed: " + result.stderr)
        paths.append(result.stdout.strip().split("\n")[-1])

    package = json.decode(ctx.read(paths[0] + "/package.json"))
    ctx.file("tools.json", json.encode({
        "browsers": paths[1],
        "driver": paths[0] + "/index.mjs",
        "mesa": paths[2] if len(paths) > 2 else "",
        "playwright": package["version"],
    }))
    ctx.file(
        "BUILD.bazel",
        "exports_files([\"tools.json\"], visibility = [\"//visibility:public\"])\n",
    )

_browser_repository = repository_rule(
    implementation = _browser_repository_impl,
    attrs = {
        "nix_file": attr.label(
            default = Label("@rules_lean//:nixpkgs.nix"),
            allow_single_file = True,
        ),
        "nix_file_deps": attr.label_list(
            default = [Label("@rules_lean//:nixpkgs.json")],
            allow_files = True,
        ),
    },
)

def _browsers_impl(ctx):
    _browser_repository(name = "lean_wasm_browsers")
    return ctx.extension_metadata(reproducible = True)

browsers = module_extension(implementation = _browsers_impl)

def browser_test(name, src, data = [], env = {}, **kwargs):
    """Runs one TypeScript-compiled Node test with pinned Playwright browsers."""
    tools = Label("@lean_wasm_browsers//:tools.json")
    kwargs.setdefault("copy_data_to_bin", False)
    js_test(
        name = name,
        entry_point = src,
        data = data + [tools],
        env = dict(env, LEAN_WASM_BROWSER_TOOLS = "$(rootpath %s)" % tools),
        node_options = ["--preserve-symlinks"],
        **kwargs
    )
