import LeanWasm.Protocol
import LeanWasm.Json
import LeanWasm.Packet
import Std.Http.Data

namespace LeanWasm.Browser

inductive Capability where
  | console
  | monotonicClock
  | timer
  | fetch
  | webSocket
  | storage
  | random
  | worker
  | virtualFileSystem
  | files
  | dom
  | extension (name : String)
  | computation (name : String)
  deriving BEq, DecidableEq, Repr

def Capability.wireName : Capability → String
  | .console => "console"
  | .monotonicClock => "monotonic-clock"
  | .timer => "timer"
  | .fetch => "fetch"
  | .webSocket => "websocket"
  | .storage => "storage"
  | .random => "random"
  | .worker => "worker"
  | .virtualFileSystem => "virtual-filesystem"
  | .files => "files"
  | .dom => "dom"
  | .extension name => "extension:" ++ name
  | .computation name => "computation:" ++ name

structure CapabilitySet where
  values : Array Capability := #[]
  deriving BEq, Repr

def CapabilitySet.supports (set : CapabilitySet) (capability : Capability) : Bool :=
  set.values.any (· == capability)

def validExtensionName (name : String) : Bool :=
  let alpha := fun c => ('a' ≤ c && c ≤ 'z') || ('A' ≤ c && c ≤ 'Z')
  !name.isEmpty && name.length ≤ 128 && name.toList.head?.any alpha &&
    name.toList.all (fun c => alpha c || ('0' ≤ c && c ≤ '9') ||
      c == '_' || c == '.' || c == '-')

/-- A generation prevents a stale JavaScript handle from naming a reused slot. -/
structure Handle where
  slot : UInt32
  generation : UInt32
  deriving BEq, DecidableEq, Repr

structure Scope where
  slot : UInt32
  generation : UInt32
  deriving BEq, DecidableEq, Repr

inductive ResourceKind where
  | callback
  | timer
  | fetch
  | worker
  | file
  | domNode
  | hostObject
  deriving BEq, DecidableEq, Repr

structure RetainedResource where
  scope : Scope
  handle : Handle
  kind : ResourceKind
  deriving BEq, Repr

inductive ConsoleLevel where
  | debug
  | info
  | warning
  | error
  deriving BEq, DecidableEq, Repr

inductive FetchCancellation where
  | abort
  deriving BEq, DecidableEq, Repr

inductive FetchRetryMode where
  | never
  | read
  | keyed
  deriving BEq, DecidableEq, Repr

inductive FetchAuthentication where
  | anonymous
  | required (permission : String)
  deriving BEq, Repr

inductive FetchCredentials where
  | omit
  | sameOrigin
  | include
  deriving BEq, DecidableEq, Repr

inductive FetchRedirect where
  | follow
  | error
  | manual
  deriving BEq, DecidableEq, Repr

inductive FetchOriginPolicy where
  | sameOrigin
  | allowed (origins : Array String)
  | any
  deriving BEq, Repr

inductive FetchBody where
  | buffered (bytes : ByteArray)
  | stream (expectedBytes : Option UInt64 := none)

structure FetchLimits where
  requestBytes : UInt64 := 8 * 1024 * 1024
  responseBytes : UInt64 := 8 * 1024 * 1024
  headerBytes : UInt64 := 65536
  deriving BEq, Repr

/--
The deadline covers all attempts. `.read` requires GET, HEAD, or OPTIONS; `.keyed` requires a
non-read method and one valid `Idempotency-Key`. Only transport failures are retried.
-/
structure FetchPolicy where
  timeoutMs : UInt64
  cancellation : FetchCancellation := .abort
  retry : FetchRetryMode := .never
  attempts : UInt32 := 1
  deriving BEq, Repr

/--
`url` is authoritative over the request target, and process-local `extensions` are omitted. `.v11`
is a compatibility sentinel because Fetch selects the transport protocol. With no policy, the host
uses one attempt and no provider deadline.
-/
structure FetchRequest where
  url : String
  request : Std.Http.Request FetchBody
  method : Option String := none
  authentication : FetchAuthentication := .anonymous
  credentials : FetchCredentials := .omit
  redirect : FetchRedirect := .error
  originPolicy : FetchOriginPolicy := .sameOrigin
  limits : FetchLimits := {}
  policy : Option FetchPolicy := none

def FetchRequest.methodName (request : FetchRequest) : String :=
  request.method.getD (toString request.request.line.method)

inductive FetchResponseType where
  | basic
  | cors
  | default
  | error
  | opaque
  | opaqueRedirect
  deriving BEq, DecidableEq, Repr

inductive FetchStatus where
  | filtered
  | http (value : Std.Http.Status)
  deriving BEq, Repr

structure FetchResponseHead where
  url : String
  status : FetchStatus
  statusText : String := ""
  responseType : FetchResponseType
  headers : Std.Http.Headers := .empty

structure FetchResponse extends FetchResponseHead where
  body : ByteArray

def FetchResponse.toHttpResponse? (response : FetchResponse) (version : Std.Http.Version) :
    Option (Std.Http.Response ByteArray) :=
  match response.status with
  | .filtered => none
  | .http status => some {
      line := { status, version, headers := response.headers }
      body := response.body
    }

inductive StorageArea where
  | session
  | local
  deriving BEq, DecidableEq, Repr

structure DomSelectionPoint where
  path : Array Nat := #[]
  offset : Nat
  deriving BEq, Repr

structure DomSelection where
  anchor : DomSelectionPoint
  focus : DomSelectionPoint
  deriving BEq, Repr

inductive DomOperation where
  | setText (value : String)
  | setAttribute (name value : String)
  | appendChild (child : Handle)
  | remove
  | release
  | read (name : String)
  | write (name value : String)
  | invoke (name arguments : String)
  | getSelection
  | setSelection (selection : DomSelection)
  deriving BEq, Repr

inductive SocketData where
  | text (value : String)
  | bytes (value : ByteArray)

inductive ExtensionPayload where
  | text (value : String)
  | bytes (value : ByteArray)

instance : Coe String ExtensionPayload := ⟨ExtensionPayload.text⟩
instance : Coe ByteArray ExtensionPayload := ⟨ExtensionPayload.bytes⟩

