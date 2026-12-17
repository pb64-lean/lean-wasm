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

private def fetchOriginChecks : IO Unit := do
  let runtime ← Application.Runtime.create { description with
    initCodec := Codec.array (.json String)
    init := fun origins => pure {
      model := (0 : UInt64)
      effects := #[{ clockEffect with call := .fetch {
        url := "https://example.test"
        request := { line := { method := .get, version := .v11 }, body := .buffered ByteArray.empty }
        originPolicy := .allowed origins
      }}]
    }
  }
  let init := fun (origins : Array String) => runtime.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"fetch\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":" ++
    (Lean.toJson origins).compress ++ "}")
  let origins := (Array.range 64).map fun i => s!"https://{i}.example.test"
  for invalid in #[origins.push "https://extra.example.test", #["https://example.test", "https://example.test"]] do
    check (contains (← init invalid) "allowed origins") "Invalid Fetch origin policy was accepted"
  check (contains (← init origins) "\"requestId\":\"1\"")
    "Rejected Fetch initialization committed state or 64 unique origins were rejected"

private def wireLimitChecks : IO Unit := do
  let request : Browser.FetchRequest := {
    url := "https://example.test"
    request := { line := { method := .get, version := .v11 }, body := .buffered ByteArray.empty }
    limits := { headerBytes := 2 * 1024 * 1024 }
  }
  let withHeaders := fun headers => Browser.HostCall.fetch {request with request.line.headers := headers}
  let headers := (Array.range 256).foldl (init := Std.Http.Headers.empty) fun h _ => h.insert! "x" "y"
  let tooLong := "".pushn 'a' (1024 * 1024 + 1)
  let handle : Browser.Handle := {slot := 1, generation := 1}
  let key := "".pushn '🙂' 128
  let runtime ← Runtime.create { description with
    init := fun initial => do
      let call : Browser.HostCall := match initial with
        | 1 => .fetch {request with originPolicy := .allowed #[tooLong]}
        | 2 => .fetchOpen {request with url := ""}
        | 3 => withHeaders (headers.insert! "x" "y")
        | 4 => .fetchRead handle 8388609
        | 5 => .fetch {request with url := tooLong}
        | 6 => withHeaders (Std.Http.Headers.empty.insert! ("".pushn 'a' 257) "v")
        | 7 => withHeaders (Std.Http.Headers.empty.insert! "x" tooLong)
        | _ => .fetchRead handle 8388608
      pure { model := initial, effects := #[{clockEffect with call}] }
    resourceScopes := fun model => #[{key := if model == 8 then key ++ "🙂" else key}]
  }
  let init := fun (model : Nat) => runtime.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"limits\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"" ++
    toString model ++ "\"}")
  for (model, error) in #[(1, "allowed origin exceeds"), (2, "URL has an invalid length"),
      (3, "exceeds 256 headers"), (4, "Fetch read limit"), (5, "URL has an invalid length"),
      (6, "header name"), (7, "header value"), (8, "resource scope key")] do
    let result ← init model
    check (contains result "\"kind\":\"error\"" && contains result error) s!"Invalid initialization accepted: {error}"
  check (contains (← init 0) "\"requestId\":\"1\"") "Failed initialization changed state or valid wire limits failed"
  let _ ← IO.ofExcept (Browser.Wire.HostRequest.encode
    {requestId := 1, scope := {slot := 1, generation := 1}, call := withHeaders headers})
  check ((SubscriptionSource.dom "#test" ("".pushn '🙂' 65)).validate matches .error _)
    "DOM event type exceeded its UTF-16 limit"

private def rejected {α : Type} : Except String α → Bool
  | .error _ => true
  | .ok _ => false

