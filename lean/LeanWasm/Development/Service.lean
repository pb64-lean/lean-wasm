import Lean.Elab.Frontend
import Lean.Util.Path
import LeanWasm.Development

namespace LeanWasm.Development.Service

open Lean

structure State where
  initialized : Bool := false
  disposed : Bool := false
  revision : Nat := 0
  environments : Array (Array Import × Environment) := #[]
  deriving Inhabited

initialize state : IO.Ref State ← IO.mkRef {}

private def environment (imports : Array Import) : IO Environment := do
  let current ← state.get
  for (key, env) in current.environments do
    if key == imports then return env
  if current.environments.size >= 4 then
    throw <| IO.userError "environment cache is full; create another compiler worker for a new import set"
  unsafe enableInitializersExecution
  let env ← importModules imports {} 0 (level := .exported) (loadExts := true) (leakEnv := true)
  state.modify fun s => { s with environments := s.environments.push (imports, env) }
  return env

private def compile (request : Request) : IO (Array Diagnostic) := do
  if request.source.utf8ByteSize > 1024 * 1024 then
    throw <| IO.userError "source exceeds 1 MiB"
  if request.maxHeartbeats == 0 || request.maxHeartbeats > 2000000 then
    throw <| IO.userError "maxHeartbeats must be between 1 and 2000000"
  if request.maxRecDepth == 0 || request.maxRecDepth > 2000 then
    throw <| IO.userError "maxRecDepth must be between 1 and 2000"
  let input := Parser.mkInputContext request.source request.fileName
  let (header, parserState, messages) ← Parser.parseHeader input
  let env ← environment (Elab.headerToImports header)
  let options := maxRecDepth.set (maxHeartbeats.set {} request.maxHeartbeats) request.maxRecDepth
  let context : Elab.Frontend.Context := { inputCtx := input }
  let initial : Elab.Frontend.State := {
    commandState := Elab.Command.mkState env messages options
    parserState
    cmdPos := parserState.pos
  }
  let collect : Elab.Frontend.FrontendM MessageLog := do
    let mut collected := messages
    let mut done := false
    while !done do
      done ← Elab.Frontend.processCommand
      collected := collected ++ (← Elab.Frontend.getCommandState).messages
    return collected
  let (messages, _) ← StateRefT'.run (ReaderT.run collect context) initial
  messages.toList.toArray.mapM fun message => do
    let ending := message.endPos.getD message.pos
    return {
      severity := match message.severity with
        | .error => "error"
        | .warning => "warning"
        | .information => "information"
      message := ← message.data.toString
      line := message.pos.line
      column := message.pos.column
      endLine := ending.line
      endColumn := ending.column
    }

def handle (request : Request) : IO Response := do
  try
    let current ← state.get
    if current.disposed then throw <| IO.userError "compiler is disposed"
    match request.operation with
    | "initialize" =>
      if current.initialized then throw <| IO.userError "compiler is already initialized"
      initSearchPath request.libraryRoot
      state.modify fun s => { s with initialized := true }
    | "compile" =>
      unless current.initialized do throw <| IO.userError "compiler is not initialized"
      let diagnostics ← compile request
      state.modify fun s => { s with revision := s.revision + 1 }
      let finished ← state.get
      return {
        ok := true
        accepted := !diagnostics.any (·.severity == "error")
        revision := finished.revision
        cachedEnvironments := finished.environments.size
        diagnostics
      }
    | "reset" =>
      unless current.initialized do throw <| IO.userError "compiler is not initialized"
      state.modify fun s => { s with revision := s.revision + 1 }
    | "status" => pure ()
    | "dispose" => state.modify fun s => { s with disposed := true }
    | _ => throw <| IO.userError s!"unknown compiler operation: {request.operation}"
    let finished ← state.get
    return { ok := true, revision := finished.revision, cachedEnvironments := finished.environments.size }
  catch error =>
    return { ok := false, error := error.toString }

@[export lean_wasm_development_dispatch]
def dispatch (input : String) : IO String := do
  match Json.parse input >>= fromJson? (α := Request) with
  | .error message => return (toJson ({ ok := false, error := message } : Response)).compress
  | .ok request => return (toJson (← handle request)).compress

end LeanWasm.Development.Service
