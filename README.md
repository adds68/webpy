# WebPy

A local web app that runs Python and MicroPython code on this machine. You can paste code or open/drop a `.py` file.

## Run

```sh
npm start            # or: node server.js
```

Then open http://127.0.0.1:3000.

It has no dependencies and needs Node 18 or newer. The server finds `python3`/`python` and `micropython` on your PATH when it starts. Runtimes it can't find appear in the UI as unavailable. Install MicroPython with `brew install micropython`.

## Configuration (env vars)

| Var | Default | |
|---|---|---|
| `PORT` | `3000` | |
| `HOST` | `127.0.0.1` | Keep this on loopback: the app runs arbitrary code |
| `PYTHON_BIN` | `python3` | Override the interpreter path |
| `MICROPYTHON_BIN` | `micropython` | |
| `RUN_TIMEOUT_MS` | `10000` | The program and its child processes are killed after this |

## Limits & safety

- Code and stdin can be up to 1 MB each. Output is capped at 1 MB per stream, and a run stops at the cap. At most 4 runs at once.
- Each run happens in a fresh temp directory, which is deleted afterwards. Background processes started by your program are killed when it exits.
- There is **no sandbox**. Code runs with your user's permissions. The server only accepts requests from localhost and from its own origin, which blocks other websites and DNS-rebinding attacks. Don't expose it on a network.
