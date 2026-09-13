import LeanWasm.Protocol
import Std.Internal.Parsec

/-!
A small runtime JSON representation and parser.

Lean's existing `Lean.Data.Json` object representation is a map, which necessarily overwrites
duplicate names. The browser host protocol needs to reject duplicates, so this isolated parser
retains every object member in source order and keeps wire validation independent of the
compiler-oriented JSON representation.
-/

namespace LeanWasm.Json

/-- A JSON value. Number spelling is retained so protocol decoders can impose exact numeric rules. -/
inductive Value where
  | null
  | bool (value : Bool)
  | number (source : String)
  | string (value : String)
  | array (values : Array Value)
  | object (members : Array (String × Value))
  deriving BEq, Repr

/-- Encode a parsed value without losing duplicate object members or exact number spelling. -/
partial def Value.encode : Value → String
  | .null => "null"
  | .bool true => "true"
  | .bool false => "false"
  | .number source => source
  | .string value => LeanWasm.Wire.jsonString value
  | .array values =>
    "[" ++ String.intercalate "," (values.toList.map Value.encode) ++ "]"
  | .object members =>
    let encodeMember (member : String × Value) :=
      LeanWasm.Wire.jsonString member.1 ++ ":" ++ member.2.encode
    "{" ++ String.intercalate "," (members.toList.map encodeMember) ++ "}"

namespace Parser

open Std.Internal.Parsec
open Std.Internal.Parsec.String

private abbrev JsonParser (α : Type) := Std.Internal.Parsec.String.Parser α

private def hexChar : JsonParser UInt16 := do
  let c ← any
  if '0' ≤ c && c ≤ '9' then
    return (c.val - '0'.val).toUInt16
  else if 'a' ≤ c && c ≤ 'f' then
    return (c.val - 'a'.val + 10).toUInt16
  else if 'A' ≤ c && c ≤ 'F' then
    return (c.val - 'A'.val + 10).toUInt16
  else
    fail "invalid hexadecimal digit"

private def unicodeUnit : JsonParser UInt16 := do
  let a ← hexChar
  let b ← hexChar
  let c ← hexChar
  let d ← hexChar
  return (a <<< 12) ||| (b <<< 8) ||| (c <<< 4) ||| d

private def scalarChar (value : UInt32) : JsonParser Char :=
  if h : value.isValidChar then
    pure ⟨value, h⟩
  else
    fail "invalid Unicode scalar value"

private def escapedUnicode : JsonParser Char := do
  let high ← unicodeUnit
  if high < 0xD800 then
    scalarChar high.toUInt32
  else if high < 0xDC00 then
    skipChar '\\'
    skipChar 'u'
    let low ← unicodeUnit
    if low < 0xDC00 || 0xE000 ≤ low then
      fail "invalid low surrogate"
    let value :=
      (((high.toUInt32 &&& 0x3FF) <<< 10) ||| (low.toUInt32 &&& 0x3FF)) + 0x10000
    scalarChar value
  else if high < 0xE000 then
    fail "unpaired low surrogate"
  else
    scalarChar high.toUInt32

private def escapedChar : JsonParser Char := do
  match ← any with
  | '\\' => return '\\'
  | '"' => return '"'
  | '/' => return '/'
  | 'b' => return '\x08'
  | 'f' => return '\x0c'
  | 'n' => return '\n'
  | 'r' => return '\r'
  | 't' => return '\t'
  | 'u' => escapedUnicode
  | _ => fail "invalid escape sequence"

private partial def stringCore (output : String) : JsonParser String := do
  let c ← any
  if c == '"' then
    return output
  else if c == '\\' then
    stringCore (output.push (← escapedChar))
  else if 0x20 ≤ c.val && c.val ≤ 0x10FFFF then
    stringCore (output.push c)
  else
    fail "unescaped control character in string"

private def string : JsonParser String := do
  skipChar '"'
  stringCore ""

private def isDigit (c : Char) : Bool := '0' ≤ c && c ≤ '9'

private partial def digitsCore (output : String) : JsonParser String := do
  match ← peek? with
  | some c =>
    if isDigit c then
      skip
      digitsCore (output.push c)
    else
      return output
  | none => return output

private def digits1 : JsonParser String := do
  let c ← any
  unless isDigit c do
    fail "expected decimal digit"
  digitsCore (String.singleton c)

private def unsignedInteger : JsonParser String := do
  let c ← any
  if c == '0' then
    match ← peek? with
    | some next =>
      if isDigit next then fail "leading zero in number" else return "0"
    | none => return "0"
  else if '1' ≤ c && c ≤ '9' then
    digitsCore (String.singleton c)
  else
    fail "expected number"

private def number : JsonParser String := do
  let mut output := ""
  if (← peek?) == some '-' then
    skip
    output := "-"
  output := output ++ (← unsignedInteger)
  if (← peek?) == some '.' then
    skip
    output := output ++ "." ++ (← digits1)
  match ← peek? with
  | some c =>
    if c == 'e' || c == 'E' then
      skip
      output := output.push c
      match ← peek? with
      | some sign =>
        if sign == '+' || sign == '-' then
          skip
          output := output.push sign
      | none => pure ()
      output := output ++ (← digits1)
  | none => pure ()
  return output

mutual
  private partial def arrayCore (depth : Nat) (output : Array Value) : JsonParser (Array Value) := do
    let output := output.push (← valueCore depth)
    match ← any with
    | ']' => ws; return output
    | ',' => ws; arrayCore depth output
    | _ => fail "expected ',' or ']' in array"

  private partial def objectCore (depth : Nat)
      (output : Array (String × Value)) : JsonParser (Array (String × Value)) := do
    let name ← string
    ws
    skipChar ':'
    ws
    let member ← valueCore depth
    let output := output.push (name, member)
    match ← any with
    | '}' => ws; return output
    | ',' => ws; objectCore depth output
    | _ => fail "expected ',' or '}' in object"

  private partial def valueCore (depth : Nat) : JsonParser Value := do
    if depth == 0 then
      fail "maximum JSON nesting depth exceeded"
    match ← peek! with
    | '[' =>
      skip
      ws
      if (← peek?) == some ']' then
        skip
        ws
        return .array #[]
      return .array (← arrayCore (depth - 1) #[])
    | '{' =>
      skip
      ws
      if (← peek?) == some '}' then
        skip
        ws
        return .object #[]
      return .object (← objectCore (depth - 1) #[])
    | '"' =>
      let result ← string
      ws
      return .string result
    | 'f' => skipString "false"; ws; return .bool false
    | 't' => skipString "true"; ws; return .bool true
    | 'n' => skipString "null"; ws; return .null
    | c =>
      if c == '-' || isDigit c then
        let result ← number
        ws
        return .number result
      fail "unexpected JSON input"
end

private def document (maxDepth : Nat) : JsonParser Value := do
  ws
  let result ← valueCore maxDepth
  eof
  return result

/-- Parse exactly one JSON document, rejecting trailing input and excessive nesting. -/
def parse (input : String) (maxDepth : Nat := 128) : Except String Value :=
  if maxDepth == 0 then
    .error "maximum JSON nesting depth must be positive"
  else
    Std.Internal.Parsec.String.Parser.run (document maxDepth) input

end Parser

end LeanWasm.Json