inductive HostCall where
  | consoleWrite (level : ConsoleLevel) (message : String)
  | monotonicNanos
  | sleep (milliseconds : UInt64)
  | fetch (request : FetchRequest)
  | fetchOpen (request : FetchRequest)
  | fetchWrite (transaction : Handle) (chunk : ByteArray)
  | fetchFinish (transaction : Handle)
  | fetchRead (transaction : Handle) (maximumBytes : UInt64)
  | fetchClose (transaction : Handle)
  | webSocketSend (socket : Handle) (data : SocketData)
  | webSocketClose (socket : Handle) (code : UInt16 := 1000) (reason : String := "")
  | storageGet (area : StorageArea) (key : String)
  | storageSet (area : StorageArea) (key value : String)
  | storageRemove (area : StorageArea) (key : String)
  | randomBytes (count : Nat)
  | compute (name : String) (payload : ByteArray)
  | workerCall (worker : Handle) (payload : ByteArray)
  | readFile (path : String)
  | writeFile (path : String) (contents : ByteArray)
  | removeFile (path : String)
  | fileRead (file : Handle) (offset maximumBytes : UInt64)
  | fileRelease (file : Handle)
  /-- Returns `.handle` for a match and `.unit` when no element matches. -/
  | domQuery (selector : String)
  /-- Creates a detached element and returns its scope-owned `.handle`. -/
  | domCreate (tagName : String)
  | domCall (target : Handle) (operation : DomOperation)
  | extension (name : String) (payload : ExtensionPayload)

def HostCall.capability : HostCall → Capability
  | .consoleWrite _ _ => .console
  | .monotonicNanos => .monotonicClock
  | .sleep _ => .timer
  | .fetch _ | .fetchOpen _ | .fetchWrite _ _ | .fetchFinish _ | .fetchRead _ _ |
      .fetchClose _ => .fetch
  | .webSocketSend .. | .webSocketClose .. => .webSocket
  | .storageGet _ _ | .storageSet _ _ _ | .storageRemove _ _ => .storage
  | .randomBytes _ => .random
  | .compute name _ => .computation name
  | .workerCall _ _ => .worker
  | .readFile _ | .writeFile _ _ | .removeFile _ => .virtualFileSystem
  | .fileRead .. | .fileRelease _ => .files
  | .domQuery _ | .domCreate _ | .domCall _ _ => .dom
  | .extension name _ => .extension name

structure HostRequest where
  requestId : UInt64
  scope : Scope
  call : HostCall

inductive HostValue where
  | unit
  | text (value : String)
  | bytes (value : ByteArray)
  | timestamp (nanoseconds : UInt64)
  | fetchResponse (value : FetchResponse)
  | fetchResponseHead (value : FetchResponseHead)
  | handle (value : Handle)

inductive HostErrorCode where
  | malformed
  | unavailable
  | invalidHandle
  | disposed
  | cancelled
  | timeout
  | network
  | limit
  | hostException
  deriving BEq, DecidableEq, Repr

structure HostError where
  code : HostErrorCode
  message : String
  deriving BEq, Repr

inductive HostCompletion where
  | success (requestId : UInt64) (value : HostValue)
  | failure (requestId : UInt64) (error : HostError)

namespace Wire

def version : UInt32 := 2

-- host-protocol.mts counts Unicode scalars, including for individual Fetch origins.
private def maxTextScalars : Nat := 1024 * 1024
private def maxBinaryBytes : Nat := 8 * 1024 * 1024
private def maxHeaders : Nat := 256

private def checkText (value label : String) (maximum := maxTextScalars) (allowEmpty := true) :
    Except String Unit := do
  if value.length > maximum || (!allowEmpty && value.isEmpty) then
    throw s!"{label} has an invalid length"

private def checkBinary (bytes : ByteArray) : Except String Unit := do
  if bytes.size > maxBinaryBytes then throw "host binary value exceeds its byte limit"

private def handleJson (handle : Handle) : String :=
  "{\"slot\":" ++ toString handle.slot ++
  ",\"generation\":" ++ toString handle.generation ++ "}"

private def scopeJson (scope : Scope) : String :=
  "{\"slot\":" ++ toString scope.slot ++
  ",\"generation\":" ++ toString scope.generation ++ "}"

private def base64Alphabet : Array Char :=
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".toList.toArray

private def base64Digit (value : Nat) : Char :=
  base64Alphabet[value % 64]!

/-- RFC 4648 base64url without padding, used for byte strings in the host protocol. -/
def base64Url (bytes : ByteArray) : String := Id.run do
  let mut output := ""
  let mut index := 0
  while index < bytes.size do
    let first := bytes[index]!.toNat
    let hasSecond := index + 1 < bytes.size
    let hasThird := index + 2 < bytes.size
    let second := if hasSecond then bytes[index + 1]!.toNat else 0
    let third := if hasThird then bytes[index + 2]!.toNat else 0
    output := output.push (base64Digit (first / 4))
    output := output.push (base64Digit ((first % 4) * 16 + second / 16))
    if hasSecond then
      output := output.push (base64Digit ((second % 16) * 4 + third / 64))
    if hasThird then
      output := output.push (base64Digit (third % 64))
    index := index + 3
  return output

private def base64Value? (character : Char) : Option Nat :=
  if 'A' ≤ character && character ≤ 'Z' then
    some (character.val - 'A'.val).toNat
  else if 'a' ≤ character && character ≤ 'z' then
    some ((character.val - 'a'.val).toNat + 26)
  else if '0' ≤ character && character ≤ '9' then
    some ((character.val - '0'.val).toNat + 52)
  else if character == '-' then
    some 62
  else if character == '_' then
    some 63
  else
    none

/-- Decode canonical RFC 4648 base64url without padding, with a pre-allocation byte limit. -/
def decodeBase64Url (encoded : String) (maximumBytes : Nat := 8 * 1024 * 1024) :
    Except String ByteArray := do
  if encoded.length % 4 == 1 then
    throw "base64url value has an invalid length"
  let decodedSize := encoded.length * 6 / 8
  if decodedSize > maximumBytes then
    throw s!"base64url value exceeds {maximumBytes} decoded bytes"
  let mut output := ByteArray.mk #[]
  let mut accumulator := 0
  let mut bits := 0
  for character in encoded.toList do
    let some value := base64Value? character
      | throw "base64url value contains an invalid character"
    accumulator := accumulator * 64 + value
    bits := bits + 6
    if bits ≥ 8 then
      bits := bits - 8
      output := output.push ((accumulator / (2 ^ bits)) % 256).toUInt8
      accumulator := accumulator % (2 ^ bits)
  if accumulator != 0 || base64Url output != encoded then
    throw "base64url value is not canonical"
  return output

