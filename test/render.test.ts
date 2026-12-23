import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createEventBus, CustomMessageComponent, initTheme, type Theme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import keepCacheWarm from "../index.ts";

const ARMED = "Keeping the cache warm until 50 min from now (7:20:00 PM). Warming starts when this turn ends, unless it fails or is cancelled.";
const CAPPED =
  "Keeping the cache warm until 54 min from now (7:24:00 PM), not 120: past that, a cold restart is cheaper than keeping it warm. Warming starts when this turn ends, unless it fails or is cancelled.";
const CAPPED_LINE = "● Keep Cache Warm · until 7:24 PM · 54 min · capped from 120 min: past that, a cold restart is cheaper";

type Result = { content: { type: "text"; text: string }[]; details?: unknown; isError: boolean };

const model = {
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

let tool: any;
const messageRenderers = new Map<string, any>();
const events = createEventBus();
/** The theme Pi hands to renderers, captured through a probe tool. */
let theme: Theme;
const handlers = new Map<string, Function>();
const ctx: any = { model, thinkingLevel: "low", ui: { setStatus() {} } };

before(() => {
  initTheme("dark");
  const probe: any = { name: "probe", renderShell: "self", renderCall: (_args: unknown, piTheme: Theme) => ((theme = piTheme), new Text("", 0, 0)) };
  new ToolExecutionComponent("probe", "probe-1", {}, {}, probe, { requestRender() {} } as any, "/");
  const pi: any = {
    on: (event: string, handler: Function) => handlers.set(event, handler),
    registerTool: (definition: unknown) => (tool = definition),
    events,
    registerMessageRenderer: (customType: string, renderer: unknown) => messageRenderers.set(customType, renderer),
    appendEntry() {},
    getSettings: () => ({}),
  };
  keepCacheWarm(pi);
  handlers.get("before_provider_request")!({ payload: { model: model.id } }, ctx);
  handlers.get("message_end")!({ message: { role: "assistant", usage: { cacheRead: 0, cacheWrite: 3_000 } } }, ctx);
});

/** Visible text, with no-break spaces shown as spaces. */
const plain = (line: string) => line.replace(/\x1b\[[0-9;:]*m/g, "").replaceAll("\u00a0", " ").trimEnd();
const textResult = (text: string, isError = false): Result => ({ content: [{ type: "text", text }], isError });

/** Renders the tool through Pi's own tool-execution component, as the transcript does. */
function renderTool({ result, executionStarted = true, width = 110, expanded = false, renderers = tool }: { result?: Result; executionStarted?: boolean; width?: number; expanded?: boolean; renderers?: any }): string[] {
  const component = new ToolExecutionComponent("keep_cache_warm", "warm-1", { minutes: 50 }, {}, renderers, { requestRender() {} } as any, "/");
  if (executionStarted) component.markExecutionStarted();
  if (result) component.updateResult(result, false);
  component.setExpanded(expanded);
  return component.render(width);
}

test("an armed result renders as the approved one-line receipt, with an accent bullet", () => {
  const lines = renderTool({ result: textResult(ARMED) });
  assert.deepEqual(lines.map(plain), ["", "● Keep Cache Warm · until 7:20 PM · 50 min · starts when this turn ends"]);
  assert.ok(lines[1]!.startsWith(theme.fg("accent", "● ")));
});

test("a cancellation renders as one muted line", () => {
  const lines = renderTool({ result: textResult("Cache warming cancelled.") });
  assert.deepEqual(lines.map(plain), ["", "● Keep Cache Warm · cancelled"]);
  assert.ok(lines[1]!.startsWith(theme.fg("muted", "● ")));
});

test("a capped result says what was asked and why it was capped; the hint goes first when the line does not fit", () => {
  assert.deepEqual(renderTool({ result: textResult(CAPPED), width: 140 }).map(plain), ["", `${CAPPED_LINE} · starts when this turn ends`]);
  assert.deepEqual(renderTool({ result: textResult(CAPPED), width: 110 }).map(plain), ["", CAPPED_LINE]);
});

test("results that execute returns render as receipts, not as the fallback", async () => {
  const armed = await tool.execute("call", { minutes: 40 }, undefined, undefined, ctx);
  assert.match(plain(renderTool({ result: { ...armed, isError: false } })[1]!), /^● Keep Cache Warm · until \d.* · 40 min · starts when this turn ends$/);
  const capped = await tool.execute("call", { minutes: 120 }, undefined, undefined, ctx);
  assert.match(plain(renderTool({ result: { ...capped, isError: false }, width: 140 })[1]!), /^● Keep Cache Warm · until \d.* · 54 min · capped from 120 min: past that, a cold restart is cheaper · starts when this turn ends$/);
  const cancelled = await tool.execute("call", { minutes: 0 }, undefined, undefined, ctx);
  assert.deepEqual(renderTool({ result: { ...cancelled, isError: false } }).map(plain), ["", "● Keep Cache Warm · cancelled"]);
});

test("a retained result from an older version, without the start hint and on a 24-hour clock, shows no hint", () => {
  const lines = renderTool({ result: textResult("Keeping the cache warm until 25 min from now (19:20:00).") });
  assert.deepEqual(lines.map(plain), ["", "● Keep Cache Warm · until 19:20 · 25 min"]);
});

test("narrow widths wrap instead of dropping anything but the hint", () => {
  for (let width = 1; width <= 120; width++) {
    const lines = renderTool({ result: textResult(ARMED), width }).slice(1);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `Line exceeds width ${width}: ${JSON.stringify(plain(line))}`);
    const joined = lines.map(plain).join("").replace(/\s+/g, "");
    assert.ok(joined.startsWith("●KeepCacheWarm·until7:20PM·50min"), `Width ${width} lost a figure: ${JSON.stringify(lines.map(plain))}`);
    if (width >= 7) assert.ok(lines.some((line) => plain(line).includes("7:20 PM")) && lines.some((line) => plain(line).includes("50 min")), `Width ${width} split a figure: ${JSON.stringify(lines.map(plain))}`);
  }
  assert.equal(renderTool({ result: textResult(ARMED), width: 72 }).length, 2);
});

test("an error shows the red label and its first line collapsed, every line expanded, at any width", () => {
  const validation = 'Validation failed for tool "keep_cache_warm":\n  - minutes: must be >= 0';
  const head = '● Keep Cache Warm · Validation failed for tool "keep_cache_warm":';
  assert.deepEqual(renderTool({ result: textResult(validation, true) }).map(plain), ["", head]);
  assert.deepEqual(renderTool({ result: textResult(validation, true), expanded: true }).map(plain), ["", head, "    - minutes: must be >= 0"]);
  assert.deepEqual(renderTool({ result: textResult(validation, true), width: 40 }).map(plain), ["", "● Keep Cache Warm · Validation failed f…"], "collapsed clips the first line to one row");
  const wrapped = renderTool({ result: textResult(validation, true), width: 40, expanded: true }).slice(1).map(plain);
  assert.ok(wrapped.every((line) => visibleWidth(line) <= 40 && !line.includes("…")), `expanded wraps instead of clipping: ${JSON.stringify(wrapped)}`);
  assert.equal(wrapped.join(" ").replace(/\s+/g, " "), `${head} - minutes: must be >= 0`, "expanded shows every word");
  const oneLine = textResult("Pi declares no prompt cache lifetime for openai-codex/gpt-6-astra.", true);
  const single = renderTool({ result: oneLine }).map(plain);
  assert.deepEqual(single, ["", "● Keep Cache Warm · Pi declares no prompt cache lifetime for openai-codex/gpt-6-astra."]);
  assert.deepEqual(renderTool({ result: oneLine, expanded: true }).map(plain), single, "a one-line error is not repeated when expanded");
});

test("an error's colors: the bullet and every line of its text in error, the name in text, a dim separator", () => {
  const [collapsed, expanded] = [false, true].map((expanded) => renderTool({ result: textResult("first line\nsecond line", true), expanded }));
  const head = `${theme.fg("error", "● ")}${theme.fg("text", theme.bold("Keep Cache Warm"))}${theme.fg("dim", " · ")}${theme.fg("error", "first line")}`;
  assert.deepEqual(collapsed, ["", head]);
  assert.deepEqual(expanded, ["", head, `  ${theme.fg("error", "second line")}`]);
});

test("text the renderer does not recognize is shown in full, never as an armed receipt", () => {
  const text = "[removed: keep_cache_warm result; the call above records the action]";
  const lines = renderTool({ result: textResult(text) });
  assert.deepEqual(lines.map(plain), ["", `● Keep Cache Warm · ${text}`]);
  assert.ok(!lines[1]!.startsWith(theme.fg("accent", "● ")));
});

/** The guard stops the extension sends: the cache was lost, and a warm failed with a two-line provider error. */
const LOST =
  "keep_cache_warm stopped: warm 3 did not read the prefix from the cache: read 0 of 182344 tokens, wrote 182344. The cache entry was lost; warming further would pay for writes.";
const FAILED = 'keep_cache_warm stopped: warm 2 failed: 529 overloaded_error\n{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
const guardStop = (content: unknown) => ({ role: "custom", customType: "keep-cache-warm", content, display: true, timestamp: 0 });

/** Renders a custom message through Pi's own custom-message component with the renderer the extension registered, as the transcript does. */
function renderMessage(content: unknown, { width = 110, expanded = false }: { width?: number; expanded?: boolean } = {}): string[] {
  const component = new CustomMessageComponent(guardStop(content) as any, messageRenderers.get("keep-cache-warm"));
  component.setExpanded(expanded);
  return component.render(width);
}

test("a lost-cache guard stop shows the red label and 'stopped:' clipped to one row collapsed, every word expanded", () => {
  assert.deepEqual(renderMessage(LOST).map(plain), ["", "● Keep Cache Warm · stopped: warm 3 did not read the prefix from the cache: read 0 of 182344 tokens, wrote 18…"]);
  assert.deepEqual(renderMessage(LOST, { width: 46 }).map(plain), ["", "● Keep Cache Warm · stopped: warm 3 did not r…"]);
  for (const width of [110, 46]) {
    const expanded = renderMessage(LOST, { width, expanded: true }).slice(1).map(plain);
    assert.ok(expanded.length > 1 && expanded.every((line) => visibleWidth(line) <= width && !line.includes("…")), `width ${width} wraps instead of clipping: ${JSON.stringify(expanded)}`);
    assert.equal(expanded.join(" ").replace(/\s+/g, " "), `● Keep Cache Warm · stopped: ${LOST.slice("keep_cache_warm stopped: ".length)}`, `width ${width} shows every word`);
  }
});

test("a failed-warm guard stop shows its first line collapsed and the second line indented under it expanded", () => {
  const head = "● Keep Cache Warm · stopped: warm 2 failed: 529 overloaded_error";
  assert.deepEqual(renderMessage(FAILED).map(plain), ["", head]);
  assert.deepEqual(renderMessage(FAILED, { expanded: true }).map(plain), ["", head, '  {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}']);
  const phone = [
    "",
    "● Keep Cache Warm · stopped: warm 2 failed:",
    "529 overloaded_error",
    '  {"type":"error","error":{"type":"overloaded_',
    '  error","message":"Overloaded"}}',
  ];
  assert.deepEqual(renderMessage(FAILED, { width: 46, expanded: true }).map(plain), phone, "the second line wraps under a hanging indent, with no blank row");
  const toolError = renderTool({ result: textResult(FAILED.slice("keep_cache_warm ".length), true), width: 46, expanded: true }).map(plain);
  assert.deepEqual(toolError.slice(3), phone.slice(3), "a tool error's later lines wrap the same way");
});

test("a one-line guard stop that fits is not repeated when expanded", () => {
  const collapsed = renderMessage(LOST, { width: 200 });
  assert.deepEqual(collapsed.map(plain), ["", `● Keep Cache Warm · stopped: ${LOST.slice("keep_cache_warm stopped: ".length)}`]);
  assert.deepEqual(renderMessage(LOST, { width: 200, expanded: true }), collapsed);
});

test("a guard stop's colors match the tool error: the bullet and every line in error, the name in text, a dim separator", () => {
  const head = `${theme.fg("error", "● ")}${theme.fg("text", theme.bold("Keep Cache Warm"))}${theme.fg("dim", " · ")}${theme.fg("error", "stopped: warm 2 failed: 529 overloaded_error")}`;
  assert.deepEqual(renderMessage(FAILED), ["", head]);
  assert.deepEqual(renderMessage(FAILED, { expanded: true }), ["", head, `  ${theme.fg("error", '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')}`]);
  const toolError = renderTool({ result: textResult(FAILED.slice("keep_cache_warm ".length), true), expanded: true });
  assert.deepEqual(renderMessage(FAILED, { expanded: true }), toolError, "the same rows as a tool error with the same text");
});

test("rendering leaves the message the agent receives untouched", () => {
  const message = Object.freeze(guardStop(FAILED));
  const before = JSON.stringify(message);
  for (const expanded of [false, true]) messageRenderers.get("keep-cache-warm")(message, { expanded }, theme).render(110);
  assert.equal(JSON.stringify(message), before);
  assert.equal(message.content, FAILED);
});

test("a malformed or unrecognized keep-cache-warm message falls back to Pi's default box, never throws", () => {
  const renderer = messageRenderers.get("keep-cache-warm");
  const malformed = [undefined, null, 42, [{ type: "text", text: LOST }], "", "keep_cache_warm stopped:", "warming stopped for an older reason"];
  for (const content of malformed) {
    assert.equal(renderer(guardStop(content), { expanded: false }, theme), undefined, `content ${JSON.stringify(content)}`);
  }
  const fallback = renderMessage([{ type: "text", text: "an older stop" }]).map(plain);
  assert.ok(fallback.some((line) => line.includes("[keep-cache-warm]")) && fallback.some((line) => line.includes("an older stop")), JSON.stringify(fallback));
});

test("a running call shows only the label in the warning color, and nothing before execution starts", () => {
  assert.deepEqual(renderTool({ executionStarted: false }), []);
  const lines = renderTool({});
  assert.deepEqual(lines.map(plain), ["", "● Keep Cache Warm"]);
  assert.ok(lines[1]!.startsWith(theme.fg("warning", "● ")));
});

test("nested in Code Mode, the call draws like its direct row when expanded, and never takes more than one line when collapsed", () => {
  const lookup = (toolName: string): unknown => {
    const request: { toolName: string; renderers?: unknown } = { toolName };
    events.emit("pi-tool-renderers:lookup", request);
    return request.renderers;
  };
  const nested = lookup("keep_cache_warm");
  const results = [textResult(ARMED), textResult(CAPPED), textResult("Cache warming cancelled."), textResult("An unknown text that is much too long for a narrow terminal."), textResult("Refused.\nSecond line.", true)];
  for (const result of results) {
    for (const width of [140, 76, 46]) {
      assert.deepEqual(renderTool({ result, width, expanded: true, renderers: nested }), renderTool({ result, width, expanded: true }));
      const [blank, line, ...more] = renderTool({ result, width, renderers: nested });
      assert.equal(blank, "");
      assert.deepEqual(more, [], `Expected one line at ${width} columns`);
      assert.ok(visibleWidth(line!) <= width);
      const direct = renderTool({ result, width });
      if (direct.length === 2) assert.deepEqual([blank, line], direct, "A direct row of one line stays as it is");
    }
  }
  assert.deepEqual(renderTool({ result: textResult(CAPPED), width: 76, renderers: nested }).map(plain), ["", `${CAPPED_LINE.slice(0, 75)}…`]);
  assert.equal(lookup("read"), undefined);
});
