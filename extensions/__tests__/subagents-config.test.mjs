// subagents-config.test.mjs
//
// Pins the step 4 role registry and plugin settings: exact role models and
// thinking levels, reviewer read-only/isolated profile, editor and guard
// excluded from flash/strong, builtin:mcp loaded by workers only,
// defaults/fallback/nesting/workflows/scheduling disabled, and the tested
// plugin version pinned in settings.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

function frontmatter(path) {
  const text = read(path);
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  assert.ok(match, path + " has frontmatter");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const idx = line.indexOf(":");
    assert.ok(idx > 0, "frontmatter line has key: " + line);
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { fields, body: match[2].trim() };
}

function extensionEntries(fields) {
  const raw = fields.extensions?.trim();
  if (raw === "true") return ["*"];
  if (raw === "false") return [];
  const inner = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return inner.split(",").map((item) => item.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

test("agent roles pin providers, models and thinking levels", () => {
  const flash = frontmatter("agents/flash.md");
  assert.equal(flash.fields.name, "flash");
  assert.equal(flash.fields.model, "opencode-go/deepseek-v4.1-flash");
  assert.equal(flash.fields.thinking, "low");
  assert.deepEqual(extensionEntries(flash.fields), ["*", "builtin:mcp"], "flash keeps other extensions and loads builtin:mcp");
  assert.match(flash.fields.exclude_extensions, /\bpi-nvim\b/);
  assert.match(flash.fields.exclude_extensions, /\bmind-guard\b/);
  assert.match(flash.fields.exclude_extensions, /\bworkmux-status\b/);
  assert.match(flash.fields.exclude_extensions, /\bmind-idle-notify\b/);
  assert.equal(flash.fields.tools, undefined, "flash keeps the full built-in worker toolset");
  assert.ok(flash.fields.description.length > 0);
  assert.match(flash.body, /codemode/i);

  const strong = frontmatter("agents/strong.md");
  assert.equal(strong.fields.name, "strong");
  assert.equal(strong.fields.model, "opencode-go/deepseek-v4.1-flash");
  assert.equal(strong.fields.thinking, "max");
  assert.deepEqual(extensionEntries(strong.fields), ["*", "builtin:mcp"], "strong keeps other extensions and loads builtin:mcp");
  assert.match(strong.fields.exclude_extensions, /\bpi-nvim\b/);
  assert.match(strong.fields.exclude_extensions, /\bmind-guard\b/);
  assert.match(strong.fields.exclude_extensions, /\bworkmux-status\b/);
  assert.match(strong.fields.exclude_extensions, /\bmind-idle-notify\b/);
  assert.equal(strong.fields.tools, undefined, "strong keeps the full built-in worker toolset");
  assert.ok(strong.fields.description.length > 0);
  assert.match(strong.body, /codemode/i);

  const reviewer = frontmatter("agents/reviewer.md");
  assert.equal(reviewer.fields.name, "reviewer");
  assert.equal(reviewer.fields.model, "opencode-go/glm-5.3-flash");
  assert.equal(reviewer.fields.thinking, "high");
  assert.equal(reviewer.fields.tools, "read");
  assert.equal(reviewer.fields.extensions, "false");
  assert.deepEqual(extensionEntries(reviewer.fields), [], "reviewer loads no extensions or MCP tools");
  assert.equal(reviewer.fields.isolated, "true");
  assert.ok(reviewer.fields.description.length > 0);
  assert.match(reviewer.body, /read/i);
});

test("subagents.json disables defaults, unknown fallback, model override, nesting, workflows and scheduling", () => {
  const settings = JSON.parse(read("subagents.json"));
  assert.equal(settings.disableDefaultAgents, true);
  assert.equal(settings.fallbackSubagent, "none");
  assert.equal(settings.allowModelOverride, false);
  assert.equal(settings.maxSubagentDepth, 0);
  assert.equal(settings.workflowsEnabled, false);
  assert.equal(settings.schedulingEnabled, false);
  assert.equal(settings.worktreeIsolation, false);
  assert.equal(settings.agentMentions, "off");
  assert.equal(settings.strictAgentFiles, true);
});

test("settings pins the tested opensec-pi-subagents version", () => {
  const settings = JSON.parse(read("settings.json"));
  const entries = [
    ...(Array.isArray(settings.packages) ? settings.packages : []),
    ...(Array.isArray(settings.piBolt?.packages) ? settings.piBolt.packages : []),
  ].map((entry) => (typeof entry === "string" ? entry : entry?.source));
  assert.ok(
    entries.includes("npm:opensec-pi-subagents@0.23.2"),
    "exact npm:opensec-pi-subagents@0.23.2 pin present in settings",
  );
});