private def headerJson (header : Std.Http.Header.Name × Std.Http.Header.Value) : String :=
  "{\"name\":" ++ LeanWasm.Wire.jsonString (toString header.1) ++
  ",\"value\":" ++ LeanWasm.Wire.jsonString (toString header.2) ++ "}"

private def fetchCancellationName : FetchCancellation → String
  | .abort => "abort"

private def fetchRetryName : FetchRetryMode → String
  | .never => "never"
  | .read => "read"
  | .keyed => "keyed"

private def fetchCredentialsName : FetchCredentials → String
  | .omit => "omit"
  | .sameOrigin => "same-origin"
  | .include => "include"

private def fetchRedirectName : FetchRedirect → String
  | .follow => "follow"
  | .error => "error"
  | .manual => "manual"

private def fetchAuthenticationJson : FetchAuthentication → String
  | .anonymous => "{\"kind\":\"anonymous\"}"
  | .required permission =>
      "{\"kind\":\"required\",\"permission\":" ++ LeanWasm.Wire.jsonString permission ++ "}"

private def fetchOriginPolicyJson : FetchOriginPolicy → String
  | .sameOrigin => "{\"kind\":\"same-origin\"}"
  | .allowed origins =>
      "{\"kind\":\"allowed\",\"origins\":[" ++
        String.intercalate "," (origins.toList.map LeanWasm.Wire.jsonString) ++ "]}"
  | .any => "{\"kind\":\"any\"}"

private abbrev BinaryEncoder := ByteArray → StateM (Array ByteArray) String

private def textBytes : BinaryEncoder := fun bytes => pure (LeanWasm.Wire.jsonString (base64Url bytes))

private def packetBytes : BinaryEncoder := fun bytes => do
  let index := (← get).size
  modify (·.push bytes)
  return LeanWasm.Packet.reference index

private def fetchBodyJson (binary : BinaryEncoder) : FetchBody → StateM (Array ByteArray) String
  | .buffered bytes => do
      return "{\"kind\":\"buffered\",\"bytes\":" ++ (← binary bytes) ++ "}"
  | .stream expectedBytes =>
      pure ("{\"kind\":\"stream\",\"expectedBytes\":" ++
        (expectedBytes.map (fun value => "\"" ++ toString value ++ "\"")).getD "null" ++ "}")

private def fetchLimitsJson (limits : FetchLimits) : String :=
  "{\"requestBytes\":\"" ++ toString limits.requestBytes ++
    "\",\"responseBytes\":\"" ++ toString limits.responseBytes ++
    "\",\"headerBytes\":\"" ++ toString limits.headerBytes ++ "\"}"

private def fetchPolicyJson (policy : FetchPolicy) : String :=
  "{\"timeoutMs\":\"" ++ toString policy.timeoutMs ++
  "\",\"cancellation\":\"" ++ fetchCancellationName policy.cancellation ++
  "\",\"retry\":\"" ++ fetchRetryName policy.retry ++
  "\",\"attempts\":" ++ toString policy.attempts ++ "}"

private def fetchRequestJson (binary : BinaryEncoder) (request : FetchRequest) : StateM (Array ByteArray) String := do
  let headers := request.request.line.headers.toList.map headerJson
  return "{\"url\":" ++ LeanWasm.Wire.jsonString request.url ++
  ",\"method\":" ++ LeanWasm.Wire.jsonString request.methodName ++
  ",\"version\":" ++ LeanWasm.Wire.jsonString (toString request.request.line.version) ++
  ",\"headers\":[" ++ String.intercalate "," headers ++ "]" ++
  ",\"body\":" ++ (← fetchBodyJson binary request.request.body) ++
  ",\"authentication\":" ++ fetchAuthenticationJson request.authentication ++
  ",\"credentials\":\"" ++ fetchCredentialsName request.credentials ++ "\"" ++
  ",\"redirect\":\"" ++ fetchRedirectName request.redirect ++ "\"" ++
  ",\"originPolicy\":" ++ fetchOriginPolicyJson request.originPolicy ++
  ",\"limits\":" ++ fetchLimitsJson request.limits ++
  (request.policy.map (fun policy => ",\"policy\":" ++ fetchPolicyJson policy)).getD "" ++ "}"

private def validIdempotencyKey (value : String) : Bool :=
  !value.isEmpty && value.utf8ByteSize ≤ 128 && value.toList.all (fun character =>
    ('a' ≤ character && character ≤ 'z') || ('A' ≤ character && character ≤ 'Z') ||
    ('0' ≤ character && character ≤ '9') ||
    character == '-' || character == '_' || character == '.')

private def validateFetchPolicy (request : FetchRequest) : Except String Unit := do
  let some policy := request.policy | return
  unless policy.timeoutMs > 0 && policy.timeoutMs ≤ 2147483647 do
    throw "browser Fetch timeout must be between 1 and 2147483647 milliseconds"
  let attempts := policy.attempts.toNat
  unless attempts > 0 && attempts ≤ 5 do
    throw "browser Fetch attempts must be between one and five"
  let method := request.methodName.toUpper
  let readMethod := ["GET", "HEAD", "OPTIONS"].contains method
  let keys := request.request.line.headers.toList.filterMap fun (name, value) =>
    if (toString name).toLower == "idempotency-key" then some (toString value) else none
  match policy.retry with
  | .never =>
    unless attempts == 1 do throw "browser Fetch without retry requires exactly one attempt"
  | .read =>
    unless readMethod do throw "browser Fetch read retry requires GET, HEAD, or OPTIONS"
  | .keyed =>
    if readMethod then throw "browser Fetch keyed retry requires a non-read method"
    match keys with
    | [key] => unless validIdempotencyKey key do
        throw "browser Fetch keyed retry requires a valid Idempotency-Key"
    | _ => throw "browser Fetch keyed retry requires exactly one Idempotency-Key"

