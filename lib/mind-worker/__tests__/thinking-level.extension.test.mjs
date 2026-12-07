// thinking-level.extension.test.mjs
//
// Where the extension applies the configured thinking levels: role activation,
// standalone Mind restore, and session replacement. The fake Pi records
// setModel/setThinkingLevel so the assertions can also pin the order (model first,
// then level).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withFixture } from "./support/fixture.mjs";
import { installPiResolver } from "./support/pi-resolver.mjs";

installPiResolver();

/** Rewrite the fixture's mind-worker.json; loadConfig() runs on every activation. */
function writeConfig(fixture, overrides) {
	const path = join(fixture.agentDir, "mind-worker.json");
	const config = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ ...config, ...overrides }, null, 2));
}

/** Record [model, id] / [thinking, level] in call order. modelRegistry.find must resolve. */
function recordCalls(instance) {
	const calls = [];
	instance.ctx.modelRegistry.find = (provider, id) => ({ provider, id });
	instance.pi.setModel = async (model) => {
		calls.push(["model", model.id]);
		return true;
	};
	instance.pi.setThinkingLevel = (level) => {
		calls.push(["thinking", level]);
	};
	return calls;
}

async function activateWorker(fixture, loadOptions = {}) {
	const worker = await fixture.load("worker", loadOptions);
	const calls = recordCalls(worker);
	await fixture.startFakeMind();
	await worker.sessionStart();
	return { worker, calls };
}

test("worker: the configured global level is applied after the model", { timeout: 20000 }, async () => {
	await withFixture({ workerModels: [{ model: "vendor/flash", count: 2, tier: "flash" }] }, async (fixture) => {
		writeConfig(fixture, { workerThinkingLevel: "high" });
		const { calls } = await activateWorker(fixture, { workerId: "assign-worker-1", tier: "flash" });
		assert.deepEqual(calls, [["model", "flash"], ["thinking", "high"]]);
	});
});

test("worker: an absent level keeps the pre-config max, an invalid one falls back to it", { timeout: 20000 }, async () => {
	await withFixture({ workerModels: [{ model: "vendor/flash", count: 1, tier: "flash" }] }, async (fixture) => {
		const first = await activateWorker(fixture, { workerId: "assign-worker-0", tier: "flash" });
		assert.deepEqual(first.calls, [["model", "flash"], ["thinking", "max"]]);

		writeConfig(fixture, { workerThinkingLevel: "ultra" });
		const second = await activateWorker(fixture, { workerId: "assign-worker-1", tier: "flash" });
		assert.deepEqual(second.calls, [["model", "flash"], ["thinking", "max"]]);
	});
});

test("worker: a per-entry level wins and an entry without one inherits the global level", { timeout: 20000 }, async () => {
	await withFixture({
		workerModels: [
			{ model: "vendor/flash", count: 1, tier: "flash", thinkingLevel: "low" },
			{ model: "vendor/strong", count: 1, tier: "strong" },
		],
	}, async (fixture) => {
		writeConfig(fixture, { workerThinkingLevel: "high" });

		const overridden = await activateWorker(fixture, { workerId: "assign-worker-0", tier: "flash" });
		assert.deepEqual(overridden.calls, [["model", "flash"], ["thinking", "low"]]);

		const inherited = await activateWorker(fixture, { workerId: "assign-worker-1", tier: "strong" });
		assert.deepEqual(inherited.calls, [["model", "strong"], ["thinking", "high"]]);
	});
});

test("mind: the configured level is applied after the model", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		writeConfig(fixture, { mindThinkingLevel: "high" });
		const mind = await fixture.load("mind");
		const calls = recordCalls(mind);
		await mind.sessionStart();
		assert.deepEqual(calls, [["model", "model"], ["thinking", "high"]]);
	});
});

test("mind: an absent or invalid level leaves Pi's own level untouched", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		const mind = await fixture.load("mind");
		const calls = recordCalls(mind);
		await mind.sessionStart();
		assert.deepEqual(calls, [["model", "model"]]);

		writeConfig(fixture, { mindThinkingLevel: "ludicrous" });
		const second = await fixture.load("mind");
		const secondCalls = recordCalls(second);
		await second.sessionStart();
		assert.deepEqual(secondCalls, [["model", "model"]]);
	});
});

test("replacement session: activation re-applies the configured level", { timeout: 20000 }, async () => {
	await withFixture({ workerModels: [{ model: "vendor/flash", count: 1, tier: "flash" }] }, async (fixture) => {
		writeConfig(fixture, { workerThinkingLevel: "low" });
		const { worker, calls } = await activateWorker(fixture, { workerId: "assign-worker-0", tier: "flash" });
		await worker.replaceSession();
		assert.deepEqual(calls, [
			["model", "flash"], ["thinking", "low"],
			["model", "flash"], ["thinking", "low"],
		]);
	});
});

