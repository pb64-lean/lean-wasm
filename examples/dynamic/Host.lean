import Init

namespace DynamicHost

@[export lean_wasm_dynamic_host_dispatch]
def dispatch (request : String) : String :=
  "host:" ++ request

end DynamicHost
