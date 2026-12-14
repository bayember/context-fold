// One source for both context-fold lanes' limits (ST-95): pure numbers and pure functions only,
// no I/O and no env reads, so either lane's `node --test` suite can import it directly. The
// Claude Code plugin directory is what the CC lane installs and tests, so the shared file lives at
// its root and the OpenCode lane imports it from there (`context-fold-pure.mjs`). No lane keeps
// its own copy of a number or a guard.
//
// Folded text has exactly one limit (operator, 2026-12-09): `foldOutputPct` percent of the fold
// input, and it is log-only. A fold that crosses it still writes its complete body, byte for byte:
// no retry, no rewrite, no checkpoint change. The four numbers below are carried mechanics, not
// limits on what the model may write (ST-95): the word and block values are silent guards, kept so
// both lanes share one copy but never applied to a fold.

/** Fold when the context has grown this many tokens since the last fold's post-fold context.
 *  Mechanism: the trigger. 40k is the best arm measured so far (ST-135/ST-137 lab, 2026-12-11):
 *  fork fold ~22% below native and ~10% below 80k in input-units (1.17M vs 1.50M / 1.30M), ctx
 *  peak 75k vs 91k, 20/20 recall. The OpenCode lab (ST-143) ran at 40k too. No 20k arm or sweep. */
export const foldAt = 40000
/** Narrative word guard, SILENT (ST-95): the 300-word mechanic stays as a guard but is never cut.
 *  It is not a second folded-text limit; the one reported limit is the 15% char ratio. */
export const narrativeWordGuard = 300
/** Block character mechanic, SILENT (ST-95): retained in the one config for both lanes. The active
 *  block cap is `foldLimitChars` (derived from 15%), never this fixed value. */
export const blockChars = 2000
/** What one fold call may carry: rendered span + prompt, in tokens (W-1248). Transport only — a
 *  span over it is split into ordered chunks by `spanChunks`, never clipped. Shared floor for both
 *  lanes: Claude Code cannot read its model's window and every Claude window clears this; the
 *  OpenCode lane replaces it with the model's own `limit.context` when the harness exposes one.
 *  No answer cap is sent (W-1246), so no separate answer-room number is reserved. */
export const foldContextTokens = 200000

/** The one limit on folded text: a folded body at or over this percentage of the fold input is
 *  reported once, and nothing else happens. */
export const foldOutputPct = 15

/** The retained word guard, SILENT (ST-95): it measures the 300-word mechanic but no fold applies
 *  its truncated result — the complete narrative is written, and only the 15% ratio is reported. */
export function limitWords(text, max = narrativeWordGuard) {
  let words = 0
  let out = ''
  for (const part of String(text || '').trim().split(/(\s+)/).filter(Boolean)) {
    if (/^\s+$/.test(part)) {
      out += part
      continue
    }
    if (words >= max) break
    out += part
    words++
  }
  return out.trimEnd()
}

/** Characters allowed in a folded body for this fold input: floor(foldInputChars * 15 / 100). */
export function foldLimitChars(foldInputChars) {
  const n = Number(foldInputChars)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.floor((n * foldOutputPct) / 100)
}

/** Folded characters as an integer percentage of the fold input; 0 on bad input. */
export function foldOutputPctOf(foldChars, foldInputChars) {
  const c = Number(foldChars)
  const i = Number(foldInputChars)
  if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(i) || i <= 0) return 0
  return Math.round((c / i) * 100)
}

/** Whether a folded body is at or above the one limit. Log-only: the body is still written. */
export function isFoldOutputBreach(foldChars, foldInputChars) {
  const c = Number(foldChars)
  const i = Number(foldInputChars)
  if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(i) || i <= 0) return false
  return c * 100 >= i * foldOutputPct
}

const positive = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** One fold call's cost for a rendered span: prompt template plus span at chars/4 (the
 *  estimator both lanes already use for a span). No output cap is sent to the fold model (W-1246),
 *  so there is no answer-room number to add here. */
const foldCallTokens = (templateChars, spanChars) => Math.ceil((templateChars + spanChars) / 4)

/** The whole span as the fold prompt sees it, cut at message boundaries only: consecutive
 *  chunks in the original order, one call per chunk, each `tail` the rendered chunk plus a
 *  "(part k of n)" note when there is more than one (the prompt template never changes).
 *  A span that fits `windowTokens` comes back as one chunk with no note, byte-identical to a
 *  single-call fold.
 *
 *  Chunks fold independently: a later chunk's prompt never carries an earlier chunk's record.
 *  The records land as ordered append-only blocks in the checkpoint anyway, so a successor reads
 *  them in order; feeding them back would cost tokens on every later chunk and risk the model
 *  treating another model's words as transcript. A fold is never re-summarized.
 *
 *  A single message larger than the window still becomes its own chunk: a message is never cut
 *  in half, so the model's own limit, not us, decides what to do with it. */
export function spanChunks(messages, render, options = {}) {
  const list = Array.isArray(messages) ? messages : []
  if (!list.length) return []
  const window = positive(options.windowTokens, foldContextTokens)
  const template = Math.max(0, Number(options.templateChars) || 0)
  const whole = render(list)
  if (foldCallTokens(template, whole.length) <= window) {
    return [{ messages: list, tail: whole }]
  }
  // Over the window: greedy over message boundaries. Re-rendering per trial is O(n²) in the
  // worst case, but this path runs once per oversized fold, and correctness beats the milliseconds.
  const chunks = []
  let current = [list[0]]
  for (let i = 1; i < list.length; i++) {
    const trial = [...current, list[i]]
    if (foldCallTokens(template, render(trial).length) <= window) current = trial
    else {
      chunks.push(current)
      current = [list[i]]
    }
  }
  chunks.push(current)
  const parts = chunks.length
  return chunks.map((chunk, index) => ({
    messages: chunk,
    tail:
      parts > 1
        ? `${render(chunk)}\n\n(part ${index + 1} of ${parts})`
        : whole, // parts === 1 only when the span is one oversized message
  }))
}
