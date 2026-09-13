/-! A dependency-mode application compiled through lean-wasm's public Bazel API. -/

def dispatch (request : String) : String :=
  s!"Lean received: {request}"

@[export lean_wasm_consumer_dispatch]
def exportedDispatch (request : String) : String :=
  dispatch request
