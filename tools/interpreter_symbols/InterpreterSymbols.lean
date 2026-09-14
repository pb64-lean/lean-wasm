import Lean

/-!
Lists the native symbols that Lean's IR interpreter may resolve for declarations
in the compiler environment.

The output is deliberately a superset.  A build rule intersects it with the
defined symbols reported by `llvm-nm` before passing the result to Emscripten.
-/

open Lean

namespace LeanWasm.InterpreterSymbols

private def declarationCandidates (env : Environment) (declName : Name) : Array String :=
  let stem := getSymbolStem env declName
  let candidates := #[stem, mkMangledBoxedName stem]
  let candidates :=
    match getExportNameFor? env declName with
    | some exportName => candidates.push exportName.toString
    | none => candidates
  let candidates :=
    match getExternNameFor env `c declName with
    | some externName => candidates.push externName
    | none => candidates
  if declName == `main then candidates.push "lean_main" else candidates

private def moduleCandidates (env : Environment) : Array String := Id.run do
  let mut candidates := #[]
  for moduleImport in env.header.modules do
    let package? := (env.getModuleIdx? moduleImport.module).bind env.getModulePackageByIdx?
    candidates := candidates.push
      (mkModuleInitializationFunctionName moduleImport.module package? .all)
    candidates := candidates.push
      (mkModuleInitializationFunctionName moduleImport.module package? .runtime)
    candidates := candidates.push
      (mkModuleInitializationFunctionName moduleImport.module package? .comptime)
  return candidates

private def uniqueSorted (symbols : Array String) : Array String :=
  symbols.qsort (· < ·) |>.foldl (init := #[]) fun result symbol =>
    if result.back? == some symbol then result else result.push symbol

private def render (symbols : Array String) : String :=
  String.intercalate "\n" symbols.toList ++ "\n"

private def usage : String :=
  "usage: interpreter_symbols <lean-sysroot> [output-file|-]"

unsafe def run (sysroot : System.FilePath) (output? : Option String) : IO UInt32 := do
  initSearchPath sysroot
  unsafe enableInitializersExecution
  let env ← importModules #[{ module := `Lean }] {} 0 (loadExts := true) (level := .private)
  let declarationSymbols := env.constants.fold (init := #[]) fun result name _ =>
    result ++ declarationCandidates env name
  let symbols := uniqueSorted (declarationSymbols ++ moduleCandidates env)
  let contents := render symbols
  match output? with
  | some outputFile => IO.FS.writeFile outputFile contents
  | none => IO.print contents
  return 0

end LeanWasm.InterpreterSymbols

unsafe def main (args : List String) : IO UInt32 := do
  match args with
  | [sysroot] => LeanWasm.InterpreterSymbols.run sysroot none
  | [sysroot, "-"] => LeanWasm.InterpreterSymbols.run sysroot none
  | [sysroot, outputFile] => LeanWasm.InterpreterSymbols.run sysroot outputFile
  | _ =>
    IO.eprintln LeanWasm.InterpreterSymbols.usage
    return 2
