import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Engine } from "../src/engine.js";
import { TaskRunner, parsePlan, workSoFar } from "../src/tasks.js";
import { connectedStore, fakeProviders } from "./helpers.js";

const PLAN = JSON.stringify({ steps: [{ title: "Research", instructions: "r" }, { title: "Write", instructions: "w" }] });

function setup(script) {
  const store = connectedStore();
  let now = 1_700_000_000_000;
  const fake = fakeProviders(script);
  const engine = new Engine(store, { providers: fake.providers, now: () => now });
  const runner = new TaskRunner(store, engine, { now: () => now, autoStart: false });
  return { store, engine, runner, fake, tick: (ms) => (now += ms) };
}

test("plan parsing accepts JSON or a numbered list", () => {
  assert.deepEqual(parsePlan(`Here you go: ${PLAN}`).map((s) => s.title), ["Research", "Write"]);
  assert.deepEqual(parsePlan("1. Outline\n2. Draft\nnotes").map((s) => s.title), ["Outline", "Draft"]);
});

test("earlier work is shortened to fit, newest step kept whole", () => {
  const big = "x".repeat(30_000);
  const text = workSoFar([
    { title: "A", status: "done", output: big },
    { title: "B", status: "done", output: big },
    { title: "C", status: "todo" },
  ]);
  assert.ok(text.includes(`### B\n${big}`));
  assert.ok(text.includes("[…shortened]"));
  assert.ok(!text.includes("### C"));
});

test("a task plans, runs every step, finishes and saves a file", async () => {
  const { runner, store } = setup({ openai: [{ text: PLAN }, { text: "found facts" }, { text: "draft" }, { text: "FINAL" }] });
  const t = runner.create("Write a report");
  await runner.kick();
  const done = runner.get(t.id);
  assert.equal(done.status, "done");
  assert.deepEqual(done.steps.map((s) => s.output), ["found facts", "draft"]);
  assert.equal(done.result.content, "FINAL");
  assert.ok(fs.readFileSync(done.file, "utf8").includes("FINAL"));
  assert.equal(store.state.tasks.length, 1);
});

test("the limit runs out mid-task: work continues on a free model with no user action", async () => {
  const { runner, fake } = setup({
    openai: [{ text: PLAN }, { text: "step one" }, { error: "limit" }],
    openrouter: [{ text: "step two on free" }, { text: "final on free" }],
  });
  const t = runner.create("Long job");
  await runner.kick();
  const done = runner.get(t.id);
  assert.equal(done.status, "done");
  assert.equal(done.steps[0].model, "ChatGPT · gpt-x");
  assert.equal(done.steps[1].model, "GLM 4.5 Air (free)");
  assert.equal(done.result.model, "GLM 4.5 Air (free)");
  // Step two saw step one's work.
  assert.match(fake.calls.at(-2).messages.at(-1).content, /step one/);
});

test("when every model is out, the task waits and resumes by itself later", async () => {
  const { runner, tick } = setup({
    openai: [{ text: PLAN }, { error: "limit" }, { text: "s1" }, { text: "s2" }, { text: "final" }],
    openrouter: [{ error: "limit" }, { error: "limit" }],
  });
  const t = runner.create("Job");
  await runner.kick();
  let cur = runner.get(t.id);
  assert.equal(cur.status, "waiting");
  assert.ok(cur.nextTryAt > 0);
  assert.equal(runner.nextTask(), undefined, "not retried before its time");
  tick(30 * 60_000);
  await runner.kick();
  cur = runner.get(t.id);
  assert.equal(cur.status, "done");
  assert.equal(cur.result.content, "final");
});

test("a step cut off mid-reply is finished by the next model from where it stopped", async () => {
  const { runner, fake } = setup({
    openai: [{ text: PLAN }, { text: "The first half of step on", error: "limit" }],
    openrouter: [{ text: "one, and the second half." }, { text: "s2 free" }, { text: "final" }],
  });
  const t = runner.create("Job");
  await runner.kick();
  const cur = runner.get(t.id);
  assert.equal(cur.status, "done");
  assert.equal(cur.steps[0].output, "The first half of step one, and the second half.");
  // The backup saw the cut-off text and was asked to continue it.
  const handoff = fake.calls.find((c) => c.provider === "openrouter");
  assert.equal(handoff.messages.at(-2).role, "assistant");
  assert.equal(handoff.messages.at(-2).content, "The first half of step");
  assert.match(handoff.messages.at(-1).content, /Carry on from exactly where it stops/);
  assert.equal(cur.carry, undefined);
});

test("joining a continuation drops text the next model repeated", async () => {
  const { joinContinuation } = await import("../src/engine.js");
  assert.equal(joinContinuation("We compared five laptops and the best", "the best value is the Acer."), "We compared five laptops and the best value is the Acer.");
  assert.equal(joinContinuation("Hello", "world"), "Hello world");
});

test("a running task resumes after the app restarts", () => {
  const { store, engine } = setup({});
  store.update((s) => s.tasks.push({ id: "x", goal: "g", status: "running", steps: [], log: [] }));
  const runner = new TaskRunner(store, engine, { autoStart: false });
  assert.equal(runner.get("x").status, "queued");
});

test("pause and resume", async () => {
  const { runner } = setup({});
  const t = runner.create("Job");
  runner.pause(t.id);
  assert.equal(runner.get(t.id).status, "paused");
  assert.equal(runner.nextTask(), undefined);
  runner.resume(t.id);
  assert.equal(runner.get(t.id).status, "queued");
});

test("a reply that breaks for an unknown reason goes to the next model, and one refused again and again ends the task", async () => {
  const { runner, fake } = setup({
    openai: [{ text: PLAN }, { text: "Half of it ", error: "other" }],
    openrouter: [{ text: "and the rest." }, ...Array(9).fill({ text: "More." })],
  });
  const t = runner.create("Job");
  await runner.kick();
  const done = runner.get(t.id);
  assert.equal(done.status, "done");
  assert.equal(done.steps[0].output, "Half of it and the rest.");
  assert.equal(fake.calls.filter((c) => c.provider === "openai").length, 2);

  const no = setup({ openai: [{ text: PLAN }, ...Array(50).fill({ text: "I ", error: "rejected" })] });
  const u = no.runner.create("Job");
  await no.runner.kick();
  assert.equal(no.runner.get(u.id).status, "failed");
  assert.ok(no.fake.calls.length < 15, `${no.fake.calls.length} calls`);
});

test("a step longer than the model writes at once is finished in parts", async () => {
  const { runner } = setup({ openai: [{ text: PLAN }, { text: "The first part and", length: true }, { text: "and the second and", length: true }, { text: "and the end." }, { text: "draft" }, { text: "FINAL" }] });
  const t = runner.create("Job");
  await runner.kick();
  const done = runner.get(t.id);
  assert.equal(done.status, "done");
  assert.equal(done.steps[0].output, "The first part and the second and the end.");
  assert.equal(done.steps[0].continuedFrom, undefined);
});
