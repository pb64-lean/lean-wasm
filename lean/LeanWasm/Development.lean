import LeanWasm.Protocol

/-!
Types for describing a candidate browser-hosted Lean development bundle.

This module is deliberately separate from `LeanWasm`. Importing the AOT application library does
not pull in development-profile declarations or imply that a browser compiler is available.
-/

namespace LeanWasm.Development

/-- Version of the development-bundle manifest contract. -/
def profileVersion : UInt32 := 1

/-- The only Lean source revision accepted by this checkout. -/
def exactLeanRevision : String := "24bef91f9a20a45f074729e869461d374687de1c"

def exactLeanVersion : String := "4.31.0-pre"

def target : String := "wasm32-emscripten"

def targetWordBits : Nat := 32

/-- A development bundle is not built or loadable by this repository yet. -/
inductive ImplementationStatus where
  | unavailable
  | experimental
  | supported
  deriving BEq, DecidableEq, Repr

def implementationStatus : ImplementationStatus := .unavailable

/-- A content-addressed file in a development bundle. -/
structure ArtifactFile where
  path : String
  sha256 : String
  deriving BEq, Repr

/--
Environment and executable compiler data for one module. The `.ir` file is mandatory because an
`.olean` alone does not contain the executable bodies needed by the interpreter. `.ir.sig` is an
optional current-Lean optimization and is still bound to the same identity and digest contract.
-/
structure ModuleArtifacts where
  moduleName : String
  olean : ArtifactFile
  ir : ArtifactFile
  irSig : Option ArtifactFile := none
  initializerSymbol : String
  deriving BEq, Repr

/-- Identity fields that must agree with both the compiler Wasm and every serialized module. -/
structure ArtifactIdentity where
  leanVersion : String
  leanRevision : String
  target : String
  wordBits : Nat
  runtimeAbi : UInt32
  emscriptenVersion : String
  checksOleanRevision : Bool
  threaded : Bool
  wasmSha256 : String
  exportTableSha256 : String
  deriving BEq, Repr

/-- Candidate bundle metadata. Validation does not make the unavailable implementation loadable. -/
structure BundleManifest where
  schemaVersion : UInt32 := profileVersion
  identity : ArtifactIdentity
  glue : ArtifactFile
  modules : Array ModuleArtifacts
  rootModules : Array String
  runtimeInitializers : Array String
  deriving BEq, Repr

inductive ValidationCode where
  | schemaVersion
  | leanVersion
  | leanRevision
  | target
  | wordBits
  | runtimeAbi
  | emscriptenVersion
  | oleanRevisionCheck
  | threads
  | malformedDigest
  | emptyPath
  | wrongExtension
  | emptyModules
  | missingInit
  | duplicateModule
  | duplicatePath
  | unknownRoot
  | missingRuntimeInitializer
  | invalidInitializerSymbol
  deriving BEq, DecidableEq, Repr

structure ValidationError where
  code : ValidationCode
  message : String
  deriving BEq, Repr

/-- Runtime calls required before the resident compiler can accept a request. -/
def requiredRuntimeInitializers : Array String := #[
  "lean_initialize_runtime_module",
  "lean_initialize",
  "lean_io_mark_end_initialization",
  "lean_init_search_path"
]

private def isLowerHex (c : Char) : Bool :=
  ('0' ≤ c && c ≤ '9') || ('a' ≤ c && c ≤ 'f')

def validSha256 (value : String) : Bool :=
  value.length == 64 && value.toList.all isLowerHex

private def hasDuplicates [BEq α] : List α → Bool
  | [] => false
  | value :: rest => rest.contains value || hasDuplicates rest

private def modulePaths (module : ModuleArtifacts) : List String :=
  module.olean.path :: module.ir.path :: module.irSig.toList.map (·.path)

private def checkFile (label extension : String) (file : ArtifactFile) : Array ValidationError := Id.run do
  let mut errors := #[]
  if file.path.isEmpty then
    errors := errors.push { code := .emptyPath, message := s!"{label} path is empty" }
  else if !file.path.endsWith extension then
    errors := errors.push {
      code := .wrongExtension
      message := s!"{label} path '{file.path}' must end with '{extension}'"
    }
  if !validSha256 file.sha256 then
    errors := errors.push {
      code := .malformedDigest
      message := s!"{label} must have a lowercase hexadecimal SHA-256 digest"
    }
  return errors

