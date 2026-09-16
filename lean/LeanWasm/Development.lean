import Lean.Data.Json

/-! Request and diagnostic types for the optional resident browser compiler. -/

namespace LeanWasm.Development

open Lean

def protocol : String := "lean-wasm/development/1"

def exactLeanRevision : String := "293d5d0c0c3f3dded4688b3ccd6a33939ac5102b"

structure Request where
  operation : String
  source : String := ""
  fileName : String := "<browser>"
  session : String := "default"
  libraryRoot : String := "/lean"
  maxHeartbeats : Nat := 200000
  maxRecDepth : Nat := 1000
  deriving FromJson, ToJson

structure Diagnostic where
  severity : String
  message : String
  line : Nat
  column : Nat
  endLine : Nat
  endColumn : Nat
  deriving ToJson, FromJson

structure Response where
  ok : Bool
  accepted : Bool := false
  revision : Nat := 0
  cachedEnvironments : Nat := 0
  diagnostics : Array Diagnostic := #[]
  error : String := ""
  deriving ToJson, FromJson

end LeanWasm.Development
