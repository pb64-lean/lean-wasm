import LeanWasm.Application

open LeanWasm.Browser LeanWasm.Browser.Wire LeanWasm.Application

private def request (operation : DomOperation) : HostRequest :=
  {requestId := 1, scope := ⟨0, 1⟩, call := .domCall ⟨2, 3⟩ operation}

private def ensure (condition : Bool) (message : String) : IO Unit :=
  unless condition do throw (IO.userError message)

def main : IO Unit := do
  for operation in #[.read "scrollTop", .write "customState" "{\"$binary\":3}",
      .invoke "scrollTo" "[{\"top\":120}]", .write "x" "-1.7976931348623157e308", .getSelection,
      .setSelection {anchor := {path := #[0], offset := 4}, focus := {path := #[0], offset := 1}}] do
    let .ok text := LeanWasm.Browser.Wire.HostRequest.encode (request operation) | throw (IO.userError "DOM request did not encode")
    let .ok packet := LeanWasm.Browser.Wire.HostRequest.encodePacket (request operation) | throw (IO.userError "DOM packet did not encode")
    ensure (packet.source == text && packet.attachments.isEmpty) "DOM transport changed its JSON values"
  for operation in #[.read "constructor", .write "__proto__" "null", .invoke "eval" "[]",
      .write "value" "{\"a\":1,\"a\":2}", .write "x" "1e999", .invoke "scrollTo" "[-1.8e308]", .invoke "scrollTo" "{}",
      .setSelection {anchor := {offset := 9007199254740992}, focus := {offset := 0}}] do
    ensure (!(LeanWasm.Browser.Wire.HostRequest.encode (request operation)).isOk &&
      !(LeanWasm.Browser.Wire.HostRequest.encodePacket (request operation)).isOk)
      s!"Malformed DOM request was accepted: {repr operation}"
  let source : SubscriptionSource := .dom "#list" "scroll" {reads := #[
    {name := "top", path := #["target", "scrollTop"]},
    {name := "selection", path := #["detail", "selected"]}
  ]}
  ensure source.validate.isOk "Named event properties were rejected"
  let .ok json := LeanWasm.Json.Parser.parse source.encode | throw (IO.userError "Event source JSON was invalid")
  ensure (json.encode == source.encode) "Event source fields changed"
  for reads in #[#[{name := "bad", path := #["constructor"]}],
      #[{name := "duplicate", path := #["detail"]}, {name := "duplicate", path := #["target"]}],
      #[{name := "empty", path := #[]}]] do
    ensure (!(SubscriptionSource.dom "#list" "scroll" {reads}).validate.isOk) "Malformed event property path was accepted"
