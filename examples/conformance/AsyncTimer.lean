import Std.Async.Timer

open Std

private initialize sleepState : IO.Ref String ← IO.mkRef "idle"
private initialize cancellableState : IO.Ref String ← IO.mkRef "idle"
private initialize cancellableSleep : IO.Ref (Option Async.Sleep) ← IO.mkRef none
private initialize intervalState : IO.Ref String ← IO.mkRef "idle"
private initialize intervalCount : IO.Ref Nat ← IO.mkRef 0

private def observe (state : IO.Ref String) (task : Async.AsyncTask Unit) : IO Unit :=
  IO.chainTask task fun
    | .ok () => state.set "completed"
    | .error _ => state.set "cancelled"

private def duration (milliseconds : Nat) : Time.Millisecond.Offset :=
  Time.Millisecond.Offset.ofNat milliseconds

private def startSleep (milliseconds : Nat) : IO String := do
  sleepState.set "pending"
  let task ← (Async.sleep (duration milliseconds)).asTask
  observe sleepState task
  return "started"

private def startCancellable (milliseconds : Nat) : IO String := do
  cancellableState.set "starting"
  let task ← (do
    let sleeper ← Async.Sleep.mk (duration milliseconds)
    cancellableSleep.set (some sleeper)
    cancellableState.set "pending"
    sleeper.wait).asTask
  observe cancellableState task
  return "started"

private def stopCancellable : IO String := do
  if let some sleeper ← cancellableSleep.get then
    sleeper.stop
    cancellableSleep.set none
  return "stopped"

private def startInterval : IO String := do
  intervalState.set "starting"
  intervalCount.set 0
  let computation : Async.Async Unit := do
    let interval ← Async.Interval.mk (duration 20)
    intervalState.set "pending"
    for _ in [0:3] do
      interval.tick
      intervalCount.modify (· + 1)
    interval.stop
  let task ← computation.asTask
  observe intervalState task
  return "started"

private def intervalStatus : IO String := do
  return s!"{← intervalState.get}:{← intervalCount.get}"

private def parseDuration (marker input : String) : Except String Nat := do
  let value := input.drop marker.length
  match value.toNat? with
  | some milliseconds => .ok milliseconds
  | none => .error s!"invalid duration: {value}"

@[export lean_wasm_async_timer_dispatch]
def dispatch (input : String) : IO String :=
  if input.startsWith "sleep:" then
    match parseDuration "sleep:" input with
    | .ok milliseconds => startSleep milliseconds
    | .error message => throw (IO.userError message)
  else if input == "sleep-status" then
    sleepState.get
  else if input.startsWith "cancellable:" then
    match parseDuration "cancellable:" input with
    | .ok milliseconds => startCancellable milliseconds
    | .error message => throw (IO.userError message)
  else if input == "stop" then
    stopCancellable
  else if input == "cancellable-status" then
    cancellableState.get
  else if input == "interval" then
    startInterval
  else if input == "interval-status" then
    intervalStatus
  else
    throw (IO.userError s!"unsupported timer operation: {input}")
