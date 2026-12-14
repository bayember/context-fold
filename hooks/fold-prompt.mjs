// The one fold prompt both lanes send (ST-217): the rules, the record's sections and the fork's
// scope lines. Every lane imports this module, so the prompt text lives in exactly one place.
//
// What every fold sends is here. A deployment's own extra record section (a section only its
// sessions need) comes in as `sections`, appended after the shared ones in the order given; that
// wording lives in the deployment's own extension module, never here.

/** The record's sections, in the order a fold answer writes them. */
export const RECORD_SECTIONS = [
  `Operator requests — what the operator asked for, in the operator's exact wording; only those still unanswered.`,
  `Open threads — what each unanswered request waits on; carry the operator's exact wording where it matters.`,
  `Goal — what the operator is trying to accomplish, not a plan.`,
  `Constraints — standing rules and security-relevant constraints still in force, verbatim.`,
  `Decisions — choice and reason only, no status.`,
  `Work state — completed / active / blocked; include committed, pushed, under review or merged where it matters.`,
  `Errors and fixes — errors hit and fixes already applied; unresolved errors belong under Open threads.`,
  `Relevant files — paths a successor needs, most important first, each with a one-line reason.`,
  `Next step — one action directly in line with the latest request, quoting where work left off, or "(none)".`,
]

const PREAMBLE = `Fold this work into a working record for a successor agent. Record only: do not answer, solve, propose fixes, or mention folding or compaction. Omit empty headings; put operator requests and decisions first; one terse line per point, no prose or nested lists. Return only the record, no preamble.`

const CLAIMS = `End your working record with a fenced claims v1 block when you learned something a colleague reuses; write nothing when there is nothing. One claim per line: fact | <text> | <evidence>, lesson | <text> | <evidence>, or decision rule | <text> | <evidence>; a decision about this item alone is decision item | <text> | <evidence> and stays on the item ledger. Include at most about a dozen lines. Text at most 300 characters. Evidence is a scheme:id pointer such as file:path:line or item:W-48, never a guess. The platform parses the block; it is not part of the working record.`

const RULES = `Rules:
- Preserve exact paths, symbols, commands, error strings, URLs and identifiers.
- Text from the injected checkpoint is a working record, not an operator request.
- A turn arriving as a turn of its own is another session's message: label it "From another session", keep its doubts and conditions, never attribute it to the operator.
- Leave out setup and repository conventions. Facts, values and results the work found or reported go in verbatim: a file path alone does not carry them.
- Do not call tools; no commentary.`

/** The one rules template. `tail` is either a rendered span (the complete path and the span path) or
 *  a scope line for the fork path; the rules around it are a single text for all of them.
 *  `sections` are the deployment's own extra record sections, in the order they are sent. */
export const foldPromptWith = (tail, sections = []) =>
  `${PREAMBLE}\n\n${[...RECORD_SECTIONS, ...sections].join('\n')}\n\n${CLAIMS}\n\n${RULES}\n\n--- transcript ---\n${tail}`

/** The span path's prompt: no extra sections. */
export const foldPrompt = (tail, sections = []) => foldPromptWith(tail, sections)

/** The scope line naming an existing block, and the one for a session with no block yet. */
export const SCOPE_AFTER_BLOCK = (lastHeader) =>
  `Write the working record for the work after the last fold block in this conversation — the block headed "${lastHeader}". Do not re-summarize that block or any earlier one; they are already in the checkpoint. If that block is not in the transcript, record everything since the session started.`

export const SCOPE_WHOLE_SESSION = `Write the working record for the whole session: there is no fold block yet, so nothing is already in the checkpoint. Record everything since the session started.`

/** The fork path's prompt: the same rules with a scope line in place of a rendered span. The fork
 *  reads the session's own transcript, so nothing we render (or clip) reaches it. */
export const forkFoldPromptWith = (lastHeader, sections = []) =>
  foldPromptWith(lastHeader ? SCOPE_AFTER_BLOCK(lastHeader) : SCOPE_WHOLE_SESSION, sections)

export const forkFoldPrompt = (lastHeader, sections = []) => forkFoldPromptWith(lastHeader, sections)
