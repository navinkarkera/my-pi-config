// worker-task-lifecycle.mind.test.mjs
//
// Mind-side half of plan 001: a timed-out, aborted or disconnected task keeps its
// worker busy until the worker acknowledges quiescence; the caller settles once
// and early; a foreign or stale terminal frame can never free or resolve another
// actor; the drain deadline closes the socket through the existing close funnel.
//
// Real extension as Mind, real Unix sockets, fake worker peers. No fixture flag
// fakes the drain.

import { test } from "node:test";
import assert from "node:assert/strict";
import { withFixture, waitUntil, sleep, withTimeout } from "./support/fixture.mjs";
import { installPiResolver } from "./support/pi-resolver.mjs";

installPiResolver();

async function startMind(fixture, workers) {
	const mind = await fixture.startMind();
	const clients = new Map();
	for (const worker of workers) {
		clients.set(worker.workerId, await fixture.connectWorker(worker));
	}
	await waitUntil(() => (fixture.readControl()?.connectedWorkers ?? 0) === workers.length, {
		timeout: 4000,
		label: "all workers connected",
	});
	return { mind, clients };
}

function taskFrame(client, needle) {
	return client.waitFor((frame) => frame.type === "task" && frame.task.includes(needle), {
		label: "task " + needle,
	});
}

function taskFrames(client, needle) {
	return client.seen((frame) => frame.type === "task" && (!needle || frame.task.includes(needle)));
}

function abortFrames(client, taskId) {
	return client.seen((frame) => frame.type === "abort" && (!taskId || frame.id === taskId));
}

test("timeout drains the worker: the caller settles and work is refused until the ack", { timeout: 20000 }, async () => {
	await withFixture({ taskTimeout: 1, workerCount: 1 }, async (fixture) => {
		const { mind, clients } = await startMind(fixture, [{ workerId: "assign-worker-0", tier: "flash" }]);
		const worker = clients.get("assign-worker-0");

		const pendingA = mind.runTool("delegate", { task: "task A", workerId: "assign-worker-0" });
		const taskA = await taskFrame(worker, "task A");

		const resultA = await withTimeout(pendingA, 6000, "caller timeout settlement");
		assert.equal(resultA.isError, true);
		assert.equal(resultA.details?.code, "TIMEOUT", "the caller settles once with TIMEOUT");

		await waitUntil(() => abortFrames(worker, taskA.id).length === 1, { timeout: 3000, label: "drain abort" });
		await sleep(150);
		const busy = await mind.runTool("delegate_async", { task: "task B", workerId: "assign-worker-0" });
		assert.equal(busy.isError, true, "a draining worker refuses work");
		assert.match(busy.content[0].text, /busy/i);
		assert.equal(taskFrames(worker, "task B").length, 0, "B must not be dispatched before the ack");

		worker.send({ type: "error", id: taskA.id, code: "ABORTED", message: "Task aborted" });
		await waitUntil(() => fixture.readControl()?.status === "worker-connected", { timeout: 3000, label: "drain acked" });
		const pendingB = mind.runTool("delegate", { task: "task B", workerId: "assign-worker-0" });
		const taskB = await taskFrame(worker, "task B");
		worker.send({ type: "result", id: taskB.id, explanation: "B done" });
		const doneB = await withTimeout(pendingB, 5000, "B result");
		assert.equal(doneB.content[0].text, "B done");
	});
});

test("an abort signal drains once: a second abort sends no frame and admits nothing until the ack", { timeout: 20000 }, async () => {
	await withFixture({ taskTimeout: 5, workerCount: 1 }, async (fixture) => {
		const { mind, clients } = await startMind(fixture, [{ workerId: "assign-worker-0", tier: "flash" }]);
		const worker = clients.get("assign-worker-0");

		const controller = new AbortController();
		const pending = mind.runTool("delegate", { task: "signal task", workerId: "assign-worker-0" }, { signal: controller.signal });
		const task = await taskFrame(worker, "signal task");

		controller.abort();
		const result = await withTimeout(pending, 5000, "abort settlement");
		assert.equal(result.isError, true);
		await waitUntil(() => abortFrames(worker, task.id).length === 1, { timeout: 3000, label: "drain abort" });

		const busy = await mind.runTool("delegate_async", { task: "waits for signal ack", workerId: "assign-worker-0" });
		assert.equal(busy.isError, true, "a draining worker refuses work");

		controller.abort();
		await sleep(150);
		assert.equal(abortFrames(worker, task.id).length, 1, "one abort frame only");
		assert.equal(taskFrames(worker, "waits for signal ack").length, 0, "no dispatch while draining");

		worker.send({ type: "error", id: task.id, code: "ABORTED", message: "Task aborted" });
		await waitUntil(() => fixture.readControl()?.status === "worker-connected", { timeout: 3000, label: "drain acked" });
		const pendingNext = mind.runTool("delegate", { task: "after the ack", workerId: "assign-worker-0" });
		const next = await taskFrame(worker, "after the ack");
		worker.send({ type: "result", id: next.id, explanation: "acked" });
		const done = await withTimeout(pendingNext, 5000, "post-ack result");
		assert.equal(done.content[0].text, "acked");
	});
});

