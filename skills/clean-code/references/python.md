# Python pitfalls

- Type public functions and boundary values; use dataclasses, `TypedDict`, `Protocol`, enums, or literal unions for real shapes. Avoid `Any`, broad `dict[str, Any]`, and unchecked casts inside domain code.
- Parse/validate API, JSON, env, storage, and framework data at the edge. Keep vendor SDK and ORM models out of domain logic unless they are the domain; use context managers for files, locks, connections, sessions, and transactions.
- Do not use mutable default arguments (`items=[]`) or hidden module-level shared state. Use `None` and allocate inside the function when needed.
- Raise useful exception classes with context and preserve causes with `raise ... from error`. Catch specific exceptions; avoid bare `except` and broad `except Exception` outside process boundaries. Do not swallow failures or use `None` as a vague failure channel.
- In async code, use explicit `await` ordering and `asyncio.gather`/`TaskGroup` for independent work. Do not leave coroutines unawaited, share mutable state across awaits, or swallow `CancelledError`. Keep timeouts/retries/cancellation visible.
- Keep import-time work cheap. Avoid pass-through wrappers and hidden init/load/run sequences; return ready-to-use objects or model states explicitly.
- Tests: use focused fixtures, explicit setup over broad `autouse`, `tmp_path`/in-memory fakes, and `monkeypatch` at boundaries rather than deep domain patching.
