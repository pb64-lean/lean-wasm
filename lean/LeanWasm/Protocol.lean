namespace LeanWasm

/-- Version of the JavaScript/WebAssembly boundary exposed by this package. -/
def abiVersion : UInt32 := 1

namespace Wire

/-- A request before it is lowered to the single-string foreign interface. -/
structure Request where
  version : UInt32 := abiVersion
  requestId : UInt64
  operation : String
  payload : String := "null"
  deriving BEq, Repr

/-- A response payload is already encoded JSON so callers can preserve exact integers. -/
structure Response where
  version : UInt32 := abiVersion
  requestId : UInt64
  ok : Bool
  payload : String := "null"
  error : String := ""
  deriving BEq, Repr

def manifestOperation : String := "lean-wasm.v1/manifest"

def conformanceOperation : String := "lean-wasm.v1/conformance"

def success (requestId : UInt64) (payload : String) : Response :=
  { requestId, ok := true, payload }

def failure (requestId : UInt64) (error : String) : Response :=
  { requestId, ok := false, error }

private def hexDigit (n : Nat) : Char :=
  if n < 10 then Char.ofNat ('0'.toNat + n) else Char.ofNat ('a'.toNat + n - 10)

private def hex4 (n : Nat) : String :=
  String.ofList [
    hexDigit ((n / 4096) % 16),
    hexDigit ((n / 256) % 16),
    hexDigit ((n / 16) % 16),
    hexDigit (n % 16)
  ]

private def escapeChar (c : Char) : String :=
  match c with
  | '"' => "\\\""
  | '\\' => "\\\\"
  | '<' => "\\u003c"
  | '>' => "\\u003e"
  | '&' => "\\u0026"
  | '\'' => "\\u0027"
  | '\n' => "\\n"
  | '\r' => "\\r"
  | '\t' => "\\t"
  | c => if c.toNat < 32 then "\\u" ++ hex4 c.toNat else String.singleton c

/-- Encode a Lean string as JSON, escaping HTML-significant characters for safe embedding. -/
def jsonString (value : String) : String :=
  "\"" ++ value.toList.foldl (fun out c => out ++ escapeChar c) "" ++ "\""

def Response.encode (response : Response) : String :=
  let head :=
    "{\"version\":" ++ toString response.version ++
    ",\"requestId\":\"" ++ toString response.requestId ++ "\",\"ok\":"
  if response.ok then
    head ++ "true,\"payload\":" ++ response.payload ++ "}"
  else
    head ++ "false,\"error\":" ++ jsonString response.error ++ "}"

end Wire

end LeanWasm
