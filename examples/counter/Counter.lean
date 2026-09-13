import LeanWasm.Protocol
import LeanWasm.Conformance
import LeanWasm.Browser
import Std.Data.String.ToInt

/-!
A small browser application whose model remains on the JavaScript side between dispatches. The
versioned `lean-wasm.counter.v1/initialize` operation produces the initial model and view. Later
wire requests are `count|step|command`; commands are `increment`, `decrement`, `reset`, and
`step=N`. Successful responses contain the next model and render-ready text as JSON.
-/

namespace Counter

def protocolVersion : UInt32 := 1

def initializationOperation : String := "lean-wasm.counter.v1/initialize"

def clockRequestOperation : String := "lean-wasm.counter.v1/clock-request"

def clockCompletionOperation : String := "lean-wasm.counter.v1/clock-completion"

def domQueryRequestOperation : String := "lean-wasm.counter.v1/dom-query-request"

def domQueryCompletionOperation : String := "lean-wasm.counter.v1/dom-query-completion"

def domMutationRequestOperation : String := "lean-wasm.counter.v1/dom-mutation-request"

def domMutationCompletionOperation : String := "lean-wasm.counter.v1/dom-mutation-completion"

def maximumStep : Nat := 1000

structure Model where
  count : Int := 0
  step : Nat := 1
  deriving BEq, Repr

def initialModel : Model := {}

inductive Command where
  | increment
  | decrement
  | reset
  | setStep (value : Nat)
  deriving BEq, Repr

structure Request where
  model : Model
  command : Command
  deriving BEq, Repr

structure View where
  countText : String
  summary : String
  canReset : Bool
  deriving BEq, Repr

private def parseStep (value : String) : Except String Nat := do
  let some step := value.toNat?
    | throw s!"invalid step: {value}"
  if step == 0 || step > maximumStep then
    throw s!"step must be between 1 and {maximumStep}"
  return step

def Command.parse (value : String) : Except String Command :=
  match value with
  | "increment" => .ok .increment
  | "decrement" => .ok .decrement
  | "reset" => .ok .reset
  | other =>
    if other.startsWith "step=" then
      .setStep <$> parseStep (other.drop 5).copy
    else
      .error s!"unsupported command: {other}"

def Request.parse (input : String) : Except String Request := do
  let [countText, stepText, commandText] := input.splitOn "|"
    | throw "expected request: count|step|command"
  let some count := countText.toInt?
    | throw s!"invalid count: {countText}"
  let step ← parseStep stepText
  let command ← Command.parse commandText
  return { model := { count, step }, command }

def update (model : Model) : Command → Model
  | .increment => { model with count := model.count + model.step }
  | .decrement => { model with count := model.count - model.step }
  | .reset => { model with count := 0 }
  | .setStep value => { model with step := value }

def view (model : Model) : View := {
  countText := toString model.count
  summary := s!"Count {model.count}; step {model.step}"
  canReset := model.count != 0
}

private def boolJson (value : Bool) : String := if value then "true" else "false"

def encodeSuccess (model : Model) : String :=
  let rendered := view model
  "{" ++
  "\"ok\":true," ++
  "\"protocolVersion\":" ++ toString protocolVersion ++ "," ++
  "\"model\":{" ++
    "\"count\":" ++ LeanWasm.Wire.jsonString (toString model.count) ++ "," ++
    "\"step\":" ++ LeanWasm.Wire.jsonString (toString model.step) ++ "}," ++
  "\"view\":{" ++
    "\"countText\":" ++ LeanWasm.Wire.jsonString rendered.countText ++ "," ++
    "\"summary\":" ++ LeanWasm.Wire.jsonString rendered.summary ++ "," ++
    "\"canReset\":" ++ boolJson rendered.canReset ++ "}" ++
  "}"

def encodeFailure (message : String) : String :=
  "{\"ok\":false,\"protocolVersion\":" ++ toString protocolVersion ++
  ",\"error\":" ++ LeanWasm.Wire.jsonString message ++ "}"

private def parseScopePart (label value : String) : Except String UInt32 := do
  let some parsed := value.toNat?
    | throw s!"invalid host scope {label}: {value}"
  if parsed > 4294967295 then
    throw s!"host scope {label} is outside UInt32 range"
  return parsed.toUInt32

def encodeClockRequest (input : String) : String :=
  match input.splitOn "|" with
  | [slotText, generationText] =>
    match parseScopePart "slot" slotText, parseScopePart "generation" generationText with
    | .ok slot, .ok generation =>
      match LeanWasm.Browser.Wire.HostRequest.encode {
        requestId := 1
        scope := { slot, generation }
        call := .monotonicNanos
      } with
      | .ok encoded => encoded
      | .error message => encodeFailure message
    | .error message, _ | _, .error message => encodeFailure message
  | _ => encodeFailure "expected host scope: slot|generation"

