import LeanWasm.Development.Service

open LeanWasm.Development.Service

def main : IO Unit := do
  let invalid ← handle { operation := "compile", source := "#check Nat" }
  unless !invalid.ok do throw <| IO.userError "compiler ran before initialization"
  let initialized ← handle { operation := "initialize", libraryRoot := (← Lean.findSysroot).toString }
  unless initialized.ok do throw <| IO.userError initialized.error
  let good ← handle { operation := "compile", source := "theorem demo (n : Nat) : n + 0 = n := by simp\n#eval (List.range 5).length" }
  unless good.ok && good.accepted && good.cachedEnvironments == 1 do
    throw <| IO.userError (Lean.toJson good).compress
  unless good.diagnostics.any (fun d => d.severity == "information" && d.message.trimAscii.toString == "5") do
    throw <| IO.userError "interpreter did not produce the expected value"
  let bad ← handle { operation := "compile", source := "theorem wrong : (1 : Nat) = 2 := rfl" }
  unless bad.ok && !bad.accepted && bad.cachedEnvironments == 1 do
    throw <| IO.userError "invalid theorem was accepted or environment was not reused"
  let repeated ← handle { operation := "compile", source := "#check demo" }
  unless !repeated.accepted do throw <| IO.userError "source declarations leaked between requests"
  let limited ← handle { operation := "compile", maxHeartbeats := 0 }
  unless !limited.ok do throw <| IO.userError "unbounded heartbeat setting was accepted"
  let _ ← handle { operation := "dispose" }
  let closed ← handle { operation := "status" }
  unless !closed.ok do throw <| IO.userError "disposed compiler accepted a request"
