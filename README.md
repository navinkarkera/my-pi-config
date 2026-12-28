# pi coding agent config

Clone to `~/.pi/agent` and pi reads settings, extensions, skills, prompt templates, and themes automatically.

## Quick start

```bash
git clone <this-repo> ~/.pi/agent
pi
```

## Mind

Mind runs as a native Pi TUI with a Neovim Markdown view. Delegation uses the pinned
`opensec-pi-subagents` package with profiles in `agents/{flash,strong,reviewer}.md` and
`subagents.json`; `extensions/mind-guard.ts` restricts the main Mind tools. Neovim owns the
private per-Mind socket and project routing.

`PI_CODING_AGENT_DIR` relocates the agent dir (state, config, sessions) together, following pi's
`getAgentDir`: a literal `~` or `~/` expands and the value is never trimmed. A relative or
`file://` value is refused before anything is written.

## Authentication

Pi supports OAuth (`/login`) or API keys. Credentials are stored in `auth.json` — never commit this file.

```bash
pi
/login
# or
export ANTHROPIC_API_KEY=sk-ant-...
pi
```

## Secrets

- `auth.json` — API keys / OAuth tokens (gitignored)
- `telegram.json` — Telegram bot tokens (gitignored)

Do not commit either file.

## Packages

Third-party extensions, skills, and prompts are declared in `settings.json` under `packages`. Pi auto-installs missing packages on startup when referenced from project `.pi/settings.json`. For global reinstall after a fresh clone:

```bash
pi install npm:pi-web-access
pi install npm:@codexstar/pi-listen
pi install npm:pi-nvim
pi install npm:@llblab/pi-telegram
```

Installed package caches live in `git/` and `npm/` — both gitignored.

## Ignored files

| Pattern | Reason |
|---------|--------|
| `auth.json`, `telegram.json` | Secrets |
| `git/`, `npm/` | Reinstallable package caches |
| `sessions/` | Conversation history (runtime state) |
| `tmp/` | Temp artifacts |
| `locks.json` | Runtime lock |
| `run-history.jsonl` | Runtime log |

## Local models

`models.json` defines an `lm-studio` provider pointing at `http://localhost:1234/v1`. The API key in that config is a dummy placeholder — LM Studio is a local server and ignores the key.
