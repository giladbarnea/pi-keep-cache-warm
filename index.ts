import {
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext, type Theme, type ThemeColor, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { breakEvenDeadline, nextStep, readWholePrefix } from "./schedule.ts";

const ENTRY_TYPE = "keep-cache-warm";
/** Not Pi's "cache_warm": piWarmTimes() counts every cache_warm usage entry as one of Pi's own refreshes. */
const USAGE_KIND = "keep_cache_warm";
const MINUTE = 60_000;

/** The tool's own sentences, read back for display only. Results from older versions lack the start hint. */
const ARMED_SENTENCE =
  /^Keeping the cache warm until (\d+) min from now \(([^)]+)\)(?:, not (\d+): past that, a cold restart is cheaper than keeping it warm)?\.( Warming starts when this turn ends, unless it fails or is cancelled\.)?$/;
const CANCELLED_SENTENCE = "Cache warming cancelled.";
/** How every guard-stop message the agent receives begins. */
const GUARD_STOP = "keep_cache_warm stopped: ";

function label(theme: Theme, bulletColor: ThemeColor): string {
  return `${theme.fg(bulletColor, "● ")}${theme.fg("text", theme.bold("Keep Cache Warm"))}`;
}

/** Joins words with a no-break space, so a narrow width never wraps between them. */
const NO_BREAK = "\u00a0";

/**
 * Drops the seconds from a locale time and keeps it on one line.
 * @example shortTime("7:20:00 PM") // "7:20\u00a0PM"
 * @example shortTime("19:20:00") // "19:20"
 */
function shortTime(time: string): string {
  return time.replace(/(\d:\d\d):\d\d/, "$1").replace(/\s/g, NO_BREAK);
}

/** One receipt line: the first variant that fits the width, longest first; below the last one, it wraps. Cached per width. */
class ReceiptLine implements Component {
  private readonly variants: { line: string; width: number }[];
  private cachedWidth: number | undefined;
  private cachedLines: string[] = [];

  constructor(variants: string[]) {
    this.variants = variants.map((line) => ({ line, width: visibleWidth(line) }));
  }

  render(width: number): string[] {
    if (width !== this.cachedWidth) {
      this.cachedWidth = width;
      const fitting = this.variants.find((variant) => variant.width <= width);
      this.cachedLines = fitting ? [fitting.line] : wrapTextWithAnsi(this.variants.at(-1)!.line, width);
    }
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
  }
}

/** A head row and indented rows, rendered once per width: only the head, clipped with "…", while collapsed; all wrapped when expanded, the indented rows under a hanging indent. */
class Rows implements Component {
  private readonly head: string;
  private readonly indented: string[];
  private readonly expanded: boolean;
  private cachedWidth: number | undefined;
  private cachedLines: string[] = [];

  constructor(head: string, indented: string[], expanded: boolean) {
    this.head = head;
    this.indented = indented;
    this.expanded = expanded;
  }

  render(width: number): string[] {
    if (width !== this.cachedWidth) {
      this.cachedWidth = width;
      const indent = " ".repeat(Math.min(2, width - 1));
      this.cachedLines = this.expanded
        ? [...wrapTextWithAnsi(this.head, width), ...this.indented.flatMap((row) => wrapTextWithAnsi(row, width - indent.length).map((part) => `${indent}${part}`))]
        : [truncateToWidth(this.head, width, "…")];
    }
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
  }
}

/** An error: the red label and its first line; the rest only when expanded, wrapped then so nothing is cut. */
function errorRows(theme: Theme, text: string, expanded: boolean): Component {
  const [first, ...rest] = text.split("\n");
  const head = `${label(theme, "error")}${theme.fg("dim", " · ")}${theme.fg("error", first!)}`;
  return new Rows(head, rest.map((line) => theme.fg("error", line)), expanded);
}

/** The guard stop in the error look, display-only; undefined (Pi's default box) for content this renderer does not know. */
function guardStopRows(content: unknown, expanded: boolean, theme: Theme): Component | undefined {
  if (typeof content !== "string" || !content.startsWith(GUARD_STOP)) return undefined;
  return errorRows(theme, `stopped: ${content.slice(GUARD_STOP.length)}`, expanded);
}

