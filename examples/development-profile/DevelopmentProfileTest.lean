import LeanWasm.Development

open LeanWasm.Development

private def check (condition : Bool) (message : String) : IO Unit :=
  unless condition do
    throw (IO.userError message)

private def digest : String := String.ofList (List.replicate 64 'a')

private def file (path : String) : ArtifactFile := { path, sha256 := digest }

private def initModule : ModuleArtifacts := {
  moduleName := "Init"
  olean := file "lib/lean/Init.olean"
  ir := file "lib/lean/Init.ir"
  irSig := some (file "lib/lean/Init.ir.sig")
  initializerSymbol := "initialize_Init"
}

private def validManifest : BundleManifest := {
  identity := {
    leanVersion := exactLeanVersion
    leanRevision := exactLeanRevision
    target
    wordBits := targetWordBits
    runtimeAbi := LeanWasm.abiVersion
    emscriptenVersion := "6.0.9"
    checksOleanRevision := true
    threaded := true
    wasmSha256 := digest
    exportTableSha256 := digest
  }
  glue := file "compiler.mjs"
  modules := #[initModule]
  rootModules := #["Init"]
  runtimeInitializers := requiredRuntimeInitializers
}

def main : IO Unit := do
  check (implementationStatus == .unavailable)
    "development profile must not claim an implementation before a compiler bundle exists"
  check validManifest.isCompatible s!"valid candidate rejected: {repr validManifest.validate}"
  let wrongRevision := {
    validManifest with
    identity := { validManifest.identity with leanRevision := String.ofList (List.replicate 40 '0') }
  }
  check (wrongRevision.validate.any (·.code == .leanRevision))
    "mismatched Lean revision was accepted"
  let wrongWidth := {
    validManifest with identity := { validManifest.identity with wordBits := 64 }
  }
  check (wrongWidth.validate.any (·.code == .wordBits))
    "host-width module data was accepted for wasm32"
  let uncheckedOlean := {
    validManifest with identity := { validManifest.identity with checksOleanRevision := false }
  }
  check (uncheckedOlean.validate.any (·.code == .oleanRevisionCheck))
    "bundle without serialized-module revision checking was accepted"
  let missingIR := {
    validManifest with
    modules := #[{ initModule with ir := file "lib/lean/Init.olean" }]
  }
  check (missingIR.validate.any (·.code == .wrongExtension))
    "module without an .ir artifact was accepted"
  let duplicate := {
    validManifest with modules := validManifest.modules ++ validManifest.modules
  }
  check (duplicate.validate.any (·.code == .duplicateModule))
    "duplicate modules were accepted"
  let missingInitializer := {
    validManifest with runtimeInitializers := #["lean_initialize"]
  }
  check (missingInitializer.validate.any (·.code == .missingRuntimeInitializer))
    "incomplete static initialization contract was accepted"
  check (Worker.protocol == "lean-wasm/development/1") "worker protocol version changed"
  check ((Worker.CompileRequest.mk "#check Nat" "Main.lean" #["Init"]).imports == #["Init"])
    "resident compile request changed"
