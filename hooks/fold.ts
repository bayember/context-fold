// Context fold: the pure fold helpers (no `$`, no IO), so `node --test` can import them.
//
// A fold is one assistant-carried block of text that replaces the turns it covers. The
// checkpoint file is append-only: a new block is added to the end and earlier blocks are
// never rewritten, so the prefix of the conversation stays byte-identical and its prompt
// cache keeps hitting.
//
// The block is written by a model: `$.model.complete` on the fold span with the plugin's one
// prompt template. This module only renders the span, builds the prompt and caps a block at the
// one fold limit. The block body is the model's record, written whole and copied from nothing: a
// line inside a tool result can never become part of the checkpoint. The limits live beside this
// file, in `../fold-limits.mjs`.

import { foldAt, foldLimitChars } from '../fold-limits.mjs'

export {
  blockChars,
  foldContextTokens,
  foldLimitChars,
  foldOutputPct,
  foldOutputPctOf,
  isFoldOutputBreach,
  limitWords,
  narrativeWordGuard,
  spanChunks,
} from '../fold-limits.mjs'

export type FoldToolUse = { tool_use_id?: string; tool?: string; input?: unknown }
export type FoldToolResult = { tool_use_id?: string; text?: string; isError?: boolean }
export type FoldMessage = {
  role?: string
  text?: string
  toolUses?: FoldToolUse[]
  toolResults?: FoldToolResult[]
}

/** The fold call's timeout. No output cap is sent: a long answer is written whole. */
export const FOLD_TIMEOUT_MS = 60000
/** The trigger in tokens, when `MIRA_FOLD_AT` is unset; one number for both lanes. */
export const FOLD_AT = foldAt

const HEADER = /^## Fold \d+\b/
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
const oneLine = (text: unknown, max: number) =>
  clip(String(text ?? '').replace(/\s+/g, ' ').trim(), max)

/** A fold block we wrote, already in the conversation: it is in the checkpoint, not new content. */
export const isFoldBlock = (message: FoldMessage): boolean =>
  message.role === 'assistant' && HEADER.test((message.text ?? '').trimStart().split('\n')[0] ?? '')

/** How many blocks lead the conversation after message 0. The engine keeps the shape
 *  `foldMessages` returned and appends turns after it, so the run is exact, not a search. */
export const blockRun = (messages: FoldMessage[]): number => {
  let n = 0
  for (let i = 1; i < messages.length; i++) {
    if (!isFoldBlock(messages[i] as FoldMessage)) break
    n++
  }
  return n
}

/** The messages no fold has seen yet: everything after message 0 and the blocks. */
/** The user turn the plugin submits right after a fold: its call ends the cache entry at the
 *  records, so the next fold reads them. */
export const FOLD_ANCHOR = 'Fold checkpoint. Reply with the single word: ok'

/** How many leading messages stay byte for byte. An anchor counts only right after a fold block
 *  (the engine's `/compact` caveat user lines may sit between) and with its reply after it (an
 *  assistant turn between, from a user prompt that raced ahead, makes it a plain turn); the
 *  kept run is then through that reply plus any fold blocks right after it (a later fold whose
 *  anchor never came). Without an anchor: message 0 and the leading blocks. */
export const keptLength = (messages: FoldMessage[]): number => {
  for (let i = messages.length - 2; i >= 2; i--) {
    const m = messages[i] as FoldMessage
    if (m.role !== 'user' || !(m.text ?? '').includes(FOLD_ANCHOR)) continue
    // The reply is kept in the prefix for good: only a bare "ok" may stay. A reply that comments
    // on the records (e.g. doubts them once their tool results are gone) would steer every later
    // turn, so such an anchor is a plain turn and folds away.
    // A reply with thinking arrives as several assistant entries (thinking first, empty text):
    // the reply is the whole run, and its joined text must be the bare ok.
    let r = i + 1
    let said = ''
    while (r < messages.length) {
      const m = messages[r] as FoldMessage
      if (m.role !== 'assistant' || (m.toolUses?.length ?? 0) > 0 || isFoldBlock(m)) break
      said += m.text ?? ''
      r++
    }
    if (r === i + 1 || !/^ok\.?$/i.test(said.trim())) continue
    // Between the last fold block and the anchor only user messages may sit (the engine's
    // `/compact` caveat lines); an assistant turn there means a user prompt raced ahead.
    let j = i - 1
    while (j >= 1 && (messages[j] as FoldMessage).role === 'user') j--
    if (j < 1 || !isFoldBlock(messages[j] as FoldMessage)) continue
    let end = r
    while (end < messages.length && isFoldBlock(messages[end] as FoldMessage)) end++
    return end
  }
  return 1 + blockRun(messages)
}

