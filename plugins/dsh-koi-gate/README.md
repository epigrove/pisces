# dsh-koi-gate

[中文](./README.zh-CN.md) | English

Controls what may wake the agent, what must be suppressed before sending, and whether a platform send actually succeeded.

## What it does

- Provides inbound group middleware that decides only whether to wake the agent (mention, name/aliases, image, quote-reply to the agent, or a bounded continuation after its own last outgoing message). Messages it does not wake on are not dropped: they go into a per-group heard buffer and the next waking message receives the last few as background.
- Provides outbound `allow()` and `allowOnce()`, with explicit silence-token and repeated-exit guards.
- Injects an outbound self-check at order `97`.
- Optionally injects a **tool-name list** (`toolList: true`) at order `1`: names only, no descriptions, resolved dynamically from the tool service for the current scope, so the agent always sees what it can use even when the full schemas are long or pruned.
- Wraps `bot.send`, `bot.sendMedia`, and stream `update`/`complete` calls to emit correlated delivery results.
- Exposes `onSendResult()` so audit can observe real platform success or failure.
- Exports pure predicates for silence, aside text, leak text, exit phrases, and per-turn image/name flags.

## Design rationale

- **Three packages became one chain.** Pure rules, outbound checks, and inbound wake gating all answered the same boundary question. Splitting them created three integration points and allowed one half to load while another silently stayed disconnected.
- **The outbound hard gate blocks explicit declarations, not guessed content shape.** The 2026-11-21 decision removed shape-based drops. `allow()` drops an empty message or exact `#静默#`, then enforces repeated and consecutive exit rules; parentheses, internal wording, and semantic intent are not classified by regex because the old heuristics silently swallowed normal replies. The cost is that content quality depends more on prompt discipline and explicit silence.
- **The inbound gate decides one thing only: whether to wake the agent.** The old version also decided whether a message was *visible*, dropping "mentioning someone else" and "too thin" messages outright; a follow-up then reached the agent as a fragment. Now every message the gate does not wake on still goes to a per-group heard buffer, and the next waking message receives the last few as background inside its body — explicitly not framed as something to answer, and stripped from short-term memory by the memory plugin.
- **Wake rules are cheap and deterministic.** A wake happens on: direct mention of the agent, its name/configured aliases, an image, a quote/reply to the agent, or a continuation within 10 minutes of the agent's own last outgoing message (measured from delivery, not from the inbound arrival), with a per-burst cap. There is no small-model judge and no accumulate-then-judge threshold; removing them also removed hundreds of decision calls per active day.
- **Exit suppression is stateful rather than an ever-growing word list.** Exit phrases use anchored patterns; repeated same-category exits and a third consecutive exit are blocked. Inbound image/name flags are shared with outbound code so a direct request cannot be dismissed with a generic goodbye.
- **Send intent and send fact are different.** `assistant/message` proves generation; only the wrapped platform call proves delivery. Attachments and streaming need separate wrappers because they do not all pass through ordinary `send`.

## Configuration

| Key | Default | Effect |
|---|---|---|
| `rivalAliases` | `[]` | Literal peer aliases that can directly trigger a wake-up. |
| `KOI_HOME` | User home directory | Base for `.koi`, whitelist, rule files, and lexicon lookup. |
| `KOI_AGENT_NAME` | `agent` | Agent name used for name matching. |
| `QQBOT_ALIASES` | Panel aliases or agent name | Literal aliases treated as addressing the agent. |
| `QQBOT_SELF_OPENID` | Empty | Self openid used to distinguish mentions of the agent from mentions of others. |
| `QQBOT_CONTINUE_MS` | `600000` | Continuation window after the agent's own last outgoing message. |
| `QQBOT_THREAD_BURST` | `3` | Maximum plain-chat messages woken per burst; the rest go to the heard buffer. |
| `heardLimit` (config) | `3` | Number of heard messages injected as background on a waking turn. |
| `QQBOT_SELFTALK_OFF` | Unset | Set to `1` to skip inbound judging while retaining turn flags. |
| `QQBOT_SELFTALK_LOG` | Enabled | Set to `0` to disable gate decision logs. |

## Interface

Plugin id: `koi-gate`. Injected services: none.

| Name | Type | Effect |
|---|---|---|
| `system-prompt/assemble` | event subscription | Adds the outbound self-check section. |
| `session/event` | event subscription inside `createGate()` | Tracks session, turn, and step for send correlation. |
| `koi:outbound`, order `97` | prompt section | Sending self-check instructions. |
| `koi:last-send` | runtime context snapshot | One line: when the last media send happened, whether it succeeded, and to which scope. Overwritten on every send; no history. |
| `allow`, `allowOnce` | exported functions | Outbound drop checks and state-line throttling helper. |
| `createGate`, `installSelftalk` | exported functions | Build or install inbound group middleware. |
| `installSendLog`, `onSendResult` | exported functions | Wrap platform sends and publish results. |
| `send`, `sendMedia`, stream `update`, stream `complete` | wrapped bot methods | Emit delivery logs and callbacks. |
| `guardExit`, `isSilenceToken`, `shouldDropLeak`, `isPureAside` | exported predicates | Reusable deterministic checks. |
| Agent tools | none | The plugin exposes no tools. |

## Verify

Run from the repository root:

```bash
for f in plugins/dsh-koi-gate/test-*.mjs; do node "$f" || exit 1; done
```

Tests print `✅` or `❌` per assertion and end with `N 通过 / 0 失败`; a passing run exits with status `0`.

## Notes / Limitations

- Current `allow()` hard-drops only empty output, the silence token, and exit phrases that violate repetition or turn-context rules.
- `opts.statusDedup` and `allowOnce()` remain available, but `allow()` does not invoke status-line deduplication.
- Inbound gating requires a group-channel adapter that calls the returned middleware and honors `stop()`.
- Delivery receipts require the channel object to expose `send`, `sendMedia`, or `openStream`.
- There is no semantic judge: wake decisions are deterministic, so a genuinely important message that mentions nobody will arrive later as background rather than waking the agent.
- The heard buffer keeps the latest 3 messages per group; older ones are intentionally discarded.
- The injected background is part of that waking user message, so it also lives on in session history until compaction. Memory and lexicon strip it when parsing; the model may still see it as background in later derived history. This is a known trade-off of keeping injection inside the message rather than in a transient context channel.
