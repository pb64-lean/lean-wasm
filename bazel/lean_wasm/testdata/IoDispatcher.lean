/-! Exercises the adapter's resident `String → IO String` dispatch mode. -/

def dispatch (request : String) : IO String :=
  if request == "fail" then
    throw (IO.userError "requested IO failure")
  else
    pure ("io:" ++ request)

@[export lean_wasm_io_dispatch]
def exportedDispatch (request : String) : IO String :=
  dispatch request
