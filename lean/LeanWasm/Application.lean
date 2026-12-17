import Lean.Data.Json.FromToJson
import Lean.Data.Json.Parser
import LeanWasm.Browser
import Std.Data.HashMap
import Std.Data.HashSet

/-!
Models, continuations, and event decoders remain resident in Lean. Applications use binary
packets; a text dispatcher is available for existing integrations.
-/

namespace LeanWasm.Application

def protocolVersion : UInt32 := 2

structure Codec (α : Type) where
  encode : α → String
  decode : String → Except String α
  encodeBinary : α → StateT (Array ByteArray) (Except String) String := fun value => do
    let parsed ← LeanWasm.Json.Parser.parse (encode value)
    return (LeanWasm.Packet.escapeJson parsed).encode
  decodeBinary : String → Array ByteArray → Except String α := fun source _ => do
    decode (← LeanWasm.Packet.plainJson (← LeanWasm.Json.Parser.parse source)).encode

namespace Codec

/-- Select binary decoding when the transport supplied an attachment table. -/
def decodePayload (codec : Codec α) (source : String) (attachments : Option (Array ByteArray)) : Except String α :=
  match attachments with
  | none => codec.decode source
  | some bytes => codec.decodeBinary source bytes

/-- Both transports use the same typed codec; only packets retain byte attachments. -/
def encodePayload (codec : Codec α) (value : α) (binary : Bool) :
    StateT (Array ByteArray) (Except String) String :=
  if binary then codec.encodeBinary value else pure (codec.encode value)


def unit : Codec Unit where
  encode _ := "null"
  decode source := do
    let .null ← LeanWasm.Json.Parser.parse source | throw "Expected null"
    pure ()

private partial def toLeanJson : LeanWasm.Json.Value → Except String Lean.Json
  | .null => pure .null
  | .bool value => pure (.bool value)
  | .number source => Lean.Json.parse source
  | .string value => pure (.str value)
  | .array values => return .arr (← values.mapM toLeanJson)
  | .object members => return .mkObj (← members.toList.mapM fun (key, value) => return (key, ← toLeanJson value))

def json (α : Type) [Lean.ToJson α] [Lean.FromJson α] : Codec α where
  encode value := Lean.toJson value |>.compress
  decode source := LeanWasm.Json.Parser.parse source >>= toLeanJson >>= Lean.fromJson?

/-- A checked identity codec for consumers that already own a JSON representation. -/
def rawJson : Codec String where
  encode := id
  decode source := do
    let _ ← LeanWasm.Json.Parser.parse source
    pure source

/-- Raw attachments in binary packets; canonical base64url in the explicit text transport. -/
def bytes (maximumBytes : Nat := 64 * 1024 * 1024) : Codec ByteArray where
  encode value := LeanWasm.Wire.jsonString (LeanWasm.Browser.Wire.base64Url value)
  decode source := do
    let .string value ← LeanWasm.Json.Parser.parse source | throw "Expected byte string"
    LeanWasm.Browser.Wire.decodeBase64Url value maximumBytes
  encodeBinary value := do
    if value.size > maximumBytes then throw "Byte value exceeds its codec limit"
    let attachments ← get
    set (attachments.push value)
    pure (LeanWasm.Packet.reference attachments.size)
  decodeBinary source attachments := do
    LeanWasm.Packet.bytes (← LeanWasm.Json.Parser.parse source) attachments maximumBytes

/-- Adapt a codec to a domain type while retaining its binary representation. -/
def map (codec : Codec α) (decode : α → Except String β) (encode : β → α) : Codec β where
  encode value := codec.encode (encode value)
  decode source := codec.decode source >>= decode
  encodeBinary value := codec.encodeBinary (encode value)
  decodeBinary source attachments := codec.decodeBinary source attachments >>= decode

def array (element : Codec α) : Codec (Array α) where
  encode values := "[" ++ String.intercalate "," (values.toList.map element.encode) ++ "]"
  decode source := do
    let .array values ← LeanWasm.Json.Parser.parse source | throw "Expected array"
    values.mapM fun value => element.decode value.encode
  encodeBinary values := do
    let encoded ← values.mapM element.encodeBinary
    return "[" ++ String.intercalate "," encoded.toList ++ "]"
  decodeBinary source attachments := do
    let .array values ← LeanWasm.Json.Parser.parse source | throw "Expected array"
    values.mapM fun value => element.decodeBinary value.encode attachments

def list (element : Codec α) : Codec (List α) :=
  (array element).map (fun values => pure values.toList) List.toArray

