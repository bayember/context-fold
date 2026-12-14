// Context fold for Claude Code (W-1221): install an append-only checkpoint through the
// compaction path, so a session folds on our trigger and Claude Code's own summarizer never
// runs. This is the generic core (ST-217): the switch, the threshold, the state dirs and the
// record's extra prompt sections all come from `./fold-config.mjs`, whose optional `extension.mjs`
// is the deployment's own configuration. One lane (W-1262): the plugin is always loaded, and each
// session's marker file decides folding on every handler call.
//
// Engine rules of 2.1.339 that this file obeys: every `$` use is spelled inline at its call
// site (`$` is never passed, spread or read as a value), so no helper here takes `$`; the pure
// builder lives in `./fold.ts` and takes plain data.

import {
  FOLD_AT,
  FOLD_TIMEOUT_MS,
  appendFold,
  blocksFromCheckpoint,
  compactAction,
  foldBlocks,
  foldCount,
  foldMessages,
  blockRun,
  keptLength,
  FOLD_ANCHOR,
  FLOOR_RESET,
  foldOutputPct,
  foldOutputPctOf,
  foldPrompt,
  foldTail,
  forkFoldPrompt,
  isFoldOutputBreach,
  isFoldRecord,
  lastFoldHeader,
  newSpan,
  shouldFold,
  spanChunks,
  spanText,
  spanTokens,
  takeClaims,
} from './fold'
import {
  foldConfig,
  loadExtension,
  recordDirOf,
  stateHomeOf,
  subagentOf,
  switchOf,
} from './fold-config.mjs'
import { createFoldGuard } from './guard'

// One trigger per session at a time: two `turn.start` events before the first fold lands must not
// queue two compactions. The guard is module state, so it spans events of this loaded module.
const folds = createFoldGuard()
// W-1251: the session whose `setup` line is already logged; one line per session, not per turn.
let setupSession = ''

// ST-217: the generic core's defaults, overlaid by the deployment's `extension.mjs` when it is
// present. Resolved once; a missing or broken extension leaves the core on its generic config.
let configPromise: Promise<any> | null = null
const configOf = async () => {
  configPromise ??= (async () => foldConfig(await loadExtension(), { harness: 'claude' }))()
  return configPromise
}

// W-1262: folding is decided per session on every handler call, never cached. The marker file's
// `disabled` opts out (`<state home>/<state dir>/<session>/disabled`); the on/off env overrides.
// `m fold on|off` therefore reaches the next turn with no restart.
const foldSource = async (
  $: any,
  session: string,
  config: any,
): Promise<'env' | 'env-off' | 'subagent' | 'disabled' | 'default' | 'none'> => {
  try {
    const on = switchOf(await $.env.get(config.environment.on))
    if (on === 'on') return 'env'
    if (on === 'off') return 'env-off'
    if (subagentOf(await $.env.get(config.environment.subagent))) return 'subagent'
    if (!session) return 'none'
    const home = String(await $.env.get('HOME'))
    const stateHome = stateHomeOf(home, await $.env.get('XDG_STATE_HOME'))
    try {
      await $.fs.read(`${stateHome}/${config.stateDir}/${session}/disabled`)
      return 'disabled'
    } catch (error: any) {
      if (error?.code === 'ENOENT' || String(error).includes('ENOENT')) return 'default'
      return 'none'
    }
  } catch {
    // A gate that cannot be read never folds: folding is off by default.
    return 'none'
  }
}

// The switch needs to find a session that carries no env var of its own: the CC lane writes this
// pointer at session start (one line, the id). Fail-open: the pointer is a convenience, not state.
const writePointer = async ($: any, session: string, config: any) => {
  if (!config.current) return
  try {
    const home = String(await $.env.get('HOME'))
    const stateHome = stateHomeOf(home, await $.env.get('XDG_STATE_HOME'))
    await $.fs.write(`${stateHome}/${config.stateDir}/current`, `${session}\n`)
  } catch {}
}

// The anchor turn a fold submits must not fold again (ST-135 anchor test).
const anchorPending = new Set<string>()

