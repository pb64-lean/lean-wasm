import LeanWasm.Application
import LeanWasm.Computation
import LeanWasm.Extension

namespace LeanWasm.Conformance.Application

private partial def spin (value : UInt64) : UInt64 := spin (value + 1)

private def fetch : LeanWasm.Browser.FetchRequest := {
  url := "https://example.test"
  request := { line := { method := .get, version := .v11 }, body := .buffered ByteArray.empty }
}

private def invalidFetch (message : String) : Except String LeanWasm.Browser.HostCall := do
  match message with
  | "long-origin" => return .fetch {fetch with originPolicy := .allowed #["".pushn 'a' 1048577]}
  | "empty-url" => return .fetch {fetch with url := ""}
  | "many-headers" =>
    let mut headers := Std.Http.Headers.empty
    for i in [:257] do headers := headers.insert! s!"x-{i}" "a"
    return .fetch {fetch with request.line.headers := headers}
  | "large-read" => return .fetchRead ⟨1, 1⟩ 8388609
  | _ => throw "unknown message"

private def description : LeanWasm.Application.Description
    (Nat × Array LeanWasm.Application.ResourceScope) Bool String Nat Unit where
  initCodec := .json Bool
  messageCodec := .json String
  viewCodec := .json Nat
  outputCodec := .unit
  init reject := if reject then .error "requested initialization failure" else .ok (.pure (0, #[]))
  update model message := match message with
    | "increment" => .ok (.pure (model.1 + 1, #[]))
    | "oversized-result" | "oversized-failure" => .ok {model, effects := #[{
        key := "large", call := .extension "large" (.text "")
        resume := fun completion => match message, completion with
          | "oversized-result", .failure _ {code := .limit, ..} => .ok "increment"
          | "oversized-failure", .failure _ {code := .network, message := reason} =>
            if !reason.isEmpty && reason.length ≤ 1048576 then .ok "increment"
            else .error "Expected a shortened network error"
          | _, _ => .error "Unexpected large effect completion"
      }]}
    | "oversized-headers" | "oversized-header-value" | "sparse-headers" => .ok {model, effects := #[{
        key := "fetch", call := .fetch {fetch with url := s!"{fetch.url}/{message}"}
        resume := fun completion => match completion with
          | .failure _ err =>
            let expected := if message == "sparse-headers" then .hostException else .limit
            if err.code == expected then .ok "increment" else .error "Unexpected Fetch error"
          | _ => .error "Expected a rejected Fetch response"
      }]}
    | "hang" => .ok (.pure ((spin 0).toNat, #[]))
    | "long-key" => .ok (.pure (42, #[{key := "".pushn '🙂' 129}]))
    | _ => return {model := (42, #[]), effects := #[{
        key := "fetch", call := ← invalidFetch message, resume := fun _ => .error "unexpected Fetch"
      }]}
  view model := .ok model.1
  resourceScopes := Prod.snd

initialize dispatcher : IO.Ref (Option LeanWasm.Application.Dispatcher) ← IO.mkRef none

initialize dispatcherReady : Unit ← do
  dispatcher.set (some (← LeanWasm.Application.Runtime.createDispatcher description))

@[export lean_wasm_application_conformance_dispatch]
def dispatch (source : String) : IO String := do
  let some current ← dispatcher.get | throw (IO.userError "The application runtime is unavailable")
  current.dispatch source

end LeanWasm.Conformance.Application

namespace LeanWasm.Conformance.Application

@[export lean_wasm_application_conformance_bytes]
def dispatchBytes (source : ByteArray) : IO ByteArray := do
  let some current ← dispatcher.get | throw (IO.userError "The application runtime is unavailable")
  current.dispatchBytes source

@[export lean_wasm_byte_array_echo]
def echoBytes (source : ByteArray) : ByteArray := source

private def binaryDescription : LeanWasm.Application.Description Nat Unit ByteArray Nat Unit where
  initCodec := .unit
  messageCodec := {encode := fun _ => "null", decode := fun _ => .error "Use the typed completion"}
  viewCodec := .json Nat
  outputCodec := .unit
  init _ := .ok {model := 0, effects := #[{
    key := "read"
    call := .randomBytes (1024 * 1024)
    resume := fun completion => match completion with
      | .success _ (.bytes bytes) => .ok bytes
      | _ => .error "Expected random bytes"
  }]}
  update model bytes := if bytes.isEmpty then .ok (.pure model) else .ok {
    model := bytes.size
    effects := #[{
      key := "write"
      call := .writeFile "/bytes.bin" bytes
      resume := fun completion => match completion with
        | .success _ .unit => .ok ByteArray.empty
        | _ => .error "Expected file write completion"
    }]
  }
  view := .ok

