// reviewer-tier.worker.test.mjs
//
// The reviewer tier is evidence-only. A reviewer process owns no tools, cannot
// reach codemode or a nested tool call, and receives a prompt that forbids
// repository exploration and tells it to ask the Mind for flash-gathered context.
//
// The restriction is a property of the tier, not of on-demand mode: no layout
// may hand a reviewer a tool.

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

async function startReviewer(fixture) {
	const fakeMind = await fixture.startFakeMind();
	const worker = await fixture.load("worker", {
		tier: "reviewer",
		// Every tool surface a reviewer might otherwise inherit, including codemode.
		activeTools: ["read", "bash", "codemode", "delegate"],
		settings: { defaultTools: ["read", "bash", "codemode", "delegate"] },
	});
	await worker.sessionStart();
	const conn = await fakeMind.next();
	await conn.waitFor((frame) => frame.type === "handshake", { label: "reviewer handshake" });
	return { worker, conn };
}

async function assertReviewerIsEvidenceOnly(worker, fixture) {
	assert.deepEqual(worker.pi.getActiveTools(), [], "a reviewer owns no tools");

	const prompt = await systemPromptFor(worker, fixture.cwd);
	assert.match(prompt, /\[REVIEWER WORKER MODE — Evidence only\]/);
	assert.match(prompt, /review ONLY the evidence the Mind hands you/);
	assert.match(prompt, /You have no tools/);
	assert.match(prompt, /MORE EVIDENCE NEEDED/);
	assert.doesNotMatch(prompt, /Codemode only/);
	assert.doesNotMatch(prompt, /STRONG WORKER MODE/);
	assert.doesNotMatch(prompt, /Subdelegate tools are available|delegate\(tier=\"flash\"\)/);

	for (const toolName of ["read", "bash", "write", "edit", "git", "ripgrep", "codemode", "delegate", "code_explore"]) {
		const direct = await toolCallDecision(worker, { toolName, toolCallId: "direct-" + toolName, input: { command: "ls", path: "a", code: "return 1" } });
		assert.equal(direct?.block, true, toolName + " must be blocked for a reviewer");
		assert.match(direct.reason, /review only the evidence|no tools/i);

		// A nested call is still a tool call: reviewer blocks it before any codemode parent check.
		const nested = await toolCallDecision(worker, { toolName, toolCallId: "nested-" + toolName, parentToolCallId: "c0", input: { command: "ls", path: "a", code: "return 1" } });
		assert.equal(nested?.block, true, toolName + " must be blocked even when nested");
	}
}

test("on-demand reviewer Worker has no tools and is evidence-only", { timeout: 20000 }, async () => {
	await withOnDemand(async () => {
		await withFixture({}, async (fixture) => {
			const { worker } = await startReviewer(fixture);
			await assertReviewerIsEvidenceOnly(worker, fixture);
		});
	});
});

test("the reviewer restriction is not on-demand only", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const { worker } = await startReviewer(fixture);
		await assertReviewerIsEvidenceOnly(worker, fixture);
	});
});