/** One line per result: armed, cancelled, or the label beside the full text of a text this renderer does not know. */
function renderReceipt(text: string, theme: Theme): Component {
  const dot = theme.fg("dim", " · ");
  const armed = ARMED_SENTENCE.exec(text);
  if (armed) {
    const [, grantedMinutes, time, requestedMinutes, hint] = armed;
    const capped = requestedMinutes ? [theme.fg("warning", `capped from ${requestedMinutes}${NO_BREAK}min: past that, a cold restart is cheaper`)] : [];
    const essential = [label(theme, "accent"), `${theme.fg("text", "until ")}${theme.bold(shortTime(time!))}`, theme.fg("success", `${grantedMinutes}${NO_BREAK}min`), ...capped].join(dot);
    return new ReceiptLine(hint ? [`${essential}${dot}${theme.fg("dim", "starts when this turn ends")}`, essential] : [essential]);
  }
  if (text === CANCELLED_SENTENCE) return new ReceiptLine([`${label(theme, "muted")}${dot}${theme.fg("muted", "cancelled")}`]);
  return new Text(`${label(theme, "muted")}${dot}${theme.fg("toolOutput", text)}`, 0, 0);
}

/** Wide enough for any receipt on one line, so clipping it keeps its longest beginning. */
const UNWRAPPED = 10_000;

/** A row that never wraps: as it is when it takes one line, else that line clipped with "…". */
function oneLine(row: Component): Component {
  return {
    invalidate: () => row.invalidate(),
    render: (width) => {
      const lines = row.render(width);
      return lines.length <= 1 ? lines : [truncateToWidth(row.render(UNWRAPPED)[0]!, width, "…")];
    },
  };
}

/** The last real session request: its exact provider payload, what it cached, and whether it ended in an error or abort. */
type SavedRequest = { payload: Record<string, unknown>; model: Model<any>; sentAt: number; prefixTokens: number; failed: boolean };

/** The provider and model id an `arm` or `resume` entry records, compared with the model a new runtime starts on. */
const modelKey = (model: Model<any>) => `${model.provider}/${model.id}`;

/**
 * The window a previous runtime of this same session left open on this branch: its last entry is an `arm`, `resume`,
 * `warm` or `pause` (a turn the runtime never settled), or a `stop` that only the session's shutdown wrote. A fork copies
 * the entries under a new session id, and its parent's wake is not its own, so a window started under another id (or
 * recording no window, model or session, as entries from 0.1.4 and earlier) leaves nothing to restore.
 *
 * @example
 * openWindow([{ kind: "arm", window: "2026-12-11T10:00:00.000Z", model: "anthropic/claude-haiku-4-5", session: "a" }, { kind: "stop", reason: "session shutdown" }], "a")
 * // { deadline: 1796983200000, model: "anthropic/claude-haiku-4-5" }
 * openWindow([{ kind: "arm", window: "2026-12-11T10:00:00.000Z", model: "anthropic/claude-haiku-4-5", session: "a" }, { kind: "pause" }], "fork")
 * // undefined
 * openWindow([{ kind: "arm", window: "2026-12-11T10:00:00.000Z", model: "anthropic/claude-haiku-4-5", session: "a" }, { kind: "stop", reason: "cancelled" }], "a")
 * // undefined
 */
function openWindow(entries: Record<string, unknown>[], sessionId: string): { deadline: number; model: string } | undefined {
  const last = entries.at(-1);
  if (!last || (last.kind === "stop" && last.reason !== "session shutdown")) return undefined;
  const started = entries.findLast((entry) => entry.kind === "arm" || entry.kind === "resume");
  if (started?.session !== sessionId || typeof started.window !== "string" || typeof started.model !== "string") return undefined;
  return { deadline: Date.parse(started.window), model: started.model };
}

type Armed = SavedRequest & {
  deadline: number;
  ttlMs: number;
  delayMs: number;
  lastRefreshAt: number;
  timer?: NodeJS.Timeout;
  controller: AbortController;
  warms: number;
  cost: number;
};

