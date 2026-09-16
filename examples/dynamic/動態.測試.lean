import Host

initialize unicodeGreeting : String ← pure "動態已初始化 λ"

@[export lean_wasm_dynamic_unicode_dispatch]
def unicodeDispatch (request : String) : String := unicodeGreeting ++ ":" ++ request
