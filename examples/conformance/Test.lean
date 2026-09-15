import LeanWasm

private def check (condition : Bool) (message : String) : IO Unit :=
  unless condition do
    throw (IO.userError message)

private def decodeCompletion (input : String) : IO LeanWasm.Browser.HostCompletion :=
  match LeanWasm.Browser.Wire.HostCompletion.decode input with
  | .ok completion => return completion
  | .error message => throw (IO.userError s!"host completion decode failed: {message}")

private def expectDecodeFailure (input : String) (message : String) : IO Unit :=
  match LeanWasm.Browser.Wire.HostCompletion.decode input with
  | .error _ => pure ()
  | .ok _ => throw (IO.userError message)

def main : IO Unit := do
  let layoutInputs := [
    ("layout:", ""),
    ("layout:a\u0000b", "a\u0000b"),
    ("layout:board", "board"),
    ("layout:list", "list"),
    ("layout:λ🙂𐐷", "λ🙂𐐷")]
  for pass in [:256] do
    for (input, expected) in layoutInputs do
      check (LeanWasm.Conformance.dropLayoutPrefix input == expected)
        s!"String/List prefix round trip failed on pass {pass} for {repr input}"
      check
        (LeanWasm.dispatch input == (LeanWasm.Wire.success 0
          (LeanWasm.Wire.jsonString expected)).encode)
        s!"dynamic prefix dispatch failed on pass {pass} for {repr input}"
  let report := LeanWasm.Conformance.run
  for value in ["", "abc", "λ🙂𐐷", "a\u0000b", String.ofList (List.replicate 4096 'x')] do
    check (LeanWasm.Conformance.byteArrayCases value) "ByteArray copy, append, or sharing changed"
  check report.passed s!"conformance report failed: {repr report}"
  check (report.natExact == 1208925819614629174718521) "Nat lost precision"
  check (report.intExact == -1208925819614629174760497) "Int lost precision"
  check
    (report.uint8Wrapped == 1 && report.uint16Wrapped == 1 &&
      report.uint32Wrapped == 1 && report.uint64Wrapped == 1)
    "an unsigned fixed-width integer did not wrap at its declared width"
  check
    (report.int8Wrapped.toInt == -128 && report.int16Wrapped.toInt == -32768 &&
      report.int32Wrapped.toInt == -2147483648 &&
      report.int64Wrapped.toInt == -9223372036854775808)
    "a signed fixed-width integer did not wrap at its declared width"
  check (report.utf8Bytes == 15 && report.utf8Scalars == 8 && report.utf8RoundTrip)
    "UTF-8 byte/scalar behavior changed"
  check (report.originalArray == #[3, 5, 8] && report.updatedArray == #[3, 5, 8, 13])
    "shared Array mutation changed an alias"
  check (report.closureResult == 81) "captured closure or higher-order call failed"
  check (report.thunkResult == 144) "thunk construction or forcing failed"
  check (report.mutableRefResult == 42) "ST.Ref mutation failed"
  check (report.exceptionCatchResult == 21) "typed exception was not caught with its payload"
  check (report.stdHashMapValue == some 32) "Std.HashMap insert/lookup failed"
  check report.leanJsonRoundTrip "Lean.Data.Json target parse/print failed"
  check
    (report.httpMethod == "POST" && report.httpVersion == "HTTP/1.1" &&
      report.httpHeaderRoundTrip)
    "Std.Http request data behavior changed"
  check (report.usizeBits == System.Platform.numBits && report.usizeWrapped.toNat == 0)
    "USize width or wrapping changed"
  check
    (report.isizeWrapped.toInt == -((2 : Int) ^ (System.Platform.numBits - 1)))
    "ISize width or wrapping changed"
  check
    (report.floatResultBits == 0x4019000000000000 && report.floatSpecialValues)
    "Float arithmetic, bit conversion, or special-value behavior changed"
  check (report.allocationChecksum == 6442418176)
    "allocation-pressure traversal produced the wrong checksum"
  check (LeanWasm.exportedAbiVersion () == LeanWasm.abiVersion) "exported ABI version changed"
  check (LeanWasm.exportedConformance () == report.encode) "exported conformance output changed"
  check
    (LeanWasm.exportedDispatch LeanWasm.Wire.conformanceOperation ==
      (LeanWasm.Wire.success 0 report.encode).encode)
    "conformance dispatch response changed"
  check
    (LeanWasm.dispatch "unknown" == (LeanWasm.Wire.failure 0 "unsupported operation").encode)
    "unknown dispatch operation was not rejected"
  let capabilities : LeanWasm.Browser.CapabilitySet :=
    { values := #[.console, .timer, .fetch] }
  check (capabilities.supports .timer && !capabilities.supports .dom)
    "capability membership changed"
  let hostCall := LeanWasm.Browser.HostCall.sleep 25
  check (hostCall.capability == .timer) "host call capability classification changed"
  check
    ((LeanWasm.Browser.HostCall.storageRemove .local "draft").capability == .storage &&
      (LeanWasm.Browser.HostCall.writeFile "/draft.bin" ByteArray.empty).capability ==
        .virtualFileSystem &&
      (LeanWasm.Browser.HostCall.domCreate "output").capability == .dom)
    "extended host call capability classification changed"
  let headers := Std.Http.Headers.empty.insert!
    "Accept" "application/wasm"
  let request : Std.Http.Request LeanWasm.Browser.FetchBody := {
    line := { method := .post, version := .v11, headers }
    body := .buffered "Lean".toUTF8
  }
  let fetchRequest : LeanWasm.Browser.FetchRequest := {
    url := "https://example.test/compile"
    request
    authentication := .required "compiler.write"
    credentials := .include
    redirect := .manual
    originPolicy := .allowed #["https://example.test"]
    limits := { requestBytes := 4, responseBytes := 16, headerBytes := 128 }
  }
  check (fetchRequest.request.line.method == Std.Http.Method.post)
    "browser Fetch request lost the Std.Http method"
  check
    (fetchRequest.request.line.headers.get? (Std.Http.Header.Name.ofString! "accept") ==
      some (Std.Http.Header.Value.ofString! "application/wasm"))
    "browser Fetch request lost the Std.Http headers"
  let fetchResponse : LeanWasm.Browser.FetchResponse := {
    url := "https://cdn.example.test/result"
    status := .http .ok
    responseType := .basic
    body := ByteArray.mk #[1, 2, 3]
  }
  let standardResponse := fetchResponse.toHttpResponse? .v20
  check (fetchResponse.body.size == 3 &&
      standardResponse.any (fun value => value.line.status.toCode == 200 && value.line.version == .v20))
    "browser Fetch response conversion lost standard HTTP values"
  let encodedFetch ← IO.ofExcept <| LeanWasm.Browser.Wire.HostRequest.encode
    (LeanWasm.Browser.HostRequest.mk 9 { slot := 2, generation := 3 } (.fetch fetchRequest))
  check
    (encodedFetch ==
      "{\"version\":2,\"requestId\":\"9\",\"scope\":{\"slot\":2,\"generation\":3}," ++
      "\"operation\":{\"kind\":\"fetch\",\"request\":{" ++
      "\"url\":\"https://example.test/compile\",\"method\":\"POST\"," ++
      "\"version\":\"HTTP/1.1\",\"headers\":[{" ++
      "\"name\":\"Accept\",\"value\":\"application/wasm\"}]," ++
      "\"body\":{\"kind\":\"buffered\",\"bytes\":\"TGVhbg\"}," ++
      "\"authentication\":{\"kind\":\"required\",\"permission\":\"compiler.write\"}," ++
      "\"credentials\":\"include\",\"redirect\":\"manual\"," ++
      "\"originPolicy\":{\"kind\":\"allowed\",\"origins\":[\"https://example.test\"]}," ++
      "\"limits\":{\"requestBytes\":\"4\",\"responseBytes\":\"16\"," ++
      "\"headerBytes\":\"128\"}}}}")
    s!"typed Fetch request wire encoding changed: {encodedFetch}"
  let retryFetch : LeanWasm.Browser.FetchRequest := {
    url := "https://example.test/read"
    request := { line := { method := .get, version := .v11 }, body := .buffered ByteArray.empty }
    policy := some {
      timeoutMs := 30000
      cancellation := .abort
      retry := .read
      attempts := 3
    }
  }
  let encodedRetryFetch ← IO.ofExcept <| LeanWasm.Browser.Wire.HostRequest.encode
    (LeanWasm.Browser.HostRequest.mk 17 { slot := 2, generation := 3 } (.fetch retryFetch))
  check
    (encodedRetryFetch ==
      "{\"version\":2,\"requestId\":\"17\",\"scope\":{\"slot\":2,\"generation\":3}," ++
      "\"operation\":{\"kind\":\"fetch\",\"request\":{" ++
      "\"url\":\"https://example.test/read\",\"method\":\"GET\"," ++
      "\"version\":\"HTTP/1.1\",\"headers\":[]," ++
      "\"body\":{\"kind\":\"buffered\",\"bytes\":\"\"}," ++
      "\"authentication\":{\"kind\":\"anonymous\"},\"credentials\":\"omit\"," ++
      "\"redirect\":\"error\",\"originPolicy\":{\"kind\":\"same-origin\"}," ++
      "\"limits\":{\"requestBytes\":\"8388608\",\"responseBytes\":\"8388608\"," ++
      "\"headerBytes\":\"65536\"},\"policy\":{" ++
      "\"timeoutMs\":\"30000\",\"cancellation\":\"abort\",\"retry\":\"read\"," ++
      "\"attempts\":3}}}}")
    s!"typed Fetch policy wire encoding changed: {encodedRetryFetch}"
  let invalidRetry := { retryFetch with request := request }
  check (match LeanWasm.Browser.Wire.HostRequest.encode
      (LeanWasm.Browser.HostRequest.mk 18 { slot := 2, generation := 3 }
        (.fetch invalidRetry)) with
    | .error _ => true
    | .ok _ => false)
    "browser Fetch accepted read retries for POST"
  let keyedHeaders := headers.insert! "Idempotency-Key" "compile-9"
  let keyedRetry : LeanWasm.Browser.FetchRequest := {
    url := "https://example.test/compile"
    request := { request with line := { request.line with headers := keyedHeaders } }
    policy := some { timeoutMs := 30000, retry := .keyed, attempts := 2 }
  }
  check (match LeanWasm.Browser.Wire.HostRequest.encode
      (LeanWasm.Browser.HostRequest.mk 19 { slot := 2, generation := 3 }
        (.fetch keyedRetry)) with
    | .ok _ => true
    | .error _ => false)
    "browser Fetch rejected a bounded POST retry with an idempotency key"
  let unsupportedFetch : LeanWasm.Browser.FetchRequest := {
    url := "https://example.test/http2"
    request := { line := { method := .get, version := .v20 }, body := .buffered ByteArray.empty }
  }
  check (match LeanWasm.Browser.Wire.HostRequest.encode
      (LeanWasm.Browser.HostRequest.mk 11 { slot := 2, generation := 3 }
        (.fetch unsupportedFetch)) with
    | .error _ => true
    | .ok _ => false)
    "browser Fetch accepted a protocol version it cannot select"
  check
    (LeanWasm.Browser.Wire.base64Url (ByteArray.mk #[0, 255, 16, 42]) == "AP8QKg")
    "base64url byte encoding changed"
  let domRequest ← IO.ofExcept <| LeanWasm.Browser.Wire.HostRequest.encode
    (LeanWasm.Browser.HostRequest.mk 10 { slot := 2, generation := 3 }
      (.domCall { slot := 4, generation := 5 } (.setText "Stop <now>")))
  check
    (domRequest ==
      "{\"version\":2,\"requestId\":\"10\",\"scope\":{\"slot\":2,\"generation\":3}," ++
      "\"operation\":{\"kind\":\"domCall\",\"target\":{\"slot\":4,\"generation\":5}," ++
      "\"operation\":\"setText\",\"payload\":{\"value\":\"Stop \\u003cnow\\u003e\"}}}")
    s!"typed DOM request wire encoding changed: {domRequest}"
  let storageRemoveRequest ← IO.ofExcept <| LeanWasm.Browser.Wire.HostRequest.encode
    (LeanWasm.Browser.HostRequest.mk 12 { slot := 2, generation := 3 }
      (.storageRemove .local "draft"))
  check
    (storageRemoveRequest ==
      "{\"version\":2,\"requestId\":\"12\",\"scope\":{\"slot\":2,\"generation\":3}," ++
      "\"operation\":{\"kind\":\"storageRemove\",\"area\":\"local\",\"key\":\"draft\"}}")
    s!"typed storage removal wire encoding changed: {storageRemoveRequest}"
  let writeFileRequest ← IO.ofExcept <| LeanWasm.Browser.Wire.HostRequest.encode
    (LeanWasm.Browser.HostRequest.mk 13 { slot := 2, generation := 3 }
      (.writeFile "/draft.bin" (ByteArray.mk #[0, 255, 16, 42])))
  check
    (writeFileRequest ==
      "{\"version\":2,\"requestId\":\"13\",\"scope\":{\"slot\":2,\"generation\":3}," ++
      "\"operation\":{\"kind\":\"writeFile\",\"path\":\"/draft.bin\"," ++
      "\"contents\":\"AP8QKg\"}}")
    s!"typed virtual-file write wire encoding changed: {writeFileRequest}"
  let removeFileRequest ← IO.ofExcept <| LeanWasm.Browser.Wire.HostRequest.encode
    (LeanWasm.Browser.HostRequest.mk 14 { slot := 2, generation := 3 }
      (.removeFile "/draft.bin"))
  check
    (removeFileRequest ==
      "{\"version\":2,\"requestId\":\"14\",\"scope\":{\"slot\":2,\"generation\":3}," ++
      "\"operation\":{\"kind\":\"removeFile\",\"path\":\"/draft.bin\"}}")
    s!"typed virtual-file removal wire encoding changed: {removeFileRequest}"
  let domQueryRequest ← IO.ofExcept <| LeanWasm.Browser.Wire.HostRequest.encode
    (LeanWasm.Browser.HostRequest.mk 15 { slot := 2, generation := 3 }
      (.domQuery "#application"))
  check
    (domQueryRequest ==
      "{\"version\":2,\"requestId\":\"15\",\"scope\":{\"slot\":2,\"generation\":3}," ++
      "\"operation\":{\"kind\":\"domQuery\",\"selector\":\"#application\"}}")
    s!"typed DOM query wire encoding changed: {domQueryRequest}"
  let domCreateRequest ← IO.ofExcept <| LeanWasm.Browser.Wire.HostRequest.encode
    (LeanWasm.Browser.HostRequest.mk 16 { slot := 2, generation := 3 }
      (.domCreate "output"))
  check
    (domCreateRequest ==
      "{\"version\":2,\"requestId\":\"16\",\"scope\":{\"slot\":2,\"generation\":3}," ++
      "\"operation\":{\"kind\":\"domCreate\",\"tagName\":\"output\"}}")
    s!"typed DOM creation wire encoding changed: {domCreateRequest}"
  check
    (LeanWasm.Wire.jsonString "quote=\" slash=\\ newline=\n" ==
      "\"quote=\\\" slash=\\\\ newline=\\n\"")
    "JSON string escaping changed"
  check
    (LeanWasm.Wire.jsonString "</script>&'" == "\"\\u003c/script\\u003e\\u0026\\u0027\"")
    "HTML-safe JSON escaping changed"

  let textCompletion : LeanWasm.Browser.HostCompletion :=
    .success 9007199254740993 (.text "Lean λ🚀\n")
  let decodedText ← decodeCompletion
    (LeanWasm.Browser.Wire.HostCompletion.encode textCompletion)
  check (match decodedText with
    | .success requestId (.text value) =>
      requestId == 9007199254740993 && value == "Lean λ🚀\n"
    | _ => false) "text host completion did not round-trip"
  let decodedEscapedText ← decodeCompletion
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"text\",\"value\":\"\\uD83D\\uDE80\"}}"
  check (match decodedEscapedText with
    | .success 1 (.text value) => value == "🚀"
    | _ => false) "JSON surrogate pair was not decoded"
  let scalarLimitedInput :=
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"text\",\"value\":\"🚀\"}}"
  check (match LeanWasm.Browser.Wire.HostCompletion.decode scalarLimitedInput
      { maxJsonChars := scalarLimitedInput.length } with
    | .ok (.success 1 (.text "🚀")) => true
    | _ => false) "JSON scalar limit rejected its exact bound"
  check (match LeanWasm.Browser.Wire.HostCompletion.decode scalarLimitedInput
      { maxJsonChars := scalarLimitedInput.length - 1 } with
    | .error _ => true
    | .ok _ => false) "JSON scalar limit counted an astral scalar as UTF-16 code units"

  let bytesCompletion : LeanWasm.Browser.HostCompletion :=
    .success 2 (.bytes (ByteArray.mk #[0, 1, 254, 255]))
  let decodedBytes ← decodeCompletion
    (LeanWasm.Browser.Wire.HostCompletion.encode bytesCompletion)
  check (match decodedBytes with
    | .success 2 (.bytes value) => value == ByteArray.mk #[0, 1, 254, 255]
    | _ => false) "binary host completion did not round-trip"

  let decodedFetch ← decodeCompletion
    ("{\"version\":2,\"requestId\":\"9007199254740993\",\"kind\":\"success\"," ++
      "\"value\":{\"kind\":\"fetchResponse\",\"value\":{" ++
      "\"url\":\"https://cdn.example.test/result\",\"status\":201," ++
      "\"statusText\":\"Created\",\"responseType\":\"cors\",\"headers\":[{" ++
      "\"name\":\"content-type\",\"value\":\"application/wasm\"}]," ++
      "\"body\":\"AAH-_w\"}}}")
  check (match decodedFetch with
    | .success 9007199254740993 (.fetchResponse value) =>
      value.url == "https://cdn.example.test/result" &&
      (match value.status with | .http status => status.toCode == 201 | .filtered => false) &&
      value.responseType == .cors &&
      value.headers.get?
        (Std.Http.Header.Name.ofString! "content-type") ==
          some (Std.Http.Header.Value.ofString! "application/wasm") &&
      value.body == ByteArray.mk #[0, 1, 254, 255]
    | _ => false) "Fetch host completion did not preserve exposed response values"
  let decodedFetchRoundTrip ← decodeCompletion
    (LeanWasm.Browser.Wire.HostCompletion.encode decodedFetch)
  check (match decodedFetchRoundTrip with
    | .success 9007199254740993 (.fetchResponse value) =>
      (match value.status with | .http status => status.toCode == 201 | .filtered => false) &&
        value.body.size == 4
    | _ => false) "Fetch host completion did not round-trip"

  let filteredFetch ← decodeCompletion
    ("{\"version\":2,\"requestId\":\"7\",\"kind\":\"success\"," ++
      "\"value\":{\"kind\":\"fetchResponseHead\",\"value\":{" ++
      "\"url\":\"\",\"status\":0,\"statusText\":\"\"," ++
      "\"responseType\":\"opaqueredirect\",\"headers\":[]}}}")
  check (match filteredFetch with
    | .success 7 (.fetchResponseHead value) =>
        value.status == .filtered && value.responseType == .opaqueRedirect && value.headers.isEmpty
    | _ => false) "filtered Fetch response head invented HTTP metadata"

  let decodedTimestamp ← decodeCompletion
    "{\"version\":2,\"requestId\":\"3\",\"kind\":\"success\",\"value\":{\"kind\":\"timestamp\",\"nanoseconds\":\"18446744073709551615\"}}"
  check (match decodedTimestamp with
    | .success 3 (.timestamp value) => value == (18446744073709551615 : UInt64)
    | _ => false) "UInt64 timestamp completion lost precision"

  let decodedHandle ← decodeCompletion
    "{\"version\":2,\"requestId\":\"8\",\"kind\":\"success\",\"value\":{\"kind\":\"handle\",\"value\":{\"slot\":4294967295,\"generation\":7}}}"
  check (match decodedHandle with
    | .success 8 (.handle value) =>
      value.slot == (4294967295 : UInt32) && value.generation == 7
    | _ => false) "generation-tagged handle completion did not decode"

  let decodedFailure ← decodeCompletion
    "{\"version\":2,\"requestId\":\"4\",\"kind\":\"failure\",\"error\":{\"code\":\"cancelled\",\"message\":\"scope ended\"}}"
  check (match decodedFailure with
    | .failure 4 error => error.code == .cancelled && error.message == "scope ended"
    | _ => false) "typed host failure did not decode"
  let decodedFailureRoundTrip ← decodeCompletion
    (LeanWasm.Browser.Wire.HostCompletion.encode decodedFailure)
  check (match decodedFailureRoundTrip with
    | .failure 4 error => error.code == .cancelled && error.message == "scope ended"
    | _ => false) "typed host failure did not round-trip"
  let decodedTimeout ← decodeCompletion
    "{\"version\":2,\"requestId\":\"5\",\"kind\":\"failure\",\"error\":{\"code\":\"timeout\",\"message\":\"deadline elapsed\"}}"
  check (match decodedTimeout with
    | .failure 5 error => error.code == .timeout && error.message == "deadline elapsed"
    | _ => false) "Fetch timeout failure did not decode"
  let decodedNetwork ← decodeCompletion
    "{\"version\":2,\"requestId\":\"6\",\"kind\":\"failure\",\"error\":{\"code\":\"network\",\"message\":\"connection lost\"}}"
  check (match decodedNetwork with
    | .failure 6 error => error.code == .network && error.message == "connection lost"
    | _ => false) "Fetch network failure did not decode"

  expectDecodeFailure
    "{\"version\":2,\"requestId\":\"1\",\"requestId\":\"2\",\"kind\":\"success\",\"value\":{\"kind\":\"unit\"}}"
    "duplicate completion field was accepted"
  expectDecodeFailure
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"unit\"},\"extra\":true}"
    "unknown completion field was accepted"
  expectDecodeFailure
    "{\"version\":2,\"requestId\":\"01\",\"kind\":\"success\",\"value\":{\"kind\":\"unit\"}}"
    "noncanonical request ID was accepted"
  expectDecodeFailure
    "{\"version\":2,\"requestId\":\"18446744073709551616\",\"kind\":\"success\",\"value\":{\"kind\":\"unit\"}}"
    "out-of-range request ID was accepted"
  expectDecodeFailure
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"bytes\",\"value\":\"AB\"}}"
    "noncanonical base64url was accepted"
  expectDecodeFailure
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"text\",\"value\":\"\\uD800\"}}"
    "unpaired Unicode surrogate was accepted"
  expectDecodeFailure
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"failure\",\"error\":{\"code\":\"other\",\"message\":\"bad\"}}"
    "unknown host error code was accepted"
  expectDecodeFailure
    "{\"version\":2,\"requestId\":\"1\",\"kind\":\"success\",\"value\":{\"kind\":\"unit\"}} trailing"
    "trailing input after host completion was accepted"
