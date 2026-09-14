// The pinned runtime omits these five libuv fallbacks in Emscripten builds.
// Preserve their borrowed-object/IO-result ABI and report the missing browser
// capability without attempting to access a native socket.
#include <lean/lean.h>

static lean_obj_res unsupported_socket() {
    return lean_io_result_mk_error(lean_mk_io_user_error(
        lean_mk_string("native TCP/UDP sockets are unavailable in the browser; use a browser transport")));
}

extern "C" {
LEAN_EXPORT lean_obj_res lean_uv_tcp_wait_readable(b_lean_obj_arg) { return unsupported_socket(); }
LEAN_EXPORT lean_obj_res lean_uv_tcp_cancel_recv(b_lean_obj_arg) { return unsupported_socket(); }
LEAN_EXPORT lean_obj_res lean_uv_tcp_try_accept(b_lean_obj_arg) { return unsupported_socket(); }
LEAN_EXPORT lean_obj_res lean_uv_udp_wait_readable(b_lean_obj_arg) { return unsupported_socket(); }
LEAN_EXPORT lean_obj_res lean_uv_udp_cancel_recv(b_lean_obj_arg) { return unsupported_socket(); }
}
