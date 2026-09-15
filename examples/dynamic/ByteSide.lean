import Host

@[export lean_wasm_dynamic_bytes_dispatch]
def dispatchBytes (request : ByteArray) : ByteArray :=
  ⟨request.data.map (· ^^^ 255)⟩
