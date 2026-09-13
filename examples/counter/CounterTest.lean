import Counter

private def check (condition : Bool) (message : String) : IO Unit :=
  unless condition do
    throw (IO.userError message)

private def failed : Except String α → Bool
  | .error _ => true
  | .ok _ => false

def main : IO Unit := do
  let request ← IO.ofExcept (Counter.Request.parse "41|2|increment")
  check (request.model == { count := 41, step := 2 }) "counter model parsing changed"
  check (request.command == .increment) "counter command parsing changed"
  check (Counter.update request.model request.command == { count := 43, step := 2 })
    "increment transition changed"
  check (Counter.update { count := -4, step := 3 } .decrement == { count := -7, step := 3 })
    "decrement transition changed"
  check (Counter.update { count := 9, step := 3 } .reset == { count := 0, step := 3 })
    "reset transition changed"
  check (Counter.update { count := 9, step := 3 } (.setStep 8) == { count := 9, step := 8 })
    "set-step transition changed"
  check
    (Counter.dispatch "41|2|increment" ==
      "{\"ok\":true,\"protocolVersion\":1,\"model\":{\"count\":\"43\",\"step\":\"2\"}," ++
      "\"view\":{\"countText\":\"43\",\"summary\":\"Count 43; step 2\",\"canReset\":true}}")
    "counter JSON response changed"
  check
    (Counter.dispatch Counter.initializationOperation ==
      "{\"ok\":true,\"protocolVersion\":1,\"model\":{\"count\":\"0\",\"step\":\"1\"}," ++
      "\"view\":{\"countText\":\"0\",\"summary\":\"Count 0; step 1\",\"canReset\":false}}")
    "counter initialization response changed"
  check (Counter.view Counter.initialModel == {
      countText := "0", summary := "Count 0; step 1", canReset := false
    }) "counter initial view changed"
  check (Counter.exportedDispatch "9|3|reset" == Counter.dispatch "9|3|reset")
    "exported counter dispatch changed"
  check
    (Counter.dispatch LeanWasm.Wire.conformanceOperation == LeanWasm.Conformance.encoded)
    "counter no longer exposes the runtime conformance operation"
  check
    (Counter.dispatch (Counter.clockRequestOperation ++ "|4|7") ==
      "{\"version\":1,\"requestId\":\"1\",\"scope\":{\"slot\":4,\"generation\":7}," ++
      "\"operation\":{\"kind\":\"monotonicNanos\"}}")
    "counter host clock request encoding changed"
  check
    (Counter.dispatch (Counter.clockCompletionOperation ++
      "|{\"version\":1,\"requestId\":\"1\",\"kind\":\"success\"," ++
      "\"value\":{\"kind\":\"timestamp\",\"nanoseconds\":\"123456\"}}") ==
      "{\"ok\":true,\"protocolVersion\":1,\"requestId\":\"1\"," ++
      "\"nanoseconds\":\"123456\"}")
    "counter host clock completion decoding changed"
  check
    ((Counter.dispatch (Counter.clockCompletionOperation ++
      "|{\"version\":1,\"requestId\":\"2\",\"kind\":\"success\"," ++
      "\"value\":{\"kind\":\"timestamp\",\"nanoseconds\":\"123456\"}}")) |>
      (·.startsWith "{\"ok\":false"))
    "counter accepted a completion for the wrong host request"
  check
    (Counter.dispatch (Counter.domQueryRequestOperation ++ "|4|7") ==
      "{\"version\":1,\"requestId\":\"2\",\"scope\":{\"slot\":4,\"generation\":7}," ++
      "\"operation\":{\"kind\":\"domQuery\",\"selector\":\"#host-bridge\"}}")
    "counter DOM query request encoding changed"
  check
    (Counter.dispatch (Counter.domQueryCompletionOperation ++
      "|{\"version\":1,\"requestId\":\"2\",\"kind\":\"success\"," ++
      "\"value\":{\"kind\":\"handle\",\"value\":{\"slot\":8,\"generation\":9}}}") ==
      "{\"ok\":true,\"protocolVersion\":1,\"requestId\":\"2\"," ++
      "\"handle\":{\"slot\":8,\"generation\":9}}")
    "counter DOM handle completion decoding changed"
  check
    (Counter.dispatch (Counter.domMutationRequestOperation ++ "|4|7|8|9") ==
      "{\"version\":1,\"requestId\":\"3\",\"scope\":{\"slot\":4,\"generation\":7}," ++
      "\"operation\":{\"kind\":\"domCall\",\"target\":{\"slot\":8,\"generation\":9}," ++
      "\"operation\":\"setText\",\"payload\":{\"value\":\"Lean + DOM round trip passed\"}}}")
    "counter DOM mutation request encoding changed"
  check
    (Counter.dispatch (Counter.domMutationCompletionOperation ++
      "|{\"version\":1,\"requestId\":\"3\",\"kind\":\"success\"," ++
      "\"value\":{\"kind\":\"unit\"}}") ==
      "{\"ok\":true,\"protocolVersion\":1,\"requestId\":\"3\"}")
    "counter DOM mutation completion decoding changed"
  check (failed (Counter.Request.parse "0|0|increment")) "zero step was accepted"
  check (failed (Counter.Request.parse "0|1001|increment")) "oversized step was accepted"
  check (failed (Counter.Request.parse "missing-fields")) "malformed request was accepted"
  let hostile := Counter.dispatch "0|1|</script>&'"
  check (!hostile.toList.contains '<' && !hostile.toList.contains '>' && !hostile.toList.contains '&')
    "counter error response contains unescaped HTML-significant input"
  check
    (hostile ==
      "{\"ok\":false,\"protocolVersion\":1," ++
      "\"error\":\"unsupported command: \\u003c/script\\u003e\\u0026\\u0027\"}")
    "counter error response escaping changed"
