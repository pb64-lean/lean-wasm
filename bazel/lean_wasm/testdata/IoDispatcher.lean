import Lean.Data.Json

/-! Exercises the adapter's resident `String → IO String` dispatch mode. -/

initialize counter : IO.Ref Nat ← IO.mkRef 40

initialize renderer : IO.Ref (String → Lean.Json) ← do
  let initial ← counter.get
  IO.mkRef (fun value => Lean.Json.mkObj [("initial", Lean.toJson initial), ("value", Lean.toJson value)])

def dispatch (request : String) : IO String := do
  if request == "state" then
    let value ← counter.get
    counter.set (value + 1)
    return ((← renderer.get) (toString value)).compress
  else if request == "fail" then
    throw (IO.userError "requested IO failure")
  else
    pure ("io:" ++ request)

@[export lean_wasm_io_dispatch]
def exportedDispatch (request : String) : IO String :=
  dispatch request