def encodeClockCompletion (input : String) : String :=
  match LeanWasm.Browser.Wire.HostCompletion.decode input with
  | .ok (.success 1 (.timestamp nanoseconds)) =>
    "{\"ok\":true,\"protocolVersion\":" ++ toString protocolVersion ++
      ",\"requestId\":\"1\",\"nanoseconds\":\"" ++ toString nanoseconds ++ "\"}"
  | .ok (.success requestId _) =>
    encodeFailure s!"unexpected host value for request {requestId}"
  | .ok (.failure requestId error) =>
    encodeFailure s!"host request {requestId} failed: {error.message}"
  | .error message => encodeFailure s!"invalid host completion: {message}"

def encodeDomQueryRequest (input : String) : String :=
  match input.splitOn "|" with
  | [slotText, generationText] =>
    match parseScopePart "slot" slotText, parseScopePart "generation" generationText with
    | .ok slot, .ok generation =>
      match LeanWasm.Browser.Wire.HostRequest.encode {
        requestId := 2
        scope := { slot, generation }
        call := .domQuery "#host-bridge"
      } with
      | .ok encoded => encoded
      | .error message => encodeFailure message
    | .error message, _ | _, .error message => encodeFailure message
  | _ => encodeFailure "expected host scope: slot|generation"

def encodeDomQueryCompletion (input : String) : String :=
  match LeanWasm.Browser.Wire.HostCompletion.decode input with
  | .ok (.success 2 (.handle handle)) =>
    "{\"ok\":true,\"protocolVersion\":" ++ toString protocolVersion ++
      ",\"requestId\":\"2\",\"handle\":{\"slot\":" ++ toString handle.slot ++
      ",\"generation\":" ++ toString handle.generation ++ "}}"
  | .ok (.success requestId _) =>
    encodeFailure s!"unexpected host value for request {requestId}"
  | .ok (.failure requestId error) =>
    encodeFailure s!"host request {requestId} failed: {error.message}"
  | .error message => encodeFailure s!"invalid host completion: {message}"

private def parseDomMutation (input : String) : Except String (LeanWasm.Browser.Scope ×
    LeanWasm.Browser.Handle) := do
  let [scopeSlotText, scopeGenerationText, handleSlotText, handleGenerationText] :=
      input.splitOn "|"
    | throw "expected scope and DOM handle: scopeSlot|scopeGeneration|handleSlot|handleGeneration"
  let scopeSlot ← parseScopePart "slot" scopeSlotText
  let scopeGeneration ← parseScopePart "generation" scopeGenerationText
  let handleSlot ← parseScopePart "DOM handle slot" handleSlotText
  let handleGeneration ← parseScopePart "DOM handle generation" handleGenerationText
  return (
    { slot := scopeSlot, generation := scopeGeneration },
    { slot := handleSlot, generation := handleGeneration }
  )

def encodeDomMutationRequest (input : String) : String :=
  match parseDomMutation input with
  | .ok (scope, handle) =>
    match LeanWasm.Browser.Wire.HostRequest.encode {
      requestId := 3
      scope
      call := .domCall handle (.setText "Lean + DOM round trip passed")
    } with
    | .ok encoded => encoded
    | .error message => encodeFailure message
  | .error message => encodeFailure message

def encodeDomMutationCompletion (input : String) : String :=
  match LeanWasm.Browser.Wire.HostCompletion.decode input with
  | .ok (.success 3 .unit) =>
    "{\"ok\":true,\"protocolVersion\":" ++ toString protocolVersion ++
      ",\"requestId\":\"3\"}"
  | .ok (.success requestId _) =>
    encodeFailure s!"unexpected host value for request {requestId}"
  | .ok (.failure requestId error) =>
    encodeFailure s!"host request {requestId} failed: {error.message}"
  | .error message => encodeFailure s!"invalid host completion: {message}"

def dispatch (input : String) : String :=
  if input == LeanWasm.Wire.conformanceOperation then
    LeanWasm.Conformance.encoded
  else if input == initializationOperation then
    encodeSuccess initialModel
  else if input.startsWith (clockRequestOperation ++ "|") then
    encodeClockRequest (input.drop (clockRequestOperation.length + 1)).copy
  else if input.startsWith (clockCompletionOperation ++ "|") then
    encodeClockCompletion (input.drop (clockCompletionOperation.length + 1)).copy
  else if input.startsWith (domQueryRequestOperation ++ "|") then
    encodeDomQueryRequest (input.drop (domQueryRequestOperation.length + 1)).copy
  else if input.startsWith (domQueryCompletionOperation ++ "|") then
    encodeDomQueryCompletion (input.drop (domQueryCompletionOperation.length + 1)).copy
  else if input.startsWith (domMutationRequestOperation ++ "|") then
    encodeDomMutationRequest (input.drop (domMutationRequestOperation.length + 1)).copy
  else if input.startsWith (domMutationCompletionOperation ++ "|") then
    encodeDomMutationCompletion (input.drop (domMutationCompletionOperation.length + 1)).copy
  else
    match Request.parse input with
    | .ok request => encodeSuccess (update request.model request.command)
    | .error message => encodeFailure message

@[export lean_wasm_counter_dispatch]
def exportedDispatch (input : String) : String := dispatch input

end Counter
