// mind-hybrid-workflow.mind.test.mjs
//
// Mind may read focused spans and edit/write exact established paths, and may
// delegate/worker-manage directly or through codemode. Discovery, search,
// commands, git and test tools stay with Workers on both paths. The guard
// enforces tool kinds only; path provenance stays a prompt rule.

import { test } from "node:test";
import assert from "node:assert/strict";
import { withFixture } from "./support/fixture.mjs";
import { installPiResolver } from "./support/pi-resolver.mjs";

installPiResolver();

/** First blocking tool_call decision, or null when the call is allowed. */
async function toolCallDecision(instance, event) {
	for (const handler of instance.handlers.get("tool_call") ?? []) {
		const result = await handler(event, instance.ctx);
		if (result?.block) return result;
	}
	return null;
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

test("Mind activates exact file and delegation tools, not discovery or command tools", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const mind = await fixture.load("mind");
		await mind.sessionStart();
		assert.deepEqual(
			mind.pi.getActiveTools(),
			["delegate", "delegate_async", "worker", "read", "edit", "write", "codemode"],
			"Mind keeps exact file tools and delegation, with no git/ripgrep/discovery tools",
		);

		for (const toolName of ["delegate", "delegate_async", "worker", "read", "edit", "write", "codemode"]) {
			assert.equal(
				await toolCallDecision(mind, { toolName, toolCallId: "direct-" + toolName, input: {} }),
				null,
				toolName + " direct call is allowed",
			);
		}
		for (const toolName of ["git", "ripgrep", "code_explore", "bash", "powershell", "grep", "find", "ls"]) {
			const decision = await toolCallDecision(mind, { toolName, toolCallId: "direct-" + toolName, input: {} });
			assert.equal(decision?.block, true, toolName + " direct call is blocked");
			assert.match(decision.reason, /Worker|delegate/i);
		}
	});
});

test("Mind codemode may call delegation/worker management and exact file tools only", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const mind = await fixture.load("mind");
		await mind.sessionStart();
		for (const toolName of ["delegate", "delegate_async", "worker", "read", "edit", "write"]) {
			assert.equal(
				await toolCallDecision(mind, { toolName, toolCallId: "nested-" + toolName, parentToolCallId: "c0", input: {} }),
				null,
				toolName + " stays callable from codemode",
			);
		}
		for (const toolName of ["code_explore", "ripgrep", "git", "bash", "powershell", "grep", "find", "ls", "codemode"]) {
			const decision = await toolCallDecision(mind, { toolName, toolCallId: "nested-" + toolName, parentToolCallId: "c0", input: {} });
			assert.equal(decision?.block, true, toolName + " nested codemode call is blocked");
			assert.match(decision.reason, /Worker|delegate/i);
		}
	});
});

test("Mind cannot execute git or ripgrep through their tools outside the tool_call guard", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const mind = await fixture.load("mind");
		await mind.sessionStart();
		const git = await mind.runTool("git", { command: "status" });
		assert.equal(git.isError, true);
		assert.match(git.content[0].text, /strong-worker|Worker/i);
		const rg = await mind.runTool("ripgrep", { query: "needle" });
		assert.equal(rg.isError, true);
		assert.match(rg.content[0].text, /mind|Worker/i);
	});
});

test("Mind prompt states hybrid exact-target policy and removes mandatory delegation conflicts", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const mind = await fixture.load("mind");
		const prompt = await systemPromptFor(mind, fixture.cwd);

		assert.match(prompt, /Allowed tools: delegate, delegate_async, worker, read, edit, write, codemode\./);
		assert.match(prompt, /Workers gather context; Mind may read focused spans and edit\/write only at exact paths already established by the user, prior verified context, or Worker evidence/);
		assert.match(prompt, /new file, the exact destination must be confirmed/);
		assert.match(prompt, /All discovery, search, broad context gathering, commands, git operations, test runs, and debug loops go to Workers/);
		assert.match(prompt, /blocked in Mind mode both directly and through codemode/);
		assert.match(prompt, /Direct\/assisted vs full delegation/);
		assert.match(prompt, /Delegation is not mandatory for exact-path reads\/edits\/writes/);
		assert.match(prompt, /Never edit\/write a file while a Worker is editing or may edit it; serialize overlapping writes/);
		assert.match(prompt, /behavioral: the tool guard blocks tool kinds but cannot verify path provenance or read span size/);

		assert.equal(/Never use write\/edit/.test(prompt), false, "direct exact-path edits are no longer forbidden");
		assert.equal(/Allowed tools:.*\b(git|ripgrep)\b/.test(prompt), false, "Mind tool list excludes git and ripgrep");
		assert.equal(/Codemode in mind exposes the tools above plus code_explore/.test(prompt), false, "Mind prompt no longer exposes code_explore");
		assert.equal(/tools\.code_explore/.test(prompt), false, "Mind prompt does not direct code_explore usage");
	});
});
