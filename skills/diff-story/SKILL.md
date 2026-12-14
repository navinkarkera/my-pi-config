---
name: diff-story
description: Tells a focused, end-to-end narrative of a change through named actors, concrete data, and the actual changed code. Use when explicitly invoked as /skill:diff-story for a branch, diff, commit range, working tree, or PR. Explanation only, not code review.
disable-model-invocation: true
---

# Diff Story

Emit the story as a normal assistant Markdown message so it appears directly in the user's editor buffer. Never create walkthrough files, notes, snapshots, or temp artifacts; never call `diff-walkthrough`, a viewer, tmux, or any CLI renderer; never edit files or mutate Git. Read-only investigation only.

## 1. Pin the scope in conversation

Inspect repository state first; state scope in the reply as repo + exact comparison + snapshot (`HEAD` SHA, branch, working-tree state). Defaults:
- **Current branch**: compare against the correct local base, not blindly `main`. If the branch has a configured local parent/upstream branch (`branch.<name>.merge`) that exists locally, use it; for stacked branches prefer the nearest local ancestor branch (`git merge-base --is-ancestor <branch> HEAD`) over the mainline. Otherwise use merge-base with local `main`/`master`/`develop`/`trunk` (or the `origin/HEAD` target). Verify with `git log --oneline --decorate --graph <base>..HEAD`.
- **Explicit ref/range**: use exactly what the user gave (`HEAD~1`, `A..B`, `A...B`, pathspec `-- path`).
- **Working diff**: include staged, unstaged, and untracked file contents (`git diff HEAD` plus untracked files); say so.
- **PR**: use available read-only tools (`gh pr view`, `gh pr diff`, read-only API/MCP); resolve its base/head refs locally. If no read-only access, stop and ask for a link or local refs; do not mutate the working tree.

Ask one short clarification only if plausible scopes differ materially. Keep this scope fixed for the story and for `next`. Before each `next`, check drift (`git rev-parse HEAD`, `git status --porcelain`, diff fingerprint); if changed, say so and ask whether to continue the pinned snapshot or refresh.

## 2. Ground the story in evidence

Read changed files plus only needed definitions, callers/callees, types, config, and tests to trace the full path end to end. Cite relative `path:line` and symbol names precisely. Label every claim **Fact** (from code/command output), **Inference** (reasoned, not proven), or **Unknown** (unverified). Do not invent shipped UI, behavior, or data; mark illustrative UI/scenarios as illustrative. Mention scope omissions briefly if relevant.

## 3. Tell one story at a time

Narrative, not review or file-by-file changelog. Open with one small realistic happy path using named actors, concrete data, and previous vs new behavior. Generic across projects: invent domain-appropriate names/values and clearly label them as illustrative when not from code. Example shape: instructor Ada creates a 10-point assignment, learner Ben submits 8/10, weighted 200% -> 16/20.

Use this structure:

```markdown
# Story 1 - <Plain-language title>

**Pinned scope:** <repo, branch, base...head, working tree, snapshot>
**Goal:** <what actors wanted and what changed>
**Previous -> new:** <before vs after behavior>
**Cast and data:** <named actors, concrete values (illustrative if invented)>

## What happens, step by step
1. **<actor> <acts>** - ... (`relative/path.ext:line`, `symbol`)
   `simple diagram / table / snippet` (**Fact** or **pseudocode (inference)**)
2. ...
<full chronological end-to-end flow through actual changes>

**User impact and caveats:** <observable effect, limits, compatibility; no invented shipped UI>
**Takeaway:** <one sentence>
**Next:** <one related complication with the same people and scope>. Say `next` to continue.
```

- Start with the happy path only; keep to the smallest story that shows the change.
- Include a compact sequence diagram, table, or snippet where it clarifies flow/data; label pseudocode and inferred diagrams.
- End after one takeaway with a short teaser for the next story and **pause** until the user says `next` or asks a question. Do not continue automatically.
- For `next`, reuse pinned scope, actors, data, and prior events; check drift first; tell the next concrete complication (for example an unpublished weight change and what the callback computes) grounded in actual code. Carry context across turns in the conversation.
- If the user asks for a different scope, explicitly re-pin it before continuing.
