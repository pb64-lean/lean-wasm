import Lake

open Lake DSL

package «lean-wasm» where
  version := v!"0.1.0"
  description := "Lean 4 runtime interfaces for WebAssembly browser targets"
  license := "Apache-2.0"

@[default_target]
lean_lib LeanWasm where
  srcDir := "lean"
  roots := #[`LeanWasm]

/-- Compiler hosting is separate from the default AOT library. -/
lean_lib LeanWasmDevelopment where
  srcDir := "lean"
  roots := #[`LeanWasm.Development, `LeanWasm.Development.Service]

lean_exe development_service_test where
  srcDir := "lean"
  root := `LeanWasm.Development.ServiceTest
  supportInterpreter := true

lean_exe application_test where
  srcDir := "lean"
  root := `LeanWasm.ApplicationTest

lean_exe dom_test where
  srcDir := "lean"
  root := `LeanWasm.DomTest

lean_exe extension_test where
  srcDir := "lean"
  root := `LeanWasm.ExtensionTest

lean_exe conformance where
  srcDir := "examples/conformance"
  root := `Main

@[test_driver]
lean_exe conformance_test where
  srcDir := "examples/conformance"
  root := `Test

lean_lib ApplicationConformance where
  srcDir := "examples/conformance"
  roots := #[`Application]

lean_lib DynamicExample where
  srcDir := "examples/dynamic"
  roots := #[`Host, `Side, `ByteSide]