private def codecChecks : IO Unit := do
  let json := Codec.json Lean.Json
  for duplicate in ["{\"a\":1,\"a\":2}", "{\"nested\":[{\"a\":1,\"\\u0061\":2}]}"] do
    check (rejected (json.decode duplicate) && rejected (json.decodeBinary duplicate #[]) &&
      rejected (Codec.rawJson.decode duplicate)) "A duplicate object key was accepted"
  let _ ← IO.ofExcept (json.decode "[{\"a\":1},{\"a\":2}]")
  let nested := fun value => String.ofList (List.replicate 128 '[') ++ value ++ String.ofList (List.replicate 128 ']')
  let _ ← IO.ofExcept (Codec.rawJson.decode (nested "0"))
  check (rejected (Codec.rawJson.decode (nested "{}"))) "An empty object exceeded the JSON nesting limit"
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

private def effectAttachmentChecks : IO Unit := do
  let body := ByteArray.mk #[1]
  let fetch := { clockEffect with call := .fetch {
    url := "https://example.test"
    request := { line := { method := .post, version := .v11 }, body := .buffered body }
    limits := { requestBytes := 1 }
  }}
  let codec := fun (target : String) (replacement : ByteArray) => { Codec.json String with
    encodeBinary := fun value => do
      if value == target then set #[replacement]
      return LeanWasm.Wire.jsonString value
  }
  let app : Description String String Msg String String := {
    initCodec := .json String, messageCodec
    viewCodec := codec "view" (ByteArray.mk #[1, 2])
    outputCodec := codec "output" (ByteArray.mk #[2])
    init := fun model => pure { model, effects := #[fetch], outputs := #[model] }
    update := fun model _ => pure (.pure model)
    view := .ok
  }
  let runtime ← Runtime.create app
  let init := fun value => do
    let source := "{\"version\":2,\"kind\":\"initialize\",\"session\":\"fetch\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":" ++
      LeanWasm.Wire.jsonString value ++ "}"
    let input ← IO.ofExcept (Packet.encode {source})
    IO.ofExcept (Packet.decode (← runtime.dispatchBytes input))
  for target in ["view", "output"] do
    let failed ← init target
    check (contains failed.source "changed a validated effect attachment")
      s!"The {target} codec overwrote the Fetch body"
  let frame ← init "valid"
  check (contains frame.source "\"revision\":\"1\"" && contains frame.source "\"requestId\":\"1\"" &&
    frame.attachments == #[body]) "Rejected codec changed resident state or corrupted the Fetch body"

private def dispatchCommand (runtime : Runtime Model Init Message View Output) (binary : Bool)
    (source : String) : IO String := do
  if !binary then return ← runtime.dispatch source
  let input ← IO.ofExcept (Packet.encode {source})
  let output ← IO.ofExcept (Packet.decode (← runtime.dispatchBytes input))
  return output.source

private def responseChecks : IO Unit := do
  let nested := fun (depth : Nat) (value : String) => ("".pushn '[' depth ++ value).pushn ']' depth
  let app : Description Nat Nat String String String := {
    initCodec := .json Nat, messageCodec := .json String, viewCodec := .rawJson, outputCodec := .rawJson
    init := fun model => pure (.pure model)
    update := fun model message => pure <| match message with
      | "view" => .pure 128
      | "output" => { model := 42, outputs := #[nested 127 "0"] }
      | "escaped" => { model := 42, outputs := #[nested 125 "{\"$binary\":0}"] }
      | "units" => .pure 300
      | "bytes" => .pure 301
      | _ => { model := model + 1, outputs := #[nested 126 "0"] }
    view := fun model => pure <| match model with
      | 0 => nested 127 "0"
      | 128 => nested 128 "0"
      | 300 => LeanWasm.Wire.jsonString ("".pushn '🙂' 300)
      | 301 => LeanWasm.Wire.jsonString ("".pushn 'λ' 300)
      | _ => toString model
    control := fun _ payload => pure (42, if payload == .null then
      .object #[("key", .null), ("key", .null)] else .number "0,\"extra\":1")
    maxFrameChars := 640
    maxFrameBytes := 700
  }
  let init := fun (model : Nat) =>
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"test\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":" ++
    toString model ++ "}"
  let dispatch := fun message =>
    "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"test\",\"payload\":" ++ LeanWasm.Wire.jsonString message ++ "}"
  for binary in [false, true] do
    let runtime ← Runtime.create app
    let call := dispatchCommand runtime binary
    let reject := fun source expected => do
      let result ← call source
      check (contains result "\"kind\":\"error\"" && contains result expected) s!"Expected {expected}, got {result}"
    reject (init 128) "nesting depth"
    check (contains (← call (init 0)) "\"revision\":\"1\"") "Invalid initialization committed or valid depth failed"
    reject (dispatch "view") "nesting depth"
    reject (dispatch "output") "nesting depth"
    reject (dispatch "units") "UTF-16"
    reject "{\"version\":2,\"kind\":\"control\",\"session\":\"test\",\"payload\":null}" "duplicate JSON object key"
    reject "{\"version\":2,\"kind\":\"control\",\"session\":\"test\",\"payload\":1}" "unknown field extra"
    reject (dispatch "bytes") "byte limit"
    if binary then reject (dispatch "escaped") "nesting depth"
    let next ← call (dispatch "next")
    check (contains next "\"revision\":\"2\"" && contains next "\"view\":1," &&
      contains next ("\"outputs\":[" ++ nested 126 "0" ++ "]")) "Rejected response changed the model or revision"

private def disposalChecks : IO Unit := do
  let app := {description with
    init := fun model => pure {model}
    update := fun model _ => pure {
      model := model + 1
      effects := #[{key := s!"timer-{model}", call := .sleep 60000, resume := fun _ => pure .increment}]
    }
    subscriptions := fun _ => #[]
    maxFrameChars := 450
  }
  let init := "{\"version\":2,\"kind\":\"initialize\",\"session\":\"timers\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"0\"}"
  let dispatch := "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"timers\",\"payload\":\"increment\"}"
  let dispose := "{\"version\":2,\"kind\":\"dispose\",\"session\":\"timers\"}"
  for binary in [false, true] do
    let runtime ← Runtime.create app
    let call := dispatchCommand runtime binary
    check (contains (← call init) "\"revision\":\"1\"") "Timer session failed to initialize"
    for i in [1:101] do
      check (contains (← call dispatch) s!"\"requestId\":\"{i}\"") s!"Failed to schedule timer {i}"
    let disposed ← call dispose
    check (disposed == "{\"version\":2,\"kind\":\"disposed\",\"session\":\"timers\",\"cancellations\":[]}")
      s!"Expected a bounded disposal acknowledgement, got {disposed}"
    check (contains (← call init) "\"revision\":\"1\"") "Disposal left the timer session live"
    check (contains (← call dispatch) "\"requestId\":\"101\"") "Disposal reused a timer ID"
    check (contains (← call dispose) "\"cancellations\":[\"101\"]") "Normal disposal lost its cancellations"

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

private def inputByteChecks : IO Unit := do
  let init := "{\"version\":2,\"kind\":\"initialize\",\"session\":\"λ\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"3\"}"
  let runtime ← Runtime.create {description with maxInputBytes := init.utf8ByteSize - 1}
  check (contains (← runtime.dispatch init) "\"code\":\"input-limit\"") "Text input exceeded the UTF-8 byte limit"
  check (contains (← runtime.dispatch (init.replace "λ" "a")) "\"revision\":\"1\"")
    "Oversized text committed state or exact byte limit was rejected"

private def bindingCapacityChecks (binary : Bool) : IO Unit := do
  let init := "{\"version\":2,\"kind\":\"initialize\",\"session\":\"s\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"0\"}"
  let empty ← Runtime.create {description with
    init := fun model => pure {model}
    view := fun _ => pure "null"
    subscriptions := fun _ => #[]
    maxInputChars := 100
    maxFrameChars := 180
    maxRetainedBindings := 2
  }
  let initial ← dispatchCommand empty binary init
  check (initial.length ≤ 180 && contains initial "\"revision\":\"1\"") "Empty frame exceeded its budget"

  let dispatch := "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"s\",\"payload\":\"increment\"}"
  let event := "{\"version\":2,\"kind\":\"event\",\"session\":\"s\",\"bindingId\":\"1\",\"generation\":\"1\",\"payload\":{}}"
  let release := fun (id : Nat) =>
    "{\"version\":2,\"kind\":\"release\",\"session\":\"s\",\"bindingIds\":[\"" ++ toString id ++ "\"]}"
  let complete := "{\"version\":2,\"kind\":\"complete\",\"session\":\"s\",\"completion\":" ++
    Browser.Wire.HostCompletion.encode (.success 1 (.timestamp 7)) ++ "}"
  for capacity in [2, 3] do
    let runtime ← Runtime.create {description with maxRetainedBindings := capacity}
    let call := dispatchCommand runtime binary
    check (contains (← call init) "\"bindingId\":\"1\"") "Missing initial binding"
    check (contains (← call (release 1)) "cannot release an active") "Released an active binding"
    check (contains (← call dispatch) "\"bindingId\":\"2\"") "Failed to rotate binding"
    if capacity == 2 then
      check (contains (← call event) "retained event bindings") "Accepted three bindings in two slots"
    else
      -- Both queued clicks use the same retired decoder. Only binding 2 is free after the first.
      check (contains (← call event) "\"count\":\"2\"") "Lost the first captured click"
      check (contains (← call (release 2)) "\"kind\":\"released\"") "Failed to release binding 2"
      check (contains (← call event) "\"count\":\"3\"") "Lost the second captured click"
      check (contains (← call (release 3)) "\"kind\":\"released\"") "Failed to release binding 3"
    check (contains (← call (release 1)) "\"kind\":\"released\"") "Failed to release the captured binding"
    check (contains (← call event) "stale or unknown") "Released decoder was still live"
    let completed ← call complete
    check (contains completed "\"count\":\"7\"" && contains completed "\"bindingId\":")
      "Effect did not complete with room for the current and next bindings"

private def boundedCommandChecks (binary : Bool) : IO Unit := do
  let effect := { clockEffect with resume := fun completion => match completion with
    | .failure 1 {code := .limit, ..} => pure .increment
    | _ => throw "Expected a limit failure for the first effect" }
  let runtime ← Runtime.create {description with
    maxInputBytes := 128
    maxRetainedBindings := 64
    init := fun initial => pure {model := initial, effects := #[effect]}
    subscriptions := fun _ => (Array.range 32).map fun i =>
      {key := toString i, source := .dom "#increment" "click", decode := fun _ => pure .increment}
  }
  let call := fun (source : String) => do
    if !binary then return ← runtime.dispatch source
    let input ← IO.ofExcept (Packet.encode {source})
    return (← IO.ofExcept (Packet.decode (← runtime.dispatchBytes input))).source
  let init := "{\"version\":2,\"kind\":\"initialize\",\"session\":\"s\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"3\"}"
  check (contains (← call init) "\"bindingId\":\"32\"") "Bounded initialization failed"
  let dispatch := "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"s\",\"payload\":\"increment\"}"
  check (contains (← call dispatch) "\"bindingId\":\"64\"") "Bounded dispatch failed"
  let release := fun (first count : Nat) =>
    let ids := (List.range count).map fun i => LeanWasm.Wire.jsonString (toString (first + i))
    "{\"version\":2,\"kind\":\"release\",\"session\":\"s\",\"bindingIds\":[" ++ String.intercalate "," ids ++ "]}"
  check (contains (← call (release 1 32)) "\"code\":\"input-limit\"") "Oversized release did not report the input limit"
  for i in [:4] do
    check (contains (← call (release (1 + i * 8) 8)) "\"kind\":\"released\"") "Bounded release failed"
  let oversized := "{\"version\":2,\"kind\":\"complete\",\"session\":\"s\",\"completion\":" ++
    Browser.Wire.HostCompletion.encode (.success 1 (.timestamp 7)) ++ "}"
  check (contains (← call oversized) "\"code\":\"input-limit\"") "Oversized completion did not report the input limit"
  let fallback := "{\"version\":2,\"kind\":\"completeLimit\",\"session\":\"s\",\"requestId\":\"1\"}"
  let completed ← call fallback
  check (contains completed "\"count\":\"5\"" && contains completed "\"bindingId\":\"96\"")
    "Bounded failure did not settle the continuation and advance the subscribed frame"
  check (contains (← call fallback) "stale, duplicate, or unknown") "Bounded failure replayed the continuation"

private def errorFrameChecks (binary : Bool) : IO Unit := do
  let limit := 96
  let runtime ← Runtime.create {description with
    maxFrameBytes := limit
    init := fun _ => .error ("".pushn '🙂' 200)
  }
  let init := "{\"version\":2,\"kind\":\"initialize\",\"session\":\"test\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"3\"}"
  let source ← if binary then do
    let input ← IO.ofExcept (Packet.encode {source := init})
    let output ← runtime.dispatchBytes input
    check (output.size ≤ limit) "Binary error exceeded maxFrameBytes"
    pure (← IO.ofExcept (Packet.decode output limit)).source
  else do
    let output ← runtime.dispatch init
    check (output.utf8ByteSize ≤ limit) "Text error exceeded maxFrameBytes"
    pure output
  discard <| IO.ofExcept (LeanWasm.Json.Parser.parse source)
  check (contains source "\"kind\":\"error\"" && contains source "\"code\":\"frame-limit\"")
    "Oversized error did not yield a bounded limit response"
  -- Even the diagnostic for an input rejection may exceed this frame budget.
  for byteLimit in [true, false] do
    let bounded ← Runtime.create {description with
      maxFrameBytes := limit
      maxInputBytes := if byteLimit then 1 else 1024
      maxInputChars := if byteLimit then 1024 else 1
    }
    let rejected ← if binary then do
      let input ← IO.ofExcept (Packet.encode {source := init})
      pure (← IO.ofExcept (Packet.decode (← bounded.dispatchBytes input) limit)).source
    else bounded.dispatch init
    check (rejected.utf8ByteSize ≤ limit && contains rejected "\"code\":\"input-limit\"")
      "A bounded input rejection lost its retry signal"

private def completionErrorChecks (binary : Bool) : IO Unit := do
  let init := "{\"version\":2,\"kind\":\"initialize\",\"session\":\"s\",\"scope\":{\"slot\":1,\"generation\":1},\"payload\":\"3\"}"
  let complete := "{\"version\":2,\"kind\":\"complete\",\"session\":\"s\",\"completion\":" ++
    Browser.Wire.HostCompletion.encode (.success 1 (.timestamp 7)) ++ "}"
  let compact := "{\"version\":2,\"kind\":\"completeLimit\",\"session\":\"s\",\"requestId\":\"1\"}"
  let .complete "s" (.failure 1 {code := .limit, message := "effect completion exceeds the input limit", ..}) ←
      IO.ofExcept (Wire.Command.decode compact 1)
    | throw (IO.userError "Compact completion did not deliver the typed limit failure")
  for limited in [false, true] do
    let effect := {clockEffect with resume := fun _ => throw ("".pushn 'x' 2048)}
    let runtime ← Runtime.create {description with
      maxInputBytes := if limited then 128 else 1024
      maxFrameBytes := 1024
      init := fun initial => pure {model := initial, effects := #[effect]}
    }
    let call := fun (source : String) => do
      if !binary then return ← runtime.dispatch source
      let packet ← IO.ofExcept (Packet.encode {source})
      return (← IO.ofExcept (Packet.decode (← runtime.dispatchBytes packet) 1024)).source
    check (contains (← call init) "\"requestId\":\"1\"") "Missing effect before oversized error"
    if limited then
      check (contains (← call complete) "\"code\":\"input-limit\"") "Input rejection lost its wire code"
    check (contains (← call (if limited then compact else complete)) "\"code\":\"frame-limit\"")
      "An oversized continuation error looked retryable"
    check (contains (← call compact) "stale, duplicate, or unknown") "Oversized error did not consume the continuation"
    let next ← call "{\"version\":2,\"kind\":\"dispatch\",\"session\":\"s\",\"payload\":\"increment\"}"
    check (contains next "\"revision\":\"2\"") "Failed continuation changed the session"

private def fetchStatusChecks : IO Unit := do
  for status in [42, 99, 100, 599, 600, 999] do
    let source := "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\"," ++
      "\"value\":{\"kind\":\"fetchResponseHead\",\"value\":{" ++
      "\"url\":\"\",\"status\":" ++ toString status ++ ",\"statusText\":\"\",\"responseType\":\"basic\",\"headers\":[]}}}"
    let decoded := Browser.Wire.HostCompletion.decode source
    check (decoded.isOk == (100 ≤ status && status ≤ 599)) s!"Incorrect Fetch status validation for {status}"

def testMain : IO Unit := do
  completionErrorChecks false
  completionErrorChecks true
  inputByteChecks
  bindingCapacityChecks false
  bindingCapacityChecks true
  boundedCommandChecks false
  boundedCommandChecks true
  errorFrameChecks false
  errorFrameChecks true
  fetchStatusChecks
  disposalChecks
  controlChecks
  queryChecks
  codecChecks
  binaryFrameChecks
  effectAttachmentChecks
  responseChecks
  wireLimitChecks
  transitionChecks
  subscriptionChecks
  resourceScopeChecks
  fetchOriginChecks
  let runtime ← Application.Runtime.create description
  let initialized ← runtime.dispatch (
    "{\"version\":2,\"kind\":\"initialize\",\"session\":\"test\"," ++
    "\"scope\":{\"slot\":4,\"generation\":2},\"payload\":\"3\"}")
  check (contains initialized "\"kind\":\"frame\"") "initialization did not return a frame"
  check (!contains initialized "maxRetainedBindings") "Legacy initialization received an unknown field"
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
