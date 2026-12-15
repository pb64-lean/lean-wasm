import LeanWasm.Protocol
import Lean.Data.Json
import Std.Data.HashMap
import Std.Http.Data

namespace LeanWasm.Conformance

def utf8Sample : String := "Lean λ🙂𐐷"

/-- The runtime argument prevents constant folding of this representation-sensitive path. -/
@[noinline]
def dropLayoutPrefix (value : String) : String :=
  String.ofList (value.toList.drop 7)

@[noinline]
def byteArrayCases (value : String) : Bool :=
  let source := value.toUTF8.push 0 |>.push 255
  let original := source
  let doubled := source ++ source
  let target := ByteArray.mk #[3, 5, 8]
  let copied := source.copySlice 0 source source.size source.size false
  doubled.data == original.data ++ original.data &&
    copied == doubled && original == (value.toUTF8.push 0 |>.push 255) &&
    (original ++ ByteArray.empty) == original &&
    (ByteArray.empty ++ original) == original &&
    original.extract 0 original.size == original &&
    original.copySlice 0 ByteArray.empty 0 original.size true == original &&
    original.copySlice 0 ByteArray.empty 0 (original.size + 10) false == original &&
    original.copySlice (original.size - 1) target 1 10 true == ByteArray.mk #[3, 255, 8] &&
    original.copySlice (original.size - 1) target 100 1 false == ByteArray.mk #[3, 5, 8, 255] &&
    original.copySlice (original.size + 1) target 0 10 false == target &&
    original.copySlice 0 target 0 0 true == target &&
    target == ByteArray.mk #[3, 5, 8]

initialize verifyIoExceptionHandling : Unit ← do
  let caught : Bool ←
    try
      throw (IO.userError "lean-wasm initialization exception probe")
    catch _ =>
      pure true
  unless caught do
    throw (IO.userError "Lean IO exception handling did not run its handler")

structure Report where
  natExact : Nat
  intExact : Int
  uint8Wrapped : UInt8
  uint16Wrapped : UInt16
  uint32Wrapped : UInt32
  uint64Wrapped : UInt64
  int8Wrapped : Int8
  int16Wrapped : Int16
  int32Wrapped : Int32
  int64Wrapped : Int64
  utf8Bytes : Nat
  utf8Scalars : Nat
  utf8RoundTrip : Bool
  originalArray : Array Nat
  updatedArray : Array Nat
  sharedArrayPreserved : Bool
  closureResult : Nat
  thunkResult : Nat
  mutableRefResult : Nat
  exceptionCatchResult : Nat
  stdHashMapValue : Option Nat
  leanJsonRoundTrip : Bool
  httpMethod : String
  httpVersion : String
  httpHeaderRoundTrip : Bool
  usizeBits : Nat
  usizeWrapped : USize
  isizeWrapped : ISize
  floatResultBits : UInt64
  floatSpecialValues : Bool
  allocationChecksum : Nat
  deriving BEq, Repr

@[noinline]
private def makeAdder (captured : Nat) : Nat → Nat :=
  fun value => captured + value

@[noinline]
private def applyTwice (f : Nat → Nat) (value : Nat) : Nat :=
  f (f value)

private def closureComputation : Nat :=
  applyTwice (makeAdder 40) 1

@[noinline]
private def makeThunk (value : Nat) : Thunk Nat :=
  ⟨fun _ => value * value⟩

private def mutableRefComputation : Nat :=
  runST fun state => do
    let reference ← (ST.mkRef 7 : ST state (ST.Ref state Nat))
    reference.modify (· * 6)
    reference.get

@[noinline]
private def exceptionSource (selector : Nat) : Except String Nat := do
  if selector > 0 then
    throw "typed exception value"
  return selector

private def exceptionCatchComputation : Nat :=
  let result : Except String Nat := do
    try
      exceptionSource 1
    catch message =>
      return message.length
  match result with
  | .ok value => value
  | .error _ => 0

private def leanJsonComputation : Bool :=
  let source := "[\"Lean λ\",9007199254740993,true]"
  match Lean.Json.parse source with
  | .ok value => value.compress == source
  | .error _ => false

@[noinline]
private def floatComputation : UInt64 × Bool :=
  let onePointFive := Float.ofBits 0x3ff8000000000000
  let four := Float.ofBits 0x4010000000000000
  let quarter := Float.ofBits 0x3fd0000000000000
  let nan := Float.ofBits 0x7ff8000000000001
  let infinity := Float.ofBits 0x7ff0000000000000
  let negativeZero := Float.ofBits 0x8000000000000000
  ((onePointFive * four + quarter).toBits,
    nan.isNaN && !nan.isFinite && infinity.isInf && !infinity.isFinite &&
      negativeZero.toBits == 0x8000000000000000)

