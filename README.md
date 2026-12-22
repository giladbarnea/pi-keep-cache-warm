<div align="center">

# Keep Cache Warm

> **Your agent waits an hour. Don't pay the cold cache rewrite.**

[![Pi extension](https://shieldcn.dev/badge/pi-extension.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![npm version](https://shieldcn.dev/npm/%40giladbarnea%2Fpi-keep-cache-warm.svg?variant=secondary)](https://www.npmjs.com/package/@giladbarnea/pi-keep-cache-warm)
[![CI tests](https://shieldcn.dev/github/ci/giladbarnea/pi-keep-cache-warm.svg?workflow=test.yml&branch=main&variant=secondary)](https://github.com/giladbarnea/pi-keep-cache-warm/actions/workflows/test.yml)
[![Pi 1.10 and 1.11](https://shieldcn.dev/badge/Pi-1.10_%7C_1.11.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![TypeScript](https://shieldcn.dev/badge/typescript.svg?logo=typescript&variant=secondary)](https://www.typescriptlang.org/)
[![MIT license](https://shieldcn.dev/github/license/giladbarnea/pi-keep-cache-warm.svg?variant=secondary)](https://github.com/giladbarnea/pi-keep-cache-warm/blob/main/LICENSE)

Pi stops warming the cache after 30 idle minutes. Your agent knows when it will be back. One tool call keeps the cache warm until then, never past break-even.

</div>

---

## Install

```sh
pi install npm:@giladbarnea/pi-keep-cache-warm
```

Pi 1.10 & 1.11 · zero config.

---

## Warm until the agent's own wake-up

Pi's idle warmer guesses: it stops at 30 minutes and skips small contexts. An agent waiting on a reminder or a report knows when it will be back.

- **One call:** `keep_cache_warm(minutes)`, in the same turn as the reminder. Warming starts when the turn ends; `keep_cache_warm(0)` cancels.
- **Pi goes first:** Pi's own refreshes count. The extension takes over only once Pi stops.
- **Wakes don't break it:** a message or reminder in between pauses warming, which then resumes toward the same deadline.
- Warming survives a restart of Pi: a resumed session picks up its open window.

The transcript shows one line; the agent gets the full sentence:

```text
● Keep Cache Warm · until 14:32 · 50 min · starts when this turn ends
```

---

## Never costs more than a cold start

- **Capped at break-even:** refreshes stop once they would cost more than the cold start they prevent, priced by Pi's own cost rule: about 55 minutes on Anthropic's 5-minute cache, 81 when Pi warms too. The reply says when it capped.
- **Stops on a miss:** if a refresh ever fails to read the whole cached prompt, warming stops at once and the session shows what it read.
- **Counted in your costs:** on Pi 1.8, every refresh appears in the footer and `/session` totals. On Pi 1.7, which gives extensions no way to add usage, Pi's totals leave them out; each refresh is still saved as a session entry.

---

## Measured

Pi 1.5.2, `anthropic/claude-haiku-5-5`, a 2.7k-token prompt, then 50 minutes idle:

| Run | Next request: cache read / write |
|---|---|
| Warmed | 2,741 / 15 |
| Not warmed | 0 / 2,418 (cold) |

- **10 refreshes**, one every 280 s, each reading all 2,741 tokens and writing none, at $0.0000281 each.
- **Break-even, as predicted:** at 50 minutes they cost $0.000281 and saved $0.000273.
- **Codex needs none of this** under 50 minutes: on `openai-codex/gpt-6-luna`, the cache survived 50 minutes idle unwarmed, and was gone after 75.

---

## Under the hood

- **Each refresh** resends the last request's exact provider payload with `max_tokens: 1`, so the prefix matches byte for byte. It runs once per slot: Pi's refresh delay plus 10 s.
- **The window closes** at the deadline, on a model change, at shutdown, when a turn fails or is cancelled, on a cache miss, or with `keep_cache_warm(0)`.
- **Supported models** are those Pi declares a cache lifetime for and can replay with a one-token cap. Budget-based thinking (such as Claude Haiku 4.5 with thinking on) and OpenAI Codex are refused, as Pi's own warmer refuses them.

### Works well with

- [`@giladbarnea/pi-custom-footer`](https://github.com/giladbarnea/custom-footer): a live `warm for` countdown that extends while warming is armed.
- [`@giladbarnea/pi-simple-team`](https://github.com/giladbarnea/pi-simple-team): teams whose agents wait on each other's messages.
- [`@giladbarnea/pi-wake`](https://github.com/giladbarnea/pi-wake): `schedule_wake` or `wake_when` sets the wake-up; `keep_cache_warm` keeps the cache warm until it.

---

## Development

```sh
npm install
npm test
```

Tests cover the scheduling and the economics, and drive the extension against a fake Pi with mocked timers, including a Pi refresh still in flight.