/--
Validate all compatibility information available before instantiating compiler Wasm. This rejects
nearby Lean versions and host-width module caches rather than attempting to deserialize them.
-/
def BundleManifest.validate (manifest : BundleManifest) : Array ValidationError := Id.run do
  let mut errors := #[]
  if manifest.schemaVersion != profileVersion then
    errors := errors.push { code := .schemaVersion, message := "unsupported development profile schema" }
  if manifest.identity.leanVersion != exactLeanVersion then
    errors := errors.push { code := .leanVersion, message := "Lean version does not match this checkout" }
  if manifest.identity.leanRevision != exactLeanRevision then
    errors := errors.push { code := .leanRevision, message := "Lean revision does not match this checkout" }
  if manifest.identity.target != target then
    errors := errors.push { code := .target, message := "development target must be wasm32-emscripten" }
  if manifest.identity.wordBits != targetWordBits then
    errors := errors.push { code := .wordBits, message := "development module data must use 32-bit object layouts" }
  if manifest.identity.runtimeAbi != LeanWasm.abiVersion then
    errors := errors.push { code := .runtimeAbi, message := "runtime ABI does not match this checkout" }
  if manifest.identity.emscriptenVersion.isEmpty then
    errors := errors.push { code := .emscriptenVersion, message := "Emscripten version must be pinned" }
  if !manifest.identity.checksOleanRevision then
    errors := errors.push {
      code := .oleanRevisionCheck
      message := "compiler must be built with serialized-module revision checking enabled"
    }
  if !manifest.identity.threaded then
    errors := errors.push {
      code := .threads
      message := "the current development profile requires the compiler's pthread build"
    }
  if !validSha256 manifest.identity.wasmSha256 then
    errors := errors.push { code := .malformedDigest, message := "compiler Wasm digest is malformed" }
  if !validSha256 manifest.identity.exportTableSha256 then
    errors := errors.push { code := .malformedDigest, message := "export table digest is malformed" }
  errors := errors ++ checkFile "compiler glue" ".mjs" manifest.glue
  if manifest.modules.isEmpty then
    errors := errors.push { code := .emptyModules, message := "development bundle has no modules" }
  let moduleNames := manifest.modules.toList.map (·.moduleName)
  if !moduleNames.contains "Init" then
    errors := errors.push { code := .missingInit, message := "development bundle must contain the Init module" }
  if hasDuplicates moduleNames then
    errors := errors.push { code := .duplicateModule, message := "development bundle repeats a module name" }
  for root in manifest.rootModules do
    if !moduleNames.contains root then
      errors := errors.push {
        code := .unknownRoot
        message := s!"root module '{root}' has no artifact entry"
      }
  let paths := manifest.modules.toList.flatMap modulePaths
  if hasDuplicates paths then
    errors := errors.push { code := .duplicatePath, message := "development bundle repeats an artifact path" }
  for initializer in requiredRuntimeInitializers do
    if !manifest.runtimeInitializers.contains initializer then
      errors := errors.push {
        code := .missingRuntimeInitializer
        message := s!"required runtime initializer '{initializer}' is not exported"
      }
  for module in manifest.modules do
    if module.moduleName.isEmpty then
      errors := errors.push { code := .duplicateModule, message := "module name is empty" }
    if module.initializerSymbol.isEmpty then
      errors := errors.push {
        code := .invalidInitializerSymbol
        message := s!"module '{module.moduleName}' has no statically linked initializer symbol"
      }
    errors := errors ++ checkFile s!"{module.moduleName} .olean" ".olean" module.olean
    errors := errors ++ checkFile s!"{module.moduleName} .ir" ".ir" module.ir
    if let some irSig := module.irSig then
      errors := errors ++ checkFile s!"{module.moduleName} .ir.sig" ".ir.sig" irSig
  return errors

def BundleManifest.isCompatible (manifest : BundleManifest) : Bool :=
  manifest.validate.isEmpty

namespace Worker

def protocol : String := "lean-wasm/development/1"

def initializeMethod : String := "lean-wasm.development.v1/initialize"
def compileMethod : String := "lean-wasm.development.v1/compile"
def resetMethod : String := "lean-wasm.development.v1/reset"
def statusMethod : String := "lean-wasm.development.v1/status"
def disposeMethod : String := "lean-wasm.development.v1/dispose"

inductive State where
  | cold
  | initializing
  | ready
  | elaborating
  | failed
  | disposed
  deriving BEq, DecidableEq, Repr

structure CompileRequest where
  source : String
  fileName : String
  imports : Array String := #["Init"]
  deriving BEq, Repr

inductive DiagnosticSeverity where
  | information
  | warning
  | error
  deriving BEq, DecidableEq, Repr

structure Position where
  line : Nat
  column : Nat
  deriving BEq, Repr

structure Diagnostic where
  severity : DiagnosticSeverity
  message : String
  start : Option Position := none
  «end» : Option Position := none
  deriving BEq, Repr

structure CompileResult where
  accepted : Bool
  diagnostics : Array Diagnostic := #[]
  environmentRevision : UInt64
  deriving BEq, Repr

inductive Request where
  | initialize (bundleId : String)
  | compile (request : CompileRequest)
  | reset
  | status
  | dispose
  deriving BEq, Repr

inductive Response where
  | initialized (environmentRevision : UInt64)
  | compiled (result : CompileResult)
  | state (value : State)
  | reset (environmentRevision : UInt64)
  | disposed
  | failed (code message : String)
  deriving BEq, Repr

end Worker

end LeanWasm.Development
