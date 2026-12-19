---
name: code-review
description: Review code changes for correctness, safety, scale, tests, speed, and lean design; also reviews full codebases or named files. Use when asked to review a diff, PR, branch, commit, staged changes, or specific files before merge, or to check correctness, security, test coverage, or over-engineering. Not for explaining a change (use diff-guide) or rewriting it.
---

# Code Review

Review the change like the senior developer who will be paged when it breaks. Order of importance: correct, safe, holds under load, tested, fast, lean. This is a report; do not edit code.

**Priority:** the change should be the smallest complete root-cause fix. Flag a symptom patch, workaround, avoidable scope, or unrelated refactor only with concrete evidence of the risk or cost it adds. Do not ask for new abstractions, extra validation, more tests, or process that a trivial change does not need; scale the review depth to the change.

## Evidence and tools

- **Read-only / reviewer environments** (including Mind reviewer tier: only the `read` tool, with evidence handed in task/plan/context): work only from that handed evidence and the specific files you are asked or allowed to check. Focused reads of named paths or short spans to confirm a quoted line are review work. Never claim a search, command, test, or file you did not actually inspect. If the evidence is too thin for a needed search, test run, or broad repository read, state exactly what is missing and stop with `MORE EVIDENCE NEEDED` when the environment expects it.
- **Ordinary Pi:** inspect repository state and the diff, read connected code, callers, tests, and docs. Run tests or checks only when the user asks; otherwise cite what was not run.
- In every environment, follow the stricter host instruction when it narrows tools or output.

## 1. Scope and understand

- Target: named files, directory, commit, range, PR, or branch. Nothing named: review working-tree changes against `HEAD` (staged + unstaged), or the last commit if the tree is clean — say which you chose. Ask one short clarification only when plausible scopes materially differ.
- Read the diff, then the code it touches: callers of each changed function, functions it calls, tests, types, config, and README. When a signature, return value, or behavior changes, inspect every caller (or record the gap under Risks/Unknowns). For a trivial change, stop once the change is understood; do not load extra references or tracks by default.
- Find the repo's written conventions relevant to the change (`CODING_STANDARDS.md`, `CONTRIBUTING.md`, docs, linters, neighboring code). If none are available and conventions matter, say so.
- Infer the expected load from README or deploy config: one person running a script, or many users/processes. Judge scale against that and state the assumption.
- Review only code changed in the diff, plus unchanged code the change breaks. Skip generated files, lock files, and vendored dependencies.

## 2. Look for

1. **Correctness:** wrong result, crash, missed edge case (empty, zero, last item, rounding, time zones), broken callers, API/contract or backwards-compatibility breaks, type-narrowing gaps, behavior that differs from the commit/PR/intent, unhandled async rejection or missing state.
2. **Safety:** injection (SQL, HTML, shell, template), unsafe `eval`/`exec`/deserialization, hardcoded or logged secrets, missing auth/authorization, insecure randomness, prototype pollution, data loss (swallowed errors, wrong write order, missing transaction).
3. **Scale and performance:** check-then-write races, per-process work that must be shared, memory/lists that only grow, N+1 queries, O(n²) on growing input, missing pagination/limits, blocking the event loop, unnecessary React re-renders.
4. **Tests:** risky new logic or changed behavior with no test that fails when broken; deleted/skipped coverage still in use; untested error/retry/timeout paths; critical auth, payment, data-write or permission paths without assertions; flaky timing/global-state tests. Trivial, obvious, low-risk changes do not need new tests or extra validation. Flag tests that only re-prove a dependency default or the same contract twice; use the sibling `test-consolidation` skill when available and relevant.
5. **Lean, root cause, and scope:** does the change fix the underlying cause completely, or patch a symptom/work around it? Flag that, plus avoidable scope or unrelated refactors, with the concrete case or cost it leaves behind. Also flag code that should not exist or should be smaller — dead code/unused options/speculative features; reuse a helper already in the repo (name the path); use stdlib/platform instead of a new dependency; remove single-use abstractions and unset config; merge near-copies that must change together; split a function only by job, never by line count. A `shortcut:` (or older `ponytail:`) comment naming its limit is a decision, not a finding, unless the expected load already crosses that limit. Do not request speculative abstractions or extra validation/tests.
6. **Style:** only violations of repo conventions or readability harm, not personal taste. When language-specific guidance is actually needed, read `../clean-code/SKILL.md` and only the tracks relevant to the changed files. Trivial changes do not need that reference loaded. If a style finding overlaps a correctness finding on the same region, keep only the correctness one unless the concern is genuinely independent.

## 3. Check before you report

- Every finding needs a concrete case: this input or situation leads to this wrong result, or concrete evidence of avoidable scope/workaround cost. Re-read the lines and confirm the caller exists, the value can really be empty, and the code really is unused. No case, no finding.
- Separate confirmed issues from questions. Never invent line numbers; if exact lines are unavailable, cite the file and function.
- Recommend the smallest complete root-cause fix; prefer fixes that delete code. Do not add layers, frameworks, config, abstractions, or validation the problem does not need.
- Prefer a few high-signal findings over a long list. A 10-line diff should not produce 30 findings. Keep ceremony proportionate: no mandatory extra loads, test demands, or refactor requests for trivial changes. If the diff is too large to review well, say so and focus on the highest-risk files.

## 4. Output

In reviewer-only mode, follow `references/reviewer-mode.md` instead: skip the change summary and return only **Findings**, **Risks/Unknowns**, and **Verdict**. Otherwise use short sentences and everyday words, explain a technical term on first use, and start with `What this change does:` in two or three sentences. Number findings across severity groups, highest first:

```markdown
- [Critical|High|Medium|Low] path/to/file.ts:42 — Short title
  Evidence: quoted line, handed evidence, or focused read
  Problem: what is wrong, the concrete case, and why it matters
  Fix: smallest complete root-cause fix (or test to add only if needed)
  Confidence: high|medium|low
```

Severity: **Critical** breaks production, data, security, or builds; **High** likely bug/vulnerability or missing test for risky behavior; **Medium** edge case, maintainability, or weak test; **Low** optional polish (keep rare).

End with:
- `Risks/Unknowns:` what the evidence cannot establish, the load assumed, and checks not run (omit only if none).
- `Verdict:` `approve`, `approve with comments`, or `request changes` (in reviewer-only mode use `approve` or `needs work`).

If nothing is wrong, say `Looks good. Ship.` and one line on what you checked.

## Full codebase review

When the user asks to review a whole repo or a large directory with no diff target: prioritize entry points and public APIs, auth/security code, complex logic and state, data access/boundaries/integrations, then utilities. Batch by module, report the top 5–10 findings per module, and finish with a prioritized cross-repo summary.

## References

- `references/correctness.md` — deeper correctness, safety, performance, test, and scope checks when needed.
- `references/reviewer-mode.md` — read-only Mind reviewer constraints and exact output shape.
- `../clean-code/SKILL.md` — language-specific style tracks when relevant.