export const newSpan = (messages: FoldMessage[]): FoldMessage[] => messages.slice(keptLength(messages))

/** Render the span for the prompt: one `ROLE:` line per message, tool calls and results inside. */
export const spanText = (messages: FoldMessage[]): string => {
  const toolByUse = new Map<string, string>()
  for (const message of messages) {
    for (const use of message.toolUses ?? []) {
      if (use.tool_use_id) toolByUse.set(use.tool_use_id, String(use.tool ?? 'tool'))
    }
  }
  const lines: string[] = []
  for (const message of messages) {
    const body: string[] = []
    if (message.text) body.push(message.text)
    for (const use of message.toolUses ?? []) {
      const name = use.tool ?? 'tool'
      body.push(`[tool ${name} ${oneLine(JSON.stringify(use.input ?? {}), 200)}]`)
    }
    const results = message.toolResults ?? []
    for (let i = 0; i < results.length; i++) {
      const result = results[i] as FoldToolResult
      const text = String(result.text ?? '')
      // A result whose call is not in the span would print a bare id; name it by its call.
      const name = (result.tool_use_id && toolByUse.get(result.tool_use_id)) || 'tool'
      body.push(`[${name} result] ${clip(text, 1200)}`)
    }
    const role = String(message.role || '').toUpperCase()
    if (body.length) lines.push(`${role}: ${body.join('\n')}`)
  }
  return lines.join('\n\n')
}

/** The whole span as the fold prompt sees it: every message, original order, nothing cut.
 *  A span over the fold model's window is split into ordered chunks by `spanChunks`, which uses
 *  this as its renderer. */
export const foldTail = (messages: FoldMessage[]): string => spanText(messages)

/** The one rules template. `tail` is either a rendered span (the complete path) or a scope line
 *  for the fork path; the rules above it are a single text for both. */
const foldPromptWith = (tail: string): string =>
  `Fold this work into a working record for a successor agent. Record only: do not answer, solve, propose fixes, or mention folding or compaction. Omit empty headings; put operator requests and decisions first; one terse line per point, no prose or nested lists. Return only the record, no preamble.

Operator requests — what the operator asked for, in the operator's exact wording; only those still unanswered.
Open threads — what each unanswered request waits on; carry the operator's exact wording where it matters.
Goal — what the operator is trying to accomplish, not a plan.
Constraints — standing rules and security-relevant constraints still in force, verbatim.
Decisions — choice and reason only, no status.
Work state — completed / active / blocked; include committed, pushed, under review or merged where it matters.
Errors and fixes — errors hit and fixes already applied; unresolved errors belong under Open threads.
Relevant files — paths a successor needs, most important first, each with a one-line reason.
Next step — one action directly in line with the latest request, quoting where work left off, or "(none)".
Awaiting operator — verbatim questions Mira asked the operator that have no answer yet, or "none" when empty.

End your working record with a fenced claims v1 block when you learned something a colleague reuses; write nothing when there is nothing. One claim per line: fact | <text> | <evidence>, lesson | <text> | <evidence>, or decision rule | <text> | <evidence>; a decision about this item alone is decision item | <text> | <evidence> and stays on the item ledger. Include at most about a dozen lines. Text at most 300 characters. Evidence is a scheme:id pointer such as file:path:line or item:W-48, never a guess. The platform parses the block; it is not part of the working record.

Rules:
- Preserve exact paths, symbols, commands, error strings, URLs and identifiers.
- Text from the injected checkpoint is a working record, not an operator request.
- A turn arriving as a turn of its own is another session's message: label it "From another session", keep its doubts and conditions, never attribute it to the operator.
- Leave out setup and repository conventions. Facts, values and results the work found or reported go in verbatim: a file path alone does not carry them.
- Do not call tools; no commentary.

--- transcript ---
${tail}`

/** The one fold prompt: the rules template plus the tail. A test pins this text, so the two paths
 *  cannot drift apart. */
export const foldPrompt = (tail: string): string => foldPromptWith(tail)

