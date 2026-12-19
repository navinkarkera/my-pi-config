---
name: clean-code
description: Make the smallest correct change while matching existing code patterns. Use when writing, fixing, or refactoring TypeScript, Python, React, CSS, or tests; load a language reference only if relevant.
metadata:
  source: gosukiwi/clean-code-skills
  source-commit: ee98651d05bb8a54000fabb27c8760bca766f34b
  distilled-from: installed clean-* coding skills
---

# Clean Code

Goal: the smallest possible change that achieves the requested goal properly, without hacks.

- Fix the root cause, not the symptom. Understand the relevant code and existing patterns before editing.
- Reuse existing components, helpers, types, utilities, and conventions. Do not add a wrapper, abstraction, or new pattern unless it removes real duplication or protects an invariant.
- Touch only what the task needs. No unrelated cleanup, formatting, refactors, speculative features, or extra tests; leave unrelated files and user changes alone.
- Preserve behavior and public contracts unless the task requires changing them. In touched code, remove dead code and keep comments only for non-obvious constraints or contracts.
- Validate external data at boundaries and handle errors honestly. Do not use hacks, silent fallbacks, swallowed errors, or suppression/bypasses (lint/type/test disables, blanket ignores, unjustified `any` or casts, skipped tests, or monkeypatching internals) just to make checks pass.
- Keep names clear, functions focused, and control flow direct. Prefer the existing structure over a rule catalog.
- Keep tests proportionate to the risk and change. Test the changed behavior, bug fix, and meaningful boundary/error cases; assert observable behavior rather than implementation details. Do not rewrite unrelated tests or add tests only for coverage.
- Run the relevant checks. Stop when the goal is met and checks pass; report what changed and any remaining limitation.

Optional references — read only when relevant:
- TypeScript: [references/typescript.md](references/typescript.md)
- Python: [references/python.md](references/python.md)
- React: [references/react.md](references/react.md)
- CSS: [references/css.md](references/css.md)
- Tests: [references/tests.md](references/tests.md)

## Provenance

Distilled from installed coding rules in `~/.agents/skills/clean-*`, excluding review workflows. Install metadata in `~/.agents/.skill-lock.json` records source `gosukiwi/clean-code-skills` at commit `ee98651d05bb8a54000fabb27c8760bca766f34b` (GitHub). No license file was included in the installed skill set; confirm upstream terms before redistribution.
