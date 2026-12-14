# context-fold

A Claude Code plugin that folds a long session into an append-only checkpoint on its own trigger,
through the compaction path. On a fold, Claude Code's summarizer does not run: the plugin answers the
compaction itself with the messages it returns. Claude Code's own compaction (at its window) still
runs when it asks for one.

The checkpoint grows by one block per fold and is never rewritten. A block is a working record for
a successor agent — operator requests still open, goal, constraints, decisions, work state, errors
and fixes, relevant files, next step — written by a model call and copied from nothing: no line of
the conversation, and nothing inside a tool result, can pose as a recorded decision.

The same fold prompt is sent by this plugin and by the OpenCode lane
([`opencode-context-fold`](https://github.com/bayember/opencode-context-fold)); both load it from
one shared module, so the rules cannot drift apart.

## What it does

- **`turn.start`** reads the session's context usage. With no floor yet (or a reset one) it records
  the context as the floor and does not fold, so the fixed prompt (system, tools, instructions) and
  the records never count toward the trigger. Once the context has grown `CONTEXT_FOLD_AT` tokens
  above the floor, it runs `$.command.run({ command: 'compact', args: 'fold' })` — no keystroke, no
  `/compact` typed. One fold per session at a time: a second turn that arrives before the first fold
  lands is refused, so the compaction is never queued twice.
- **`session.compact`** with that non-native trigger writes the fold. It first asks the session model
  for the record with `$.model.fork` — one tool-less completion over the session's own transcript,
  scoped to the work after the last block — so nothing is clipped by the plugin. When the fork is
  unanswered or its text is not a record, it falls back to `$.model.complete` on a rendered span
  (tool results clipped at 1,200 characters, tool-call input at 200); a span too large for one call
  is split at message boundaries into ordered calls, each tail noted `(part k of n)`, never cut
  mid-message. One `fold-call path=fork|complete reason=…` line on stderr names the path used.
- **A failed fold folds nothing.** A model failure, a timeout (60 s) or an empty answer leaves the
  conversation unchanged: no checkpoint write, no message rewrite, and the trigger repeats on a
  later turn.
- **Claude Code's own compaction** (`auto`, `precompute`) passes through to the engine. After an
  `auto` one the checkpoint starts a new epoch (the old file is kept as `checkpoint.<ms>.md`) and
  the floor is measured again, since the blocks now sit inside the native summary.
- **Folded text has exactly one limit**: 15 percent of the fold input, and it is log-only. A fold
  that crosses it still writes its complete body byte for byte and logs one
  `fold-limit breach pct=<n> …` line on stderr. No retry, no rewrite.

After a fold the plugin submits one tiny turn, `Fold checkpoint. Reply with the single word: ok`, so
that request's cache entry ends at the records and the next fold appends a block instead of
re-writing the whole checkpoint. A reply that says more than `ok` is treated as a plain turn and
folds away with the rest.

## Install

The plugin is loaded through its manifest, `.claude-plugin/plugin.json`, and exposes two hooks from
`hooks/hooks.json` (`{"modules": ["./register.ts"]}`). The repository is also its own marketplace
(`.claude-plugin/marketplace.json`), so two commands install it from a clean machine:

```
/plugin marketplace add bayember/context-fold
/plugin install context-fold@bayember-context-fold
```

The hooks are TypeScript and Node runs them directly, so the machine needs **Node 22.18 or newer**
on `PATH` (Node strips the types; nothing is compiled).

## Configuration

| Name | Default | Meaning |
| --- | --- | --- |
| `CONTEXT_FOLD` | unset | `1` forces folding on; `0` forces it off |
| `CONTEXT_FOLD_AT` | `40000` | Fold once `context.tokens - floor` reaches this; a positive integer overrides it on every handler call, anything else falls back to `40000` |
| `CONTEXT_FOLD_SUBAGENT` | unset | `1` opts out (no folding) |
| disabled marker | absent | `$XDG_STATE_HOME/context-fold/<session>/disabled` — its presence turns folding off for that session; removing it turns folding back on |

Folding is on by default: a session with no switch env and no marker folds once its context grows
past the threshold. `XDG_STATE_HOME` defaults to `$HOME/.local/state`. Every gate is read on each
handler call, never cached, so a change reaches the next turn with no restart. Nothing is read at
register time: the plugin sandbox offers no environment then, only inside a handler.

### State on disk

- `$HOME/.local/state/context-fold/<session-id>/checkpoint.md` — one append-only file per session.
- `$HOME/.local/state/context-fold/<session-id>/floor` — the context measured after the last fold
  or native compaction; the string `reset` makes the next turn record a new floor.
- `$HOME/.local/state/context-fold/<session-id>/checkpoint.<ms>.md` — an older epoch, kept after an
  `auto` compaction.
- `$XDG_STATE_HOME/context-fold/<session-id>/disabled` — the opt-out marker.

### Customising it

`hooks/fold-config.mjs` reads an optional `hooks/extension.mjs` beside it and overlays whatever that
file exports onto the defaults above. A fork that needs its own env names, state directories, an
extra record section in the prompt, a claims sidecar or a current-session pointer fills that file
in; the shipped copy is empty, so this release runs on the generic configuration. The core never
names a deployment, and no deployment configuration is published here — the maintainers' own
(private) hook setup lives in their working repository, not in this plugin.

## Tests

The suite runs on plain Node, no model and no engine:

```
npm test
```

which is `node --test hooks/fold.test.mjs hooks/guard.test.mjs hooks/register.test.mjs`: the pure
builder, the trigger's re-entrancy guard, and a smoke test that loads the shipped `register.ts`
(its extensionless imports are resolved by `hooks/resolve-ts.mjs`) and drives the
turn.start → fold → compaction flow against a fake `$`, including the model calls.

The suite needs Node >= 22.18: the hook modules are TypeScript and Node strips the types. With no
local Node 22, use the official image:

```
docker run --rm -v "$PWD:/work" -w /work node:22-slim npm test
```

## Known limits

- Claude Code re-attaches its front matter whenever a compaction replaces the conversation, so the
  first call after a fold writes that block as well; the fold's own block is the smaller part.
- The re-entrancy guard covers one process. Two `claude` processes on the same session could both
  see a due fold before either lands; nothing here prevents that.
- A queued fold holds the session's slot until it lands. If Claude Code drops the queued command,
  that process does not fold again; the debug log shows the queue without a matching compaction.
- The plugin exposes `turn.start` and `session.compact`, not a reliable session-end callback, so it
  has no end-of-session tail fold.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Bayember.
