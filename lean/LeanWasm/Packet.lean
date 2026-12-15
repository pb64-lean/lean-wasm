import LeanWasm.Json

namespace LeanWasm.Packet

structure Payload where
  source : String
  attachments : Array ByteArray := #[]

private def pushUInt32 (bytes : ByteArray) (value : Nat) : ByteArray :=
  bytes.push value.toUInt8 |>.push (value / 256).toUInt8 |>.push (value / 65536).toUInt8 |>.push (value / 16777216).toUInt8

private def readUInt32 (bytes : ByteArray) (offset : Nat) : Nat :=
  bytes[offset]!.toNat + bytes[offset + 1]!.toNat * 256 +
    bytes[offset + 2]!.toNat * 65536 + bytes[offset + 3]!.toNat * 16777216

/-- Check the exact wire size before committing state or allocating the packet. -/
def Payload.checkSize (payload : Payload) (maximumBytes : Nat) (maximumAttachments : Nat := 4096) :
    Except String Unit := do
  if payload.attachments.size > maximumAttachments then throw "binary packet exceeds its attachment limit"
  let size := 12 + payload.attachments.size * 4 + payload.source.utf8ByteSize +
    payload.attachments.foldl (fun total bytes => total + bytes.size) 0
  if size > maximumBytes || size > 4294967295 then throw "binary packet exceeds its byte limit"

def encode (payload : Payload) (maximumBytes : Nat := 64 * 1024 * 1024)
    (maximumAttachments : Nat := 4096) : Except String ByteArray := do
  payload.checkSize maximumBytes maximumAttachments
  let metadata := payload.source.toUTF8
  let mut output := ByteArray.mk #[76, 87, 80, 1]
  output := pushUInt32 (pushUInt32 output metadata.size) payload.attachments.size
  for bytes in payload.attachments do output := pushUInt32 output bytes.size
  output := output ++ metadata
  for bytes in payload.attachments do output := output ++ bytes
  return output

def decode (input : ByteArray) (maximumBytes : Nat := 64 * 1024 * 1024)
    (maximumAttachments : Nat := 4096) : Except String Payload := do
  if input.size < 12 || input.size > maximumBytes || input.extract 0 4 != ByteArray.mk #[76, 87, 80, 1] then
    throw "invalid binary packet header or size"
  let metadataLength := readUInt32 input 4
  let count := readUInt32 input 8
  if count > maximumAttachments || count * 4 > input.size - 12 then
    throw "invalid binary packet attachment count"
  let mut offset := 12 + count * 4
  if metadataLength > input.size - offset then throw "truncated binary packet metadata"
  let some source := String.fromUTF8? (input.extract offset (offset + metadataLength))
    | throw "packet metadata is not UTF-8"
  offset := offset + metadataLength
  let mut attachments := #[]
  for index in [:count] do
    let size := readUInt32 input (12 + index * 4)
    if size > input.size - offset then throw "truncated binary packet attachment"
    attachments := attachments.push (input.extract offset (offset + size))
    offset := offset + size
  if offset != input.size then throw "binary packet contains trailing bytes"
  return { source, attachments }

/-- Escape ordinary JSON objects that would otherwise be interpreted as packet markers. -/
partial def escapeJson : LeanWasm.Json.Value → LeanWasm.Json.Value
  | .array values => .array (values.map escapeJson)
  | .object members =>
      let encoded := .object (members.map fun (key, value) => (key, escapeJson value))
      if members.size == 1 && members.any (fun member => member.1 == "$binary" || member.1 == "$object") then
        .object #[("$object", encoded)]
      else encoded
  | value => value

/-- Recover ordinary JSON; a byte reference requires a byte-aware codec. -/
partial def plainJson : LeanWasm.Json.Value → Except String LeanWasm.Json.Value
  | .array values => return .array (← values.mapM plainJson)
  | .object members => do
      match members.toList with
      | [("$binary", _)] => throw "Binary data requires a byte-aware codec"
      | [("$object", .object escaped)] =>
          return .object (← escaped.mapM fun (key, value) => return (key, ← plainJson value))
      | [("$object", _)] => throw "Invalid escaped packet object"
      | _ => return .object (← members.mapM fun (key, value) => return (key, ← plainJson value))
  | value => pure value

def reference (index : Nat) : String := "{\"$binary\":" ++ toString index ++ "}"

def bytes (value : LeanWasm.Json.Value) (attachments : Array ByteArray)
    (maximumBytes : Nat := 8 * 1024 * 1024) : Except String ByteArray := do
  let .object members := value | throw "expected binary attachment reference"
  let [("$binary", .number number)] := members.toList | throw "expected binary attachment reference"
  let some index := number.toNat? | throw "invalid binary attachment reference"
  unless toString index == number do throw "invalid binary attachment reference"
  let some bytes := attachments[index]? | throw "binary attachment reference is out of range"
  if bytes.size > maximumBytes then throw "binary attachment exceeds its byte limit"
  return bytes

/-- Check packet markers from custom codecs, skipping the literal keys of escaped objects. -/
partial def validateReferences (value : LeanWasm.Json.Value) (attachments : Array ByteArray) :
    Except String Unit := do
  match value with
  | .array values => for item in values do validateReferences item attachments
  | .object members =>
    match members.toList with
    | [("$binary", _)] => discard (bytes value attachments 4294967295)
    | [("$object", .object escaped)] =>
      for (_, item) in escaped do validateReferences item attachments
    | [("$object", _)] => throw "Invalid escaped packet object"
    | _ => for (_, item) in members do validateReferences item attachments
  | _ => pure ()

end LeanWasm.Packet
