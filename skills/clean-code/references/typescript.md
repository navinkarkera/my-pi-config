# TypeScript pitfalls

- Treat API, JSON, env, storage, and SDK data as `unknown` until validated; parse at the edge and pass typed values inward. Avoid `any` and unnecessary `as` assertions; narrow instead. Use `satisfies` when checking object literals without widening.
- Keep public types explicit. Use discriminated unions or literal unions for closed states; make dispatch exhaustive with a `never` guard when adding variants should fail compilation.
- Keep external DTOs separate from domain models when shapes/units/nullability differ. Do not leak vendor SDK types through app code; wrap awkward clients at the boundary.
- Throw `Error` objects with useful context. Catch as `unknown` and narrow; preserve causes (`cause`). Do not swallow failures or use `null`/`undefined` for every failure mode.
- Make async ordering explicit: sequential `await` when order matters, `Promise.all` for independent work; do not use `forEach(async ...)`. Avoid shared mutable state across awaits; keep timeouts, retries, cancellation, and fallbacks visible and named.
- Prefer declarations near use, straightforward dependency direction, and small public exports. Avoid pass-through wrappers and empty abstractions.
- Keep modules focused; split only when responsibilities genuinely differ. Prefer direct code over speculative indirection.
- Tests should assert observable behavior, not private helpers or incidental data shapes.