/-- Options are zero- or one-element arrays, preserving `some` even for nullable values. -/
def option (element : Codec α) : Codec (Option α) :=
  (array element).map (fun values => match values.toList with
    | [] => pure none
    | [value] => pure (some value)
    | _ => throw "Expected zero or one option element")
    (fun value => value.elim #[] (fun item => #[item]))

def pair (left : Codec α) (right : Codec β) : Codec (α × β) where
  encode value := "[" ++ left.encode value.1 ++ "," ++ right.encode value.2 ++ "]"
  decode source := do
    let .array values ← LeanWasm.Json.Parser.parse source | throw "Expected pair"
    let [a, b] := values.toList | throw "Expected two pair elements"
    pure (← left.decode a.encode, ← right.decode b.encode)
  encodeBinary value := do
    let a ← left.encodeBinary value.1
    let b ← right.encodeBinary value.2
    pure ("[" ++ a ++ "," ++ b ++ "]")
  decodeBinary source attachments := do
    let .array values ← LeanWasm.Json.Parser.parse source | throw "Expected pair"
    let [a, b] := values.toList | throw "Expected two pair elements"
    pure (← left.decodeBinary a.encode attachments, ← right.decodeBinary b.encode attachments)

end Codec

structure EventRead where
  name : String
  path : Array String
  deriving BEq, Repr

def EventRead.encode (read : EventRead) : String :=
  "{\"name\":" ++ LeanWasm.Wire.jsonString read.name ++ ",\"path\":[" ++
    String.intercalate "," (read.path.toList.map LeanWasm.Wire.jsonString) ++ "]}"

structure EventOptions where
  capture : Bool := false
  passive : Bool := false
  once : Bool := false
  preventDefault : Bool := false
  stopPropagation : Bool := false
  reads : Array EventRead := #[]
  deriving BEq, Repr

inductive ResizeBox where
  | content | border | devicePixelContent
  deriving BEq, Repr

def ResizeBox.wireName : ResizeBox → String
  | .content => "content-box"
  | .border => "border-box"
  | .devicePixelContent => "device-pixel-content-box"

inductive SubscriptionSource where
  | dom (selector eventType : String) (options : EventOptions := {})
  | mediaQuery (query : String)
  | resize (selector : String) (box : ResizeBox := .content)
  | intersection (selector : String) (rootSelector : Option String := none)
      (rootMargin : String := "0px") (thresholds : Array Float := #[0])
  | webSocket (url : String) (protocols : Array String := #[])
  | extension (name payload : String)
  deriving BEq, Repr

def SubscriptionSource.once : SubscriptionSource → Bool
  | .dom _ _ options => options.once
  | _ => false

/-- Application limits use JavaScript string.length. UTF-8 byte size is a cheap upper bound. -/
private def withinTextLimit (value : String) (maximum : Nat) : Bool :=
  value.utf8ByteSize ≤ maximum ||
    (value.length ≤ maximum && value.foldl (fun n c => n + if c.toNat > 0xFFFF then 2 else 1) 0 ≤ maximum)

private def validSourceText (value : String) (maximum : Nat) : Bool :=
  !value.isEmpty && withinTextLimit value maximum

def SubscriptionSource.validate : SubscriptionSource → Except String Unit
  | .dom selector eventType options => do
      unless validSourceText selector 4096 && validSourceText eventType 128 do
        throw "Subscription selector or event type has an invalid length"
      if options.passive && options.preventDefault then throw "Passive subscriptions cannot preventDefault"
      if options.reads.size > 64 then throw "Too many event property reads"
      let mut names : Array String := #[]
      for read in options.reads do
        -- Event reads and browser members use scalar counts in event-snapshot.mts.
        unless !read.name.isEmpty && read.name.length ≤ 256 && !names.contains read.name &&
            !read.path.isEmpty && read.path.size ≤ 16 do throw "Invalid event property read"
        for member in read.path do
          unless LeanWasm.Browser.Wire.validMemberName member do
            throw "Invalid event property path"
        names := names.push read.name
  | .mediaQuery query => unless validSourceText query 4096 do throw "Media query has an invalid length"
  | .resize selector _ => unless validSourceText selector 4096 do throw "Resize selector has an invalid length"
  | .intersection selector root margin thresholds => do
      unless validSourceText selector 4096 && root.all (validSourceText · 4096) && withinTextLimit margin 4096 do
        throw "Intersection selector or margin has an invalid length"
      unless thresholds.size ≤ 1024 && thresholds.all (fun value => value.isFinite && 0 ≤ value && value ≤ 1) do
        throw "Intersection thresholds must be finite numbers between zero and one"
  | .webSocket url protocols => do
      unless validSourceText url 8192 && protocols.size ≤ 128 && protocols.all (validSourceText · 256) do
        throw "WebSocket URL or protocols have an invalid length"
      unless protocols.toList.eraseDups.length == protocols.size do throw "WebSocket protocols contain duplicates"
  | .extension name payload => do
      unless LeanWasm.Browser.validExtensionName name do throw "Invalid subscription extension name"
      unless withinTextLimit payload (1024 * 1024) do throw "Subscription extension payload exceeds its limit"

def SubscriptionSource.encode : SubscriptionSource → String
  | .dom selector eventType options =>
      "{\"kind\":\"dom\",\"selector\":" ++ LeanWasm.Wire.jsonString selector ++
      ",\"eventType\":" ++ LeanWasm.Wire.jsonString eventType ++
      ",\"options\":{\"capture\":" ++ toString options.capture ++
      ",\"passive\":" ++ toString options.passive ++ ",\"once\":" ++ toString options.once ++
      ",\"preventDefault\":" ++ toString options.preventDefault ++
      ",\"stopPropagation\":" ++ toString options.stopPropagation ++
      (if options.reads.isEmpty then "" else ",\"reads\":[" ++ String.intercalate "," (options.reads.toList.map EventRead.encode) ++ "]") ++ "}}"
  | .mediaQuery query => "{\"kind\":\"mediaQuery\",\"query\":" ++ LeanWasm.Wire.jsonString query ++ "}"
  | .resize selector box => "{\"kind\":\"resize\",\"selector\":" ++ LeanWasm.Wire.jsonString selector ++
      ",\"box\":" ++ LeanWasm.Wire.jsonString box.wireName ++ "}"
  | .intersection selector root margin thresholds =>
      "{\"kind\":\"intersection\",\"selector\":" ++ LeanWasm.Wire.jsonString selector ++
      ",\"rootSelector\":" ++ root.elim "null" LeanWasm.Wire.jsonString ++
      ",\"rootMargin\":" ++ LeanWasm.Wire.jsonString margin ++
      ",\"thresholds\":[" ++ String.intercalate "," (thresholds.toList.map toString) ++ "]}"
  | .webSocket url protocols => "{\"kind\":\"webSocket\",\"url\":" ++ LeanWasm.Wire.jsonString url ++
      ",\"protocols\":[" ++ String.intercalate "," (protocols.toList.map LeanWasm.Wire.jsonString) ++ "]}"
  | .extension name payload => "{\"kind\":\"extension\",\"name\":" ++ LeanWasm.Wire.jsonString name ++
      ",\"payload\":" ++ LeanWasm.Wire.jsonString payload ++ "}"

structure EventPayload where
  source : String
  attachments : Option (Array ByteArray) := none

structure Subscription (Msg : Type) where
  key : String
  source : SubscriptionSource
  resourceScope : Option String := none
  decode : Except LeanWasm.Browser.HostError EventPayload → Except String Msg

namespace Subscription

def windowSelector : String := ":window"
def documentSelector : String := ":document"

end Subscription

structure ResourceScope where
  key : String
  parent : Option String := none
  deriving BEq, Repr

structure Effect (Msg : Type) where
  /-- Stable application identity used for replacement and cancellation. -/
  key : String
  call : LeanWasm.Browser.HostCall
  /-- Omission retains resources for the application lifetime. -/
  resourceScope : Option String := none
  resume : LeanWasm.Browser.HostCompletion → Except String Msg

structure Transition (Model Msg Output : Type) where
  model : Model
  effects : Array (Effect Msg) := #[]
  /-- Cancel pending effects with these application keys. -/
  cancelEffects : Array String := #[]
  outputs : Array Output := #[]

def Transition.pure (model : Model) : Transition Model Msg Output := { model }

/-- Combine sequential updates before issuing their effects to the host. -/
def Transition.append (left right : Transition Model Msg Output) :
    Transition Model Msg Output := Id.run do
  let mut effects := left.effects
  let mut cancellations := left.cancelEffects
  for key in right.cancelEffects do
    effects := effects.filter (·.key != key)
    if !cancellations.contains key then
      cancellations := cancellations.push key
  for effect in right.effects do
    effects := effects.filter (·.key != effect.key)
    effects := effects.push effect
  return { right with
    effects
    cancelEffects := cancellations
    outputs := left.outputs ++ right.outputs
  }

/-- A typed application whose model and functions remain resident in Lean. -/
structure Description (Model Init Msg View Output : Type) where
  initCodec : Codec Init
  messageCodec : Codec Msg
  viewCodec : Codec View
  outputCodec : Codec Output
  init : Init → Except String (Transition Model Msg Output)
  update : Model → Msg → Except String (Transition Model Msg Output)
  view : Model → Except String View
  query : Model → LeanWasm.Json.Value → Except String LeanWasm.Json.Value :=
    fun _ _ => .error "application queries are unsupported"
  control : Model → LeanWasm.Json.Value → Except String (Model × LeanWasm.Json.Value) :=
    fun _ _ => .error "application controls are unsupported"
  subscriptions : Model → Array (Subscription Msg) := fun _ => #[]
  resourceScopes : Model → Array ResourceScope := fun _ => #[]
  maxResourceScopes : Nat := 4096
  maxPendingEffects : Nat := 1024
  maxSubscriptions : Nat := 4096
  /-- Allow space for the current and next frames plus any retired decoders still
      needed by captured events. With N subscriptions and G fully retained older
      generations, this requires (G + 2) * N bindings. -/
  maxRetainedBindings : Nat := 16384
  maxOutputsPerFrame : Nat := 1024
  maxInputBytes : Nat := 64 * 1024 * 1024
  maxFrameBytes : Nat := 64 * 1024 * 1024
  maxInputChars : Nat := 16 * 1024 * 1024
  maxFrameChars : Nat := 16 * 1024 * 1024

namespace Wire

inductive Command where
  | initialize (session : String) (scope : LeanWasm.Browser.Scope)
      (payload : LeanWasm.Json.Value)
  | dispatch (session : String) (payload : LeanWasm.Json.Value)
  | query (session : String) (payload : LeanWasm.Json.Value)
  | control (session : String) (payload : LeanWasm.Json.Value)
  | event (session : String) (bindingId generation : UInt64)
      (payload : Except LeanWasm.Browser.HostError LeanWasm.Json.Value)
  | release (session : String) (bindingIds : Array UInt64)
  | complete (session : String) (completion : LeanWasm.Browser.HostCompletion)
  | dispose (session : String)

private abbrev Members := Array (String × LeanWasm.Json.Value)

private def members (value : LeanWasm.Json.Value) (label : String) : Except String Members :=
  match value with
  | .object result => pure result
  | _ => throw s!"{label} must be an object"

private def exact (value : LeanWasm.Json.Value) (label : String)
    (fields : Array String) : Except String Members := do
  let input ← members value label
  let mut seen : Array String := #[]
  for (name, _) in input do
    if !fields.contains name then
      throw s!"{label} contains unknown field {name}"
    if seen.contains name then
      throw s!"{label}.{name} occurs more than once"
    seen := seen.push name
  for name in fields do
    if !seen.contains name then
      throw s!"{label}.{name} is required"
  pure input

private def field (input : Members) (label name : String) : Except String LeanWasm.Json.Value :=
  match input.find? (fun member => member.1 == name) with
  | some member => pure member.2
  | none => throw s!"{label}.{name} is required"

private def text (value : LeanWasm.Json.Value) (label : String) (maximum : Nat)
    (allowEmpty := true) : Except String String := do
  let .string result := value | throw s!"{label} must be a string"
  if !withinTextLimit result maximum || (!allowEmpty && result.isEmpty) then
    throw s!"{label} has an invalid length"
  pure result

private def decimal (value : LeanWasm.Json.Value) (label : String) : Except String UInt64 := do
  let source ← text value label 20 false
  match source.toList with
  | ['0'] => pure 0
  | first :: rest =>
    if !('1' ≤ first && first ≤ '9') || !rest.all (fun c => '0' ≤ c && c ≤ '9') then
      throw s!"{label} must be a canonical UInt64 decimal string"
    let some result := source.toNat? | throw s!"{label} is not a UInt64"
    if result > 18446744073709551615 then throw s!"{label} is outside UInt64 range"
    pure result.toUInt64
  | [] => throw s!"{label} must not be empty"

private def decimalArray (value : LeanWasm.Json.Value) (label : String)
    (maximum : Nat) : Except String (Array UInt64) := do
  let .array values := value | throw s!"{label} must be an array"
  if values.size > maximum then throw s!"{label} exceeds {maximum} entries"
  let mut result := #[]
  let mut index := 0
  for value in values do
    let parsed ← decimal value s!"{label}[{index}]"
    if result.contains parsed then throw s!"{label} contains duplicate ID {parsed}"
    result := result.push parsed
    index := index + 1
  pure result

private def nat (value : LeanWasm.Json.Value) (label : String) : Except String Nat := do
  let .number source := value | throw s!"{label} must be a JSON number"
  match source.toNat? with
  | some result => pure result
  | none => throw s!"{label} must be a non-negative integer"

private def scope (value : LeanWasm.Json.Value) : Except String LeanWasm.Browser.Scope := do
  let label := "application command.scope"
  let input ← exact value label #["slot", "generation"]
  let slot ← nat (← field input label "slot") (label ++ ".slot")
  let generation ← nat (← field input label "generation") (label ++ ".generation")
  if slot > 4294967295 || generation > 4294967295 then
    throw s!"{label} contains a value outside UInt32 range"
  pure { slot := slot.toUInt32, generation := generation.toUInt32 }

private def version (input : Members) : Except String Unit := do
  let received ← nat (← field input "application command" "version") "application command.version"
  if received != protocolVersion.toNat then
    throw s!"unsupported application protocol version {received}"

def Command.decode (source : String) (maxBindingIds : Nat)
    (attachments : Option (Array ByteArray) := none) : Except String Command := do
  let value ← LeanWasm.Json.Parser.parse source
  let preliminary ← members value "application command"
  let kind ← text (← field preliminary "application command" "kind")
    "application command.kind" 32 false
  let fields ← match kind with
    | "initialize" => pure #["version", "kind", "session", "scope", "payload"]
    | "dispatch" | "query" | "control" => pure #["version", "kind", "session", "payload"]
    | "event" => pure #["version", "kind", "session", "bindingId", "generation", "payload"]
    | "subscriptionError" => pure #["version", "kind", "session", "bindingId", "generation", "error"]
    | "release" => pure #["version", "kind", "session", "bindingIds"]
    | "complete" => pure #["version", "kind", "session", "completion"]
    | "completeLimit" => pure #["version", "kind", "session", "requestId"]
    | "dispose" => pure #["version", "kind", "session"]
    | _ => throw s!"application command.kind has unsupported value {kind}"
  let input ← exact value "application command" fields
  version input
  let session ← text (← field input "application command" "session")
    "application command.session" 256 false
  match kind with
  | "initialize" =>
    pure (.initialize session (← scope (← field input "application command" "scope"))
      (← field input "application command" "payload"))
  | "dispatch" => pure (.dispatch session (← field input "application command" "payload"))
  | "query" =>
    if attachments.any (!·.isEmpty) then throw "application queries do not accept binary attachments"
    let payload ← field input "application command" "payload"
    pure (.query session (← if attachments.isSome then LeanWasm.Packet.plainJson payload else pure payload))
  | "control" =>
    if attachments.any (!·.isEmpty) then throw "application controls do not accept binary attachments"
    let payload ← field input "application command" "payload"
    pure (.control session (← if attachments.isSome then LeanWasm.Packet.plainJson payload else pure payload))
  | "event" =>
    pure (.event session
      (← decimal (← field input "application command" "bindingId")
        "application command.bindingId")
      (← decimal (← field input "application command" "generation")
        "application command.generation")
      (.ok (← field input "application command" "payload")))
  | "subscriptionError" =>
    let error := (← field input "application command" "error").encode
    let .failure _ error ← LeanWasm.Browser.Wire.HostCompletion.decode
      ("{\"version\":2,\"requestId\":\"0\",\"kind\":\"failure\",\"error\":" ++ error ++ "}")
      | throw "subscription error must contain a host failure"
    pure (.event session
      (← decimal (← field input "application command" "bindingId") "application command.bindingId")
      (← decimal (← field input "application command" "generation") "application command.generation")
      (.error error))
  | "release" =>
    pure (.release session (← decimalArray (← field input "application command" "bindingIds")
      "application command.bindingIds" maxBindingIds))
  | "complete" =>
    let encoded := (← field input "application command" "completion").encode
    pure (.complete session (← LeanWasm.Browser.Wire.HostCompletion.decode encoded { attachments }))
  | "completeLimit" =>
    -- Like a single-ID release, this fits any budget that accepted initialize
    -- for the same session, even with a 20-digit request ID.
    let requestId ← decimal (← field input "application command" "requestId") "application command.requestId"
    pure (.complete session (.failure requestId {code := .limit, message := "effect completion exceeds the input limit"}))
  | "dispose" => pure (.dispose session)
  | _ => throw "unreachable application command kind"

def error (code message : String) : String :=
  "{\"version\":" ++ toString protocolVersion ++
    ",\"kind\":\"error\",\"code\":" ++ LeanWasm.Wire.jsonString code ++
    ",\"message\":" ++ LeanWasm.Wire.jsonString message ++ "}"

def released (session : String) : String :=
  "{\"version\":" ++ toString protocolVersion ++
    ",\"kind\":\"released\",\"session\":" ++ LeanWasm.Wire.jsonString session ++ "}"

def queryResponse (session : String) (payload : LeanWasm.Json.Value) : String :=
  "{\"version\":" ++ toString protocolVersion ++
    ",\"kind\":\"query\",\"session\":" ++ LeanWasm.Wire.jsonString session ++
    ",\"payload\":" ++ payload.encode ++ "}"

def controlResponse (session : String) (payload : LeanWasm.Json.Value) : String :=
  "{\"version\":" ++ toString protocolVersion ++
    ",\"kind\":\"control\",\"session\":" ++ LeanWasm.Wire.jsonString session ++
    ",\"payload\":" ++ payload.encode ++ "}"

end Wire

private structure Pending (Msg : Type) where
  requestId : UInt64
  key : String
  resourceScope : Option String
  resume : LeanWasm.Browser.HostCompletion → Except String Msg

private structure Binding (Msg : Type) where
  bindingId : UInt64
  generation : UInt64
  lifetimeId : UInt64
  key : String
  once : Bool
  decode : Except LeanWasm.Browser.HostError EventPayload → Except String Msg

private structure SubscriptionLifetime where
  key : String
  source : SubscriptionSource
  resourceScope : Option String
  id : UInt64
  consumed : Bool := false

private def SubscriptionLifetime.matches (lifetime : SubscriptionLifetime)
    (source : Subscription Msg) : Bool :=
  lifetime.key == source.key && lifetime.source == source.source &&
    lifetime.resourceScope == source.resourceScope

private structure ResourceScopeSet where
  scopes : Array ResourceScope := #[]
  byKey : Std.HashMap String ResourceScope := {}
  encoded : String := "[]"

private structure Live (Model Msg : Type) where
  session : String
  scope : LeanWasm.Browser.Scope
  model : Model
  revision : UInt64
  nextRequestId : UInt64
  nextBindingId : UInt64
  resourceScopes : ResourceScopeSet := {}
  pending : Array (Pending Msg) := #[]
  bindings : Array (Binding Msg) := #[]
  currentBindingIds : Array UInt64 := #[]
  subscriptions : Array SubscriptionLifetime := #[]

private inductive Session (Model Msg : Type) where
  | empty (nextRequestId nextBindingId : UInt64)
  | live (value : Live Model Msg)

-- Both bounded errors have the same wire size. Only input-limit permits a retry.
private def limitResponse := Wire.error "frame-limit" ""
private def inputLimitResponse := Wire.error "input-limit" ""

/-- Resident application storage, intended to be constructed in a module initializer. -/
structure Runtime (Model Init Msg View Output : Type) where
  description : Description Model Init Msg View Output
  private state : IO.Ref (Session Model Msg)
  private limitPacket : ByteArray

def Runtime.create (description : Description Model Init Msg View Output) : IO
    (Runtime Model Init Msg View Output) := do
  -- Both dispatchers must be able to return at least a canonical limit error.
  unless withinTextLimit limitResponse description.maxFrameChars do
    throw (IO.userError "maxFrameChars is too small for an application error")
  let .ok limitPacket := LeanWasm.Packet.encode {source := limitResponse} description.maxFrameBytes
    | throw (IO.userError "maxFrameBytes is too small for an application error packet")
  pure { description, state := ← IO.mkRef (.empty 1 1), limitPacket }

private def nextId (value : UInt64) (label : String) : Except String UInt64 := do
  if value == 18446744073709551615 then throw s!"{label} space is exhausted"
  pure (value + 1)

private def completionId : LeanWasm.Browser.HostCompletion → UInt64
  | .success requestId _ | .failure requestId _ => requestId

private structure Prepared (Model Msg : Type) where
  live : Live Model Msg
  encoded : LeanWasm.Packet.Payload

private def boolJson (value : Bool) : String := if value then "true" else "false"

private def encodeSubscription (binding : Binding Msg) (source : Subscription Msg) : String :=
  "{\"bindingId\":\"" ++ toString binding.bindingId ++
    "\",\"generation\":\"" ++ toString binding.generation ++
    "\",\"key\":" ++ LeanWasm.Wire.jsonString source.key ++
    ",\"source\":" ++ source.source.encode ++
    ",\"resourceScope\":" ++ (match source.resourceScope with
      | none => "null"
      | some key => LeanWasm.Wire.jsonString key) ++ "}"

private def validateJson (encoded label : String) : Except String Unit := do
  match LeanWasm.Json.Parser.parse encoded with
  | .ok _ => pure ()
  | .error message => throw s!"{label} is not valid JSON: {message}"

/-- Check the final wire representation, including all enclosing and escaped containers. -/
private def checkedResponse (description : Description Model Init Msg View Output)
    (binary : Bool) (label source : String) (attachments : Array ByteArray := #[]) :
    Except String LeanWasm.Packet.Payload := do
  unless withinTextLimit source description.maxFrameChars do
    throw s!"application {label} exceeds its output limit of {description.maxFrameChars} UTF-16 code units"
  let payload : LeanWasm.Packet.Payload := {source, attachments}
  if binary then
    payload.checkSize description.maxFrameBytes
  else if source.utf8ByteSize > description.maxFrameBytes then
    throw s!"application {label} exceeds its byte limit"
  let value ← LeanWasm.Json.Parser.parse source
  if label == "control" || label == "query" then
    -- A hand-built Json.Value.number carries raw text and must not add response fields.
    discard (Wire.exact value label #["version", "kind", "session", "payload"])
  if binary then LeanWasm.Packet.validateReferences value attachments
  return payload

private def optionalKeyJson : Option String → String
  | none => "null"
  | some key => LeanWasm.Wire.jsonString key

private def encodeResourceScope (scope : ResourceScope) : String :=
  "{\"key\":" ++ LeanWasm.Wire.jsonString scope.key ++
    ",\"parent\":" ++ optionalKeyJson scope.parent ++ "}"

private def prepareResourceScopes (scopes : Array ResourceScope) (previous : ResourceScopeSet)
    (maximum : Nat) : Except String ResourceScopeSet := do
  if scopes.size > maximum then throw s!"application exceeds {maximum} resource scopes"
  if scopes == previous.scopes then return previous
  let mut byKey : Std.HashMap String ResourceScope := {}
  for source in scopes do
    unless validSourceText source.key 256 do throw "resource scope key has an invalid length"
    if byKey.contains source.key then throw s!"duplicate resource scope {source.key}"
    if let some old := previous.byKey[source.key]? then
      unless old.parent == source.parent do throw s!"resource scope {source.key} changed parent"
    byKey := byKey.insert source.key source
  for source in scopes do
    if let some parent := source.parent then
      unless byKey.contains parent do throw s!"resource scope {source.key} has unknown parent {parent}"
  let mut completed : Std.HashSet String := {}
  for source in scopes do
    let mut current := some source.key
    let mut path : Std.HashSet String := {}
    for _ in [:scopes.size + 1] do
      let some key := current | break
      if completed.contains key then break
      if path.contains key then throw s!"resource scope {key} has a parent cycle"
      path := path.insert key
      let some owner := byKey[key]? | throw s!"unknown resource scope {key}"
      current := owner.parent
    for key in path do completed := completed.insert key
  return { scopes, byKey, encoded :=
    "[" ++ String.intercalate "," (scopes.toList.map encodeResourceScope) ++ "]" }

private def prepare (description : Description Model Init Msg View Output)
    (previous : Live Model Msg) (transition : Transition Model Msg Output) (binary : Bool := false) : Except String
    (Prepared Model Msg) := do
  if transition.outputs.size > description.maxOutputsPerFrame then
    throw s!"transition exceeds {description.maxOutputsPerFrame} outputs"

  let resourceScopes ← prepareResourceScopes (description.resourceScopes transition.model)
    previous.resourceScopes description.maxResourceScopes
  let scopes := resourceScopes.byKey
  let remainsLive := fun (effect : Pending Msg) => effect.resourceScope.all scopes.contains
  let mut pending := previous.pending.filter remainsLive
  let mut cancellations := (previous.pending.filter (fun effect => !remainsLive effect)).map (·.requestId)
  let mut seenCancellations : Array String := #[]
  for key in transition.cancelEffects do
    if key.isEmpty then throw "effect cancellation key must not be empty"
    if seenCancellations.contains key then throw s!"duplicate effect cancellation key {key}"
    seenCancellations := seenCancellations.push key
    for effect in pending do
      if effect.key == key then cancellations := cancellations.push effect.requestId
    pending := pending.filter (fun effect => effect.key != key)

  let mut nextRequestId := previous.nextRequestId
  let mut requests : Array String := #[]
  let mut attachments : Array ByteArray := #[]
  let mut seenEffects : Array String := #[]
  for effect in transition.effects do
    unless validSourceText effect.key 256 do throw "effect key has an invalid length"
    if seenEffects.contains effect.key then throw s!"duplicate transition effect key {effect.key}"
    seenEffects := seenEffects.push effect.key
    if let some key := effect.resourceScope then
      unless scopes.contains key do throw s!"effect {effect.key} has unknown resource scope {key}"
    for old in pending do
      if old.key == effect.key then cancellations := cancellations.push old.requestId
    pending := pending.filter (fun old => old.key != effect.key)
    if pending.size ≥ description.maxPendingEffects then
      throw s!"application exceeds {description.maxPendingEffects} pending effects"
    let requestId := nextRequestId
    nextRequestId ← nextId nextRequestId "effect request ID"
    let hostRequest : LeanWasm.Browser.HostRequest := {requestId, scope := previous.scope, call := effect.call}
    let request ← if binary then do
      let packet ← LeanWasm.Browser.Wire.HostRequest.encodePacket hostRequest attachments
      pure packet
    else do
      pure { source := ← LeanWasm.Browser.Wire.HostRequest.encode hostRequest }
    attachments := request.attachments
    requests := requests.push ((request.source.dropEnd 1).toString ++
      ",\"resourceScope\":" ++ optionalKeyJson effect.resourceScope ++ "}")
    pending := pending.push {
      requestId, key := effect.key, resourceScope := effect.resourceScope, resume := effect.resume
    }

  let subscriptions := description.subscriptions transition.model
  if subscriptions.size > description.maxSubscriptions then
    throw s!"application exceeds {description.maxSubscriptions} subscriptions"
  let revision ← nextId previous.revision "application revision"
  let generation := revision
  let mut nextBindingId := previous.nextBindingId
  let mut bindings := previous.bindings
  let mut currentBindingIds : Array UInt64 := #[]
  let mut encodedSubscriptions : Array String := #[]
  let mut subscriptionKeys : Array String := #[]
  let mut lifetimes : Array SubscriptionLifetime := #[]
  for source in subscriptions do
    unless validSourceText source.key 256 do
      throw "subscription key has an invalid length"
    source.source.validate
    if let some key := source.resourceScope then
      unless scopes.contains key do throw s!"subscription {source.key} has unknown resource scope {key}"
    if subscriptionKeys.contains source.key then
      throw s!"duplicate subscription key {source.key}"
    subscriptionKeys := subscriptionKeys.push source.key
    let lifetime := (previous.subscriptions.find? (·.matches source)).getD {
      key := source.key, source := source.source, resourceScope := source.resourceScope, id := nextBindingId
    }
    lifetimes := lifetimes.push lifetime
    if lifetime.consumed then continue
    let bindingId := nextBindingId
    nextBindingId ← nextId nextBindingId "event binding ID"
    let binding : Binding Msg := {
      bindingId, generation, lifetimeId := lifetime.id, key := source.key,
      once := source.source.once, decode := source.decode
    }
    bindings := bindings.push binding
    currentBindingIds := currentBindingIds.push bindingId
    encodedSubscriptions := encodedSubscriptions.push (encodeSubscription binding source)
  if bindings.size > description.maxRetainedBindings then
    throw s!"application exceeds {description.maxRetainedBindings} retained event bindings"

  -- Keep the bytes already validated by HostRequest.encodePacket at their original indices.
  let effectAttachments := attachments
  -- Each custom codec must emit exactly one value, even if several would form a valid array.
  let (view, viewAttachments) ← (description.viewCodec.encodePayload (← description.view transition.model) binary).run attachments
  attachments := viewAttachments
  validateJson view "application view"
  let mut outputs : Array String := #[]
  for output in transition.outputs do
    let (encoded, outputAttachments) ← (description.outputCodec.encodePayload output binary).run attachments
    attachments := outputAttachments
    validateJson encoded "application output"
    outputs := outputs.push encoded
  unless effectAttachments.isPrefixOf attachments do
    throw "application codec changed a validated effect attachment"

  let encoded :=
    "{\"version\":" ++ toString protocolVersion ++
      ",\"kind\":\"frame\",\"session\":" ++ LeanWasm.Wire.jsonString previous.session ++
      ",\"revision\":\"" ++ toString revision ++
      "\",\"generation\":\"" ++ toString generation ++
      "\",\"view\":" ++ view ++
      ",\"resourceScopes\":" ++ resourceScopes.encoded ++
      ",\"effects\":[" ++ String.intercalate "," requests.toList ++ "]" ++
      ",\"cancellations\":[" ++ String.intercalate ","
        (cancellations.toList.map (fun id => "\"" ++ toString id ++ "\"")) ++ "]" ++
      ",\"subscriptions\":[" ++ String.intercalate "," encodedSubscriptions.toList ++ "]" ++
      ",\"outputs\":[" ++ String.intercalate "," outputs.toList ++ "]}"
  let response ← checkedResponse description binary "frame" encoded attachments
  pure {
    live := {
      previous with
      model := transition.model
      revision
      nextRequestId
      nextBindingId
      resourceScopes
      pending
      bindings
      currentBindingIds
      subscriptions := lifetimes
    }
    encoded := response
  }

private def requireSession (live : Live Model Msg) (received : String) : Except String Unit :=
  if live.session == received then pure () else throw "application session does not match"

private def updateAndPrepare (runtime : Runtime Model Init Msg View Output)
    (live : Live Model Msg) (message : Msg) (binary : Bool) : Except String (Prepared Model Msg) := do
  prepare runtime.description live (← runtime.description.update live.model message) binary

private def disposedFrame (live : Live Model Msg) : String :=
  let cancellations := live.pending.toList.map
    (fun pending => "\"" ++ toString pending.requestId ++ "\"")
  "{\"version\":" ++ toString protocolVersion ++
    ",\"kind\":\"disposed\",\"session\":" ++ LeanWasm.Wire.jsonString live.session ++
    ",\"cancellations\":[" ++ String.intercalate "," cancellations ++ "]}"

private def Runtime.process (runtime : Runtime Model Init Msg View Output)
    (command : Wire.Command) (attachments : Option (Array ByteArray) := none) : IO (Except String LeanWasm.Packet.Payload) := do
  let binary := attachments.isSome
  let state ← runtime.state.get
  match command, state with
  | .initialize session scope payload, .empty nextRequestId nextBindingId =>
    match runtime.description.initCodec.decodePayload payload.encode attachments >>= runtime.description.init with
    | .error message => pure (.error message)
    | .ok transition =>
      let base : Live Model Msg := {
        session, scope, model := transition.model, revision := 0,
        nextRequestId, nextBindingId
      }
      match prepare runtime.description base transition binary with
      | .error message => pure (.error message)
      | .ok prepared =>
        runtime.state.set (.live prepared.live)
        pure (.ok prepared.encoded)
  | .initialize _ _ _, .live _ => pure (.error "application is already initialized")
  | .query session payload, .live live =>
    pure do
      requireSession live session
      let result ← runtime.description.query live.model payload
      let source := Wire.queryResponse session (if binary then LeanWasm.Packet.escapeJson result else result)
      checkedResponse runtime.description binary "query" source
  | .control session payload, .live live =>
    let prepared := do
      requireSession live session
      let (model, result) ← runtime.description.control live.model payload
      let source := Wire.controlResponse session (if binary then LeanWasm.Packet.escapeJson result else result)
      let response ← checkedResponse runtime.description binary "control" source
      pure (model, response)
    match prepared with
    | .error message => pure (.error message)
    | .ok (model, response) =>
      runtime.state.set (.live {live with model})
      pure (.ok response)
  | .dispatch session payload, .live live =>
    match requireSession live session >>= fun _ => runtime.description.messageCodec.decodePayload payload.encode attachments with
    | .error message => pure (.error message)
    | .ok message =>
      match updateAndPrepare runtime live message binary with
      | .error message => pure (.error message)
      | .ok prepared =>
        runtime.state.set (.live prepared.live)
        pure (.ok prepared.encoded)
  | .event session bindingId generation payload, .live live =>
    match requireSession live session with
    | .error message => pure (.error message)
    | .ok _ =>
      match live.bindings.find? (fun binding =>
          binding.bindingId == bindingId && binding.generation == generation) with
      | none => pure (.error "event binding is stale or unknown")
      | some binding =>
        let live := if binding.once then
          { live with
            bindings := live.bindings.filter (fun item => item.lifetimeId != binding.lifetimeId)
            currentBindingIds := live.currentBindingIds.filter (fun id =>
              !live.bindings.any (fun item => item.bindingId == id && item.lifetimeId == binding.lifetimeId))
            subscriptions := live.subscriptions.map fun lifetime =>
              if lifetime.id == binding.lifetimeId then { lifetime with consumed := true }
              else lifetime }
        else live
        match binding.decode (payload.map fun value => {source := value.encode, attachments}) with
        | .error message =>
          if binding.once then runtime.state.set (.live live)
          pure (.error message)
        | .ok message =>
          match updateAndPrepare runtime live message binary with
          | .error message =>
            if binding.once then runtime.state.set (.live live)
            pure (.error message)
          | .ok prepared =>
            runtime.state.set (.live prepared.live)
            pure (.ok prepared.encoded)
  | .release session bindingIds, .live live =>
    match requireSession live session with
    | .error message => pure (.error message)
    | .ok _ =>
      if bindingIds.size > runtime.description.maxRetainedBindings then
        pure (.error s!"binding release exceeds {runtime.description.maxRetainedBindings} IDs")
      else if bindingIds.any live.currentBindingIds.contains then
        pure (.error "cannot release an active event binding")
      else
        match checkedResponse runtime.description binary "release" (Wire.released live.session) with
        | .error message => pure (.error message)
        | .ok response =>
          runtime.state.set (.live {
            live with bindings := live.bindings.filter (fun binding => !bindingIds.contains binding.bindingId)
          })
          pure (.ok response)
  | .complete session completion, .live live =>
    match requireSession live session with
    | .error message => pure (.error message)
    | .ok _ =>
      let requestId := completionId completion
      match live.pending.find? (fun pending => pending.requestId == requestId) with
      | none => pure (.error "effect completion is stale, duplicate, or unknown")
      | some pending =>
        -- Consume before invoking user code so a failed continuation cannot be replayed.
        let remaining := live.pending.filter (fun item => item.requestId != requestId)
        let consumed := { live with pending := remaining }
        match pending.resume completion with
        | .error message =>
          runtime.state.set (.live consumed)
          pure (.error message)
        | .ok message =>
          match updateAndPrepare runtime consumed message binary with
          | .error message =>
            runtime.state.set (.live consumed)
            pure (.error message)
          | .ok prepared =>
            runtime.state.set (.live prepared.live)
            pure (.ok prepared.encoded)
  | .dispose session, .live live =>
    match requireSession live session with
    | .error message => pure (.error message)
    | .ok _ =>
      -- IDs remain monotone across sessions, preventing delayed events or completions from a
      -- disposed session from colliding even if a caller reuses its opaque session string.
      runtime.state.set (.empty live.nextRequestId live.nextBindingId)
      -- The client cancels all local effects on disposal. If the accumulated IDs no longer
      -- fit, the empty acknowledgement is smaller than this session's initial frame.
      let acknowledge := fun (state : Live Model Msg) =>
        checkedResponse runtime.description binary "dispose" (disposedFrame state)
      pure (acknowledge live <|> acknowledge {live with pending := #[]})
  | .dispatch _ _, .empty _ _ | .query _ _, .empty _ _ | .control _ _, .empty _ _ | .event _ _ _ _, .empty _ _ | .release _ _, .empty _ _ |
      .complete _ _, .empty _ _ | .dispose _, .empty _ _ =>
    pure (.error "application is not initialized")

private def Runtime.errorResponse (runtime : Runtime Model Init Msg View Output)
    (binary : Bool) (code message : String) : LeanWasm.Packet.Payload :=
  let fallback : LeanWasm.Packet.Payload := {
    source := if code == "input-limit" then inputLimitResponse else limitResponse
  }
  if !withinTextLimit message (1024 * 1024) then fallback
  else (checkedResponse runtime.description binary "error" (Wire.error code message)).toOption.getD fallback

private def Runtime.dispatchCommand (runtime : Runtime Model Init Msg View Output)
    (source : String) (attachments : Option (Array ByteArray)) : IO LeanWasm.Packet.Payload := do
  let error := runtime.errorResponse attachments.isSome
  unless withinTextLimit source runtime.description.maxInputChars do
    return error "input-limit" s!"application command exceeds {runtime.description.maxInputChars} characters"
  match Wire.Command.decode source runtime.description.maxSubscriptions attachments with
  | .error message => return error "protocol" message
  | .ok command =>
    match ← runtime.process command attachments with
    | .ok response => return response
    | .error message => return error "application" message

/-- Process one command. Callers must serialize access to the resident `IO.Ref` state. -/
def Runtime.dispatch (runtime : Runtime Model Init Msg View Output) (input : String) : IO String := do
  if input.utf8ByteSize > runtime.description.maxInputBytes then
    return (runtime.errorResponse false "input-limit" "application command exceeds its byte limit").source
  return (← runtime.dispatchCommand input none).source

/-- Process a packet without converting its binary attachments to text. -/
def Runtime.dispatchBytes (runtime : Runtime Model Init Msg View Output) (input : ByteArray) : IO ByteArray := do
  let response ← if input.size > runtime.description.maxInputBytes then
    pure (runtime.errorResponse true "input-limit" "application command exceeds its byte limit")
  else match LeanWasm.Packet.decode input runtime.description.maxInputBytes with
    | .error message => pure (runtime.errorResponse true "protocol" message)
    | .ok packet => runtime.dispatchCommand packet.source (some packet.attachments)
  return (LeanWasm.Packet.encode response runtime.description.maxFrameBytes).toOption.getD runtime.limitPacket

/-- A type-erased entry point suitable for a generated Wasm export. -/
structure Dispatcher where
  dispatch : String → IO String
  dispatchBytes : ByteArray → IO ByteArray

def Runtime.createDispatcher (description : Description Model Init Msg View Output) : IO Dispatcher := do
  let runtime ← Runtime.create description
  pure { dispatch := runtime.dispatch, dispatchBytes := runtime.dispatchBytes }

end LeanWasm.Application
