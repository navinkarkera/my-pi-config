# Test pitfalls

- Test behavior contracts and observable outcomes, not private helper calls, intermediate shapes, internal ordering, or incidental implementation details. Assert implementation details only when they are the contract or protect a real bug.
- Keep tests proportionate: cover changed behavior, bug fixes, meaningful boundaries, error paths, and regressions. Use coverage tools to find gaps, not as a target to chase.
- Do not hide failures with skips, xfails, focused tests, or broad exclusions. Fix the issue or document a real external constraint.
- Keep unit tests fast, independent, repeatable, and self-validating; isolate slower integration tests intentionally. Avoid real network/database calls in unit tests.
- Prefer small realistic test data builders for large/repeated fixtures; override only fields relevant to the test. Avoid builders that hide setup or create invalid defaults.
- Test boundary conditions explicitly (empty, first/last, limits, invalid inputs). When a bug appears, test adjacent cases where practical.
- Async UI: use `findBy...`/`waitFor` and await interactions; avoid arbitrary sleeps unless behavior is timer-based. Test race/retry/cancellation behavior with controlled promises/fakes.
- React: use accessible queries (`getByRole`/name, `getByLabelText`, then `getByText`; test ids only as a last resort), `userEvent` for workflows, and assert visible/state outcomes rather than CSS/layout details. Avoid snapshots as the primary assertion for interactive UI.
- Python: keep pytest fixtures focused, prefer explicit setup over broad `autouse`, use `tmp_path`/in-memory fakes/DI, and `monkeypatch` at boundaries. Heavy patching of domain code signals a design or test-intent problem.
- One concept per test: multiple assertions are fine for one behavior; split unrelated concepts or state transitions.