/** The deployment's threshold env as a positive safe-integer string, else the shipped FOLD_AT. */
export const foldAtFrom = (raw: unknown): number => {
  const text = String(raw ?? '')
  const value = /^\d+$/.test(text) ? Number(text) : 0
  return Number.isSafeInteger(value) && value > 0 ? value : FOLD_AT
}

export const register = (on: any, _options: any) => {
  on('turn.start', async ($: any, e: any, next: any) => {
    let session = ''
    // Whether *this* call took the slot. A refused second `turn.start` must not release the
    // slot the first one holds.
    let took = false
    // A queued fold keeps the session's slot until `session.compact` lands: the command runs the
    // compaction as a nested turn, and that nested `turn.start` must not queue a second one.
    let queued = false
    try {
      const config = await configOf()
      const info = await $.session.info()
      const file = String(info?.transcriptPath ?? '').split('/').pop() ?? ''
      session = file.replace(/\.jsonl$/, '')
      if (!session) return next(e)
      // Read per call: `m fold on` makes the next turn fold; `m fold off` stops it at once.
      const source = await foldSource($, session, config)
      // Read per call (ST-135): a test run sets a small positive integer of tokens; anything else
      // — empty, zero, a fraction, a non-number — falls back to the shipped threshold.
      const foldAt = foldAtFrom(await $.env.get(config.environment.at))
      // W-1251: one `setup` line per session in Claude Code's debug log, so the lane's real
      // threshold is checkable (the launcher forwards the threshold env inside the lane command).
      // W-1262: the line also names the switch, so the marker and env paths are checkable.
      if (session !== setupSession) {
        setupSession = session
        await writePointer($, session, config)
        try {
          console.error(
            `setup session=${session} foldAt=${foldAt} enabled=${![
              'env-off',
              'subagent',
              'disabled',
              'none',
            ].includes(source)} source=${source}`,
          )
        } catch {}
      }
      if (['env-off', 'subagent', 'disabled', 'none'].includes(source)) return next(e)
      if (anchorPending.delete(session)) {
        return next(e)
      }
      const usage = await $.session.usage()
      const tokens: number | undefined = usage?.context?.tokens
      const home = String(await $.env.get('HOME'))
      if (!folds.begin(session)) return next(e)
      took = true
      // The floor: the context right after the last fold or native compaction. Missing or reset,
      // this turn records it and does not fold, so the fixed prompt never counts toward foldAt.
      const floorPath = `${recordDirOf(config, home, session)}/floor`
      let floorText = ''
      try {
        floorText = String(await $.fs.read(floorPath)).trim()
      } catch {}
      const floor = Number(floorText)
      if (!floorText || floorText === FLOOR_RESET || !Number.isFinite(floor)) {
        if (tokens && tokens > 0) await $.fs.write(floorPath, `${tokens}\n`)
      } else if (shouldFold(tokens, floor, foldAt)) {
        // Lands in session.compact with a non-auto trigger: no keystroke, no /clear.
        await $.command.run({ command: 'compact', args: 'fold' })
        queued = true
      }
    } catch {
      // A throw here releases the slot in `finally`; the event still passes through.
    } finally {
      // Release every path that took the slot and did not hand it to a queued compaction.
      if (took && !queued) folds.end(session)
    }
    return next(e)
  })

  // The registered handler is a gate: it answers with messages instead of always calling `next`.
  // `.catch` is the engine's fail-closed form for such a hook: an unanswered fold never falls to
  // Claude Code's summarizer, and a failure after `next` still continues.
  on('session.compact', async ($: any, e: any, next: any) => {
    const action = compactAction(e?.trigger)
    // A fold-triggered compaction owns the slot until this handler finishes; auto/precompute
    // (Claude Code's own compaction) must leave the trigger's slot alone.
    let owns = action === 'fold'
    let session = ''
    try {
      // A failed info read must not hold the slot: `undefined` below releases it in `finally`.
      const config = await configOf()
      const info = await $.session.info().catch(() => undefined)
      const file = String(info?.transcriptPath ?? '').split('/').pop() ?? ''
      session = file.replace(/\.jsonl$/, '')
      if (!session) return next(e)
      // Read per call. When folding is off the harness's compaction passes through unchanged:
      // `next(e)` is the documented equivalent of a PreCompact hook exiting 2. The HOME read sits
      // after this gate (W-1262 review): a throw in it must never suppress the harness compaction.
      const source = await foldSource($, session, config)
      if (['env-off', 'subagent', 'disabled', 'none'].includes(source)) return next(e)
      const home = String(await $.env.get('HOME'))
      const messages = e.messages ?? []
      if (!messages.length) return next(e)
      // Our fold is installed by the turn.start trigger above, through $.command.run, so it
      // arrives as a manual trigger; anything else is Claude Code's own compaction.
      // Claude Code's own compaction (auto at its window, precompute ahead of it) runs as native.
      // After an auto compaction the blocks are inside its summary: the checkpoint starts a new
      // epoch (the old one is kept beside it) and the floor is measured again.
      if (action === 'native') {
        const out = await next(e)
        if (e?.trigger === 'auto') {
          try {
            const dir = recordDirOf(config, home, session)
            let old = ''
            try {
              old = await $.fs.read(`${dir}/checkpoint.md`)
            } catch {}
            if (old) await $.fs.write(`${dir}/checkpoint.${Date.now()}.md`, old)
            await $.fs.write(`${dir}/checkpoint.md`, '')
            await $.fs.write(`${dir}/floor`, `${FLOOR_RESET}\n`)
            anchorPending.delete(session)
          } catch {}
        }
        return out
      }
      const checkpointPath = `${recordDirOf(config, home, session)}/checkpoint.md`
      let checkpoint = ''
      try {
        checkpoint = await $.fs.read(checkpointPath)
      } catch {}
      // The block is written by a model on the same rules the OpenCode lane uses (foldsumb,
      // operator 2026-12-09); the pure helpers cap a block at the one fold limit, and the body is
      // the model's record alone — written whole, cut never, copied from the span never. The
      // fork reads the session transcript itself (no span of ours, nothing clipped); only on
      // fallback does the whole span go to `complete`: one call when span + prompt fit the window
      // (the shared floor — Claude Code cannot read its model's window), consecutive ordered
      // chunks when it does not, cut at message boundaries only (W-1248). A chunk's prompt never
      // carries an earlier chunk's record: the records land as ordered blocks in the checkpoint
      // anyway, and re-reading them would cost tokens and risk the model treating another model's
      // words as transcript.
      const span = newSpan(messages)
      if (!span.length) return { messages }
      const chunks = spanChunks(span, foldTail, { templateChars: foldPrompt('', config.promptSections).length })
      let summary = ''
      let path = 'fork'
      let reason = 'answered'
      try {
        // The fork runs one tool-less completion over the session's own transcript, served from
        // the prompt cache: no rendered span reaches it, so nothing is clipped by us. Its scope is
        // the work after the last block we wrote (or the whole session when there is none).
        const answer = await $.model.fork({
          prompt: forkFoldPrompt(lastFoldHeader(checkpoint), config.promptSections),
          effort: 'low',
        })
        const text = String(answer?.text ?? '')
        if (answer?.isAnswered === true && isFoldRecord(text)) {
          summary = text
        } else if (answer?.isAnswered === true) {
          reason = text.trim() ? 'not-a-record' : 'empty-text'
        } else {
          reason = String(answer?.reason ?? 'unknown')
        }
      } catch {
        // A fork that throws is answered as one without text: fall back to the complete path.
        reason = 'api-error'
      }
      if (!summary) {
        path = 'complete'
        try {
          const model = String(await $.session.model())
          if (!model) throw new Error('no session model')
          const parts: string[] = []
          for (const chunk of chunks) {
            const answer = await $.model.complete({
              model,
              prompt: foldPrompt(chunk.tail, config.promptSections),
              timeoutMs: FOLD_TIMEOUT_MS,
            })
            const text = String(answer?.text ?? '')
            // No fold rather than a partial one: a failed or empty chunk would drop the rest of
            // the span while the fold still removes it, so the whole span folds again later.
            if (answer?.isAnswered === false || !isFoldRecord(text)) throw new Error('fold answer missing')
            parts.push(text)
          }
          summary = parts.join('\n')
        } catch {
          // No fold rather than a fold with nothing in it: the conversation passes through as it is,
          // and the trigger repeats on a later turn.
          summary = ''
        }
      }
      try {
        console.error(`fold-call path=${path} reason=${reason}`)
      } catch {
        // A log line must never break a fold.
      }
      if (!summary.trim()) return { messages }
      // A span too large for one block emits several; a fold is never re-summarized.
      const taken = takeClaims(summary)
      summary = taken.record
      if (!summary.trim()) return { messages }
      const foldNumber = foldCount(checkpoint) + 1
      const blocks = foldBlocks(foldNumber, spanTokens(span), summary, span)
      for (const block of blocks) checkpoint = appendFold(checkpoint, block)
      await $.fs.write(checkpointPath, checkpoint)
      // A claims sidecar never names a subagent's work, whatever else enabled the fold.
      if (config.claims && taken.claims && !subagentOf(await $.env.get(config.environment.subagent))) {
        try {
          const stateHome = stateHomeOf(String(await $.env.get('HOME')), await $.env.get('XDG_STATE_HOME'))
          const target = `${stateHome}/${config.stateDir}/${session}/claims/${foldNumber}.txt`
          const start = messages.slice(0, keptLength(messages)).filter((m: any) => m.role === 'user').length + 1
          const end = start + Math.max(1, span.filter((m: any) => m.role === 'user').length) - 1
          await $.fs.write(target, `# harness=${config.harness} session=${session} turns=t${start}-t${end}\n${taken.claims}\n`)
        } catch { /* a claims sidecar never fails a fold */ }
      }
      try {
        await $.fs.write(`${recordDirOf(config, home, session)}/floor`, `${FLOOR_RESET}\n`)
      } catch {}
      // The one limit on folded text is log-only: the complete body has already landed byte for
      // byte, and a fold that crosses 15 percent of its input says so once. No retry, no rewrite.
      const inputChars = spanText(span).length
      // The body is the model's record; the header is not part of it.
      const bodyChars = summary.trim().length
      if (isFoldOutputBreach(bodyChars, inputChars)) {
        try {
          console.error(
            `fold-limit breach pct=${foldOutputPctOf(bodyChars, inputChars)} session=${session} ` +
              `chars=${bodyChars} input=${inputChars} guard=${foldOutputPct}`,
          )
        } catch {
          // A log line must never break a fold.
        }
      }
      const keep = keptLength(messages)
      const kept = keep > 1 + blockRun(messages) ? messages.slice(0, keep) : null
      // One tiny main-thread turn once idle: its request ends at the records (ST-135).
      // A missing or failing submit must never cost the fold: the next fold then keeps message 0
      // and the blocks, as before, and pays one full cache write.
      try {
        const sent = $.prompt.submit({ text: FOLD_ANCHOR })
        anchorPending.add(session)
        void Promise.resolve(sent).catch(() => {
          anchorPending.delete(session)
        })
      } catch {}
      if (kept) {
        const added = blocks.map((b: string) => ({ role: 'assistant', text: b.trim(), toolUses: [] }))
        return { messages: [...kept, ...added] }
      }
      return { messages: foldMessages(messages, blocksFromCheckpoint(checkpoint)) }
    } catch {
      // A broken fold must not hand the conversation to the summarizer: keep it as it was.
      return { messages: e.messages ?? [] }
    } finally {
      // The fold has landed (or failed): the session may trigger again on a later turn. If the
      // session could not be read, release every slot so one failed event cannot wedge folding.
      if (owns) {
        if (session) folds.end(session)
        else folds.endAll()
      }
    }
  }).catch(($: any, e: any, next: any) =>
    next.called ? next(e) : { messages: e.messages ?? [] },
  )
}
