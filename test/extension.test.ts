import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { CACHE_WARMING_MAX_IDLE_AGE_MS, getCacheWarmingDelayMs } from "@earendil-works/pi-ai";
import { GITHUB_COPILOT_MODELS } from "@earendil-works/pi-ai/providers/github-copilot.models";
import keepCacheWarm from "../index.ts";

const MINUTE = 60_000;

/** An Anthropic-style model with a 5-minute cache tier and replayable (adaptive) thinking. */
const anthropicStyleModel = {
  provider: "anthropic",
  id: "test-model",
  api: "anthropic-messages",
  reasoning: true,
  cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  promptCache: { short: 300, long: 3600 },
  compat: { forceAdaptiveThinking: true },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
};

/** How the fake Pi differs from the default: Pi 1.7 has no `appendUsage`; a failing provider answers each warm with an error. */
type Variant = { withoutAppendUsage?: boolean; warmError?: string };

/** Loads the extension against a fake Pi (1.8 shape by default) and drives one real request, a tool call, and the settle. */
function harness(prefixTokens: number, warmRead = prefixTokens, model: any = anthropicStyleModel, variant: Variant = {}) {
  const handlers = new Map<string, Function>();
  const branch: { type: string; kind: string; timestamp: string }[] = [];
  const entries: { customType: string; data: any }[] = [];
  const usageRecords: unknown[] = [];
  const warms: unknown[] = [];
  let tool: any;
  const pi: any = {
    on: (event: string, handler: Function) => handlers.set(event, handler),
    registerTool: (definition: any) => (tool = definition),
    registerMessageRenderer() {},
    appendEntry: (customType: string, data: any) => entries.push({ customType, data }),
    appendUsage: variant.withoutAppendUsage ? undefined : (record: unknown) => usageRecords.push(record),
    sendMessage: (message: any) => entries.push({ customType: "message", data: message }),
    getSettings: () => ({}),
  };
  const ctx: any = {
    model,
    thinkingLevel: "low",
    ui: { setStatus() {} },
    sessionManager: { getBranch: () => branch, getSessionId: () => "session" },
    modelRegistry: {
      streamSimple: (_model: unknown, _context: unknown, options: any) => {
        warms.push(options.onPayload());
        const usage = { input: 2, output: 1, cacheRead: warmRead, cacheWrite: prefixTokens - warmRead, cost: { total: 0.001 } };
        const message = variant.warmError
          ? { stopReason: "error", errorMessage: variant.warmError, provider: "anthropic", model: model.id, usage }
          : { stopReason: "stop", provider: "anthropic", model: model.id, responseModel: `${model.id}-20261201`, usage };
        return { result: async () => message };
      },
    },
  };
  keepCacheWarm(pi);
  const realRequest = () => {
    handlers.get("before_provider_request")!({ payload: { model: model.id, max_tokens: 128_000 } }, ctx);
    handlers.get("message_end")!({ message: { role: "assistant", usage: { cacheRead: 0, cacheWrite: prefixTokens } } }, ctx);
  };
  /** Pi's own idle warmer: decides at its slot, records `cache_warm` when the refresh completes `latencyMs` later. */
  const simulatePi = (refreshes: number, latencyMs: number) => {
    let previousCompletion = Date.now();
    const next = (remaining: number) => {
      if (remaining === 0) return;
      setTimeout(() => {
        handlers.get("cache_warming_decision")!({ type: "cache_warming_decision", action: "warm" }, ctx);
        setTimeout(() => {
          previousCompletion = Date.now();
          branch.push({ type: "usage", kind: "cache_warm", timestamp: new Date(previousCompletion).toISOString() });
          next(remaining - 1);
        }, latencyMs);
      }, previousCompletion + 270_000 - Date.now());
    };
    next(refreshes);
  };
  return {
    entries,
    usageRecords,
    warms,
    simulatePi,
    async arm(minutes: number) {
      handlers.get("agent_start")!({}, ctx);
      realRequest();
      const result = await tool.execute("call", { minutes }, undefined, undefined, ctx);
      realRequest();
      handlers.get("agent_settled")!({ aborted: false }, ctx);
      return result;
    },
    /** A custom message (team message, reminder) that wakes the agent for one turn without calling the tool. */
    async wake(turnMs: number) {
      handlers.get("agent_start")!({}, ctx);
      await advance(turnMs);
      realRequest();
      handlers.get("agent_settled")!({ aborted: false }, ctx);
    },
    /** A custom message stored while idle, without starting a turn. */
    storeCustomMessage() {
      const message = { role: "custom", customType: "team-message", content: "hello", display: true };
      handlers.get("message_start")?.({ message }, ctx);
      handlers.get("message_end")!({ message }, ctx);
      branch.push({ type: "custom_message", kind: "", timestamp: new Date(Date.now()).toISOString() });
    },
    async cancel() {
      handlers.get("agent_start")!({}, ctx);
      realRequest();
      await tool.execute("call", { minutes: 0 }, undefined, undefined, ctx);
      realRequest();
      handlers.get("agent_settled")!({ aborted: false }, ctx);
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function advance(milliseconds: number) {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 1_000) {
    mock.timers.tick(1_000);
    await flush();
  }
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 }));
afterEach(() => mock.timers.reset());