initialize binaryDispatcher : IO.Ref (Option LeanWasm.Application.Dispatcher) ← IO.mkRef none
initialize binaryDispatcherReady : Unit ← do
  binaryDispatcher.set (some (← LeanWasm.Application.Runtime.createDispatcher binaryDescription))

@[export lean_wasm_binary_application_dispatch]
def dispatchBinaryApplication (source : ByteArray) : IO ByteArray := do
  let some current ← binaryDispatcher.get | throw (IO.userError "The binary application runtime is unavailable")
  current.dispatchBytes source

private structure Payload where
  chunks : Array (Option (ByteArray × String))
  metadata : String

private def payloadCodec : LeanWasm.Application.Codec Payload :=
  (LeanWasm.Application.Codec.pair
    (.array (.option (.pair .bytes (.json String)))) .rawJson).map
    (fun value => pure ⟨value.1, value.2⟩) (fun value => (value.chunks, value.metadata))

private def codecDescription : LeanWasm.Application.Description Payload Payload Payload Payload Payload where
  initCodec := payloadCodec
  messageCodec := payloadCodec
  viewCodec := payloadCodec
  outputCodec := payloadCodec
  init value := .ok {model := value, outputs := #[value]}
  update _ value := .ok {model := value, outputs := #[value]}
  view := .ok

initialize codecDispatcher : IO.Ref (Option LeanWasm.Application.Dispatcher) ← IO.mkRef none
initialize codecDispatcherReady : Unit ← do
  codecDispatcher.set (some (← LeanWasm.Application.Runtime.createDispatcher codecDescription))

@[export lean_wasm_codec_application_dispatch]
def dispatchCodecApplication (source : ByteArray) : IO ByteArray := do
  let some current ← codecDispatcher.get | throw (IO.userError "The codec application runtime is unavailable")
  current.dispatchBytes source

private def binaryExtension : LeanWasm.Extension Payload Payload := {
  name := "example.binary", input := payloadCodec, output := payloadCodec
}

private def extensionDescription : LeanWasm.Application.Description Payload Payload Payload Payload Payload := {
  codecDescription with
  init := fun value => return {model := value, effects := #[{
    key := "extension", call := ← binaryExtension.request value, resume := binaryExtension.result
  }]}
}

initialize extensionDispatcher : IO.Ref (Option LeanWasm.Application.Dispatcher) ← IO.mkRef none
initialize extensionDispatcherReady : Unit ← do
  extensionDispatcher.set (some (← LeanWasm.Application.Runtime.createDispatcher extensionDescription))

@[export lean_wasm_extension_application_dispatch]
def dispatchExtensionApplication (source : ByteArray) : IO ByteArray := do
  let some current ← extensionDispatcher.get | throw (IO.userError "The extension application runtime is unavailable")
  current.dispatchBytes source

private def computation : LeanWasm.Computation Bool Nat := {
  name := "example.compute", inputCodec := .json Bool, outputCodec := .json Nat
}

@[export lean_wasm_isolated_computation]
def compute (source : ByteArray) : IO ByteArray :=
  computation.dispatch (fun hang => pure (if hang then (spin 0).toNat else 42)) source

private def computeEffect (hang : Bool) : Except String (LeanWasm.Application.Effect String) := do
  return {
    key := "cpu", call := ← computation.request hang
    resume := fun completion => do
      let result ← computation.result completion
      if result == 42 then pure "done" else throw "Unexpected computation result"
  }

private def computationDescription : LeanWasm.Application.Description Nat Unit String Nat Unit where
  initCodec := .unit
  messageCodec := .json String
  viewCodec := .json Nat
  outputCodec := .unit
  init _ := .ok (.pure 5)
  update model message := match message with
    | "start" => return {model, effects := #[← computeEffect true]}
    | "quick" => return {model, effects := #[← computeEffect false]}
    | "cancel" => return {model, cancelEffects := #["cpu"]}
    | "increment" | "done" => return .pure (model + 1)
    | _ => throw "Unknown computation application message"
  view := .ok

initialize computationDispatcher : IO.Ref (Option LeanWasm.Application.Dispatcher) ← IO.mkRef none
initialize computationDispatcherReady : Unit ← do
  computationDispatcher.set (some (← LeanWasm.Application.Runtime.createDispatcher computationDescription))

@[export lean_wasm_computation_application]
def dispatchComputationApplication (source : ByteArray) : IO ByteArray := do
  let some current ← computationDispatcher.get | throw (IO.userError "The computation application runtime is unavailable")
  current.dispatchBytes source

end LeanWasm.Conformance.Application
