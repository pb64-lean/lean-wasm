import Lean

/-- Read the compiled module flag with the compiler that produced the artifacts.
This avoids guessing whether absent sidecars mean legacy input or damaged output. -/
def main (args : List String) : IO Unit := do
  let [input, output] := args | throw <| IO.userError "expected input specification and output"
  let specification ← IO.ofExcept <| Lean.Json.parse (← IO.FS.readFile input)
  let files ← IO.ofExcept <| specification.getObjValAs? (Array Lean.Json) "files"
  let mut legacy : Array String := #[]
  for file in files do
    let path ← IO.ofExcept <| file.getObjValAs? String "path"
    if path.endsWith ".olean" then
      let source ← IO.ofExcept <| file.getObjValAs? String "source"
      let (data, _) ← Lean.readModuleData source
      if !data.isModule then legacy := legacy.push (path.dropEnd 6).toString
  IO.FS.writeFile output (Lean.toJson legacy |>.compress)