private def validateFetchRequest (request : FetchRequest) (streaming : Bool) : Except String Unit := do
  checkText request.url "browser Fetch URL" maxTextScalars false
  let method := request.methodName
  unless !method.isEmpty && method.length ≤ 32 && method.toList.all (fun c =>
      c.isAlphanum && c.toNat < 128 || "!#$%&'*+-.^_`|~".contains c) do
    throw "browser Fetch method must be a bounded HTTP token"
  match request.request.line.version with
  | .v11 => pure ()
  | _ => throw "browser Fetch requests require the HTTP/1.1 compatibility sentinel"
  let safeMaximum : UInt64 := 9007199254740991
  unless request.limits.requestBytes > 0 && request.limits.requestBytes ≤ safeMaximum &&
      request.limits.responseBytes > 0 && request.limits.responseBytes ≤ safeMaximum &&
      request.limits.headerBytes > 0 && request.limits.headerBytes ≤ safeMaximum do
    throw "browser Fetch byte limits must be positive JavaScript safe integers"
  let headers := request.request.line.headers.toList
  if headers.length > maxHeaders then throw s!"browser Fetch request exceeds {maxHeaders} headers"
  let mut headerBytes := 0
  for (name, value) in headers do
    let name := toString name
    let value := toString value
    checkText name "browser Fetch header name" 256 false
    checkText value "browser Fetch header value"
    headerBytes := headerBytes + name.utf8ByteSize + value.utf8ByteSize + 4
  if headerBytes > request.limits.headerBytes.toNat then
    throw "browser Fetch request headers exceed the configured byte limit"
  match request.authentication with
  | .anonymous => pure ()
  | .required permission => checkText permission "browser Fetch authentication permission" 1024 false
  match request.originPolicy with
  | .allowed origins =>
      if origins.isEmpty || origins.size > 64 || origins.any (·.isEmpty) then
        throw "browser Fetch allowed origins must contain between 1 and 64 nonempty origins"
      if origins.any (·.length > maxTextScalars) then
        throw s!"browser Fetch allowed origin exceeds {maxTextScalars} Unicode scalar values"
      if (Std.HashSet.ofArray origins).size != origins.size then
        throw "browser Fetch allowed origins contain duplicates"
  | .sameOrigin | .any => pure ()
  if request.redirect == .follow && request.originPolicy != .any then
    throw "browser Fetch redirect follow requires an unrestricted origin policy"
  match request.request.body with
  | .buffered bytes =>
      if bytes.size > request.limits.requestBytes.toNat then
        throw "browser Fetch request body exceeds the configured byte limit"
      checkBinary bytes
  | .stream expectedBytes =>
      unless streaming do throw "buffered Fetch requires a buffered request body"
      if let some expectedBytes := expectedBytes then
        if expectedBytes > request.limits.requestBytes then
          throw "browser Fetch streaming body exceeds the configured byte limit"
  validateFetchPolicy request
  if streaming then
    if let some policy := request.policy then
      unless policy.retry == .never && policy.attempts == 1 do
        throw "browser Fetch transactions do not support replay retries"

private def domOperationJson : DomOperation → String × String
  | .read name => ("read", "{\"name\":" ++ LeanWasm.Wire.jsonString name ++ "}")
  | .write name value => ("write", "{\"name\":" ++ LeanWasm.Wire.jsonString name ++
      ",\"value\":" ++ LeanWasm.Wire.jsonString value ++ "}")
  | .invoke name arguments => ("invoke", "{\"name\":" ++ LeanWasm.Wire.jsonString name ++
      ",\"arguments\":" ++ LeanWasm.Wire.jsonString arguments ++ "}")
  | .getSelection => ("getSelection", "null")
  | .setSelection selection =>
      let point := fun (value : DomSelectionPoint) => "{\"path\":[" ++
        String.intercalate "," (value.path.toList.map toString) ++ "],\"offset\":" ++ toString value.offset ++ "}"
      ("setSelection", "{\"anchor\":" ++ point selection.anchor ++ ",\"focus\":" ++ point selection.focus ++ "}")
  | .setText value =>
    ("setText", "{\"value\":" ++ LeanWasm.Wire.jsonString value ++ "}")
  | .setAttribute name value =>
    ("setAttribute", "{\"name\":" ++ LeanWasm.Wire.jsonString name ++
      ",\"value\":" ++ LeanWasm.Wire.jsonString value ++ "}")
  | .appendChild child =>
    ("appendChild", "{\"child\":" ++ handleJson child ++ "}")
  | .remove => ("remove", "null")
  | .release => ("release", "null")

