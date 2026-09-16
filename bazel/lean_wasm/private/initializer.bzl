"""Selects compiler-emitted module initialization for main and side adapters."""

load("@rules_lean//lean:private/compile.bzl", "module_name_to_path")

INITIALIZER_PLACEHOLDER = "LEAN_WASM_SELECTED_INITIALIZER"

def select_entry_module(modules, requested):
    if not requested:
        if len(modules) != 1:
            fail("entry_module is required when the Lean target has multiple direct modules: %s" % sorted(modules))
        return modules[0]
    path = module_name_to_path(requested)
    matches = [module for module in modules if module_name_to_path(module) == path]
    if len(matches) != 1:
        fail("entry_module %r must select exactly one direct module; expected one of %s" % (requested, sorted(modules)))
    return matches[0]

def generated_entry_file(files, module):
    suffix = "/" + module_name_to_path(module) + ".c"
    matches = [file for file in files if ("/" + file.path).endswith(suffix)]
    if len(matches) != 1:
        fail("entry_module %r must select exactly one direct generated C file ending in %r; found %s" %
             (module, suffix, [file.path for file in matches]))
    return matches[0]

def write_initializer_adapter(ctx, name, source, entry_c, initializer_symbol, execution_requirements):
    adapter = ctx.actions.declare_file(name + ".cpp")
    if initializer_symbol:
        ctx.actions.write(adapter, source.replace(INITIALIZER_PLACEHOLDER, initializer_symbol))
        return adapter
    template = ctx.actions.declare_file(name + ".template.cpp")
    ctx.actions.write(template, source)
    # The compiler already emits the correctly mangled symbol, including quoted
    # identifiers and Unicode. Read its definition rather than reimplement Lean's
    # name encoding. Prefer the runtime-only module initializer when available.
    ctx.actions.run_shell(
        command = r"""set -eu
symbol=$(sed -nE 's/^LEAN_EXPORT lean_object\* (runtime_initialize_[A-Za-z0-9_]+)\(uint8_t builtin\)[[:space:]]*\{.*/\1/p' "$1")
if [ -z "$symbol" ]; then
  symbol=$(sed -nE 's/^LEAN_EXPORT lean_object\* (initialize_[A-Za-z0-9_]+)\(uint8_t builtin\)[[:space:]]*\{.*/\1/p' "$1")
fi
case "$symbol" in
  ''|*[!A-Za-z0-9_]*)
    echo "expected exactly one Lean initializer definition in $1; set initializer_symbol for custom C output" >&2
    exit 1
    ;;
esac
sed "s/LEAN_WASM_SELECTED_INITIALIZER/$symbol/g" "$2" > "$3"
""",
        arguments = [entry_c.path, template.path, adapter.path],
        inputs = [entry_c, template],
        outputs = [adapter],
        mnemonic = "LeanWasmAdapter",
        use_default_shell_env = True,
        execution_requirements = execution_requirements,
    )
    return adapter
