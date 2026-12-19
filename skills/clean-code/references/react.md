# React pitfalls

- Keep components focused on one job; split coordination/data fetching from presentation when a component grows too broad.
- Prefer composition over boolean combinations that create unrelated modes. Use discriminated union props when modes are mutually exclusive.
- Use effects only to synchronize with external systems (subscriptions, browser APIs, network when no data library exists). Do not use effects to derive values that can be calculated during render or to mirror props into state.
- Treat dependency arrays as correctness contracts; do not suppress exhaustive-deps without a real external invariant. Stabilize callbacks/memoization only when identity or expensive work matters.
- Keep state local until multiple owners need it. Separate server/cache state from transient UI state. Render explicit loading, error, empty, and success states when those states exist; avoid collapsing them into one fallback.
- Keep render pure: no mutations, storage writes, timers, navigation, analytics, or network calls during render. Event handlers should name user intent.
- Organize files by ownership: keep private helpers/hooks/CSS modules with their owner; move shared code only to the nearest shared `common/`. Do not create broad dumping-ground folders preemptively.
- Tests: query by accessible role/name first, use `userEvent` for workflows, await async UI (`findBy...`/`waitFor`), and assert user-visible outcomes rather than CSS classes, DOM nesting, or layout implementation.