private def operationJson (binary : BinaryEncoder) (call : HostCall) : StateM (Array ByteArray) String := do
  match call with
  | .consoleWrite level message =>
    let level := match level with
      | .debug => "debug"
      | .info => "info"
      | .warning => "warning"
      | .error => "error"
    return "{\"kind\":\"consoleWrite\",\"level\":" ++ LeanWasm.Wire.jsonString level ++
      ",\"message\":" ++ LeanWasm.Wire.jsonString message ++ "}"
  | .monotonicNanos => return "{\"kind\":\"monotonicNanos\"}"
  | .sleep milliseconds =>
    return "{\"kind\":\"sleep\",\"milliseconds\":\"" ++ toString milliseconds ++ "\"}"
  | .fetch request => return "{\"kind\":\"fetch\",\"request\":" ++ (← fetchRequestJson binary request) ++ "}"
  | .fetchOpen request =>
      return "{\"kind\":\"fetchOpen\",\"request\":" ++ (← fetchRequestJson binary request) ++ "}"
  | .fetchWrite transaction chunk =>
      return "{\"kind\":\"fetchWrite\",\"transaction\":" ++ handleJson transaction ++
        ",\"chunk\":" ++ (← binary chunk) ++ "}"
  | .fetchFinish transaction =>
      return "{\"kind\":\"fetchFinish\",\"transaction\":" ++ handleJson transaction ++ "}"
  | .fetchRead transaction maximumBytes =>
      return "{\"kind\":\"fetchRead\",\"transaction\":" ++ handleJson transaction ++
        ",\"maximumBytes\":\"" ++ toString maximumBytes ++ "\"}"
  | .fetchClose transaction =>
      return "{\"kind\":\"fetchClose\",\"transaction\":" ++ handleJson transaction ++ "}"
  | .webSocketSend socket data =>
    let (kind, value) ← match data with
      | .text value => pure ("text", LeanWasm.Wire.jsonString value)
      | .bytes value => do pure ("bytes", ← binary value)
    return "{\"kind\":\"webSocketSend\",\"socket\":" ++ handleJson socket ++
      ",\"data\":{\"kind\":" ++ LeanWasm.Wire.jsonString kind ++ ",\"value\":" ++ value ++ "}}"
  | .webSocketClose socket code reason =>
    return "{\"kind\":\"webSocketClose\",\"socket\":" ++ handleJson socket ++
      ",\"code\":" ++ toString code ++ ",\"reason\":" ++ LeanWasm.Wire.jsonString reason ++ "}"
  | .storageGet area key =>
    let area := match area with | .session => "session" | .local => "local"
    return "{\"kind\":\"storageGet\",\"area\":\"" ++ area ++
      "\",\"key\":" ++ LeanWasm.Wire.jsonString key ++ "}"
  | .storageSet area key value =>
    let area := match area with | .session => "session" | .local => "local"
    return "{\"kind\":\"storageSet\",\"area\":\"" ++ area ++
      "\",\"key\":" ++ LeanWasm.Wire.jsonString key ++
      ",\"value\":" ++ LeanWasm.Wire.jsonString value ++ "}"
  | .storageRemove area key =>
    let area := match area with | .session => "session" | .local => "local"
    return "{\"kind\":\"storageRemove\",\"area\":\"" ++ area ++
      "\",\"key\":" ++ LeanWasm.Wire.jsonString key ++ "}"
  | .randomBytes count =>
    return "{\"kind\":\"randomBytes\",\"count\":\"" ++ toString count ++ "\"}"
  | .compute name payload => do
    return "{\"kind\":\"compute\",\"name\":" ++ LeanWasm.Wire.jsonString name ++
      ",\"payload\":" ++ (← binary payload) ++ "}"
  | .workerCall worker payload =>
    return "{\"kind\":\"workerCall\",\"worker\":" ++ handleJson worker ++
      ",\"payload\":" ++ (← binary payload) ++ "}"
  | .readFile path =>
    return "{\"kind\":\"readFile\",\"path\":" ++ LeanWasm.Wire.jsonString path ++ "}"
  | .writeFile path contents =>
    return "{\"kind\":\"writeFile\",\"path\":" ++ LeanWasm.Wire.jsonString path ++
      ",\"contents\":" ++ (← binary contents) ++ "}"
  | .removeFile path =>
    return "{\"kind\":\"removeFile\",\"path\":" ++ LeanWasm.Wire.jsonString path ++ "}"
  | .fileRead file offset maximumBytes =>
    return "{\"kind\":\"fileRead\",\"file\":" ++ handleJson file ++
      ",\"offset\":\"" ++ toString offset ++ "\",\"maximumBytes\":\"" ++ toString maximumBytes ++ "\"}"
  | .fileRelease file =>
    return "{\"kind\":\"fileRelease\",\"file\":" ++ handleJson file ++ "}"
  | .domQuery selector =>
    return "{\"kind\":\"domQuery\",\"selector\":" ++ LeanWasm.Wire.jsonString selector ++ "}"
  | .domCreate tagName =>
    return "{\"kind\":\"domCreate\",\"tagName\":" ++ LeanWasm.Wire.jsonString tagName ++ "}"
  | .domCall target operation =>
    let (operation, payload) := domOperationJson operation
    return "{\"kind\":\"domCall\",\"target\":" ++ handleJson target ++
      ",\"operation\":" ++ LeanWasm.Wire.jsonString operation ++
      ",\"payload\":" ++ payload ++ "}"
  | .extension name (.text payload) =>
    return "{\"kind\":\"extension\",\"name\":" ++ LeanWasm.Wire.jsonString name ++
      ",\"payload\":" ++ LeanWasm.Wire.jsonString payload ++ "}"
  | .extension name (.bytes payload) =>
    return "{\"kind\":\"extension\",\"name\":" ++ LeanWasm.Wire.jsonString name ++
      ",\"payloadType\":\"bytes\",\"payload\":" ++ (← binary payload) ++ "}"

def validMemberName (name : String) : Bool :=
  !name.isEmpty && name.length ≤ 256 &&
    !#["__proto__", "prototype", "constructor", "eval", "Function", "call", "apply", "bind"].contains name

private partial def validateDomValue (value : LeanWasm.Json.Value) (depth : Nat := 0) : Except String Unit := do
  if depth > 64 then throw "DOM value exceeds its nesting limit"
  match value with
  | .number source =>
      -- DOM values must stay finite after JavaScript converts the JSON number to binary64.
      let magnitude := (source.dropPrefix "-").toString
      let finite : Bool := match Lean.Syntax.decodeScientificLitVal? magnitude with
        | some (m, sign, e) => (Float.ofScientific m sign e).isFinite
        | none => magnitude.toNat?.any (·.toFloat.isFinite)
      unless finite do throw "DOM numbers must be finite"
  | .object members =>
      if members.size > 4096 then throw "DOM value has too many fields"
      let mut names : Array String := #[]
      for (name, value) in members do
        if names.contains name then throw "DOM value contains duplicate fields"
        names := names.push name
        validateDomValue value (depth + 1)
  | .array values =>
      if values.size > 4096 then throw "DOM value has too many items"
      for value in values do validateDomValue value (depth + 1)
  | _ => pure ()

private def validateDomOperation (operation : DomOperation) : Except String Unit := do
  match operation with
  | .read name | .write name _ | .invoke name _ =>
      unless validMemberName name do throw "Invalid DOM member name"
  | _ => pure ()
  match operation with
  | .setText value => checkText value "DOM text"
  | .setAttribute name value =>
      checkText name "DOM attribute name" 256 false
      checkText value "DOM attribute value"
  | .write _ value =>
      checkText value "DOM property value"
      validateDomValue (← LeanWasm.Json.Parser.parse value)
  | .invoke _ arguments =>
      checkText arguments "DOM arguments"
      let value ← LeanWasm.Json.Parser.parse arguments
      let .array _ := value | throw "DOM method arguments must be a JSON array"
      validateDomValue value
  | .setSelection selection =>
      for point in #[selection.anchor, selection.focus] do
        unless point.path.size ≤ 256 && point.offset ≤ 9007199254740991 &&
            point.path.all (· ≤ 9007199254740991) do throw "Invalid DOM selection point"
  | _ => pure ()

