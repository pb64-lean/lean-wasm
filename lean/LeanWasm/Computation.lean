import LeanWasm.Application

namespace LeanWasm

/-- A named, isolated computation with a typed packet interface. -/
structure Computation (Input Output : Type) where
  name : String
  inputCodec : Application.Codec Input
  outputCodec : Application.Codec Output
  maxPacketBytes : Nat := 8 * 1024 * 1024

namespace Computation

def request (computation : Computation Input Output) (input : Input) : Except String Browser.HostCall := do
  unless Browser.validExtensionName computation.name do throw "Invalid computation name"
  let (source, attachments) ← (computation.inputCodec.encodeBinary input).run #[]
  return .compute computation.name (← Packet.encode {source, attachments} computation.maxPacketBytes)

def result (computation : Computation Input Output) (completion : Browser.HostCompletion) : Except String Output := do
  let bytes ← match completion with
    | .success _ (.bytes bytes) => pure bytes
    | .success _ _ => throw "Computation returned a non-binary result"
    | .failure _ error => throw error.message
  let packet ← Packet.decode bytes computation.maxPacketBytes
  let .object fields ← Json.Parser.parse packet.source | throw "Computation result must be an object"
  match fields.toList with
  | [("kind", .string "success"), ("value", value)] =>
    computation.outputCodec.decodeBinary value.encode packet.attachments
  | [("kind", .string "failure"), ("message", .string message)] => throw message
  | _ => throw "Invalid computation result"

/-- Export this byte dispatcher from a separate Wasm target used only for isolated invocations. -/
def dispatch (computation : Computation Input Output) (run : Input → IO Output)
    (input : ByteArray) : IO ByteArray := do
  let result ← try
    let packet ← IO.ofExcept (Packet.decode input computation.maxPacketBytes)
    let value ← IO.ofExcept (computation.inputCodec.decodeBinary packet.source packet.attachments)
    let output ← run value
    let (encoded, attachments) ← IO.ofExcept ((computation.outputCodec.encodeBinary output).run #[])
    pure (← IO.ofExcept (Packet.encode {
      source := "{\"kind\":\"success\",\"value\":" ++ encoded ++ "}", attachments
    } computation.maxPacketBytes))
  catch error =>
    IO.ofExcept (Packet.encode {
      source := "{\"kind\":\"failure\",\"message\":" ++ Wire.jsonString error.toString ++ "}"
    } computation.maxPacketBytes)
  return result

end Computation
end LeanWasm
