import Host

namespace DynamicSide

initialize calls : IO.Ref Nat ← IO.mkRef 0

@[export lean_wasm_dynamic_side_dispatch]
def dispatch (request : String) : IO String := do
  let current ← calls.get
  calls.set (current + 1)
  return s!"side:{current + 1}:{request}"

end DynamicSide
