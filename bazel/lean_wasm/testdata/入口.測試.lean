module

public import Init

initialize greeting : String ← pure "已初始化 λ"

@[export lean_wasm_unicode_dispatch]
public def dispatch (request : String) : String := greeting ++ ":" ++ request
