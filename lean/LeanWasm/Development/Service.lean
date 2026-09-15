import Lean.Elab.Frontend
import Lean.Util.Path
import LeanWasm.Development

namespace LeanWasm.Development.Service

open Lean

structure Document where
  fileName : String
  imports : Array Import
  maxHeartbeats : Nat
  maxRecDepth : Nat
  snapshot : Elab.IncrementalState

structure Session where
  name : String
  commands : Elab.Command.State

structure State where
  initialized : Bool := false
  disposed : Bool := false
  revision : Nat := 0
  environments : Array (Array Import × Environment) := #[]
  documents : Array Document := #[]
  sessions : Array Session := #[]
  deriving Inhabited

initialize state : IO.Ref State ← IO.mkRef {}

private def environment (imports : Array Import) : IO Environment := do
  let current ← state.get
  for (key, env) in current.environments do
    if key == imports then return env
  unsafe enableInitializersExecution
  let env ← importModules imports {} 0 (level := .exported) (loadExts := true) (leakEnv := true)
  state.modify fun s => { s with environments := s.environments.push (imports, env) }
  return env

private def validateSource (request : Request) : IO Unit := do
  if request.source.utf8ByteSize > 1024 * 1024 then
    throw <| IO.userError "source exceeds 1 MiB"
  if request.maxHeartbeats == 0 || request.maxHeartbeats > 2000000 then
    throw <| IO.userError "maxHeartbeats must be between 1 and 2000000"
  if request.maxRecDepth == 0 || request.maxRecDepth > 2000 then
    throw <| IO.userError "maxRecDepth must be between 1 and 2000"
  if request.fileName.isEmpty || request.fileName.utf8ByteSize > 4096 then
    throw <| IO.userError "fileName must contain between 1 and 4096 UTF-8 bytes"

private def diagnostics (messages : MessageLog) : IO (Array Diagnostic) :=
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

private def compile (request : Request) : IO (Array Diagnostic) := do
  validateSource request
  let input := Parser.mkInputContext request.source request.fileName
  let (header, parserState, messages) ← Parser.parseHeader input
  let imports := Elab.headerToImports header
  let env ← environment imports
  let options := maxRecDepth.set (maxHeartbeats.set {} request.maxHeartbeats) request.maxRecDepth
  let previous := (← state.get).documents.find? fun doc =>
    doc.fileName == request.fileName && doc.imports == imports &&
    doc.maxHeartbeats == request.maxHeartbeats && doc.maxRecDepth == request.maxRecDepth
  let snapshot ← Elab.IO.processCommandsIncrementally input parserState
    (Elab.Command.mkState env messages options) (previous.map (·.snapshot))
  let result ← diagnostics snapshot.commandState.messages
  state.modify fun s => { s with documents :=
    (s.documents.filter (·.fileName != request.fileName)).push {
      fileName := request.fileName, imports, maxHeartbeats := request.maxHeartbeats,
      maxRecDepth := request.maxRecDepth, snapshot
    } }
  return result

private def emptyHeader (header : Elab.HeaderSyntax) : Bool :=
  match header with
  | `(Parser.Module.header| $[module%$moduleTk]? $[prelude%$preludeTk]? $imports*) =>
    moduleTk.isNone && preludeTk.isNone && imports.isEmpty
  | _ => false

private def execute (request : Request) : IO (Array Diagnostic) := do
  validateSource request
  if request.session.isEmpty || request.session.utf8ByteSize > 4096 then
    throw <| IO.userError "session must contain between 1 and 4096 UTF-8 bytes"
  let input := Parser.mkInputContext request.source request.fileName
  let (header, parserState, messages) ← Parser.parseHeader input
  let options := maxRecDepth.set (maxHeartbeats.set {} request.maxHeartbeats) request.maxRecDepth
  let prior := (← state.get).sessions.find? (·.name == request.session)
  let commandState ← match prior with
    | none => do pure <| Elab.Command.mkState (← environment (Elab.headerToImports header)) messages options
    | some session => do
      unless emptyHeader header do
        throw <| IO.userError "imports belong in the first request of a session"
      pure { session.commands with
        messages, infoState := {},
        maxRecDepth := request.maxRecDepth,
        scopes := session.commands.scopes.map fun scope =>
          { scope with opts := maxRecDepth.set (maxHeartbeats.set scope.opts request.maxHeartbeats) request.maxRecDepth }
      }
  let context : Elab.Frontend.Context := { inputCtx := input }
  let initial : Elab.Frontend.State := {
    commandState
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
  let (messages, finished) ← StateRefT'.run (ReaderT.run collect context) initial
  let result ← diagnostics messages
  unless messages.hasErrors do
    state.modify fun s => { s with sessions :=
      (s.sessions.filter (·.name != request.session)).push {
        name := request.session, commands := { finished.commandState with messages := {}, infoState := {} }
      } }
  return result

def handle (request : Request) : IO Response := do
  try
    let current ← state.get
    if current.disposed then throw <| IO.userError "compiler is disposed"
    match request.operation with
    | "initialize" =>
      if current.initialized then throw <| IO.userError "compiler is already initialized"
      initSearchPath request.libraryRoot
      state.modify fun s => { s with initialized := true }
    | "compile" | "execute" =>
      unless current.initialized do throw <| IO.userError "compiler is not initialized"
      let diagnostics ← if request.operation == "compile" then compile request else execute request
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
      state.modify fun s => { s with revision := s.revision + 1, documents := #[], sessions := #[] }
    | "closeDocument" =>
      state.modify fun s => { s with documents := s.documents.filter (·.fileName != request.fileName) }
    | "closeSession" =>
      state.modify fun s => { s with sessions := s.sessions.filter (·.name != request.session) }
    | "status" => pure ()
    | "dispose" => state.modify fun s => { s with disposed := true, documents := #[], sessions := #[] }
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
