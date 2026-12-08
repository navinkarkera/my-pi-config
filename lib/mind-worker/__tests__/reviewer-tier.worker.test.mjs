// reviewer-tier.worker.test.mjs
//
// The reviewer tier is evidence-only with one narrow exception: the built-in
// read tool, for verifying paths the Mind names. A reviewer cannot reach
// codemode, a shell, writes, search, git, delegation or a nested non-read tool
// call, and its prompt tells it to ask the Mind for flash-gathered context
// instead of exploring.
//
// The restriction is a property of the tier, not of on-demand mode: no layout
// may hand a reviewer any tool other than read.

import { test } from "node:test";
import assert from "node:assert/strict";
import { withFixture } from "./support/fixture.mjs";
import { installPiResolver } from "./support/pi-resolver.mjs";

installPiResolver();

async function withOnDemand(fn) {
	process.env.MINDMUX_ON_DEMAND = "1";
	try {
		return await fn();
	} finally {
		delete process.env.MINDMUX_ON_DEMAND;
	}
}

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

async function startReviewer(fixture, activeTools = ["read", "bash", "codemode", "delegate"]) {
	const fakeMind = await fixture.startFakeMind();
	const worker = await fixture.load("worker", {
		tier: "reviewer",
		// Every tool surface a reviewer might otherwise inherit, including codemode.
		activeTools,
		settings: { defaultTools: activeTools },
	});
	await worker.sessionStart();
	const conn = await fakeMind.next();
	await conn.waitFor((frame) => frame.type === "handshake", { label: "reviewer handshake" });
	return { worker, conn };
}

async function assertReviewerIsEvidenceOnly(worker, fixture) {
	assert.deepEqual(worker.pi.getActiveTools(), ["read"], "a reviewer owns read and nothing else");

	const prompt = await systemPromptFor(worker, fixture.cwd);
	assert.deepEqual(worker.pi.getActiveTools(), ["read"], "the prompt re-asserts the read-only allowlist");
	assert.match(prompt, /\[REVIEWER WORKER MODE — Evidence and focused reads\]/);
	assert.match(prompt, /Your only tool is read\./);
	assert.match(prompt, /from your own focused read/);
	assert.match(prompt, /Focused file checks are part of review/);
	assert.match(prompt, /Independent evidence gathering is not yours/);
	assert.match(prompt, /MORE EVIDENCE NEEDED/);
	assert.doesNotMatch(prompt, /You have no tools/);
	assert.doesNotMatch(prompt, /Codemode only/);
	assert.doesNotMatch(prompt, /STRONG WORKER MODE/);
	assert.doesNotMatch(prompt, /Subdelegate tools are available|delegate\(tier=\"flash\"\)/);

	const readInput = { path: "src/a.ts", offset: 1, limit: 20 };
	assert.equal(await toolCallDecision(worker, { toolName: "read", toolCallId: "direct-read", input: readInput }), null, "read must be allowed for a reviewer");
	assert.equal(await toolCallDecision(worker, { toolName: "read", toolCallId: "nested-read", parentToolCallId: "c0", input: readInput }), null, "read stays allowed when nested");

	for (const toolName of ["bash", "write", "edit", "git", "ripgrep", "codemode", "delegate", "code_explore"]) {
		const direct = await toolCallDecision(worker, { toolName, toolCallId: "direct-" + toolName, input: { command: "ls", path: "a", code: "return 1" } });
		assert.equal(direct?.block, true, toolName + " must be blocked for a reviewer");
		assert.match(direct.reason, /may only use read|no search, shell/i);

		// A nested call is still a tool call: reviewer blocks it before any codemode parent check.
		const nested = await toolCallDecision(worker, { toolName, toolCallId: "nested-" + toolName, parentToolCallId: "c0", input: { command: "ls", path: "a", code: "return 1" } });
		assert.equal(nested?.block, true, toolName + " must be blocked even when nested");
	}
}

test("on-demand reviewer Worker has read only and is evidence-only", { timeout: 20000 }, async () => {
	await withOnDemand(async () => {
		await withFixture({}, async (fixture) => {
			const { worker } = await startReviewer(fixture);
			await assertReviewerIsEvidenceOnly(worker, fixture);
		});
	});
});

test("read is activated for a reviewer even when the default tool set omits it", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const { worker } = await startReviewer(fixture, ["bash", "codemode"]);
		assert.deepEqual(worker.pi.getActiveTools(), ["read"], "read is available to a reviewer on its own");
		await systemPromptFor(worker, fixture.cwd);
		assert.deepEqual(worker.pi.getActiveTools(), ["read"], "the prompt keeps read active");
		assert.equal(await toolCallDecision(worker, { toolName: "read", toolCallId: "read-1", input: { path: "src/a.ts" } }), null);
		assert.equal((await toolCallDecision(worker, { toolName: "bash", toolCallId: "bash-1", input: { command: "ls" } }))?.block, true);
	});
});

test("the reviewer restriction is not on-demand only", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const { worker } = await startReviewer(fixture);
		await assertReviewerIsEvidenceOnly(worker, fixture);
	});
});
