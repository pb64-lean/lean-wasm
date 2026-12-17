import Std.Async.Timer
import Std.Internal.UV.DNS
import Std.Internal.UV.TCP
import Std.Internal.UV.UDP
import Std.Internal.UV.Signal
import Std.Internal.UV.System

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

-- Poll an atomic ref because waiting on the task manager's mutex can service
-- the runtime thread's queue between the pthread's reset and stop.
private def resetThenStop (cancel : Bool) : IO String := do
  let timer ← Internal.UV.Timer.mk 60001 false
  discard timer.next
  let queued ← IO.mkRef false
  let task ← IO.asTask do
    try
      timer.reset
      if cancel then timer.cancel else timer.stop
    finally
      queued.set true
  let deadline := (← IO.monoMsNow) + 5000
  while !(← queued.get) do
    if (← IO.monoMsNow) ≥ deadline then throw (IO.userError "timer pthread stalled")
  IO.ofExcept task.get
  return "queued"

private def nativeErrors : IO String := do
  let operations : Array (String × IO Unit) := #[
    ("tcp", discard Internal.UV.TCP.Socket.new),
    ("udp", discard Internal.UV.UDP.Socket.new),
    ("dns", discard <| Internal.UV.DNS.getAddrInfo "localhost" "80" 0),
    ("dns-reverse", discard <| Internal.UV.DNS.getNameInfo
      (.v4 ⟨Net.IPv4Addr.ofParts 127 0 0 1, 80⟩)),
    ("signal", discard <| Internal.UV.Signal.mk 15 false),
    ("signal-repeating", discard <| Internal.UV.Signal.mk 15 true),
    ("title", discard Internal.UV.System.getProcessTitle),
    ("set-title", Internal.UV.System.setProcessTitle "conformance"),
    ("uptime", discard Internal.UV.System.uptime),
    ("pid", discard Internal.UV.System.osGetPid),
    ("ppid", discard Internal.UV.System.osGetPpid),
    ("cpus", discard Internal.UV.System.cpuInfo),
    ("cwd", discard Internal.UV.System.cwd),
    ("chdir", Internal.UV.System.chdir "/"),
    ("home", discard Internal.UV.System.osHomedir),
    ("temp", discard Internal.UV.System.osTmpdir),
    ("passwd", discard Internal.UV.System.osGetPasswd),
    ("group", discard <| Internal.UV.System.osGetGroup 0),
    ("environ", discard Internal.UV.System.osEnviron),
    ("getenv", discard <| Internal.UV.System.osGetenv "LEAN_WASM_TEST"),
    ("setenv", Internal.UV.System.osSetenv "LEAN_WASM_TEST" "1"),
    ("unsetenv", Internal.UV.System.osUnsetenv "LEAN_WASM_TEST"),
    ("hostname", discard Internal.UV.System.osGetHostname),
    ("priority", discard <| Internal.UV.System.osGetPriority 0),
    ("set-priority", Internal.UV.System.osSetPriority 0 0),
    ("uname", discard Internal.UV.System.osUname),
    ("hrtime", discard Internal.UV.System.hrtime),
    ("random", discard <| Internal.UV.System.random 8),
    ("rusage", discard Internal.UV.System.getrusage),
    ("exepath", discard Internal.UV.System.exePath),
    ("free-memory", discard Internal.UV.System.freeMemory),
    ("total-memory", discard Internal.UV.System.totalMemory),
    ("constrained-memory", discard Internal.UV.System.constrainedMemory),
    ("available-memory", discard Internal.UV.System.availableMemory)
  ]
  let results ← operations.mapM fun (name, operation) => do
    try
      operation
      return s!"{name}:unexpected success"
    catch error =>
      return s!"{name}:{error}"
  return String.intercalate "\n" results.toList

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
  else if input == "reset-stop" || input == "reset-cancel" then
    resetThenStop (input == "reset-cancel")
  else if input == "native-errors" then
    nativeErrors
  else
    throw (IO.userError s!"unsupported timer operation: {input}")