test("Pi's cache-warming contract this extension builds on", () => {
  assert.equal(CACHE_WARMING_MAX_IDLE_AGE_MS, 30 * MINUTE);
  assert.equal(getCacheWarmingDelayMs(300_000), 270_000);
});

test("a model is warmed by its declared cache policy, not its provider: Copilot Claude from this pin's catalog", async () => {
  const copilotClaude = GITHUB_COPILOT_MODELS["claude-sonnet-5.5"];
  const run = harness(3_000, 3_000, copilotClaude);
  const result = await run.arm(20);
  assert.equal(result.details.grantedMinutes, 20);
  await advance(281_000);
  assert.deepEqual(run.warms, [{ model: copilotClaude.id, max_tokens: 1 }]);
});

test("minutes means warm until N minutes from now", async () => {
  const result = await harness(3_000).arm(40);
  assert.match(result.content[0].text, /^Keeping the cache warm until 40 min from now/);
  assert.equal(result.details.grantedMinutes, 40);
});

test("cap is about 55 minutes when Pi will not warm this context", async () => {
  const result = await harness(3_000).arm(120);
  assert.equal(result.details.piWillWarm, false);
  assert.equal(result.details.grantedMinutes, 54);
  assert.match(result.content[0].text, /until 54 min from now .*, not 120: past that, a cold restart is cheaper/);
});

test("cap is about 81 minutes when Pi warms its idle 30 minutes", async () => {
  const result = await harness(200_000).arm(120);
  assert.equal(result.details.piWillWarm, true);
  assert.equal(result.details.grantedMinutes, 81);
});

test("Pi will not warm: first own warm one slot after the request, replaying the payload with max_tokens 1", async () => {
  const run = harness(3_000);
  await run.arm(40);
  await advance(279_000);
  assert.equal(run.warms.length, 0);
  await advance(2_000);
  assert.deepEqual(run.warms, [{ model: anthropicStyleModel.id, max_tokens: 1 }]);
});

test("Pi warming with 19 s refreshes in flight: no own warm until Pi stops at its horizon, then one slot after its last record", async () => {
  const run = harness(200_000);
  await run.arm(60);
  run.simulatePi(6, 19_000);
  await advance(6 * 289_000 + 279_000);
  assert.equal(run.warms.length, 0);
  await advance(2_000);
  assert.equal(run.warms.length, 1);
});

test("Pi stops early after two refreshes: take over one slot after its last record, before the entry expires", async () => {
  const run = harness(200_000);
  await run.arm(60);
  run.simulatePi(2, 19_000);
  await advance(2 * 289_000 + 279_000);
  assert.equal(run.warms.length, 0);
  await advance(2_000);
  assert.equal(run.warms.length, 1);
});

test("a warm that does not read the whole prefix stops warming and says so", async () => {
  const run = harness(3_000, 1_651);
  await run.arm(40);
  await advance(281_000);
  assert.equal(run.warms.length, 1);
  const stop = run.entries.find((entry) => entry.data.kind === "stop");
  assert.equal(stop?.data.reason, "guard");
  const message = run.entries.find((entry) => entry.customType === "message");
  assert.match(message?.data.content, /did not read the prefix from the cache: read 1651 of 3000 tokens, wrote 1349/);
  await advance(10 * MINUTE);
  assert.equal(run.warms.length, 1);
});

