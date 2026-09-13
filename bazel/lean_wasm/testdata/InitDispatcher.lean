/-! A small Init-only program used to check the lightweight runtime and debug bundles. -/

def exactValue : Nat := 2 ^ 80 + 12345

def dispatch (request : String) : String :=
  request ++ "|usize=" ++ toString System.Platform.numBits ++ "|nat=" ++ toString exactValue

@[export lean_wasm_init_dispatch]
def exportedDispatch (request : String) : String :=
  dispatch request
