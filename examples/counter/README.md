# Counter example

This example runs a Lean counter reducer in a browser worker. The page sends the
current model and each user action to Wasm, then renders the view returned by
Lean. Counter values use decimal strings to preserve `Int` and `Nat` precision.

Run it with:

```sh
bazel run //examples/counter:serve
```

Open <http://127.0.0.1:8080/examples/counter/>. The server listens on `0.0.0.0`;
set `PORT` to use another port.

Build the complete browser bundle with `bazel build //examples/counter:site`.

`Counter.dispatch` accepts requests such as `41|2|increment`, where the fields
are the current count, positive step, and command. Supported commands are
`increment`, `decrement`, `reset`, and `step=N`. It returns JSON containing the
next model and display values.
