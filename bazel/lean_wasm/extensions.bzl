"""Bzlmod extension that materializes the pinned Lean/Wasm runtime."""

load(":repositories.bzl", "lean_wasm_module_repository", "lean_wasm_nix_runtime_repository")

def _runtime_extension_impl(module_ctx):
    registrations = {}
    for module in module_ctx.modules:
        for runtime in module.tags.runtime:
            if runtime.name in registrations and not module.is_root:
                continue
            registrations[runtime.name] = runtime
    for name, runtime in registrations.items():
        lean_wasm_nix_runtime_repository(
            name = name,
            nix_file = runtime.nix_file,
            nix_file_deps = runtime.nix_file_deps,
            host_lean = runtime.host_lean,
            profile = runtime.profile,
        )
    module_registrations = {}
    for module in module_ctx.modules:
        for data in module.tags.module_data:
            if data.name not in module_registrations or module.is_root:
                module_registrations[data.name] = data
    for name, data in module_registrations.items():
        lean_wasm_module_repository(name = name, host_lean = data.host_lean, nix_file = data.nix_file, nix_file_deps = data.nix_file_deps)

_runtime_tag = tag_class(
    attrs = {
        "name": attr.string(mandatory = True),
        "profile": attr.string(default = "single_threaded", values = ["single_threaded", "threaded", "compiler"]),
        "nix_file": attr.label(
            mandatory = True,
            allow_single_file = [".nix"],
        ),
        "nix_file_deps": attr.label_list(allow_files = True),
        "host_lean": attr.label(
            mandatory = True,
            allow_single_file = True,
        ),
    },
)

lean_wasm = module_extension(
    implementation = _runtime_extension_impl,
    tag_classes = {
        "runtime": _runtime_tag,
        "module_data": tag_class(attrs = {
            "name": attr.string(mandatory = True),
            "nix_file": attr.label(mandatory = True, allow_single_file = [".nix"]),
            "nix_file_deps": attr.label_list(allow_files = True),
            "host_lean": attr.label(mandatory = True, allow_single_file = True),
        }),
    },
)
