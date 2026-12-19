# Correctness and risk checks

Use these as prompts only when relevant, not a checklist to force findings from. Every finding still needs a concrete failing case. Trivial changes need proportionately light review, not ceremony.

## Correctness

- **Backwards compatibility:** existing callers break? Changed return types, removed exports, renamed public APIs, changed defaults, narrowed input types, altered event/callback signatures.
- **Logic errors:** off-by-one, `<` vs `<=`, inverted conditions, short-circuit that skips side effects, overflow/rounding, wrong time-zone/day boundary. Test values just below and just above limits against the rule the code follows, not only the ticket examples.
- **Missing null/undefined/None checks:** property access on nullable values, optional chaining that silently yields undefined where a value is required.
- **Unhandled states:** missing switch/if discriminant, async rejection, promises returning unexpected shapes, missing loading/error/empty states.
- **Behavioral mismatch:** code differs from the commit message, PR description, function name, or surrounding comments.
- **Type gaps with runtime impact:** assertions (`as`) skipping validation, `unknown`/`Any` never narrowed or validated, generic constraints too wide, untyped public contracts, mutable default arguments, casts hiding invalid external data.
- **Broken contracts:** documented/implied contract violations — a `find` that can return nothing while callers assume a hit, inconsistent sort comparator, command/query doing both.
- **Repeated conditionals / impossible states:** flag only when it causes a concrete bug or blocks the current change; do not request a new abstraction for a speculative future problem.

## Security and privacy

- **Injection:** SQL concatenation with input, `innerHTML`/`dangerouslySetInnerHTML` with unsanitized data, shell commands built from input, unsafe `subprocess(..., shell=True)`, template-literal query injection.
- **Secrets:** keys/tokens/passwords/private keys hardcoded or committed in `.env`, secrets logged or sent in client-facing errors.
- **Unsafe evaluation:** `eval`, `exec`, `new Function`, `setTimeout(string)`, dynamic import of user-controlled paths, unsafe deserialization (`pickle`, `yaml.load` on untrusted input).
- **Prototype pollution:** merging unvalidated external input without freezing or allowlisting keys.
- **Randomness:** `Math.random()` or Python `random` for tokens, session IDs, or anything security-sensitive; use Web Crypto, Node `crypto`, or Python `secrets`.
- **Auth:** new routes/endpoints missing auth middleware; missing role/permission checks; privilege escalation paths.
- **Data integrity:** swallowed errors, writes in the wrong order, missing transaction, partial failure leaving inconsistent state.
- **Privacy:** sensitive fields in logs, errors, telemetry, responses, or fixtures.

## Scale and performance

- **Races/lost updates:** check-then-write without atomicity, read-modify-write across awaits, shared mutable module state, per-process state that must be shared.
- **N+1 and quadratic work:** fetching related data inside a loop; `.find`/`.includes` inside `.filter`/`.map` over large arrays; nested loops over the same growing collection.
- **Unbounded growth:** arrays/maps/caches without eviction, listeners/subscriptions never cleaned up, per-request accumulation of global state.
- **Blocking:** synchronous file I/O in async paths, heavy computation without yielding, parsing unbounded input on the main thread/event loop.
- **Missing limits:** queries or API calls fetching all records without pagination, unbounded `SELECT *` on growing tables.
- **React:** missing keys, unstable objects/arrays/functions in deps or props, expensive render work without memoization when renders are frequent, effects used for ordinary derivation.
- **Hot paths:** repeated work in a tight loop or per request. Big slowdowns are findings; small wins are suggestions.

## Test coverage risk

- **Risky changed behavior without tests:** new branches, modified conditionals, parsers, money paths, security rules, data writes, or bug fixes with no test that fails if broken. Trivial, obvious, low-risk changes do not need new tests or extra validation.
- **Removed/disabled tests:** deleted tests or `.skip`/`xfail` covering behavior still in production.
- **Untested error paths:** catch blocks, fallbacks, retries, timeouts, invalid external shapes.
- **Critical paths without assertions:** auth, payment, data mutation, permissions, or transaction boundaries with no dedicated assertion.
- **Flaky indicators:** timing dependence, shared global state, test-order dependence, unawaited async, real clock/network without isolation.
- **Low-value tests:** re-proving a dependency default, library formatting, or the same app contract twice; trimming these may be worthwhile but keep security, ownership, constraint, transaction, and error contracts.

## Lean, root cause, and scope checks

- **Root cause:** does the change fix the underlying cause completely, or only patch the symptom? Flag a workaround or partial fix with the concrete failure case it leaves behind.
- **Avoidable scope:** flag unrelated refactors, drive-by cleanups, new features, or extra configuration not needed for the requested change, with the concrete cost or risk they add.
- Delete dead code, unused branches/helpers/exports/options, speculative features.
- Reuse an existing repo helper (name the path).
- Prefer stdlib/platform/native over a new dependency for a few lines.
- YAGNI: abstraction with one implementation, config nobody sets.
- Merge near-copies that must change together; split a function that mixes unrelated jobs, not one made shorter by line count.
- Do not propose new layers, frameworks, speculative abstractions, extra validation, or extra tests unless the change needs them. Keep review proportionate to the change.

## Verify before reporting

- Re-read the lines and confirm the caller exists, the value can really be empty, the code is really unused, and the failure case can reach the code.
- Prefer citing a concrete input/situation and the wrong result, or concrete evidence of avoidable scope/workaround cost. "This might have a bug" is not a finding.
- Assume the author is competent; if something looks intentional but risky, ask rather than assert.
- For a clean, small root-cause fix, say so without inventing extra work.