export default function keepCacheWarm(pi: ExtensionAPI): void {
  pi.registerMessageRenderer(ENTRY_TYPE, (message, options, theme) => guardStopRows(message.content, options.expanded, theme));
  let lastPayload: { payload: Record<string, unknown>; model: Model<any>; sentAt: number } | undefined;
  let lastRequest: SavedRequest | undefined;
  /** Set by the tool during a turn and applied when the turn settles: a new deadline, or null to cancel. */
  let pendingDeadline: number | null | undefined;
  /** The window the agent asked for. It outlives turns: a wake pauses warming, and the settle resumes it, unless the turn failed or was cancelled, which closes the window. */
  let windowDeadline: number | undefined;
  /** The active warming run; undefined while paused by a turn or when no window is armed. */
  let armed: Armed | undefined;
  /** When Pi decided to warm. Its refresh is in flight until its `cache_warm` record lands on completion. */
  let piWarmDecisionTimes: number[] = [];

  /** Whether Pi's own idle warmer will refresh this context (default setting "idle", and its cost rule says warm). */
  const piWillWarm = (model: Model<any>, prefixTokens: number) =>
    (pi.getSettings().cacheWarming ?? "idle") === "idle" && evaluateCacheWarming(model, prefixTokens, "idle").action === "warm";

  /** Latest time worth keeping `request`'s cache warm until, or undefined when Pi cannot warm this model. */
  function capDeadline(request: SavedRequest): number | undefined {
    const ttlMs = getPromptCacheTtlMs(request.model);
    const delayMs = ttlMs === undefined ? undefined : getCacheWarmingDelayMs(ttlMs);
    if (ttlMs === undefined || delayMs === undefined) return undefined;
    const { warmCost, missCost } = evaluateCacheWarming(request.model, request.prefixTokens, "idle");
    const piIdleHorizonMs = piWillWarm(request.model, request.prefixTokens) ? CACHE_WARMING_MAX_IDLE_AGE_MS : 0;
    return breakEvenDeadline({ lastRequestAt: request.sentAt, piIdleHorizonMs, warmCost, missCost, delayMs, ttlMs });
  }

  const status = (ctx: ExtensionContext, text: string | undefined) => ctx.ui.setStatus(ENTRY_TYPE, text);

  /** Stop the active run without closing the window. */
  function pause(): Armed | undefined {
    const run = armed;
    if (!run) return undefined;
    armed = undefined;
    clearTimeout(run.timer);
    run.controller.abort();
    return run;
  }

  /** Close the window: deadline reached, cancelled, a turn failed or aborted, model changed, session ended, or the guard fired. */
  function disarm(ctx: ExtensionContext, reason: string): void {
    if (windowDeadline === undefined) return;
    windowDeadline = undefined;
    const run = pause();
    const warms = run?.warms ?? 0;
    const cost = run?.cost ?? 0;
    pi.appendEntry(ENTRY_TYPE, { kind: "stop", reason, warms, cost });
    status(ctx, warms > 0 ? `cache kept warm: ${warms} warms, $${cost.toFixed(6)} (${reason})` : undefined);
  }

  /** Start warming toward the window's deadline from the last request, capped at its break-even. */
  function start(ctx: ExtensionContext, kind: "arm" | "resume"): void {
    const request = lastRequest!;
    const deadline = Math.min(windowDeadline!, capDeadline(request)!);
    const ttlMs = getPromptCacheTtlMs(request.model)!;
    armed = {
      ...request,
      deadline,
      ttlMs,
      delayMs: getCacheWarmingDelayMs(ttlMs)!,
      lastRefreshAt: request.sentAt,
      controller: new AbortController(),
      warms: 0,
      cost: 0,
    };
    piWarmDecisionTimes = [];
    pi.appendEntry(ENTRY_TYPE, {
      kind,
      deadline: new Date(deadline).toISOString(),
      window: new Date(windowDeadline!).toISOString(),
      model: modelKey(request.model),
      session: ctx.sessionManager.getSessionId(),
      prefixTokens: request.prefixTokens,
    });
    status(ctx, `keeping cache warm until ${new Date(deadline).toLocaleTimeString()}`);
    void tick(ctx, armed);
  }

  function fail(ctx: ExtensionContext, text: string): void {
    disarm(ctx, "guard");
    pi.sendMessage({ customType: ENTRY_TYPE, content: `${GUARD_STOP}${text}`, display: true });
  }

  function piWarmTimes(ctx: ExtensionContext, after: number): number[] {
    return ctx.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "usage" && entry.kind === "cache_warm")
      .map((entry) => Date.parse(entry.timestamp))
      .filter((time) => time > after);
  }

  function schedule(ctx: ExtensionContext, run: Armed, at: number): void {
    run.timer = setTimeout(() => void tick(ctx, run), Math.max(0, at - Date.now()));
    run.timer.unref?.();
  }

  async function tick(ctx: ExtensionContext, run: Armed): Promise<void> {
    if (armed !== run) return;
    const step = nextStep({
      now: Date.now(),
      lastRefreshAt: run.lastRefreshAt,
      piWarmTimes: piWarmTimes(ctx, run.lastRefreshAt),
      piWarmDecisionTimes: piWarmDecisionTimes.filter((time) => time > run.lastRefreshAt),
      delayMs: run.delayMs,
      ttlMs: run.ttlMs,
      deadline: run.deadline,
    });
    if (step.type === "done") return disarm(ctx, step.reason);
    run.lastRefreshAt = step.lastRefreshAt;
    if (step.type === "wait") return schedule(ctx, run, step.at);
    await warm(ctx, run);
  }

  async function warm(ctx: ExtensionContext, run: Armed): Promise<void> {
    const startedAt = Date.now();
    const payload = { ...run.payload, max_tokens: 1 };
    const options = {
      ...getCacheWarmingRequestOptions({ sessionId: ctx.sessionManager.getSessionId() }, run.controller.signal),
      onPayload: () => payload,
    };
    const message = await ctx.modelRegistry.streamSimple(run.model, { messages: [] }, options).result();
    if (armed !== run) return;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      return fail(ctx, `warm ${run.warms + 1} failed: ${message.errorMessage ?? message.stopReason}`);
    }
    const usage: Usage = message.usage;
    pi.appendEntry(ENTRY_TYPE, { kind: "warm", provider: message.provider, model: message.model, usage });
    pi.appendUsage({ kind: USAGE_KIND, provider: message.provider, model: message.responseModel ?? message.model, usage });
    run.warms += 1;
    run.cost += usage.cost.total;
    if (!readWholePrefix(usage, run.prefixTokens)) {
      return fail(
        ctx,
        `warm ${run.warms} did not read the prefix from the cache: read ${usage.cacheRead} of ${run.prefixTokens} tokens, wrote ${usage.cacheWrite}. The cache entry was lost; warming further would pay for writes.`,
      );
    }
    run.lastRefreshAt = startedAt;
    const remaining = Math.round((run.deadline - Date.now()) / MINUTE);
    status(ctx, `keeping cache warm: ${run.warms} warms, $${run.cost.toFixed(6)}, ${remaining} min left`);
    schedule(ctx, run, startedAt + run.delayMs);
  }

  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload as Record<string, unknown>;
    if (!ctx.model || payload.model !== ctx.model.id) return;
    lastPayload = { payload: structuredClone(payload), model: ctx.model, sentAt: Date.now() };
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant" || !lastPayload) return;
    const { usage, stopReason } = event.message;
    lastRequest = { ...lastPayload, prefixTokens: usage.cacheRead + usage.cacheWrite, failed: stopReason === "error" || stopReason === "aborted" };
  });

  pi.on("cache_warming_decision", (event) => {
    if (armed && event.action === "warm") piWarmDecisionTimes.push(Date.now());
  });

  pi.on("agent_start", () => {
    if (pause()) pi.appendEntry(ENTRY_TYPE, { kind: "pause", reason: "turn started" });
  });
  pi.on("model_select", (_event, ctx) => disarm(ctx, "model changed"));
  /** A new runtime on this same session (a restart, `--session`, `/reload`; not a fork) takes over the window a previous one left open; the next turn's settle resumes it. */
  pi.on("session_start", (_event, ctx) => {
    const window = openWindow(
      ctx.sessionManager
        .getBranch()
        .flatMap((entry) => (entry.type === "custom" && entry.customType === ENTRY_TYPE ? [entry.data as Record<string, unknown>] : [])),
      ctx.sessionManager.getSessionId(),
    );
    if (!window) return;
    windowDeadline = window.deadline;
    if (!ctx.model || modelKey(ctx.model) !== window.model) return disarm(ctx, "model changed");
    if (Date.now() >= window.deadline) return disarm(ctx, "deadline passed while closed");
  });
  pi.on("session_shutdown", (_event, ctx) => disarm(ctx, "session shutdown"));

  pi.on("agent_settled", (event, ctx) => {
    const pending = pendingDeadline;
    pendingDeadline = undefined;
    if (pending === null) return disarm(ctx, "cancelled");
    if (pending === undefined && windowDeadline === undefined) return;
    if (event.aborted) return disarm(ctx, "turn aborted");
    if (!lastRequest || lastRequest.failed) return disarm(ctx, "turn failed");
    if (pending !== undefined) {
      pause();
      windowDeadline = pending;
      return start(ctx, "arm");
    }
    if (Date.now() >= windowDeadline!) return disarm(ctx, "deadline reached");
    if (capDeadline(lastRequest!)! <= Date.now()) return disarm(ctx, "break-even passed");
    start(ctx, "resume");
  });

  const tool = defineTool({
    name: "keep_cache_warm",
    label: "Keep Cache Warm",
    description:
      "Keep this session's prompt cache warm while you wait for something you know will wake you, such as a reminder you set or a report you asked for. Call it in the same turn as setting that reminder, with how many minutes from now the cache should stay warm. Warming starts when your turn ends, unless it fails or is cancelled. A turn in between (a reminder or a message waking you) pauses it, and it resumes toward the same deadline when that turn ends, unless it fails or is cancelled, which closes the window. It is capped at the break-even point, past which a cold restart is cheaper. Call it with 0 to cancel.",
    parameters: Type.Object({
      minutes: Type.Number({ minimum: 0, description: "Minutes from now the cache should stay warm; 0 cancels." }),
    }),
    async execute(_toolCallId, { minutes }, _signal, _onUpdate, ctx) {
      if (minutes === 0) {
        pendingDeadline = null;
        return { content: [{ type: "text" as const, text: "Cache warming cancelled." }], details: { grantedMinutes: 0 } };
      }
      const model = ctx.model;
      if (!model || !lastRequest) throw new Error("No previous request to keep warm.");
      if (lastRequest.prefixTokens === 0) throw new Error("The last request cached nothing, so there is nothing to keep warm.");
      if (!isCacheWarmingReplayable(model, { reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel })) {
        throw new Error(`${model.provider}/${model.id} cannot be replayed with a one-token cap at this thinking level.`);
      }
      const cap = capDeadline(lastRequest);
      if (cap === undefined) throw new Error(`Pi declares no prompt cache lifetime for ${model.provider}/${model.id}.`);
      const piWarms = piWillWarm(model, lastRequest.prefixTokens);
      const now = Date.now();
      const capMinutes = Math.floor((cap - now) / MINUTE);
      if (capMinutes < 1) throw new Error("Keeping the cache warm no longer pays: a cold restart is cheaper.");
      const grantedMinutes = Math.min(minutes, capMinutes);
      pendingDeadline = now + grantedMinutes * MINUTE;
      const until = `${grantedMinutes} min from now (${new Date(pendingDeadline).toLocaleTimeString()})`;
      const text =
        grantedMinutes < minutes
          ? `Keeping the cache warm until ${until}, not ${minutes}: past that, a cold restart is cheaper than keeping it warm. Warming starts when this turn ends, unless it fails or is cancelled.`
          : `Keeping the cache warm until ${until}. Warming starts when this turn ends, unless it fails or is cancelled.`;
      return {
        content: [{ type: "text" as const, text }],
        details: { grantedMinutes, capMinutes, piWillWarm: piWarms },
      };
    },
    renderShell: "self",
    renderCall: (_arguments, theme, context) => new Text(context.executionStarted && context.isPartial ? label(theme, "warning") : "", 0, 0),
    renderResult: (result, options, theme, context) => {
      const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      return context.isError ? errorRows(theme, text, options.expanded) : renderReceipt(text, theme);
    },
  });
  pi.registerTool(tool);
  // Pretty Codemode asks here for a nested call's renderers: the direct row, kept to one line while the Code Mode row is collapsed.
  const nested: ToolRenderers = {
    renderShell: tool.renderShell,
    renderCall: tool.renderCall,
    renderResult: (result, options, theme, context) => {
      const row = tool.renderResult!(result, options, theme, context as never);
      return options.expanded ? row : oneLine(row);
    },
  };
  pi.events.on("pi-tool-renderers:lookup", (request) => {
    if ((request as { toolName: string }).toolName === tool.name) Object.assign(request as object, { renderers: nested });
  });
}