test("legacy restore: the mind role applies the configured level", { timeout: 20000 }, async () => {
	await withFixture({}, async (fixture) => {
		writeConfig(fixture, { mindThinkingLevel: "minimal" });
		const mind = await fixture.load("none");
		mind.ctx.sessionManager.getEntries = () => [
			{ type: "custom", customType: "mind-worker-role", data: { role: "mind", cwd: fixture.cwd } },
		];
		const calls = recordCalls(mind);
		await mind.sessionStart();
		assert.deepEqual(calls, [["thinking", "minimal"]]);
	});
});

// ── Mind prompt: worker profile lines ────────────────────────────────────────
//
// Mind learns its tiers from the generated before_agent_start prompt, so the
// profile line must come from the resolved config (not hardcoded) and must not
// pretend a tier is a model or a context window.

/** The system prompt Pi builds after every before_agent_start handler has run. */
async function systemPromptFor(instance, cwd) {
	let systemPrompt = "BASE PROMPT";
	for (const handler of instance.handlers.get("before_agent_start") ?? []) {
		const result = await handler({ systemPrompt, systemPromptOptions: { cwd } });
		if (typeof result?.systemPrompt === "string") systemPrompt = result.systemPrompt;
	}
	return systemPrompt;
}

const PROFILE_PREFIX = "Worker profiles (from config): ";

test("mind prompt: one profile per tier/model/level, duplicates collapsed, no prewarmed pool", { timeout: 20000 }, async () => {
	await withFixture({
		workerModels: [
			{ model: "vendor/model", count: 2, tier: "flash", thinkingLevel: "low" },
			{ model: "vendor/model", count: 1, tier: "strong", thinkingLevel: "max" },
		],
	}, async (fixture) => {
		const mind = await fixture.load("mind");
		const prompt = await systemPromptFor(mind, fixture.cwd);
		assert.ok(
			prompt.includes(PROFILE_PREFIX + "flash: vendor/model (thinking: low); strong: vendor/model (thinking: max)."),
			"profiles are read from the resolved static worker tuples",
		);
		assert.equal(prompt.split("flash: vendor/model (thinking: low)").length - 1, 1, "the two identical flash workers collapse to one profile");
		// On-demand: no prewarmed pool and no configured count, only the profiles.
		assert.match(prompt, /No Worker is prewarmed; assign Workers on demand and reuse them across work\./);
	});
});

test("mind prompt: tiers are not promised different models or a bigger context window", { timeout: 20000 }, async () => {
	await withFixture({
		workerModels: [
			{ model: "vendor/model", count: 1, tier: "flash", thinkingLevel: "low" },
			{ model: "vendor/model", count: 1, tier: "strong", thinkingLevel: "max" },
		],
	}, async (fixture) => {
		const mind = await fixture.load("mind");
		const prompt = await systemPromptFor(mind, fixture.cwd);
		// The exact sentence is the source's; these are the facts it must carry.
		assert.match(prompt, /(same|one) model|different models/i);
		assert.match(prompt, /context window/i);
		assert.match(prompt, /deeper reasoning/i);
		assert.match(prompt, /not because/i);
		assert.equal(/deep context/i.test(prompt), false, "the old deep-context framing is gone");
	});
});

test("strong worker prompt: codemode/code_explore first, verification still banned, no delegation", { timeout: 20000 }, async () => {
	// codemode.mode "only" hides declared tools, so a prompt telling the worker to
	// use bash/edit/write freely would name tools it cannot call.
	await withFixture({ workerModels: [{ model: "vendor/model", count: 1, tier: "strong", thinkingLevel: "max" }] }, async (fixture) => {
		const worker = await fixture.load("worker", { workerId: "assign-worker-0", tier: "strong" });
		const prompt = await systemPromptFor(worker, fixture.cwd);
		assert.ok(prompt.includes("[STRONG WORKER MODE"), "the strong worker prompt is the one being checked");
		assert.match(prompt, /codemode/i);
		assert.match(prompt, /code_explore/);
		assert.match(prompt, /(known|identified|specific file|line range)/i, "a known file stays a direct read");
		assert.match(prompt, /tools\.read|read tool/i);
		assert.match(prompt, /do not[^.]*tests[^.]*type-check[^.]*lint[^.]*build/is, "tests/type-check/lint/build stay banned");
		assert.match(prompt, /Subdelegation is disabled and no subdelegate tools are available/i, "the Mind owns every Worker allocation");
		assert.equal(/never delegate to 'strong'/i.test(prompt), false, "the flash-delegation rule is gone with subdelegation");
		assert.equal(/use direct tools/i.test(prompt), false, "the 'use direct tools freely' conflict is gone");
	});
});