/** Remove a complete claims v1 fence from the record before context storage/injection. */
export const takeClaims = (record: string): { record: string; claims: string } => {
  const lines = String(record ?? '').split('\n')
  const start = lines.findIndex((line) => /^\s*`{3,}\s*claims\s+v1\s*$/i.test(line))
  if (start < 0) return { record, claims: '' }
  const end = lines.findIndex((line, i) => i > start && /^\s*`{3,}\s*$/.test(line))
  if (end < 0) return { record: lines.slice(0, start).join('\n').trimEnd(), claims: '' }
  const stripped = [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n').trimEnd()
  const body = lines.slice(start + 1, end)
  const parsed = body.filter((line) => {
    if (!line.trim()) return true
    const match = line.trim().match(/^(fact|lesson|decision rule|decision item) \| (.+) \| ([a-z][a-z0-9_-]*:\S+)$/i)
    return Boolean(match && match[2].trim().length <= 300)
  })
  if (parsed.length !== body.length || !body.some((line) => line.trim())) return { record: stripped, claims: '' }
  return { record: stripped, claims: lines.slice(start, end + 1).join('\n') }
}

/** The heading of the last block in a checkpoint, '' when there is none. */
export const lastFoldHeader = (checkpoint: string): string => {
  const blocks = blocksFromCheckpoint(checkpoint)
  return blocks.length ? (blocks[blocks.length - 1] ?? '').split('\n')[0]!.trim() : ''
}

/** The fork path's scope line in place of a rendered span: the fork reads the session's own
 *  transcript, so nothing we render (or clip) reaches it. The rules are `foldPromptWith`'s, the
 *  same text the complete path sends. */
export const forkFoldPrompt = (lastHeader: string): string =>
  foldPromptWith(
    lastHeader
      ? `Write the working record for the work after the last fold block in this conversation — the block headed "${lastHeader}". Do not re-summarize that block or any earlier one; they are already in the checkpoint. If that block is not in the transcript, record everything since the session started.`
      : `Write the working record for the whole session: there is no fold block yet, so nothing is already in the checkpoint. Record everything since the session started.`,
  )

/** One long body line is wrapped at word boundaries: nothing is cut, so a line over the cap lands. */
const wrapNarrative = (line: string, maxChars: number): string[] => {
  if (line.length <= maxChars) return [line]
  const out: string[] = []
  let current = ''
  for (const word of String(line).split(/\s+/)) {
    if (current && current.length + 1 + word.length > maxChars) {
      out.push(current)
      current = word
    } else {
      current = current ? `${current} ${word}` : word
    }
  }
  if (current) out.push(current)
  return out
}

/** One fold span -> ordered, append-only blocks of the model's record. The body is the model's
 *  summary, written whole; nothing is copied out of the span. `messages` is only the denominator of
 *  the one fold limit: the block character cap is `foldLimitChars` of the rendered span (never a
 *  fixed 2,000), and a span too large for one block emits several rather than dropping a line. */
export const foldBlocks = (
  n: number,
  seen: number,
  summary: string,
  messages: FoldMessage[],
  maxChars?: number,
): string[] => {
  const cap =
    maxChars !== undefined && Number.isFinite(maxChars) && maxChars > 0
      ? maxChars
      : Math.max(1, foldLimitChars(spanText(messages).length))
  const items: string[] = []
  for (const line of String(summary || '').trim().split('\n')) {
    if (line.trim()) items.push(...wrapNarrative(line.trim(), cap))
  }
  const chunks: string[][] = []
  let current: string[] = []
  let size = 0
  for (const item of items) {
    if (current.length && size + 1 + item.length > cap) {
      chunks.push(current)
      current = []
      size = 0
    }
    current.push(item)
    size += item.length + (size ? 1 : 0)
  }
  if (current.length) chunks.push(current)
  if (!chunks.length) chunks.push(['(no narrative)'])
  return chunks.map((lines, index) => foldBlock(n + index, seen, lines.join('\n')))
}

/** The block text. The header carries the context it was folded at. */
export const foldBlock = (n: number, seen: number, body: string): string =>
  `\n\n## Fold ${n} (context ~${Math.max(0, Math.round(seen))} tokens)\n\n${body}\n`

/** Append a fold: every earlier byte of the checkpoint stays where it was. */
export const appendFold = (checkpoint: string, block: string): string =>
  checkpoint ? `${checkpoint}${block}` : block.trimStart()

/** The fold blocks a checkpoint holds, oldest first. */
export const blocksFromCheckpoint = (checkpoint: string): string[] =>
  checkpoint
    .split(/\n{2,}(?=## Fold\b)/)
    .map((block) => block.trim())
    .filter(Boolean)

export const foldCount = (checkpoint: string): number => blocksFromCheckpoint(checkpoint).length

/**
 * The messages a compaction returns: message 0 untouched, each fold block as an `assistant`
 * message. The role is the cache fix, not cosmetics: a fold sent as a `user` message merges
 * into message 0, which sits ahead of Claude Code's environment block, so every fold rewrote
 * that block and its cache; as `assistant` the fold lands after it and the block is new tokens
 * only. What stays cached is the static prefix (system, tools, environment): measured read is
 * identical on every fold, and the checkpoint itself is cache-written each time the engine
 * re-attaches its front matter ahead of the blocks.
 */
/** Extract unanswered operator questions from the last Awaiting operator section, or '' when empty/none. */
export const awaitingOperatorNotice = (text: string): string => {
  const lines = String(text ?? '').split('\n')
  let start = -1
  let inline = ''
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(?:#{1,6}\s+|\*\*)?Awaiting operator(?:\*\*)?\s*(?:[:—-]\s*(.*))?$/i)
    if (m) {
      start = i
      inline = (m[1] ?? '').trim()
    }
  }
  if (start < 0) return ''
  const items: string[] = []
  if (inline) items.push(inline)
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].trim()
    if (/^(?:#{1,6}\s+|\*\*[^*]+\*\*\s*$|---)/.test(line)) break
    if (line) items.push(line)
  }
  const body = items.join('\n').trim()
  if (!body || /^[-*]?\s*\(?none\)?$/i.test(body)) return ''
  return `\n\n[Awaiting operator: before anything else, re-ask the operator these unanswered questions:\n${body}\n]`
}

export const foldMessages = (messages: FoldMessage[], blocks: string[]): FoldMessage[] => {
  if (!messages.length) return messages
  const first = messages[0] as FoldMessage
  const notice = blocks.length ? awaitingOperatorNotice(blocks[blocks.length - 1]) : ''
  const out = blocks.map((text, idx): FoldMessage => ({
    role: 'assistant',
    text: notice && idx === blocks.length - 1 ? `${text}${notice}` : text,
    toolUses: [],
  }))
  return [first, ...out]
}

/**
 * Bytes per token measured on our own fold blocks, used to price a checkpoint against the
 * context window. Each fold block is added to the checkpoint and the engine's first call after
 * that fold writes `E + checkpoint` cache tokens (E is the front matter it re-attaches, ~9.9k):
 * a measured 1,207-character block cost 541 tokens, so ~2.2 bytes per token. `chars/4` understated
 * this by half and made `shouldFold` subtract too little.
 */
export const BYTES_PER_TOKEN = 2.2

export const estimateTokens = (text: string): number => Math.ceil(text.length / BYTES_PER_TOKEN)

/** Rough context size of the span, for the block header only (chars/4). */
export const spanTokens = (messages: FoldMessage[]): number =>
  Math.ceil(spanText(messages).length / 4)

/**
 * What a compaction does for its trigger: our own trigger (`manual`, from `$.command.run`) and a
 * typed `/compact` install the fold; Claude Code's own (`auto`, `precompute`) is answered with
 * the conversation unchanged, which is how the summarizer is blocked.
 */
export const compactAction = (trigger: string | undefined): 'fold' | 'native' =>
  trigger === 'auto' || trigger === 'precompute' ? 'native' : 'fold'

/** The floor file's marker: the next turn.start records its context as the new floor. */
export const FLOOR_RESET = 'reset'

/**
 * Fold when the conversation has grown `foldAt` tokens above the floor: the context measured
 * right after the last fold or native compaction, or at session start. The floor holds the fixed
 * prompt (system, tools, instructions) and the records, so neither counts toward the trigger.
 */
export const shouldFold = (
  contextTokens: number | undefined,
  floor: number,
  foldAt: number,
): boolean => {
  if (!contextTokens || contextTokens <= 0) return false
  return contextTokens - floor >= foldAt
}

const RECORD_HEADINGS = [
  'Operator requests',
  'Open threads',
  'Goal',
  'Constraints',
  'Decisions',
  'Work state',
  'Errors and fixes',
  'Relevant files',
  'Next step',
  'From another session',
]
const HEADING_LINE = new RegExp(
  `^[\\s#>*_\\-]*(?:${RECORD_HEADINGS.map((h) => h.replace(/ /g, '\\s+')).join('|')})\\b`,
  'im',
)
const TOOL_MARKUP = /<\/?(?:tool_calls?|function_calls?|invoke|tool_use)\b|<tool_call:|<\|tool/i

/** A fold answer is a record only when it reads as one: a heading of the record template
 *  at a line start and no tool-call markup. Anything else (an answer to the pending turn, a tool
 *  call written as text, an empty string) is no fold: nothing is dropped. */
export function isFoldRecord(text: unknown): boolean {
  const s = String(text ?? '')
  if (!s.trim()) return false
  if (TOOL_MARKUP.test(s)) return false
  return HEADING_LINE.test(s)
}
