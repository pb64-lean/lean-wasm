import LeanWasm.Protocol
import Lean.Data.Json
import Std.Data.HashMap
import Std.Http.Data

namespace LeanWasm.Conformance

def utf8Sample : String := "Lean λ🙂𐐷"

/-- Exercise Lean's actual `IO` throw/catch path during every target module initialization. -/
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
  uint64Wrapped : UInt64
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

def run : Report :=
  let natExact : Nat := 2 ^ 80 + 12345
  let intExact : Int := -((2 ^ 80 : Nat) : Int) - 54321
  let uint64Wrapped := UInt64.ofNat (2 ^ 64 - 1) + 2
  let originalArray := #[3, 5, 8]
  let alias := originalArray
  let updatedArray := alias.push 13
  let stdHashMap : Std.HashMap String Nat :=
    (Std.HashMap.emptyWithCapacity 4).insert "lean" 4 |>.insert "wasm" 32
  let httpHeaders := Std.Http.Headers.empty.insert! "Content-Type" "application/wasm"
  let usizeWrapped := USize.ofNat (2 ^ System.Platform.numBits - 1) + 1
  {
    natExact
    intExact
    uint64Wrapped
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
  }

def Report.passed (report : Report) : Bool :=
  report.natExact == 1208925819614629174718521 &&
  report.intExact == -1208925819614629174760497 &&
  report.uint64Wrapped == 1 &&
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
  report.usizeWrapped.toNat == 0

private def arrayJson (values : Array Nat) : String :=
  "[" ++ String.intercalate "," (values.toList.map toString) ++ "]"

private def boolJson (value : Bool) : String := if value then "true" else "false"

def Report.encode (report : Report) : String :=
  "{" ++
  "\"natExact\":\"" ++ toString report.natExact ++ "\"," ++
  "\"intExact\":\"" ++ toString report.intExact ++ "\"," ++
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
    ",\"wrapped\":\"" ++ toString report.usizeWrapped.toNat ++ "\"}," ++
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
    Wire.success request.requestId Conformance.encoded
  else
    Wire.failure request.requestId "unsupported operation"

def dispatch (operation : String) : String :=
  (dispatchRequest { requestId := 0, operation }).encode

@[export lean_wasm_lean_abi_version]
def exportedAbiVersion (_ : Unit) : UInt32 := abiVersion

@[export lean_wasm_dispatch]
def exportedDispatch (operation : String) : String := dispatch operation

@[export lean_wasm_conformance]
def exportedConformance (_ : Unit) : String := Conformance.encoded

end LeanWasm
