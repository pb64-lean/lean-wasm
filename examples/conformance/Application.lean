import LeanWasm.Application

namespace LeanWasm.Conformance.Application

private partial def spin (value : UInt64) : UInt64 := spin (value + 1)

private def description : LeanWasm.Application.Description Nat Bool String Nat Unit where
  initCodec := .json Bool
  messageCodec := .json String
  viewCodec := .json Nat
  outputCodec := .unit
  init reject := if reject then .error "requested initialization failure" else .ok (.pure 0)
  update model message := match message with
    | "increment" => .ok (.pure (model + 1))
    | "hang" => .ok (.pure (spin 0).toNat)
    | _ => .error "unknown message"
  view := .ok

initialize dispatcher : IO.Ref (Option LeanWasm.Application.Dispatcher) ← IO.mkRef none

initialize dispatcherReady : Unit ← do
  dispatcher.set (some (← LeanWasm.Application.Runtime.createDispatcher description))

@[export lean_wasm_application_conformance_dispatch]
def dispatch (source : String) : IO String := do
  let some current ← dispatcher.get | throw (IO.userError "The application runtime is unavailable")
  current.dispatch source

end LeanWasm.Conformance.Application
