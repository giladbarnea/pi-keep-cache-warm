import assert from "node:assert/strict";
import { before, test } from "node:test";
import { initTheme, type Theme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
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
function renderTool({ result, executionStarted = true, width = 110, expanded = false }: { result?: Result; executionStarted?: boolean; width?: number; expanded?: boolean }): string[] {
  const component = new ToolExecutionComponent("keep_cache_warm", "warm-1", { minutes: 50 }, {}, tool, { requestRender() {} } as any, "/");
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

test("a running call shows only the label in the warning color, and nothing before execution starts", () => {
  assert.deepEqual(renderTool({ executionStarted: false }), []);
  const lines = renderTool({});
  assert.deepEqual(lines.map(plain), ["", "● Keep Cache Warm"]);
  assert.ok(lines[1]!.startsWith(theme.fg("warning", "● ")));
});
