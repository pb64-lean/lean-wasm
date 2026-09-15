import LeanWasm.Application

namespace LeanWasm

structure Extension (Input Output : Type) where
  name : String
  input : Application.Codec Input
  output : Application.Codec Output
  maxPacketBytes : Nat := 8 * 1024 * 1024

namespace Extension

def request (extension : Extension Input Output) (value : Input) : Except String Browser.HostCall := do
  unless Browser.validExtensionName extension.name do throw "Invalid extension name"
  let (source, attachments) ← (extension.input.encodeBinary value).run #[]
  return .extension extension.name (.bytes (← Packet.encode {source, attachments} extension.maxPacketBytes))

def result (extension : Extension Input Output) (completion : Browser.HostCompletion) : Except String Output := do
  let bytes ← match completion with
    | .success _ (.bytes bytes) => pure bytes
    | .success _ _ => throw "Extension returned a non-binary result"
    | .failure _ error => throw error.message
  let packet ← Packet.decode bytes extension.maxPacketBytes
  extension.output.decodeBinary packet.source packet.attachments

end Extension
end LeanWasm