private def validateHostRequest (request : HostRequest) : Except String Unit := do
  match request.call with
  | .extension name _ | .compute name _ =>
    unless validExtensionName name do throw "Invalid host operation name"
  | _ => pure ()
  match request.call with
  | .domCall _ operation => validateDomOperation operation
  | .domQuery selector => checkText selector "DOM selector" 4096 false
  | .domCreate tag => checkText tag "DOM tag" 256 false
  | .consoleWrite _ text | .webSocketSend _ (.text text) | .extension _ (.text text) =>
    checkText text "host text"
  | .storageGet _ key | .storageRemove _ key => checkText key "storage key"
  | .storageSet _ key value =>
    checkText key "storage key"
    checkText value "storage value"
  | .readFile path | .removeFile path => checkText path "file path" 4096 false
  | .writeFile path contents =>
    checkText path "file path" 4096 false
    checkBinary contents
  | .fileRead _ _ maximumBytes =>
    if maximumBytes.toNat > maxBinaryBytes then throw "file read exceeds its byte limit"
  | .webSocketClose _ code reason =>
    unless code == 1000 || (3000 ≤ code && code ≤ 4999) do throw "invalid WebSocket close code"
    if reason.utf8ByteSize > 123 then throw "WebSocket close reason exceeds 123 UTF-8 bytes"
  | .fetchWrite _ bytes | .workerCall _ bytes | .webSocketSend _ (.bytes bytes)
  | .extension _ (.bytes bytes) | .compute _ bytes => checkBinary bytes
  | .fetch fetchRequest =>
    validateFetchRequest fetchRequest false
  | .fetchOpen fetchRequest =>
    validateFetchRequest fetchRequest true
  | .fetchRead _ maximumBytes =>
    unless maximumBytes > 0 && maximumBytes.toNat ≤ maxBinaryBytes do
      throw s!"browser Fetch read limit must be between 1 and {maxBinaryBytes} bytes"
  | .randomBytes count =>
    if count ≥ 10 ^ 100 then throw "random byte count exceeds 100 decimal digits"
  | _ => pure ()

private def encodeRequest (request : HostRequest) (operation : String) : String :=
  "{\"version\":" ++ toString version ++
    ",\"requestId\":\"" ++ toString request.requestId ++ "\"" ++
    ",\"scope\":" ++ scopeJson request.scope ++
    ",\"operation\":" ++ operation ++ "}"