/-- Rotate the range by a runtime offset so each dispatch allocates it with the same checksum. -/
@[noinline]
private def allocationPressureComputation (offset : Nat) : Nat :=
  let values := (Array.range' offset 65536).map fun value => value % 65536 * 3 + 1
  values.foldl (init := 0) (· + ·)

private def runWithOffset (offset : Nat) : Report :=
  let natExact : Nat := 2 ^ 80 + 12345
  let intExact : Int := -((2 ^ 80 : Nat) : Int) - 54321
  let uint8Wrapped := UInt8.ofNat (2 ^ 8 - 1) + 2
  let uint16Wrapped := UInt16.ofNat (2 ^ 16 - 1) + 2
  let uint32Wrapped := UInt32.ofNat (2 ^ 32 - 1) + 2
  let uint64Wrapped := UInt64.ofNat (2 ^ 64 - 1) + 2
  let int8Wrapped := Int8.ofInt 127 + 1
  let int16Wrapped := Int16.ofInt 32767 + 1
  let int32Wrapped := Int32.ofInt 2147483647 + 1
  let int64Wrapped := Int64.ofInt 9223372036854775807 + 1
  let originalArray := #[3, 5, 8]
  let alias := originalArray
  let updatedArray := alias.push 13
  let stdHashMap : Std.HashMap String Nat :=
    (Std.HashMap.emptyWithCapacity 4).insert "lean" 4 |>.insert "wasm" 32
  let httpHeaders := Std.Http.Headers.empty.insert! "Content-Type" "application/wasm"
  let usizeWrapped := USize.ofNat (2 ^ System.Platform.numBits - 1) + 1
  let isizeWrapped := ISize.ofInt ((2 : Int) ^ (System.Platform.numBits - 1) - 1) + 1
  let (floatResultBits, floatSpecialValues) := floatComputation
  {
    natExact
    intExact
    uint8Wrapped
    uint16Wrapped
    uint32Wrapped
    uint64Wrapped
    int8Wrapped
    int16Wrapped
    int32Wrapped
    int64Wrapped
    utf8Bytes := utf8Sample.utf8ByteSize
    utf8Scalars := utf8Sample.length
    utf8RoundTrip := String.fromUTF8? utf8Sample.toUTF8 == some utf8Sample
    originalArray
    updatedArray
    sharedArrayPreserved := originalArray == #[3, 5, 8] && updatedArray == #[3, 5, 8, 13]
    closureResult := closureComputation
    thunkResult := (makeThunk 12).get
    mutableRefResult := mutableRefComputation
    exceptionCatchResult := exceptionCatchComputation
    stdHashMapValue := stdHashMap["wasm"]?
    leanJsonRoundTrip := leanJsonComputation
    httpMethod := toString Std.Http.Method.post
    httpVersion := toString Std.Http.Version.v11
    httpHeaderRoundTrip :=
      httpHeaders.get? (Std.Http.Header.Name.ofString! "content-type") ==
        some (Std.Http.Header.Value.ofString! "application/wasm")
    usizeBits := System.Platform.numBits
    usizeWrapped
    isizeWrapped
    floatResultBits
    floatSpecialValues
    allocationChecksum := allocationPressureComputation offset
  }

def run : Report := runWithOffset 0

def Report.passed (report : Report) : Bool :=
  report.natExact == 1208925819614629174718521 &&
  report.intExact == -1208925819614629174760497 &&
  report.uint8Wrapped == 1 &&
  report.uint16Wrapped == 1 &&
  report.uint32Wrapped == 1 &&
  report.uint64Wrapped == 1 &&
  report.int8Wrapped.toInt == -128 &&
  report.int16Wrapped.toInt == -32768 &&
  report.int32Wrapped.toInt == -2147483648 &&
  report.int64Wrapped.toInt == -9223372036854775808 &&
  report.utf8Bytes == 15 &&
  report.utf8Scalars == 8 &&
  report.utf8RoundTrip &&
  report.sharedArrayPreserved &&
  report.closureResult == 81 &&
  report.thunkResult == 144 &&
  report.mutableRefResult == 42 &&
  report.exceptionCatchResult == 21 &&
  report.stdHashMapValue == some 32 &&
  report.leanJsonRoundTrip &&
  report.httpMethod == "POST" &&
  report.httpVersion == "HTTP/1.1" &&
  report.httpHeaderRoundTrip &&
  (report.usizeBits == 32 || report.usizeBits == 64) &&
  report.usizeWrapped.toNat == 0 &&
  report.isizeWrapped.toInt == -((2 : Int) ^ (report.usizeBits - 1)) &&
  report.floatResultBits == 0x4019000000000000 &&
  report.floatSpecialValues &&
  report.allocationChecksum == 6442418176

private def arrayJson (values : Array Nat) : String :=
  "[" ++ String.intercalate "," (values.toList.map toString) ++ "]"

private def boolJson (value : Bool) : String := if value then "true" else "false"

def Report.encode (report : Report) : String :=
  "{" ++
  "\"natExact\":\"" ++ toString report.natExact ++ "\"," ++
  "\"intExact\":\"" ++ toString report.intExact ++ "\"," ++
  "\"fixedWidth\":{" ++
    "\"uint8\":\"" ++ toString report.uint8Wrapped ++ "\"," ++
    "\"uint16\":\"" ++ toString report.uint16Wrapped ++ "\"," ++
    "\"uint32\":\"" ++ toString report.uint32Wrapped ++ "\"," ++
    "\"uint64\":\"" ++ toString report.uint64Wrapped ++ "\"," ++
    "\"int8\":\"" ++ toString report.int8Wrapped ++ "\"," ++
    "\"int16\":\"" ++ toString report.int16Wrapped ++ "\"," ++
    "\"int32\":\"" ++ toString report.int32Wrapped ++ "\"," ++
    "\"int64\":\"" ++ toString report.int64Wrapped ++ "\"}," ++
  "\"uint64Wrapped\":\"" ++ toString report.uint64Wrapped ++ "\"," ++
  "\"utf8\":{\"bytes\":" ++ toString report.utf8Bytes ++
    ",\"scalars\":" ++ toString report.utf8Scalars ++
    ",\"roundTrip\":" ++ boolJson report.utf8RoundTrip ++ "}," ++
  "\"arrays\":{\"original\":" ++ arrayJson report.originalArray ++
    ",\"updated\":" ++ arrayJson report.updatedArray ++
    ",\"preserved\":" ++ boolJson report.sharedArrayPreserved ++ "}," ++
  "\"closureResult\":" ++ toString report.closureResult ++ "," ++
  "\"thunkResult\":" ++ toString report.thunkResult ++ "," ++
  "\"mutableRefResult\":" ++ toString report.mutableRefResult ++ "," ++
  "\"exceptionCatchResult\":" ++ toString report.exceptionCatchResult ++ "," ++
  "\"stdHashMapValue\":" ++
    (report.stdHashMapValue.map toString).getD "null" ++ "," ++
  "\"leanJsonRoundTrip\":" ++ boolJson report.leanJsonRoundTrip ++ "," ++
  "\"http\":{\"method\":" ++ LeanWasm.Wire.jsonString report.httpMethod ++
    ",\"version\":" ++ LeanWasm.Wire.jsonString report.httpVersion ++
    ",\"headerRoundTrip\":" ++ boolJson report.httpHeaderRoundTrip ++ "}," ++
  "\"usize\":{\"bits\":" ++ toString report.usizeBits ++
    ",\"wrapped\":\"" ++ toString report.usizeWrapped.toNat ++ "\"," ++
    "\"signedWrapped\":\"" ++ toString report.isizeWrapped ++ "\"}," ++
  "\"float\":{" ++
    "\"resultBits\":\"" ++ toString report.floatResultBits ++ "\"," ++
    "\"specialValues\":" ++ boolJson report.floatSpecialValues ++ "}," ++
  "\"allocationChecksum\":\"" ++ toString report.allocationChecksum ++ "\"," ++
  "\"passed\":" ++ boolJson report.passed ++
  "}"

def encoded : String := run.encode

end LeanWasm.Conformance

namespace LeanWasm

def manifest : String :=
  "{\"name\":\"lean-wasm\",\"runtimeAbi\":" ++ toString abiVersion ++
  ",\"wordBits\":" ++ toString System.Platform.numBits ++
  ",\"profile\":\"application\",\"operations\":[" ++
  Wire.jsonString Wire.manifestOperation ++ "," ++
  Wire.jsonString Wire.conformanceOperation ++ "]}"

def dispatchRequest (request : Wire.Request) : Wire.Response :=
  if request.version != abiVersion then
    Wire.failure request.requestId "unsupported ABI version"
  else if request.operation == Wire.manifestOperation then
    Wire.success request.requestId manifest
  else if request.operation == Wire.conformanceOperation then
    Wire.success request.requestId (Conformance.runWithOffset request.operation.utf8ByteSize).encode
  else
    Wire.failure request.requestId "unsupported operation"

def dispatch (operation : String) : String :=
  if operation.startsWith "layout:" then
    (Wire.success 0 (Wire.jsonString (Conformance.dropLayoutPrefix operation))).encode
  else if operation.startsWith "bytes:" then
    (Wire.success 0 (if Conformance.byteArrayCases operation then "true" else "false")).encode
  else
    (dispatchRequest { requestId := 0, operation }).encode

@[export lean_wasm_lean_abi_version]
def exportedAbiVersion (_ : Unit) : UInt32 := abiVersion

@[export lean_wasm_dispatch]
def exportedDispatch (operation : String) : String := dispatch operation

@[export lean_wasm_conformance]
def exportedConformance (_ : Unit) : String := Conformance.encoded

end LeanWasm