test("fanout lane timeouts and aborts drain each worker until its ack", { timeout: 30000 }, async () => {
	await withFixture({ taskTimeout: 1, workerModels: [{ model: "stub/model", count: 3, tier: "flash" }] }, async (fixture) => {
		const workers = ["assign-worker-0", "assign-worker-1", "assign-worker-2"];
		const { mind, clients } = await startMind(fixture, workers.map((workerId) => ({ workerId, tier: "flash" })));

		const fanout = mind.runTool("delegate", { task: "run tests", strategy: "fanout", intent: "test" });
		const lanes = [];
		for (const workerId of workers) {
			lanes.push(await taskFrame(clients.get(workerId), "Lane"));
		}
		const result = await withTimeout(fanout, 8000, "fanout settlement");
		assert.match(result.content[0].text, /3 errors/, "one timed-out lane makes the fanout an error");
		for (const workerId of workers) {
			const worker = clients.get(workerId);
			await waitUntil(() => abortFrames(worker).length === 1, { timeout: 3000, label: "lane drain abort" });
			assert.equal(taskFrames(worker).length, 1, "a lane timeout must not re-dispatch the worker");
		}

		for (const workerId of workers) {
			const lane = lanes[workers.indexOf(workerId)];
			clients.get(workerId).send({ type: "error", id: lane.id, code: "ABORTED", message: "Task aborted" });
		}
		await waitUntil(() => fixture.readControl()?.status === "worker-connected", { timeout: 4000, label: "lanes acked" });

		const controller = new AbortController();
		const aborted = mind.runTool(
			"delegate",
			{ task: "abort lanes", strategy: "fanout", intent: "test" },
			{ signal: controller.signal },
		);
		for (const workerId of workers) await taskFrame(clients.get(workerId), "Lane");
		controller.abort();
		const abortedResult = await withTimeout(aborted, 5000, "aborted fanout");
		assert.match(abortedResult.content[0].text, /3 errors/, "every lane reports the abort");
		for (const workerId of workers) {
			const worker = clients.get(workerId);
			await waitUntil(() => abortFrames(worker).length === 2, { timeout: 3000, label: "lane abort drain" });
			assert.equal(taskFrames(worker).length, 2, "an aborted lane must not re-dispatch its worker");
		}
	});
});

test("no ack by the deadline: the drain closes the worker and a fresh assignment serves the next task", { timeout: 30000 }, async () => {
	await withFixture({ taskTimeout: 1, workerCount: 1 }, async (fixture) => {
		const { mind, clients } = await startMind(fixture, [{ workerId: "assign-worker-0", tier: "flash" }]);
		const worker = clients.get("assign-worker-0");

		const pendingA = mind.runTool("delegate", { task: "dead task", workerId: "assign-worker-0" });
		await taskFrame(worker, "dead task");
		const resultA = await withTimeout(pendingA, 6000, "caller timeout");
		assert.equal(resultA.details?.code, "TIMEOUT");

		await worker.waitForClose({ timeout: 12000 });
		await waitUntil(() => fixture.readControl()?.status === "ready", { timeout: 3000, label: "control ready after the deadline" });

		// The dead assignment keeps its id but has no transport, so it is refused, not re-routed.
		const after = await mind.runTool("delegate", { task: "after expiry", workerId: "assign-worker-0" });
		assert.equal(after.isError, true);
		assert.match(after.content[0].text, /not connected/i);

		// A fresh assignment still works after the deadline cleanup.
		const revived = await fixture.connectWorker({ workerId: "assign-worker-1", tier: "flash" });
		await waitUntil(() => (fixture.readControl()?.connectedWorkers ?? 0) === 1, {
			timeout: 4000,
			label: "revived worker connected",
		});
		const pending = mind.runTool("delegate", { task: "after expiry", workerId: "assign-worker-1" });
		const task = await taskFrame(revived, "after expiry");
		revived.send({ type: "result", id: task.id, explanation: "revived" });
		const done = await withTimeout(pending, 5000, "revived delegate");
		assert.equal(done.isError, undefined);
	});
});

