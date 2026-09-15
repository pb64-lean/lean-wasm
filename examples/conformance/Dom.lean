import LeanWasm.Application

namespace LeanWasm.Conformance.Dom

open LeanWasm.Browser LeanWasm.Application

private structure Model where
  editable : Bool
  target : Option Handle := none
  step : Nat := 0
  results : Array String := #[]

private def selector (editable : Bool) : String :=
  if editable then "#dom-editable" else "#dom-textarea"

private def operations (editable : Bool) : Array DomOperation := #[
  .write (if editable then "textContent" else "value")
    (Lean.toJson ("a🙂bc\n" ++ String.join (List.replicate 50 "more text\n"))).compress,
  .write "customState" "{\"enabled\":true,\"names\":[\"λ\",\"🙂\"]}",
  .read "customState",
  .setSelection {
    anchor := {path := (if editable then #[0] else #[]), offset := 4}
    focus := {path := (if editable then #[0] else #[]), offset := 1}
  },
  .getSelection,
  .write "scrollTop" "120",
  .read "scrollTop",
  .invoke "getBoundingClientRect" "[]",
  .invoke "focus" "[]",
  .read "scrollHeight"
]

private def description : Description Model Bool HostCompletion (Array String) Unit where
  initCodec := .json Bool
  messageCodec := {encode := fun _ => "null", decode := fun _ => .error "Use host completions"}
  viewCodec := .array (.json String)
  outputCodec := .unit
  init editable := pure {model := {editable}, effects := #[{
    key := "dom", call := .domQuery (selector editable), resume := .ok
  }]}
  update model completion := do
    let model ← match model.target, completion with
      | none, .success _ (.handle target) => pure {model with target := some target, results := #["handle"]}
      | some _, .success _ (.text value) => pure {model with results := model.results.push value}
      | some _, .success _ .unit => pure {model with results := model.results.push "unit"}
      | _, .failure _ error => throw error.message
      | _, _ => throw "Unexpected DOM completion"
    let some target := model.target | throw "Missing DOM target"
    match (operations model.editable)[model.step]? with
    | none => pure (.pure model)
    | some operation => pure {model := {model with step := model.step + 1}, effects := #[{
        key := "dom", call := .domCall target operation, resume := .ok
      }]}
  view model := pure model.results
  query model payload := pure (.object #[("count", .number (toString model.results.size)), ("input", payload)])
  subscriptions model := #[{
    key := "state", source := .dom (selector model.editable) "state-change" {reads := #[
      {name := "scroll", path := #["target", "scrollTop"]},
      {name := "height", path := #["currentTarget", "clientHeight"]},
      {name := "chosen", path := #["detail", "selected"]}
    ]}
    decode := fun result => match result with
      | .ok payload => pure (.success 0 (.text payload.source))
      | .error error => throw error.message
  }]

initialize dispatcher : IO.Ref (Option Dispatcher) ← IO.mkRef none
initialize dispatcherReady : Unit ← do
  dispatcher.set (some (← Runtime.createDispatcher description))

@[export lean_wasm_dom_application_dispatch]
def dispatch (source : ByteArray) : IO ByteArray := do
  let some current ← dispatcher.get | throw (IO.userError "DOM application is unavailable")
  current.dispatchBytes source

end LeanWasm.Conformance.Dom
