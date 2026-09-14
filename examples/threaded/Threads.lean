import Init

namespace Threads

@[extern "pthread_self"]
private opaque threadId : BaseIO USize

@[export lean_wasm_threads_dispatch]
def dispatch (request : String) : IO String := do
  let some size := request.toNat? | throw <| IO.userError "expected a natural number"
  if size > 100000 then throw <| IO.userError "input is too large"
  let owner ← threadId
  let jobs ← (List.range 8).mapM fun offset => BaseIO.asTask do
    let worker ← threadId
    return (worker, (List.range size).foldl (· + ·) offset)
  let results := jobs.map Task.get
  if results.any (fun (worker, _) => worker == owner) then
    throw <| IO.userError "a Lean task executed on the application thread"
  let total := results.foldl (fun acc (_, value) => acc + value) 0
  return s!"{results.length}:{total}"

end Threads