test("a foreign ack or result cannot free or resolve another worker's task", { timeout: 30000 }, async () => {
	await withFixture({
		taskTimeout: 1,
		workerModels: [
			{ model: "stub/model", count: 1, tier: "strong" },
			{ model: "stub/model", count: 1, tier: "flash" },
		],
	}, async (fixture) => {
		const { mind, clients } = await startMind(fixture, [
			{ workerId: "assign-worker-flash", tier: "flash" },
			{ workerId: "assign-worker-strong", tier: "strong" },
		]);
		const flash = clients.get("assign-worker-flash");
		const strong = clients.get("assign-worker-strong");

		const pendingA = mind.runTool("delegate", { task: "flash task", workerId: "assign-worker-flash" });
		const taskA = await taskFrame(flash, "flash task");
		await withTimeout(pendingA, 6000, "caller timeout");

		strong.send({ type: "error", id: taskA.id, code: "ABORTED", message: "foreign ack" });
		await sleep(200);
		const stillBusy = await mind.runTool("delegate_async", { task: "after foreign ack", workerId: "assign-worker-flash" });
		assert.equal(stillBusy.isError, true, "a foreign ack must not free the draining worker");
		assert.equal(taskFrames(flash, "after foreign ack").length, 0);

		flash.send({ type: "error", id: taskA.id, code: "ABORTED", message: "Task aborted" });
		await waitUntil(() => fixture.readControl()?.status === "worker-connected", { timeout: 3000, label: "owned ack" });
		const pendingOwn = mind.runTool("delegate", { task: "owned ack work", workerId: "assign-worker-flash" });
		const dispatched = await taskFrame(flash, "owned ack work");
		flash.send({ type: "result", id: dispatched.id, explanation: "owned ack done" });
		const owned = await withTimeout(pendingOwn, 5000, "owned ack work");
		assert.equal(owned.content[0].text, "owned ack done");
	});

	await withFixture({
		taskTimeout: 5,
		workerModels: [
			{ model: "stub/model", count: 1, tier: "strong" },
			{ model: "stub/model", count: 1, tier: "flash" },
		],
	}, async (fixture) => {
		const { mind, clients } = await startMind(fixture, [
			{ workerId: "assign-worker-flash", tier: "flash" },
			{ workerId: "assign-worker-strong", tier: "strong" },
		]);
		const flash = clients.get("assign-worker-flash");
		const strong = clients.get("assign-worker-strong");

		const pending = mind.runTool("delegate", { task: "strong task", workerId: "assign-worker-strong" });
		const task = await taskFrame(strong, "strong task");

		flash.send({ type: "result", id: task.id, explanation: "foreign result" });
		await sleep(200);
		assert.equal(taskFrames(flash).length, 0, "the foreign result is ignored");

		strong.send({ type: "result", id: task.id, explanation: "real result" });
		const done = await withTimeout(pending, 5000, "real result");
		assert.equal(done.isError, undefined);
		assert.equal(done.content[0].text, "real result", "only the owning socket resolves the caller");
	});
});

test("reset guards: a draining worker is not reset target and teardown clears the drain once", { timeout: 25000 }, async () => {
	await withFixture({ taskTimeout: 1, workerCount: 1 }, async (fixture) => {
		const { mind, clients } = await startMind(fixture, [{ workerId: "assign-worker-0", tier: "flash" }]);
		const worker = clients.get("assign-worker-0");

		const pendingA = mind.runTool("delegate", { task: "drain target", workerId: "assign-worker-0" });
		await taskFrame(worker, "drain target");
		await withTimeout(pendingA, 6000, "caller timeout");
		await waitUntil(() => abortFrames(worker).length === 1, { timeout: 3000, label: "drain abort" });

		const resetTry = await mind.runTool("delegate", { task: "reset target", workerId: "assign-worker-0", reset: true });
		assert.equal(resetTry.isError, true);
		assert.match(resetTry.content[0].text, /busy/i, "reset cannot steal a draining worker");

		const plainTry = await mind.runTool("delegate_async", { task: "plain during drain", workerId: "assign-worker-0" });
		assert.equal(plainTry.isError, true, "a draining worker refuses plain work too");
		await sleep(150);
		assert.equal(taskFrames(worker, "plain during drain").length, 0, "the plain task is never sent");

		// Teardown owns the drain: it clears it and closes the transport.
		await mind.sessionShutdown();
		assert.equal(fixture.readControl()?.status, "stopped", "teardown stops the control state");
		await worker.waitForClose({ timeout: 3000 });
	});
});
