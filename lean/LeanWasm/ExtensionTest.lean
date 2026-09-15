import LeanWasm.Extension

open LeanWasm

def main : IO Unit := do
  let codec := Application.Codec.pair (.array .bytes) .rawJson
  let extension : Extension (Array ByteArray × String) (Array ByteArray × String) := {
    name := "example.binary", input := codec, output := codec
  }
  let chunks := #[ByteArray.mk #[0, 255, 128, 192], ByteArray.empty]
  let value := (chunks, "{\"$binary\":42}")
  let call ← IO.ofExcept (extension.request value)
  let .extension name (.bytes input) := call | throw (IO.userError "Expected binary extension call")
  unless name == extension.name do throw (IO.userError "Extension name changed")
  let packet ← IO.ofExcept (Packet.decode input)
  unless packet.attachments == chunks do throw (IO.userError "Extension bytes were encoded as text")
  let output ← IO.ofExcept (extension.result (.success 1 (.bytes input)))
  unless output == value do throw (IO.userError "Binary extension codec did not roundtrip")
  let request : Browser.HostRequest := {requestId := 1, scope := {slot := 0, generation := 1}, call}
  let outer ← IO.ofExcept (Browser.Wire.HostRequest.encodePacket request)
  unless outer.attachments == #[input] do throw (IO.userError "Extension request lost its packet attachment")
  let text ← IO.ofExcept (Browser.Wire.HostRequest.encode request)
  unless (text.splitOn "\"payloadType\":\"bytes\"").length == 2 do
    throw (IO.userError "Text transport lost the binary extension discriminator")
  let legacy ← IO.ofExcept (Browser.Wire.HostRequest.encode {request with call := .extension "example.text" "λ"})
  unless (legacy.splitOn "payloadType").length == 1 do throw (IO.userError "Text extension wire changed")
  if let .ok _ := extension.result (.success 1 (.text "invalid")) then
    throw (IO.userError "Binary extension accepted a text result")
  if let .ok _ := extension.result (.success 1 (.bytes (ByteArray.mk #[255]))) then
    throw (IO.userError "Binary extension accepted a malformed packet")
  if let .ok _ := {extension with maxPacketBytes := 16}.request value then
    throw (IO.userError "Extension ignored its packet size limit")
