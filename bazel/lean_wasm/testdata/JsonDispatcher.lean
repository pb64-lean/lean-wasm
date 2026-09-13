module

public import Lean.Data.Json

public section

@[export lean_wasm_json_dispatch]
def jsonDispatch (input : String) : String :=
  match Lean.Json.parse input with
  | .ok json => json.compress
  | .error message => s!"invalid JSON: {message}"
