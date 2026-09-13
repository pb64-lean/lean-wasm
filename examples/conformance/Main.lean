import LeanWasm

def main : IO UInt32 := do
  let report := LeanWasm.Conformance.run
  IO.println (LeanWasm.dispatch LeanWasm.Wire.conformanceOperation)
  return if report.passed then 0 else 1
