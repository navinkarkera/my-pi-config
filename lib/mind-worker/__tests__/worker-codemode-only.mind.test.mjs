// worker-codemode-only.mind.test.mjs
//
// Managed Workers reach tools only through codemode. This pins the enforcement:
// codemode stays active when settings omit it, direct tool calls are blocked,
// nested codemode calls pass, both tiers get the codemode-only prompt, and a
// Worker without a launcher assignment is refused.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { withFixture } from "./support/fixture.mjs";
import { installPiResolver } from "./support/pi-resolver.mjs";

installPiResolver();

/** The system prompt Pi builds after every before_agent_start handler has run. */
async function systemPromptFor(instance, cwd) {
	let systemPrompt = "BASE PROMPT";
	for (const handler of instance.handlers.get("before_agent_start") ?? []) {
		const result = await handler({ systemPrompt, systemPromptOptions: { cwd } });
		if (typeof result?.systemPrompt === "string") systemPrompt = result.systemPrompt;
	}
	return systemPrompt;
}

/** First blocking tool_call decision, or null when the call is allowed. */
async function toolCallDecision(instance, event) {
	for (const handler of instance.handlers.get("tool_call") ?? []) {
		const result = await handler(event, instance.ctx);
		if (result?.block) return result;
	}
	return null;
}

async function startWorker(fixture, loadOptions = {}) {
	const fakeMind = await fixture.startFakeMind();
	const worker = await fixture.load("worker", loadOptions);
	await worker.sessionStart();
	const conn = await fakeMind.next();
	await conn.waitFor((frame) => frame.type === "handshake", { label: "worker handshake" });
	return { worker, conn };
}

test("a flash Worker activates codemode even when settings omit it, and only codemode is permitted", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		// Settings expose only direct tools; codemode is not in defaultTools.
		const { worker } = await startWorker(fixture, { activeTools: ["read", "bash"], settings: { defaultTools: ["read", "bash"] } });
		assert.deepEqual(worker.pi.getActiveTools(), ["read", "bash", "codemode"], "existing tools stay active and codemode joins them");

		const prompt = await systemPromptFor(worker, fixture.cwd);
		assert.match(prompt, /\[WORKER — Codemode only\]/);
		assert.match(prompt, /Use only the codemode tool/);
		assert.match(prompt, /Direct tool calls are blocked/);
		assert.match(prompt, /No subdelegate tools are available/);
		assert.match(prompt, /run Git inspection and commands through tools\.bash/i);
		assert.doesNotMatch(prompt, /write, git, and ripgrep|tools\.git\b/);

		const directRead = await toolCallDecision(worker, { toolName: "read", toolCallId: "c1", input: { path: "a" } });
		assert.equal(directRead?.block, true);
		assert.match(directRead.reason, /use only codemode/i);
		const directBash = await toolCallDecision(worker, { toolName: "bash", toolCallId: "c2", input: { command: "ls" } });
		assert.equal(directBash?.block, true);

		const topCodemode = await toolCallDecision(worker, { toolName: "codemode", toolCallId: "c3", input: { code: "return 1" } });
		assert.equal(topCodemode, null, "the top-level codemode call is allowed");
		const nestedRead = await toolCallDecision(worker, { toolName: "read", toolCallId: "c4", parentToolCallId: "c3", input: { path: "a" } });
		assert.equal(nestedRead, null, "calls nested under codemode are allowed");
		const nestedBash = await toolCallDecision(worker, { toolName: "bash", toolCallId: "c5", parentToolCallId: "c3", input: { command: "ls" } });
		assert.equal(nestedBash, null);
		const nestedGitBash = await toolCallDecision(worker, { toolName: "bash", toolCallId: "c6", parentToolCallId: "c3", input: { command: "git status --short" } });
		assert.equal(nestedGitBash, null, "a flash Worker runs Git inspection through bash via codemode");
	});
});

test("a strong Worker gets the same codemode-only rule and no subdelegate instructions", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const { worker } = await startWorker(fixture, { tier: "strong", activeTools: ["read"], settings: { defaultTools: ["read"] } });
		assert.deepEqual(worker.pi.getActiveTools(), ["read", "codemode"]);

		const prompt = await systemPromptFor(worker, fixture.cwd);
		assert.match(prompt, /\[STRONG WORKER MODE — Codemode Tools\]/);
		assert.match(prompt, /You are a strong-tier worker\. Use only codemode/);
		assert.match(prompt, /a direct tool call is blocked/);
		assert.match(prompt, /no subdelegate tools are available/i);
		assert.doesNotMatch(prompt, /You have full access to the codemode tools .* and delegate/);
		assert.doesNotMatch(prompt, /Delegate to flash ONLY/);
		assert.doesNotMatch(prompt, /Never delegate to 'strong' tier/);

		const directWrite = await toolCallDecision(worker, { toolName: "write", toolCallId: "s1", input: { path: "a", content: "b" } });
		assert.equal(directWrite?.block, true);
		const nestedWrite = await toolCallDecision(worker, { toolName: "write", toolCallId: "s2", parentToolCallId: "s0", input: { path: "a", content: "b" } });
		assert.equal(nestedWrite, null);
	});
});

test("a hosted Worker without the on-demand marker is refused and connects nothing", { timeout: 15000 }, async () => {
	await withFixture({}, async (fixture) => {
		const fakeMind = await fixture.startFakeMind();
		process.env.MINDMUX_ADAPTER_SOCKET = join(fixture.root, "mx", "adapter.sock");
		process.env.MINDMUX_MANIFEST = join(fixture.root, "mx", "record.json");
		try {
			const worker = await fixture.load("worker", { activeTools: ["read", "bash"] });
			await worker.sessionStart();
			await new Promise((resolve) => setTimeout(resolve, 150));
			assert.deepEqual(fakeMind.connections, [], "no transport is opened in an unsupported mode");
			assert.deepEqual(worker.pi.getActiveTools(), ["read", "bash"], "no tool surface is installed");
		} finally {
			delete process.env.MINDMUX_ADAPTER_SOCKET;
			delete process.env.MINDMUX_MANIFEST;
		}
	});
});

test("a Worker role without a launcher assignment is refused and connects nothing", { timeout: 15000 }, async () => {
	await withFixture({}, async (fixture) => {
		const fakeMind = await fixture.startFakeMind();
		// No launcher role and no assigned id: nothing may be advertised.
		const interactive = await fixture.load("interactive", { activeTools: ["read", "bash"] });
		await interactive.commands.get("be-worker").handler("", interactive.ctx);

		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(fakeMind.connections, [], "no transport is opened without an assignment");
		assert.deepEqual(interactive.pi.getActiveTools(), ["read", "bash"], "no tool surface is installed");
	});
});
