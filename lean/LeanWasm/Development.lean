import Lean.Data.Json

/-! Request and diagnostic types for the optional resident browser compiler. -/

namespace LeanWasm.Development

open Lean

def protocol : String := "lean-wasm/development/1"

def exactLeanRevision : String := "24bef91f9a20a45f074729e869461d374687de1c"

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
