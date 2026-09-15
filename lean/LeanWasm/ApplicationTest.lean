import LeanWasm.Application

open LeanWasm

namespace LeanWasm.Application.Test

private inductive Msg where
  | increment
  | requestClock
  | cancelClock
  | clock (value : UInt64)

private def messageCodec : Application.Codec Msg where
  encode
    | .increment => "\"increment\""
    | .requestClock => "\"requestClock\""
    | .cancelClock => "\"cancelClock\""
    | .clock value => "{\"clock\":\"" ++ toString value ++ "\"}"
  decode
    | "\"increment\"" => pure .increment
    | "\"requestClock\"" => pure .requestClock
    | "\"cancelClock\"" => pure .cancelClock
    | _ => throw "unsupported test message"

private def clockEffect : Application.Effect Msg := {
  key := "clock"
  call := .monotonicNanos
  resume := fun completion => match completion with
    | .success _ (.timestamp value) => pure (.clock value)
    | .success _ _ => throw "clock returned the wrong value"
    | .failure _ error => throw error.message
}

private def view (model : UInt64) : Except String String :=
  pure ("{\"count\":\"" ++ toString model ++ "\"}")

private def update (model : UInt64) : Msg → Except String (Application.Transition UInt64 Msg String)
  | .increment => pure { model := model + 1 }
  | .requestClock => pure { model, effects := #[clockEffect] }
  | .cancelClock => pure { model, cancelEffects := #["clock"] }
  | .clock value => pure { model := value, outputs := #["clock completed"] }

private def description : Application.Description UInt64 UInt64 Msg String String := {
  initCodec := Application.Codec.json UInt64
  messageCodec
  viewCodec := Application.Codec.rawJson
  outputCodec := Application.Codec.json String
  init := fun initial => pure { model := initial, effects := #[clockEffect], outputs := #["ready"] }
  update
  view
  subscriptions := fun _ => #[{
    key := "increment"
    source := .dom "#increment" "click"
    decode := fun _ => pure .increment
  }]
}

private def check (condition : Bool) (message : String) : IO Unit :=
  unless condition do throw (IO.userError message)

private def contains (value needle : String) : Bool := (value.splitOn needle).length > 1

private def transitionChecks : IO Unit := do
  let first : Transition UInt64 Msg String := {
    model := 1, effects := #[clockEffect], outputs := #["first"]
  }
  let second : Transition UInt64 Msg String := {
    model := 2
    effects := #[{ clockEffect with resume := fun _ => pure (.clock 42) }]
    outputs := #["second"]
  }
  let combined := first.append second
  check (combined.model == 2 && combined.outputs == #["first", "second"])
    "Sequential transitions lost state or reordered outputs"
  check (combined.effects.size == 1) "Same-key replacement issued both effects"
  let some effect := combined.effects[0]? | throw (IO.userError "Combined effect is missing")
  let completion ← IO.ofExcept (effect.resume (.success 1 (.timestamp 0)))
  check (messageCodec.encode completion == "{\"clock\":\"42\"}")
    "Replacement retained the superseded continuation"
  let cancelled := first.append { model := 3, cancelEffects := #["clock"] }
  check (cancelled.effects.isEmpty && cancelled.cancelEffects == #["clock"])
    "Cancellation lost previously issued work or kept newly queued work"
  let cancelledTwice := cancelled.append { model := 4, cancelEffects := #["clock"] }
  check (cancelledTwice.cancelEffects == #["clock"]) "Batched cancellation keys were duplicated"
  let restarted := cancelled.append second
  check (restarted.effects.size == 1 && restarted.cancelEffects == #["clock"])
    "Restart lost the cancellation of work from an earlier frame"

private def subscriptionChecks : IO Unit := do
  let onceDescription := { description with
    init := fun initial => pure { model := initial }
    subscriptions := fun model => if model == 3 then #[] else #[{
      key := "once", source := .dom "#increment" (if model < 5 then "click" else "keyup") { once := true }, decode := fun _ => pure .increment
    }]
  }
  let runtime ← Application.Runtime.create onceDescription
  let initialized ← runtime.dispatch
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"once\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"0\"}"
  check (contains initialized "\"bindingId\":\"1\"") "Once subscription was not initialized"
  let increment := "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"once\",\"payload\":\"increment\"}"
  let event := fun (id generation : Nat) =>
    "{\"version\":2,\"kind\":\"event\",\"session\":\"once\",\"bindingId\":\"" ++ toString id ++
    "\",\"generation\":\"" ++ toString generation ++ "\",\"payload\":{}}"
  let advanced ← runtime.dispatch increment
  check (contains advanced "\"bindingId\":\"2\"") "Updated decoder was not installed"
  let consumed ← runtime.dispatch (event 1 1)
  check (contains consumed "\"count\":\"2\"" && contains consumed "\"subscriptions\":[]")
    "Once subscription restarted after its first event"
  let duplicate ← runtime.dispatch (event 2 2)
  check (contains duplicate "stale or unknown") "Another generation fired a consumed subscription"
  let removed ← runtime.dispatch increment
  check (contains removed "\"subscriptions\":[]") "Removed subscription was still installed"
  let restored ← runtime.dispatch increment
  check (contains restored "\"bindingId\":\"3\"") "Remount did not restart a once subscription"
  let changed ← runtime.dispatch (event 3 5)
  check (contains changed "\"count\":\"5\"" && contains changed "\"eventType\":\"keyup\"")
    "Changing the event source did not start a new subscription"
  let consumedChanged ← runtime.dispatch (event 4 6)
  check (contains consumedChanged "\"subscriptions\":[]") "Changed subscription was not consumed"
  let unchanged ← runtime.dispatch increment
  check (contains unchanged "\"subscriptions\":[]") "An unrelated update rearmed a once subscription"

private def resourceScopeChecks : IO Unit := do
  let task : Application.ResourceScope := { key := "task", parent := some "component" }
  let component : Application.ResourceScope := { key := "component" }
  let scopedDescription := { description with
    init := fun initial => pure {
      model := initial
      effects := #[{ clockEffect with resourceScope := some "task" }]
    }
    resourceScopes := fun model => if model == 0 then #[task, component] else #[component]
    subscriptions := fun _ => #[]
  }
  let initializeCommand := "{\"version\":2,\"kind\":\"initialize\",\"session\":\"resources\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"0\"}"
  let increment := "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"resources\",\"payload\":\"increment\"}"
  let runtime ← Application.Runtime.create scopedDescription
  let initial ← runtime.dispatch initializeCommand
  check (contains initial "\"resourceScope\":\"task\"") "Effect lost its resource owner"
  let removed ← runtime.dispatch increment
  check (contains removed "\"cancellations\":[\"1\"]") "Removed scope kept a pending continuation"
  check (contains removed "\"resourceScopes\":[{\"key\":\"component\",\"parent\":null}]")
    "Task completion removed its component scope"
  let late ← runtime.dispatch ("{\"version\":2,\"kind\":\"complete\",\"session\":\"resources\",\"completion\":" ++
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"timestamp\",\"nanoseconds\":\"7\"}}}")
  check (contains late "stale, duplicate, or unknown") "Removed task accepted a late continuation"
  for (scopes, expected) in #[
    (#[task, task], "duplicate resource scope"),
    (#[task], "unknown parent"),
    (#[task, { component with parent := some "task" }], "parent cycle"),
    (#[component], "unknown resource scope task")
  ] do
    let invalid ← Application.Runtime.create { scopedDescription with resourceScopes := fun _ => scopes }
    check (contains (← invalid.dispatch initializeCommand) expected) s!"Accepted invalid resource scopes: {expected}"
  let changed ← Application.Runtime.create { scopedDescription with resourceScopes := fun model =>
    if model == 0 then #[task, component] else #[{ task with parent := none }, component] }
  let _ ← changed.dispatch initializeCommand
  check (contains (← changed.dispatch increment) "changed parent") "A live scope changed parent"
  let reordered ← Application.Runtime.create { scopedDescription with resourceScopes := fun model =>
    if model == 0 then #[task, component] else #[component, task] }
  let _ ← reordered.dispatch initializeCommand
  for _ in [:2] do
    let response ← reordered.dispatch increment
    check (contains response "\"resourceScopes\":[{\"key\":\"component\",\"parent\":null},{\"key\":\"task\",\"parent\":\"component\"}]")
      "Reordered or unchanged scopes lost their declared order"
    check (contains response "\"cancellations\":[]") "Retained scopes cancelled their pending effects"
  let completed ← reordered.dispatch ("{\"version\":2,\"kind\":\"complete\",\"session\":\"resources\",\"completion\":" ++
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"timestamp\",\"nanoseconds\":\"7\"}}}")
  check (contains completed "\"outputs\":[\"clock completed\"]")
    "Retained scopes lost their effect continuation"

private def rejected {α : Type} : Except String α → Bool
  | .error _ => true
  | .ok _ => false

private def codecChecks : IO Unit := do
  let codec := Codec.pair (Codec.array (Codec.option (Codec.pair Codec.bytes (Codec.json String)))) Codec.rawJson
  let value := (#[none, some (ByteArray.mk #[0, 255, 128], "λ"), some (ByteArray.empty, "")],
    "{\"$object\":{\"$binary\":0}}")
  let (encoded, attachments) ← IO.ofExcept ((codec.encodeBinary value).run #[])
  check (attachments.size == 2) "Nested byte codecs lost attachments"
  let decoded ← IO.ofExcept (codec.decodeBinary encoded attachments)
  check (decoded == value) "Binary codecs did not preserve nested bytes or ordinary marker-shaped JSON"
  check ((← IO.ofExcept (codec.decode (codec.encode value))) == value) "Text byte compatibility did not round-trip"
  check (rejected (Codec.rawJson.decodeBinary "{\"$binary\":0}" attachments))
    "A JSON-only codec silently discarded a byte attachment"
  check (rejected (Codec.bytes.decodeBinary "{\"$binary\":2}" attachments))
    "An out-of-range attachment was accepted"
  let bounded := Codec.bytes 1
  check (rejected ((bounded.encodeBinary (ByteArray.mk #[0, 1])).run #[]))
    "A byte codec ignored its size limit"
  let someUnit := Codec.option Codec.unit
  check ((← IO.ofExcept (someUnit.decode (someUnit.encode (some ())))) == some ())
    "An optional null value collapsed to none"

private def binaryFrameChecks : IO Unit := do
  let description : Application.Description Nat Unit Bool Nat ByteArray := {
    initCodec := .unit, messageCodec := .json Bool, viewCodec := .json Nat, outputCodec := .bytes
    init := fun _ => pure (.pure 0)
    update := fun model large => pure {
      model := model + 1
      outputs := if large then Array.replicate 4097 ByteArray.empty else #[] }
    view := .ok
    maxOutputsPerFrame := 5000
  }
  let runtime ← Application.Runtime.create description
  let call := fun source => do
    let input ← IO.ofExcept (LeanWasm.Packet.encode {source})
    let output ← runtime.dispatchBytes input
    IO.ofExcept (LeanWasm.Packet.decode output)
  let _ ← call "{\"version\":2,\"kind\":\"initialize\",\"session\":\"binary-limit\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":null}"
  let failed ← call "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"binary-limit\",\"payload\":true}"
  check (contains failed.source "attachment limit") "Oversized attachment table was not rejected"
  let next ← call "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"binary-limit\",\"payload\":false}"
  check (contains next.source "\"view\":1,") "Rejected binary frame changed resident state"

private def queryChecks : IO Unit := do
  let queryDescription := {description with
    query := fun model payload => pure (.object #[("count", .string (toString model)), ("input", payload)])
  }
  let runtime ← Application.Runtime.create queryDescription
  let query := "{\"version\":2,\"kind\":\"query\",\"session\":\"query\",\"payload\":{\"$binary\":3}}"
  check (contains (← runtime.dispatch query) "not initialized") "Uninitialized query was accepted"
  let initialized ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"query\","
      ++ "\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"4\"}")
  check (contains initialized "\"requestId\":\"1\"") "Query fixture did not retain its effect"
  let expected := "{\"version\":2,\"kind\":\"query\",\"session\":\"query\",\"payload\":{\"count\":\"4\",\"input\":{\"$binary\":3}}}"
  check ((← runtime.dispatch query) == expected && (← runtime.dispatch query) == expected)
    "Queries changed the model or reserved JSON object"
  let stale ← runtime.dispatch "{\"version\":2,\"kind\":\"query\",\"session\":\"stale\",\"payload\":null}"
  check (contains stale "session") "Query accepted a different session"
  let encoded ← IO.ofExcept (LeanWasm.Packet.encode {source :=
    "{\"version\":2,\"kind\":\"query\",\"session\":\"query\",\"payload\":{\"$object\":{\"$binary\":3}}}"})
  let packet ← IO.ofExcept (LeanWasm.Packet.decode (← runtime.dispatchBytes encoded))
  let plain ← IO.ofExcept (LeanWasm.Packet.plainJson (← IO.ofExcept (LeanWasm.Json.Parser.parse packet.source)))
  check (plain.encode == expected && packet.attachments.isEmpty) "Binary query changed its ordinary JSON payload"
  let binaryInput ← IO.ofExcept (LeanWasm.Packet.encode {source := query, attachments := #["bytes".toUTF8]})
  let rejected ← IO.ofExcept (LeanWasm.Packet.decode (← runtime.dispatchBytes binaryInput))
  check (contains rejected.source "do not accept binary attachments") "Query accepted raw attachments"
  let completed ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"complete\",\"session\":\"query\",\"completion\":"
      ++ "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"timestamp\",\"nanoseconds\":\"7\"}}}")
  check (contains completed "\"revision\":\"2\"" && contains completed "\"count\":\"7\"")
    "Query consumed an effect or advanced the revision"
  let clicked ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"event\",\"session\":\"query\","
      ++ "\"bindingId\":\"1\",\"generation\":\"1\",\"payload\":{}}")
  check (contains clicked "\"count\":\"8\"") "Query invalidated retained event bindings"
  check (contains (← runtime.dispatch query) "\"count\":\"8\"") "Query did not observe the current model"
  let _ ← runtime.dispatch "{\"version\":2,\"kind\":\"dispose\",\"session\":\"query\"}"
  check (contains (← runtime.dispatch query) "not initialized") "Disposed query was accepted"
  let unsupported ← Application.Runtime.create description
  let _ ← unsupported.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"query\","
      ++ "\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"4\"}")
  check (contains (← unsupported.dispatch query) "queries are unsupported") "Missing query handler was accepted"
  let limited ← Application.Runtime.create {queryDescription with maxFrameChars := 1024}
  let _ ← limited.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"query\","
      ++ "\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"4\"}")
  let largeQuery := "{\"version\":2,\"kind\":\"query\",\"session\":\"query\",\"payload\":" ++
    LeanWasm.Wire.jsonString (String.ofList (List.replicate 2048 'x')) ++ "}"
  check (contains (← limited.dispatch largeQuery) "output limit") "Query output exceeded its configured limit"
  check ((← limited.dispatch query) == expected) "Failed query changed the model"

private def controlChecks : IO Unit := do
  let controlled := {description with
    control := fun model payload => pure (model + 1, payload)
    query := fun model _ => pure (.string (toString model)) }
  let runtime ← Application.Runtime.create controlled
  let command := "{\"version\":2,\"kind\":\"control\",\"session\":\"control\",\"payload\":{\"$binary\":3}}"
  check (contains (← runtime.dispatch command) "not initialized") "Uninitialized control was accepted"
  let _ ← runtime.dispatch "{\"version\":2,\"kind\":\"initialize\",\"session\":\"control\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"4\"}"
  let changed ← runtime.dispatch command
  check (changed == command) "Control changed its JSON payload or returned a frame"
  let current ← runtime.dispatch "{\"version\":2,\"kind\":\"query\",\"session\":\"control\",\"payload\":null}"
  check (contains current "\"payload\":\"5\"") "Control did not retain its model change"
  let completed ← runtime.dispatch "{\"version\":2,\"kind\":\"complete\",\"session\":\"control\",\"completion\":{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"timestamp\",\"nanoseconds\":\"7\"}}}"
  check (contains completed "\"revision\":\"2\"" && contains completed "\"count\":\"7\"")
    "Control consumed effects or advanced the revision"
  let clicked ← runtime.dispatch "{\"version\":2,\"kind\":\"event\",\"session\":\"control\",\"bindingId\":\"1\",\"generation\":\"1\",\"payload\":{}}"
  check (contains clicked "\"count\":\"8\"") "Control invalidated retained event bindings"
  let limited ← Application.Runtime.create {controlled with maxFrameChars := 1024}
  let _ ← limited.dispatch "{\"version\":2,\"kind\":\"initialize\",\"session\":\"control\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"4\"}"
  let large := "{\"version\":2,\"kind\":\"control\",\"session\":\"control\",\"payload\":" ++ LeanWasm.Wire.jsonString (String.ofList (List.replicate 2048 'x')) ++ "}"
  check (contains (← limited.dispatch large) "output limit") "Oversized control was accepted"
  let current ← limited.dispatch "{\"version\":2,\"kind\":\"query\",\"session\":\"control\",\"payload\":null}"
  check (contains current "\"payload\":\"4\"") "Rejected control committed its model change"

def testMain : IO Unit := do
  controlChecks
  queryChecks
  codecChecks
  binaryFrameChecks
  transitionChecks
  subscriptionChecks
  resourceScopeChecks
  let runtime ← Application.Runtime.create description
  let initialized ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"test\"," ++
    "\"scope\":{\"slot\":4,\"generation\":2},\"payload\":\"3\"}")
  check (contains initialized "\"kind\":\"frame\"") "initialization did not return a frame"
  check (contains initialized "\"revision\":\"1\"") "initial revision changed"
  check (contains initialized "\"count\":\"3\"") "initial view changed"
  check (contains initialized "\"requestId\":\"1\"") "initial effect was not scheduled"
  check (contains initialized "\"bindingId\":\"1\"") "initial subscription was not bound"
  check (contains initialized "\"outputs\":[\"ready\"]") "initial output was not encoded"

  let completion :=
    "{\"version\":2,\"kind\":\"complete\",\"session\":\"test\",\"completion\":" ++
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\"," ++
    "\"value\":{\"kind\":\"timestamp\",\"nanoseconds\":\"7\"}}}"
  let completed ← runtime.dispatch completion
  check (contains completed "\"revision\":\"2\"") "completion did not advance the revision"
  check (contains completed "\"count\":\"7\"") "effect continuation did not update the model"
  check (contains completed "\"outputs\":[\"clock completed\"]") "completion output was lost"
  check (contains completed "\"bindingId\":\"2\"") "new frame did not rotate event bindings"

  let duplicate ← runtime.dispatch completion
  check (contains duplicate "stale, duplicate, or unknown") "duplicate completion was accepted"
  let queued ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"event\",\"session\":\"test\"," ++
    "\"bindingId\":\"1\",\"generation\":\"1\",\"payload\":{\"type\":\"click\"}}")
  check (contains queued "\"count\":\"8\"") "queued event binding was not retained"
  let released ← runtime.dispatch
    "{\"version\":2,\"kind\":\"release\",\"session\":\"test\",\"bindingIds\":[\"1\"]}"
  check (contains released "\"kind\":\"released\"") "binding release was not acknowledged"
  let stale ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"event\",\"session\":\"test\"," ++
    "\"bindingId\":\"1\",\"generation\":\"1\",\"payload\":{\"type\":\"click\"}}")
  check (contains stale "stale or unknown") "released event binding was accepted"

  let clicked ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"event\",\"session\":\"test\"," ++
    "\"bindingId\":\"3\",\"generation\":\"3\",\"payload\":{\"type\":\"click\"}}")
  check (contains clicked "\"count\":\"9\"") "event decoder did not update the model"
  let scheduled ← runtime.dispatch
    "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"test\",\"payload\":\"requestClock\"}"
  check (contains scheduled "\"requestId\":\"2\"") "second effect was not scheduled"
  let cancelled ← runtime.dispatch
    "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"test\",\"payload\":\"cancelClock\"}"
  check (contains cancelled "\"cancellations\":[\"2\"]") "effect cancellation was not emitted"

  let disposed ← runtime.dispatch
    "{\"version\":2,\"kind\":\"dispose\",\"session\":\"test\"}"
  check (contains disposed "\"kind\":\"disposed\"") "dispose did not close the session"
  let afterDispose ← runtime.dispatch
    "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"test\",\"payload\":\"increment\"}"
  check (contains afterDispose "not initialized") "disposed session still accepted messages"
  let reinitialized ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"test\"," ++
    "\"scope\":{\"slot\":5,\"generation\":3},\"payload\":\"1\"}")
  check (contains reinitialized "\"requestId\":\"3\"")
    "effect IDs were reused across application sessions"
  check (contains reinitialized "\"bindingId\":\"7\"")
    "binding IDs were reused across application sessions"

  let failureDescription := { description with subscriptions := fun _ => #[{
    key := "missing", source := .dom "#missing" "click",
    decode := fun
      | .error error => if error.code == .unavailable then pure (.clock 99) else throw "wrong failure"
      | .ok _ => throw "unexpected event"
  }] }
  let failedRuntime ← Application.Runtime.create failureDescription
  let _ ← failedRuntime.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"failure\","
      ++ "\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"0\"}")
  let failed ← failedRuntime.dispatch (
    "{\"version\":2,\"kind\":\"subscriptionError\",\"session\":\"failure\","
      ++ "\"bindingId\":\"1\",\"generation\":\"1\","
      ++ "\"error\":{\"code\":\"unavailable\",\"message\":\"missing target\"}}")
  check (contains failed "\"count\":\"99\"") "subscription setup failure was not delivered to Lean"

  let dispatcher ← Application.Runtime.createDispatcher description
  let erased ← dispatcher.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"erased\"," ++
    "\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"4\"}")
  check (contains erased "\"count\":\"4\"") "type-erased dispatcher did not retain its runtime"

end LeanWasm.Application.Test

def main : IO Unit := LeanWasm.Application.Test.testMain