def HostRequest.encode (request : HostRequest) : Except String String := do
  validateHostRequest request
  return encodeRequest request ((operationJson textBytes request.call).run' #[])

def HostRequest.encodePacket (request : HostRequest) (attachments : Array ByteArray := #[]) :
    Except String LeanWasm.Packet.Payload := do
  validateHostRequest request
  let (operation, attachments) := (operationJson packetBytes request.call).run attachments
  return { source := encodeRequest request operation, attachments }

/-- Resource limits applied before and while decoding a host completion. -/
structure CompletionDecodeLimits where
  /-- Present for a binary packet; byte fields must reference these attachments. -/
  attachments : Option (Array ByteArray) := none
  /-- Maximum encoded JSON input length in Unicode scalar values. -/
  maxJsonChars : Nat := 16 * 1024 * 1024
  maxBinaryBytes : Nat := Wire.maxBinaryBytes
  maxTextScalars : Nat := Wire.maxTextScalars
  maxHeaders : Nat := Wire.maxHeaders
  maxDepth : Nat := 128

private abbrev JsonMembers := Array (String × LeanWasm.Json.Value)

private def jsonMembers (value : LeanWasm.Json.Value) (label : String) :
    Except String JsonMembers :=
  match value with
  | .object members => pure members
  | _ => throw s!"{label} must be an object"

private def uniqueField (members : JsonMembers) (label name : String) :
    Except String LeanWasm.Json.Value := do
  let found := members.filter (fun member => member.1 == name)
  match found.toList with
  | [] => throw s!"{label}.{name} is required"
  | [(_, value)] => return value
  | _ => throw s!"{label}.{name} occurs more than once"

private def exactObject (value : LeanWasm.Json.Value) (label : String)
    (fields : Array String) : Except String JsonMembers := do
  let members ← jsonMembers value label
  let mut seen : Array String := #[]
  for member in members do
    if !fields.contains member.1 then
      throw s!"{label} contains unknown field {member.1}"
    if seen.contains member.1 then
      throw s!"{label}.{member.1} occurs more than once"
    seen := seen.push member.1
  for field in fields do
    if !seen.contains field then
      throw s!"{label}.{field} is required"
  return members

private def jsonStringValue (value : LeanWasm.Json.Value) (label : String)
    (maximum : Nat) : Except String String := do
  let .string result := value
    | throw s!"{label} must be a string"
  if result.length > maximum then
    throw s!"{label} exceeds {maximum} Unicode scalar values"
  return result

private def canonicalDecimal (source label : String) (maximumDigits : Nat) : Except String Nat := do
  if source.isEmpty || source.length > maximumDigits then
    throw s!"{label} must be a bounded canonical non-negative decimal string"
  match source.toList with
  | ['0'] => return 0
  | first :: rest =>
    if !('1' ≤ first && first ≤ '9') || !rest.all (fun c => '0' ≤ c && c ≤ '9') then
      throw s!"{label} must be a canonical non-negative decimal string"
    let some result := source.toNat?
      | throw s!"{label} is not a decimal number"
    return result
  | [] => throw s!"{label} must not be empty"

private def jsonNat (value : LeanWasm.Json.Value) (label : String)
    (maximumDigits : Nat) : Except String Nat := do
  let .number source := value
    | throw s!"{label} must be a JSON number"
  canonicalDecimal source label maximumDigits

private def uint64String (value : LeanWasm.Json.Value) (label : String) :
    Except String UInt64 := do
  let source ← jsonStringValue value label 20
  let result ← canonicalDecimal source label 20
  if result > 18446744073709551615 then
    throw s!"{label} is outside UInt64 range"
  return result.toUInt64

private def handleValue (value : LeanWasm.Json.Value) (label : String) : Except String Handle := do
  let members ← exactObject value label #["slot", "generation"]
  let slot ← jsonNat (← uniqueField members label "slot") (label ++ ".slot") 10
  let generation ← jsonNat (← uniqueField members label "generation") (label ++ ".generation") 10
  if slot > 4294967295 || generation > 4294967295 then
    throw s!"{label} contains a value outside UInt32 range"
  return { slot := slot.toUInt32, generation := generation.toUInt32 }

private def headerValue (value : LeanWasm.Json.Value) (label : String)
    (limits : CompletionDecodeLimits) :
    Except String (Std.Http.Header.Name × Std.Http.Header.Value) := do
  let members ← exactObject value label #["name", "value"]
  let nameText ← jsonStringValue (← uniqueField members label "name") (label ++ ".name") 256
  let valueText ← jsonStringValue
    (← uniqueField members label "value") (label ++ ".value") limits.maxTextScalars
  if nameText.isEmpty then
    throw s!"{label}.name must not be empty"
  let some name := Std.Http.Header.Name.ofString? nameText
    | throw s!"{label}.name is not a valid HTTP field name"
  let some value := Std.Http.Header.Value.ofString? valueText
    | throw s!"{label}.value is not a valid HTTP field value"
  return (name, value)

private def headersValue (value : LeanWasm.Json.Value) (label : String)
    (limits : CompletionDecodeLimits) : Except String Std.Http.Headers := do
  let .array values := value
    | throw s!"{label} must be an array"
  if values.size > limits.maxHeaders then
    throw s!"{label} exceeds {limits.maxHeaders} entries"
  let mut headers := Std.Http.Headers.empty
  for value in values do
    let (name, fieldValue) ← headerValue value label limits
    headers := headers.insert name fieldValue
  return headers

private def fetchResponseTypeValue (value : String) : Except String FetchResponseType :=
  match value with
  | "basic" => pure .basic
  | "cors" => pure .cors
  | "default" => pure .default
  | "error" => pure .error
  | "opaque" => pure .opaque
  | "opaqueredirect" => pure .opaqueRedirect
  | _ => throw s!"host completion fetch response has unsupported responseType {value}"

private def isFilteredResponseType : FetchResponseType → Bool
  | .error | .opaque | .opaqueRedirect => true
  | .basic | .cors | .default => false

private def fetchResponseHeadValue (value : LeanWasm.Json.Value) (label : String)
    (limits : CompletionDecodeLimits) (withBody : Bool) : Except String FetchResponseHead := do
  let fields := if withBody then
    #["url", "status", "statusText", "responseType", "headers", "body"]
  else
    #["url", "status", "statusText", "responseType", "headers"]
  let members ← exactObject value label fields
  let url ← jsonStringValue
    (← uniqueField members label "url") (label ++ ".url") limits.maxTextScalars
  let statusCode ← jsonNat (← uniqueField members label "status") (label ++ ".status") 3
  let statusText ← jsonStringValue
    (← uniqueField members label "statusText") (label ++ ".statusText") 1024
  let responseTypeText ← jsonStringValue
    (← uniqueField members label "responseType") (label ++ ".responseType") 32
  let responseType ← fetchResponseTypeValue responseTypeText
  let headers ← headersValue (← uniqueField members label "headers") (label ++ ".headers") limits
  let status ← if isFilteredResponseType responseType then
    unless statusCode == 0 && statusText.isEmpty && headers.isEmpty do
      throw s!"{label} exposes metadata from a filtered Fetch response"
    pure FetchStatus.filtered
  else
    if statusCode < 100 || statusCode > 599 then
      throw s!"{label}.status must be an HTTP status between 100 and 599"
    if h : Std.Http.IsValidReasonPhrase statusText then
      match Std.Http.Status.ofCode (some ⟨statusText, h⟩) statusCode.toUInt16 with
      | some result => pure (FetchStatus.http result)
      | none => throw s!"{label}.status is not representable by Std.Http.Status"
    else
      throw s!"{label}.statusText is not a valid HTTP reason phrase"
  return {
    url
    status
    statusText
    responseType
    headers
  }

private def binaryValue (value : LeanWasm.Json.Value) (label : String)
    (limits : CompletionDecodeLimits) : Except String ByteArray := do
  match limits.attachments with
  | some attachments => LeanWasm.Packet.bytes value attachments limits.maxBinaryBytes
  | none =>
      let text ← jsonStringValue value label ((limits.maxBinaryBytes * 4 + 2) / 3)
      decodeBase64Url text limits.maxBinaryBytes

private def fetchResponseValue (value : LeanWasm.Json.Value)
    (limits : CompletionDecodeLimits) : Except String FetchResponse := do
  let label := "host completion fetch response"
  let head ← fetchResponseHeadValue value label limits true
  let members ← jsonMembers value label
  let body ← binaryValue (← uniqueField members label "body") (label ++ ".body") limits
  if isFilteredResponseType head.responseType && !body.isEmpty then
    throw s!"{label} exposes a body from a filtered Fetch response"
  return { head with body }

private def hostValue (value : LeanWasm.Json.Value) (limits : CompletionDecodeLimits) :
    Except String HostValue := do
  let label := "host completion value"
  let members ← jsonMembers value label
  let kind ← jsonStringValue (← uniqueField members label "kind") (label ++ ".kind") 32
  match kind with
  | "unit" =>
    let _ ← exactObject value label #["kind"]
    return .unit
  | "text" =>
    let members ← exactObject value label #["kind", "value"]
    return .text (← jsonStringValue
      (← uniqueField members label "value") (label ++ ".value") limits.maxTextScalars)
  | "bytes" =>
    let members ← exactObject value label #["kind", "value"]
    return .bytes (← binaryValue (← uniqueField members label "value") (label ++ ".value") limits)
  | "timestamp" =>
    let members ← exactObject value label #["kind", "nanoseconds"]
    return .timestamp (← uint64String
      (← uniqueField members label "nanoseconds") (label ++ ".nanoseconds"))
  | "fetchResponse" =>
    let members ← exactObject value label #["kind", "value"]
    return .fetchResponse (← fetchResponseValue (← uniqueField members label "value") limits)
  | "fetchResponseHead" =>
    let members ← exactObject value label #["kind", "value"]
    return .fetchResponseHead (← fetchResponseHeadValue
      (← uniqueField members label "value") "host completion fetch response head" limits false)
  | "handle" =>
    let members ← exactObject value label #["kind", "value"]
    return .handle (← handleValue (← uniqueField members label "value") (label ++ ".value"))
  | _ => throw s!"{label}.kind has unsupported value {kind}"

private def errorCode (value : String) : Except String HostErrorCode :=
  match value with
  | "malformed" => pure .malformed
  | "unavailable" => pure .unavailable
  | "invalidHandle" => pure .invalidHandle
  | "disposed" => pure .disposed
  | "cancelled" => pure .cancelled
  | "timeout" => pure .timeout
  | "network" => pure .network
  | "limit" => pure .limit
  | "hostException" => pure .hostException
  | _ => throw s!"host completion error.code has unsupported value {value}"

private def errorValue (value : LeanWasm.Json.Value) (limits : CompletionDecodeLimits) :
    Except String HostError := do
  let label := "host completion error"
  let members ← exactObject value label #["code", "message"]
  let codeText ← jsonStringValue (← uniqueField members label "code") (label ++ ".code") 32
  let message ← jsonStringValue
    (← uniqueField members label "message") (label ++ ".message") limits.maxTextScalars
  return { code := ← errorCode codeText, message }

private def errorCodeName : HostErrorCode → String
  | .malformed => "malformed"
  | .unavailable => "unavailable"
  | .invalidHandle => "invalidHandle"
  | .disposed => "disposed"
  | .cancelled => "cancelled"
  | .timeout => "timeout"
  | .network => "network"
  | .limit => "limit"
  | .hostException => "hostException"

private def fetchResponseTypeName : FetchResponseType → String
  | .basic => "basic"
  | .cors => "cors"
  | .default => "default"
  | .error => "error"
  | .opaque => "opaque"
  | .opaqueRedirect => "opaqueredirect"

private def fetchResponseHeadJson (value : FetchResponseHead) : String :=
  let headers := value.headers.toList.map headerJson
  let (status, statusText) := match value.status with
    | .filtered => ("0", "")
    | .http status => (toString status.toCode, value.statusText)
  "{\"url\":" ++ LeanWasm.Wire.jsonString value.url ++
    ",\"status\":" ++ status ++
    ",\"statusText\":" ++ LeanWasm.Wire.jsonString statusText ++
    ",\"responseType\":\"" ++ fetchResponseTypeName value.responseType ++ "\"" ++
    ",\"headers\":[" ++ String.intercalate "," headers ++ "]}"

private def fetchResponseJson (value : FetchResponse) : String :=
  ((fetchResponseHeadJson value.toFetchResponseHead).dropEnd 1).toString ++
    ",\"body\":" ++ LeanWasm.Wire.jsonString (base64Url value.body) ++ "}"

private def hostValueJson : HostValue → String
  | .unit => "{\"kind\":\"unit\"}"
  | .text value =>
    "{\"kind\":\"text\",\"value\":" ++ LeanWasm.Wire.jsonString value ++ "}"
  | .bytes value =>
    "{\"kind\":\"bytes\",\"value\":" ++
      LeanWasm.Wire.jsonString (base64Url value) ++ "}"
  | .timestamp nanoseconds =>
    "{\"kind\":\"timestamp\",\"nanoseconds\":\"" ++ toString nanoseconds ++ "\"}"
  | .fetchResponse value =>
    "{\"kind\":\"fetchResponse\",\"value\":" ++ fetchResponseJson value ++ "}"
  | .fetchResponseHead value =>
    "{\"kind\":\"fetchResponseHead\",\"value\":" ++ fetchResponseHeadJson value ++ "}"
  | .handle value =>
    "{\"kind\":\"handle\",\"value\":" ++ handleJson value ++ "}"

def HostCompletion.encode : HostCompletion → String
  | .success requestId value =>
    "{\"version\":" ++ toString version ++
      ",\"requestId\":\"" ++ toString requestId ++
      "\",\"kind\":\"success\",\"value\":" ++ hostValueJson value ++ "}"
  | .failure requestId error =>
    "{\"version\":" ++ toString version ++
      ",\"requestId\":\"" ++ toString requestId ++
      "\",\"kind\":\"failure\",\"error\":{\"code\":" ++
      LeanWasm.Wire.jsonString (errorCodeName error.code) ++
      ",\"message\":" ++ LeanWasm.Wire.jsonString error.message ++ "}}"

/--
Decode and validate a completion returned by the TypeScript browser effect provider. Unknown,
missing, and duplicate fields are rejected, as are noncanonical integer strings and byte strings.
-/
def HostCompletion.decode (input : String) (limits : CompletionDecodeLimits := {}) :
    Except String HostCompletion := do
  if input.length > limits.maxJsonChars then
    throw s!"host completion exceeds {limits.maxJsonChars} Unicode scalar values"
  let value ← LeanWasm.Json.Parser.parse input limits.maxDepth
  let label := "host completion"
  let initial ← jsonMembers value label
  let kind ← jsonStringValue (← uniqueField initial label "kind") (label ++ ".kind") 32
  let members ← match kind with
    | "success" => exactObject value label #["version", "requestId", "kind", "value"]
    | "failure" => exactObject value label #["version", "requestId", "kind", "error"]
    | _ => throw s!"{label}.kind has unsupported value {kind}"
  let wireVersion ← jsonNat (← uniqueField members label "version") (label ++ ".version") 3
  if wireVersion != version.toNat then
    throw s!"unsupported host protocol version {wireVersion}"
  let requestId ← uint64String (← uniqueField members label "requestId") (label ++ ".requestId")
  match kind with
  | "success" => return .success requestId (← hostValue
      (← uniqueField members label "value") limits)
  | "failure" => return .failure requestId (← errorValue
      (← uniqueField members label "error") limits)
  | _ => throw "unreachable host completion kind"

end Wire

end LeanWasm.Browser
