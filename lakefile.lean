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

/-- Development-profile contracts are isolated from the default AOT library. -/
lean_lib LeanWasmDevelopment where
  srcDir := "lean"
  roots := #[`LeanWasm.Development]

lean_exe conformance where
  srcDir := "examples/conformance"
  root := `Main

@[test_driver]
lean_exe conformance_test where
  srcDir := "examples/conformance"
  root := `Test

lean_exe development_profile_test where
  srcDir := "examples/development-profile"
  root := `DevelopmentProfileTest

lean_lib CounterExample where
  srcDir := "examples/counter"
  roots := #[`Counter]

lean_exe counter_test where
  srcDir := "examples/counter"
  root := `CounterTest
