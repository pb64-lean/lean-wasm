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
  let modern ← handle { operation := "compile", fileName := "Mode.lean", source := "module\npublic import Init\n#check Nat" }
  unless modern.ok && modern.accepted do throw <| IO.userError (Lean.toJson modern).compress
  let modernDoc := (← state.get).documents.find? (·.fileName == "Mode.lean")
  unless modernDoc.any (·.snapshot.commandState.env.header.isModule) do
    throw <| IO.userError "module header lost its module-system mode"
  let ordinary ← handle { operation := "compile", fileName := "Mode.lean", source := "import Init\n#check Nat" }
  unless ordinary.ok && ordinary.accepted do throw <| IO.userError (Lean.toJson ordinary).compress
  let ordinaryDoc := (← state.get).documents.find? (·.fileName == "Mode.lean")
  unless ordinaryDoc.any (fun doc => !doc.snapshot.commandState.env.header.isModule) do
    throw <| IO.userError "ordinary document reused a module-system environment"
  unless modernDoc.map (·.imports) == ordinaryDoc.map (·.imports) do
    throw <| IO.userError "mode regression must use identical import keys"
  let modernAgain ← handle { operation := "compile", fileName := "Mode.lean", source := "module\npublic import Init\n#check Nat" }
  unless modernAgain.accepted && modernAgain.cachedEnvironments == ordinary.cachedEnvironments do
    throw <| IO.userError "alternating document mode failed to reuse the matching environment"
  let missing ← handle { operation := "compile", source := "import NotAnInstalledLibrary" }
  unless missing.ok && !missing.accepted && missing.diagnostics.any (fun d => d.severity == "error" && d.message.contains "NotAnInstalledLibrary") do
    throw <| IO.userError "import failure was not returned as a source diagnostic"
  let missingCell ← handle { operation := "execute", session := "missing", source := "import NotAnInstalledLibrary" }
  unless missingCell.ok && !missingCell.accepted && missingCell.diagnostics.any (fun d => d.severity == "error" && d.message.contains "NotAnInstalledLibrary") do
    throw <| IO.userError "session import failure was not returned as a source diagnostic"
  let fixedImport ← handle { operation := "compile", source := "#eval 11" }
  unless fixedImport.ok && fixedImport.accepted && fixedImport.diagnostics.any (·.message.trimAscii.toString == "11") do
    throw <| IO.userError "failed import stopped the next valid edit"
  let firstCell ← handle { operation := "execute", session := "left", source := "def shared := 41" }
  unless firstCell.accepted do throw <| IO.userError (Lean.toJson firstCell).compress
  let secondCell ← handle { operation := "execute", session := "left", source := "#eval shared + 1" }
  unless secondCell.accepted && secondCell.diagnostics.any (·.message.trimAscii.toString == "42") do
    throw <| IO.userError (Lean.toJson secondCell).compress
  let otherSession ← handle { operation := "execute", session := "right", source := "#check shared" }
  unless !otherSession.accepted do throw <| IO.userError "session declarations crossed sessions"
  let failedCell ← handle {
    operation := "execute", session := "left"
    source := "def tentative := 7\ntheorem wrong : (1 : Nat) = 2 := rfl"
  }
  unless !failedCell.accepted do throw <| IO.userError "invalid session cell was accepted"
  let rolledBack ← handle { operation := "execute", session := "left", source := "#check tentative" }
  unless !rolledBack.accepted do throw <| IO.userError "failed cell changed the session environment"
  let malformed ← handle { operation := "execute", session := "left", source := "def partialCell := 8\n)" }
  unless malformed.ok && !malformed.accepted &&
      malformed.diagnostics.any (fun d => d.severity == "error" && d.line == 2 && d.column == 0) do
    throw <| IO.userError s!"missing parser diagnostic: {(Lean.toJson malformed).compress}"
  let leaked ← handle { operation := "execute", session := "left", source := "#check partialCell" }
  unless leaked.ok && !leaked.accepted do throw <| IO.userError "malformed cell committed a declaration"
  for operation in ["compile", "execute"] do
    let badHeader ← handle { operation, session := "badHeader", source := "import" }
    unless badHeader.ok && !badHeader.accepted && badHeader.diagnostics.any (·.severity == "error") do
      throw <| IO.userError s!"{operation} lost a header diagnostic"
  let retry ← handle { operation := "execute", session := "badHeader", source := "import Init\n#check Nat" }
  unless retry.ok && retry.accepted do throw <| IO.userError "failed first cell opened a session"
  let survives ← handle { operation := "execute", session := "left", source := "#eval shared" }
  unless survives.accepted && survives.diagnostics.any (·.message.trimAscii.toString == "41") do
    throw <| IO.userError "failed cell discarded the earlier session environment"
  let changedImports ← handle { operation := "execute", session := "left", source := "import Std\n#check Nat" }
  unless !changedImports.ok do throw <| IO.userError "session accepted replacement imports"
  let _ ← handle { operation := "closeSession", session := "left" }
  let forgotten ← handle { operation := "execute", session := "left", source := "#check shared" }
  unless !forgotten.accepted do throw <| IO.userError "closed session retained declarations"

  let marker := System.FilePath.mk ((← IO.getEnv "TEST_TMPDIR").getD "/tmp") / "lean-wasm-incremental.txt"
  IO.FS.writeFile marker ""
  let sourcePrefix := s!"#eval do\n  let path := {(Lean.toJson marker.toString).compress}\n  IO.FS.writeFile path ((← IO.FS.readFile path) ++ \"x\")\n"
  let document ← handle { operation := "compile", fileName := "Incremental.lean", source := sourcePrefix ++ "#check Nat\n" }
  unless document.accepted do throw <| IO.userError (Lean.toJson document).compress
  let edited ← handle { operation := "compile", fileName := "Incremental.lean", source := sourcePrefix ++ "#check String\n" }
  unless edited.accepted && (← IO.FS.readFile marker) == "x" do
    throw <| IO.userError "unchanged command was executed again during an incremental edit"
  let _ ← handle { operation := "closeDocument", fileName := "Incremental.lean" }
  let reopened ← handle { operation := "compile", fileName := "Incremental.lean", source := sourcePrefix ++ "#check String\n" }
  unless reopened.accepted && (← IO.FS.readFile marker) == "xx" do
    throw <| IO.userError "closed document retained its elaboration state"
  IO.FS.removeFile marker

  for moduleName in ["Init.Data.Nat.Basic", "Init.Data.List.Basic", "Init.Data.Array.Basic", "Init.Data.String.Basic", "Init.Data.Int.Basic"] do
    let imported ← handle { operation := "compile", fileName := moduleName, source := s!"import {moduleName}\n#check Nat" }
    unless imported.accepted do throw <| IO.userError (Lean.toJson imported).compress
  let _ ← handle { operation := "execute", session := "reset", source := "def retained := 1" }
  let _ ← handle { operation := "reset" }
  unless (← state.get).documents.isEmpty && (← state.get).sessions.isEmpty do
    throw <| IO.userError "reset retained document or session state"
  let resetCell ← handle { operation := "execute", session := "reset", source := "#check retained" }
  unless !resetCell.accepted do throw <| IO.userError "reset retained a session declaration"
  let limited ← handle { operation := "compile", maxHeartbeats := 0 }
  unless !limited.ok do throw <| IO.userError "unbounded heartbeat setting was accepted"
  let _ ← handle { operation := "dispose" }
  let closed ← handle { operation := "status" }
  unless !closed.ok do throw <| IO.userError "disposed compiler accepted a request"