test("the guard-stop messages the agent receives, byte for byte: a lost cache and a failed warm with a two-line error", async () => {
  const lost = harness(3_000, 1_651);
  await lost.arm(40);
  await advance(281_000);
  const twoLineError = '529 overloaded_error\n{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
  const failed = harness(3_000, 3_000, anthropicStyleModel, { warmError: twoLineError });
  await failed.arm(40);
  await advance(281_000);
  const sent = [lost, failed].map((run) => run.entries.filter((entry) => entry.customType === "message").map((entry) => entry.data));
  assert.deepEqual(sent, [
    [
      {
        customType: "keep-cache-warm",
        content:
          "keep_cache_warm stopped: warm 1 did not read the prefix from the cache: read 1651 of 3000 tokens, wrote 1349. The cache entry was lost; warming further would pay for writes.",
        display: true,
      },
    ],
    [{ customType: "keep-cache-warm", content: `keep_cache_warm stopped: warm 1 failed: ${twoLineError}`, display: true }],
  ]);
});

test("each warm adds its whole usage to Pi's session totals as keep_cache_warm, under the model that answered", async () => {
  const run = harness(3_000);
  await run.arm(40);
  await advance(281_000);
  const usage = { input: 2, output: 1, cacheRead: 3_000, cacheWrite: 0, cost: { total: 0.001 } };
  assert.deepEqual(run.usageRecords, [{ kind: "keep_cache_warm", provider: "anthropic", model: "test-model-20261201", usage }]);
  const warmEntries = run.entries.filter((entry) => entry.data.kind === "warm");
  assert.deepEqual(warmEntries.map((entry) => entry.data.usage), [usage], "the custom warm entry stays");
});

test("a failed warm adds no usage to Pi's session totals", async () => {
  const run = harness(3_000, 3_000, anthropicStyleModel, { warmError: "overloaded" });
  await run.arm(40);
  await advance(281_000);
  assert.equal(run.warms.length, 1);
  assert.deepEqual(run.usageRecords, []);
  assert.equal(run.entries.find((entry) => entry.data.kind === "stop")?.data.reason, "guard");
});

test("on Pi 1.7, without pi.appendUsage, warms are recorded as today and warming goes on", async () => {
  const run = harness(3_000, 3_000, anthropicStyleModel, { withoutAppendUsage: true });
  await run.arm(40);
  await advance(561_000);
  assert.equal(run.warms.length, 2);
  assert.equal(run.entries.filter((entry) => entry.data.kind === "warm").length, 2);
  assert.ok(!run.entries.some((entry) => entry.data.kind === "stop"));
});

test("a mid-window wake pauses warming and resumes toward the same deadline, without double-warming", async () => {
  const run = harness(3_000);
  await run.arm(20);
  await advance(281_000);
  assert.equal(run.warms.length, 1);
  await advance(119_000);
  await run.wake(10_000);
  await advance(279_000);
  assert.equal(run.warms.length, 1, "the pre-wake schedule (560 s) must not fire");
  await advance(2_000);
  assert.equal(run.warms.length, 2, "first warm after the wake: one slot after the wake's request");
  const arm = run.entries.find((entry) => entry.data.kind === "arm")!;
  const resume = run.entries.find((entry) => entry.data.kind === "resume")!;
  assert.equal(resume.data.deadline, arm.data.deadline);
  await advance(30 * MINUTE);
  const stop = run.entries.find((entry) => entry.data.kind === "stop")!;
  assert.equal(stop.data.reason, "the cache outlives the deadline");
  assert.equal(run.warms.length, 3, "warms at 281 s, 691 s and 971 s; the next slot (1251 s) is past the 20-minute deadline");
});

test("a custom message stored without starting a turn does not affect warming", async () => {
  const run = harness(3_000);
  await run.arm(20);
  await advance(150_000);
  run.storeCustomMessage();
  await advance(131_000);
  assert.equal(run.warms.length, 1);
  await advance(280_000);
  assert.equal(run.warms.length, 2);
  assert.ok(!run.entries.some((entry) => ["pause", "stop"].includes(entry.data.kind)));
});

test("keep_cache_warm(0) cancels the window", async () => {
  const run = harness(3_000);
  await run.arm(20);
  await advance(100_000);
  await run.cancel();
  await advance(20 * MINUTE);
  assert.equal(run.warms.length, 0);
  assert.equal(run.entries.find((entry) => entry.data.kind === "stop")!.data.reason, "cancelled");
});

test("a wake after the deadline closes the window instead of resuming", async () => {
  const run = harness(3_000);
  await run.arm(10);
  await run.wake(11 * MINUTE);
  assert.ok(!run.entries.some((entry) => entry.data.kind === "resume"));
  assert.equal(run.entries.find((entry) => entry.data.kind === "stop")!.data.reason, "deadline reached");
});
