// Loads the shipped handler: a smoke test that every name `register.ts` uses resolves. The pure
// builder and the guard are imported directly above; this file fails when the module itself does
// not load (W-1221: the handler named a helper it never imported, so every fold threw while
// `npm test` stayed green).
import test from 'node:test'
import assert from 'node:assert/strict'
import { register as registerLoader } from 'node:module'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  FOLD_AT,
  appendFold,
  foldBlocks,
  foldOutputPctOf,
  newSpan,
  spanText,
  spanTokens,
} from './fold.ts'

registerLoader('./resolve-ts.mjs', import.meta.url)

test('register.ts loads and registers both hooks', async () => {
  const { register } = await import('./register.ts')
  assert.equal(typeof register, 'function')
  const handlers = new Map()
  const on = (name, handler) => {
    handlers.set(name, handler)
    return { catch: () => undefined }
  }
  register(on, {})
  assert.deepEqual([...handlers.keys()].sort(), ['session.compact', 'turn.start'])
  for (const handler of handlers.values()) assert.equal(typeof handler, 'function')
})

// A fake engine: the `$` calls the plugin makes, with a transcript name that makes the session
// id predictable. The turn.start handler and the session.compact handler share module state.
// The disabled marker lives at $XDG_STATE_HOME/context-fold/<session>/disabled: the fake answers a
// read of that path from `options.marker` and writes the `current` pointer into `calls.pointer`.
const fake = (session, options = {}) => {
  const calls = { compact: 0, writes: [], prompts: [], models: [], completeArgs: [], forkArgs: [], pointer: null, submits: [], files: {}, nexts: 0 }
  const envOf = (name) =>
    Object.hasOwn(options.env ?? {}, name) ? options.env[name] : defaultEnv[name]
  const $ = {
    env: { get: async (name) => envOf(name) },
    session: {
      usage: async () => ({ context: { tokens: options.tokens ?? 0 } }),
      model: async () => options.model ?? 'claude-haiku-5-5',
      info: async () => {
        if (options.infoThrows) throw new Error('info failed')
        return { transcriptPath: `/tmp/${session}.jsonl` }
      },
    },
    model: {
      complete: async (args) => {
        calls.completeArgs.push(args)
        calls.prompts.push(args.prompt)
        calls.models.push(args.model)
        if (options.completeThrows) throw new Error('model failed')
        // `summaries` answers each chunk call in order; `summary` is the one-answer default.
        const text = options.summaries?.[calls.prompts.length - 1] ?? options.summary ?? 'Work state — the narrative'
        return { isAnswered: true, text, usage: {} }
      },
      // Default to a reason so the fork falls back and every older test keeps its `complete`
      // path. `forkText` answers ('' is an answered-but-empty reply); `forkReason` names a
      // non-answered reason; `forkThrows` makes the call throw.
      fork: async (args) => {
        calls.forkArgs.push(args)
        if (options.forkThrows) throw new Error('fork failed')
        if (Object.hasOwn(options, 'forkText')) {
          return { isAnswered: true, text: options.forkText ?? '', usage: {} }
        }
        return { isAnswered: false, reason: options.forkReason ?? 'nothing-to-fork' }
      },
    },
    fs: {
      read: async (file) => {
        if (String(file).endsWith('/disabled')) {
          if (options.marker) return ''
          const error = new Error('ENOENT')
          error.code = 'ENOENT'
          throw error
        }
        // The floor defaults to 0 (the trigger counts the whole context); null means no file yet.
        if (String(file).endsWith('/floor')) {
          if (Object.hasOwn(calls.files, file)) return calls.files[file]
          if (options.floor === null) throw new Error('ENOENT')
          return options.floor ?? '0'
        }
        return options.checkpoint ?? ''
      },
      write: async (file, text) => {
        if (String(file).endsWith('/context-fold/current')) {
          calls.pointer = text
          return
        }
        calls.files[file] = text
        if (String(file).endsWith('/floor')) return
        calls.writes.push(text)
      },
    },
    prompt: options.noSubmit
      ? undefined
      : { submit: async (args) => void calls.submits.push(args.text) },
    command: {
      run: async () => {
        calls.compact++
        if (options.compactThrows) throw new Error('command failed')
      },
    },
  }
  return { $, calls }
}

const defaultEnv = { CONTEXT_FOLD: '1', HOME: '/tmp/home', CONTEXT_FOLD_AT: '1' }

const load = async () => {
  const handlers = new Map()
  const catches = new Map()
  const on = (name, handler) => {
    handlers.set(name, handler)
    return { catch: (h) => catches.set(name, h) }
  }
  const { register } = await import('./register.ts')
  register(on, {})
  handlers.catches = catches
  return handlers
}

const next = (e) => ({ passed: e })

test('the lane logs one setup line per session with the effective foldAt (W-1251)', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  const setupLine = async (session, foldAtEnv, options = {}) => {
    const lines = []
    const realError = console.error
    console.error = (line) => lines.push(String(line))
    try {
      const { $ } = fake(session, { env: { CONTEXT_FOLD: '1', HOME: '/tmp/home', CONTEXT_FOLD_AT: foldAtEnv }, ...options })
      await turn($, { turn: 1 }, next)
      await turn($, { turn: 2 }, next)  // the same session never logs a second setup line
    } finally {
      console.error = realError
    }
    return lines.filter((line) => line.startsWith('setup '))
  }

  assert.deepEqual(await setupLine('setup-30000', '30000'), [
    'setup session=setup-30000 foldAt=30000 enabled=true source=env',
  ])
  // The value the launcher forwards is the lane's threshold, not the plugin default.
  assert.equal(FOLD_AT, 40000)
  assert.deepEqual(await setupLine('setup-default-abc', 'abc'), [
    `setup session=setup-default-abc foldAt=${FOLD_AT} enabled=true source=env`,
  ])
  assert.deepEqual(await setupLine('setup-default-zero', '0'), [
    `setup session=setup-default-zero foldAt=${FOLD_AT} enabled=true source=env`,
  ])
})

test('ST-118: one line reports default, disabled, and env switch sources', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  const lineFor = async (session, options) => {
    const lines = []
    const realError = console.error
    console.error = (line) => lines.push(String(line))
    try {
      const { $ } = fake(session, options)
      await turn($, { turn: 1 }, next)
    } finally {
      console.error = realError
    }
    return lines.filter((line) => line.startsWith('setup '))
  }
  // Env set: the override wins even with a marker present.
  assert.deepEqual(
    await lineFor('switch-env', { marker: true, env: { CONTEXT_FOLD: '1', CONTEXT_FOLD_AT: undefined, HOME: '/tmp/home' } }),
    ['setup session=switch-env foldAt=' + FOLD_AT + ' enabled=true source=env'],
  )
  // Disabled marker opts out; absent marker defaults on.
  assert.deepEqual(await lineFor('switch-marker', { marker: true, env: { CONTEXT_FOLD: undefined, CONTEXT_FOLD_AT: undefined, HOME: '/tmp/home' } }), [
    'setup session=switch-marker foldAt=' + FOLD_AT + ' enabled=false source=disabled',
  ])
  // Nothing set: default on.
  assert.deepEqual(await lineFor('switch-none', { env: { CONTEXT_FOLD: undefined, CONTEXT_FOLD_AT: undefined, HOME: '/tmp/home' } }), [
    'setup session=switch-none foldAt=' + FOLD_AT + ' enabled=true source=default',
  ])
})

test('ST-118: CONTEXT_FOLD=0 folds nothing and writes no checkpoint', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  const compact = handlers.get('session.compact')
  const { $, calls } = fake('off-session', { env: { CONTEXT_FOLD: '0', CONTEXT_FOLD_AT: undefined, HOME: '/tmp/home' } })
  const messages = [{ role: 'user', text: 'goal' }, { role: 'user', text: 'KEY FACT: x' }]
  // Both handlers return the event unchanged and neither queues nor writes.
  assert.deepEqual(await turn($, { turn: 1 }, next), { passed: { turn: 1 } })
  assert.equal(calls.compact, 0)
  assert.deepEqual(await compact($, { trigger: 'auto', messages }, next), { passed: { trigger: 'auto', messages } })
  assert.deepEqual(await compact($, { trigger: 'fold', messages }, next), { passed: { trigger: 'fold', messages } })
  assert.equal(calls.writes.length, 0, 'no checkpoint write')
  assert.equal(calls.prompts.length, 0, 'no model call')
  assert.equal(calls.pointer, null, 'a core-only install writes no pointer')
})

test('W-1262: a mid-session marker turns folding on at the next handler call', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  // Two consecutive turn.start calls, same session id: disabled, then default on. No restart, no cached
  // decision — the fake's marker read sees whatever the switch wrote between the calls.
  let marker = true
  const { $, calls } = fake('toggle-session', {
    tokens: 5000,
    env: { CONTEXT_FOLD: undefined, HOME: '/tmp/home', CONTEXT_FOLD_AT: '1' },
    get marker() {
      return marker
    },
  })
  await turn($, { turn: 1 }, next)
  assert.equal(calls.compact, 0, 'disabled marker prevents fold')
  marker = false // `m fold on`
  await turn($, { turn: 2 }, next)
  assert.equal(calls.compact, 1, 'the next turn folds, with no restart and no stale cache')
  marker = true // `m fold off`
  assert.deepEqual(await turn($, { turn: 3 }, next), { passed: { turn: 3 } })
  assert.equal(calls.compact, 1, 'off stops the trigger again')
})

test('a queued fold is refused a second time until it lands, and a refused turn releases nothing', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  const compact = handlers.get('session.compact')
  const opts = { tokens: 5000 }
  const { $, calls } = fake('guard-session', opts)

  assert.deepEqual(await turn($, { turn: 1 }, next), { passed: { turn: 1 } })
  assert.equal(calls.compact, 1, 'the due fold queues one compaction')
  // The second turn.start arrives before the compaction: refused, and it must keep the slot.
  await turn($, { turn: 2 }, next)
  assert.equal(calls.compact, 1, 'a second compaction was queued')
  // A third turn.start is still refused while the fold is in flight.
  await turn($, { turn: 3 }, next)
  assert.equal(calls.compact, 1, 'the slot was released by a refused turn')

  // The compaction lands, writes the checkpoint and releases the slot.
  const result = await compact(
    $,
    { trigger: 'fold', messages: [{ role: 'user', text: 'goal' }, { role: 'user', text: 'KEY FACT: x' }] },
    next,
  )
  assert.equal(calls.writes.length, 1)
  assert.ok(result.messages.length >= 2)

  // The anchor turn the fold submitted is skipped (ST-135); the turn after it can fold again:
  // the refused turns did not leak the slot.
  await turn($, { turn: 4 }, next)
  assert.equal(calls.compact, 1, 'the anchor turn does not fold')
  await turn($, { turn: 5 }, next)
  assert.equal(calls.compact, 1, 'the first turn after a fold records the floor')
  opts.tokens = 5001
  await turn($, { turn: 6 }, next)
  assert.equal(calls.compact, 2)
})

test('ST-135: CONTEXT_FOLD_AT is the trigger, read on every call, and an invalid value falls back', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  const compact = handlers.get('session.compact')
  let value = '9000'
  const { $, calls } = fake('at-session', {
    tokens: 5000,
    summary: 'Work state — Did the work.',
    env: { CONTEXT_FOLD: '1', HOME: '/tmp/home', get CONTEXT_FOLD_AT() { return value } },
  })
  const realError = console.error
  console.error = () => undefined
  try {
    await turn($, { turn: 1 }, next)
    assert.equal(calls.compact, 0, 'a threshold above the context does not fold')
    // Read again on the next call, never cached: the new value applies at once.
    value = '4000'
    await turn($, { turn: 2 }, next)
    assert.equal(calls.compact, 1, 'the overridden threshold folds')
    // Land the fold so the session's slot is free again.
    await compact(
      $,
      { trigger: 'fold', messages: [{ role: 'user', text: 'goal' }, { role: 'user', text: 'KEY FACT: x' }] },
      next,
    )
    for (const invalid of ['0', '-5', '4000.5', '1e4', 'abc', '']) {
      value = invalid
      await turn($, { turn: 3 }, next)
      assert.equal(calls.compact, 1, `"${invalid}" falls back to the shipped ${FOLD_AT}`)
    }
  } finally {
    console.error = realError
  }
})

test('ST-135: foldAtFrom takes only a positive safe-integer string', async () => {
  const { foldAtFrom } = await import('./register.ts')
  assert.equal(foldAtFrom('30000'), 30000)
  assert.equal(foldAtFrom(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER)
  for (const invalid of ['9007199254740993', '0', '-5', '4000.5', '1e4', 'abc', '', undefined, null]) {
    assert.equal(foldAtFrom(invalid), FOLD_AT, `${invalid} falls back`)
  }
})

test('a compaction that cannot name its session releases the slot', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  const compact = handlers.get('session.compact')

  const first = fake('release-session', { tokens: 5000 })
  await turn(first.$, { turn: 1 }, next)
  assert.equal(first.calls.compact, 1)
  // The compaction event throws while reading the session: the slot must not stay held.
  const broken = fake('release-session', { infoThrows: true })
  await compact(broken.$, { trigger: 'fold', messages: [{ role: 'user', text: 'x' }] }, next)
  const again = fake('release-session', { tokens: 5000 })
  await turn(again.$, { turn: 2 }, next)
  assert.equal(again.calls.compact, 1, 'the slot was held forever')
})

test('an info failure on turn.start passes the event through and takes no slot', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  const { $ } = fake('broken-turn', { infoThrows: true })
  assert.deepEqual(await turn($, { turn: 1 }, next), { passed: { turn: 1 } })
})

test('a failed fold is answered with the conversation, never the summarizer', async () => {
  const handlers = await load()
  const fail = handlers.catches.get('session.compact')
  const messages = [{ role: 'user', text: 'keep me' }]
  const nextFn = (e) => ({ passed: e })
  nextFn.called = false
  assert.deepEqual(await fail({}, { trigger: 'fold', messages }, nextFn), { messages })
})

test("Claude Code's own compaction runs native; an auto one starts a new checkpoint epoch and floor", async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const messages = [{ role: 'user', text: 'auto' }]
  const { $, calls } = fake('auto-session', { checkpoint: '## Fold 1 (context ~1 tokens)\n\nr\n' })
  assert.deepEqual(await compact($, { trigger: 'auto', messages }, next), { passed: { trigger: 'auto', messages } })
  const dir = '/tmp/home/.local/state/context-fold/auto-session'
  assert.equal(calls.files[`${dir}/checkpoint.md`], '')
  assert.equal(calls.files[`${dir}/floor`], 'reset\n')
  assert.ok(Object.keys(calls.files).some((f) => /checkpoint\.\d+\.md$/.test(f)), 'old epoch kept')
})

test('a precompute compaction runs native and leaves the checkpoint alone', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const messages = [{ role: 'user', text: 'pre' }]
  const { $, calls } = fake('pre-session', { checkpoint: 'x' })
  assert.deepEqual(await compact($, { trigger: 'precompute', messages }, next), { passed: { trigger: 'precompute', messages } })
  assert.deepEqual(calls.files, {})
})

test('the floor: missing, it is recorded and nothing folds; then foldAt counts above it; a fold resets it', async () => {
  const handlers = await load()
  const turn = handlers.get('turn.start')
  const compact = handlers.get('session.compact')
  const env = { CONTEXT_FOLD: '1', HOME: '/tmp/home', CONTEXT_FOLD_AT: '1000' }
  const floorFile = '/tmp/home/.local/state/context-fold/floor-session/floor'
  const run = fake('floor-session', { env, floor: null, tokens: 40_000, noSubmit: true })
  await turn(run.$, {}, next)
  assert.equal(run.calls.compact, 0)
  assert.equal(run.calls.files[floorFile], '40000\n')
  const below = fake('floor-session', { env, floor: '40000', tokens: 40_999, noSubmit: true })
  await turn(below.$, {}, next)
  assert.equal(below.calls.compact, 0, 'the fixed prompt does not count')
  const due = fake('floor-session', { env, floor: '40000', tokens: 41_000, noSubmit: true })
  await turn(due.$, {}, next)
  assert.equal(due.calls.compact, 1)
  const messages = [{ role: 'user', text: 'goal' }, { role: 'assistant', text: 'work' }, { role: 'user', text: 'go' }]
  await compact(due.$, { trigger: 'fold', messages }, next)
  assert.equal(due.calls.files[floorFile], 'reset\n')
})

test('the fold asks the session model with the OpenCode prompt over the new span only', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const messages = [
    { role: 'user', text: 'the goal' },
    { role: 'assistant', text: '## Fold 1 (context ~10 tokens)\n\nan earlier fold\n' },
    { role: 'assistant', text: `working on it ${'x'.repeat(2000)}`, toolUses: [{ tool_use_id: 't1', tool: 'Bash' }] },
    { role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: 'KEY FACT: the port is 4097\nDECISION: rotate the vault' }] },
  ]
  const { $, calls } = fake('prompt-session', {
    checkpoint: '## Fold 1 (context ~10 tokens)\n\nan earlier fold\n',
    summary: 'Work state — Did the work.\nDecisions — the append-only checkpoint (model record, written whole)',
  })
  const result = await compact($, { trigger: 'fold', messages }, next)

  assert.equal(calls.models.length, 1)
  assert.equal(calls.models[0], 'claude-haiku-5-5', 'the session model writes the narrative')
  const prompt = calls.prompts[0]
  assert.ok(prompt.startsWith('Fold this work into a working record for a successor agent'))
  assert.ok(prompt.includes('working on it'), 'the new turn is in the prompt')
  assert.ok(prompt.includes('KEY FACT: the port is 4097'), 'the span reaches the model, marks and all')
  assert.ok(!prompt.includes('an earlier fold'), 'the earlier fold block is not re-summarized')

  assert.equal(calls.writes.length, 1)
  const written = calls.writes[0]
  assert.ok(written.includes('## Fold 2'), 'the block is numbered after the existing one')
  assert.ok(written.startsWith('## Fold 1'), 'the earlier block is kept byte for byte')
  assert.ok(written.includes('Did the work.'), 'the model narrative landed')
  assert.ok(written.includes('(model record, written whole)'), 'the record is written whole')
  assert.ok(!written.includes('KEY FACT:'), 'no KEY FACT line from a tool result enters the checkpoint')
  assert.ok(!written.includes('DECISION:'), 'a DECISION line in a file cannot pose as a recorded decision')
  // message 0 untouched, then the two blocks, then nothing else.
  assert.equal(result.messages.length, 3)
  assert.equal(result.messages[0], messages[0])
})

test('the fold model call has no maxTokens key and still passes the 60s timeout', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const messages = [{ role: 'user', text: 'goal' }, { role: 'user', text: 'KEY FACT: x' }]
  const { $, calls } = fake('args-session', { summary: 'Work state — Did the work.' })
  await compact($, { trigger: 'fold', messages }, next)

  assert.equal(calls.completeArgs.length, 1)
  const args = calls.completeArgs[0]
  assert.deepEqual(Object.keys(args).sort(), ['model', 'prompt', 'timeoutMs'])
  assert.equal(Object.hasOwn(args, 'maxTokens'), false, 'no output cap is sent to the model')
  assert.equal(args.timeoutMs, 60000, 'the 60-second timeout is still passed')
  assert.equal(args.model, 'claude-haiku-5-5')
})

test('a long fold answer is written unchanged: no token cap truncates it', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const long = Array.from({ length: 600 }, (_, i) => `word-${i}`).join(' ').replace(/^/, 'Goal ')
  const messages = [
    { role: 'user', text: 'goal' },
    { role: 'user', text: `KEY FACT: the port is 4097\n${'z'.repeat(120_000)}` },
  ]
  const { $, calls } = fake('long-answer-session', { summary: long })
  await compact($, { trigger: 'fold', messages }, next)

  const span = newSpan(messages)
  assert.equal(calls.completeArgs.length, 1)
  assert.equal(Object.hasOwn(calls.completeArgs[0], 'maxTokens'), false)
  assert.equal(calls.writes.length, 1)
  assert.equal(
    calls.writes[0],
    appendFold('', foldBlocks(1, spanTokens(span), long, span).join('')),
    'the complete answer is written, not a capped prefix',
  )
  assert.ok(calls.writes[0].includes('word-599'), 'the last word of the answer landed')
})

test('a failed or empty model answer folds nothing and writes nothing', async () => {
  for (const options of [{ completeThrows: true }, { summary: '   ' }]) {
    const handlers = await load()
    const compact = handlers.get('session.compact')
    const messages = [{ role: 'user', text: 'goal' }, { role: 'user', text: 'KEY FACT: x' }]
    const { $, calls } = fake('fail-session', options)
    const result = await compact($, { trigger: 'fold', messages }, next)
    assert.deepEqual(result, { messages }, `options ${JSON.stringify(options)}`)
    assert.equal(calls.writes.length, 0, 'a fold with nothing in it must not be appended')
  }
})

test('a span of only fold blocks folds nothing: no new work to summarize', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const messages = [
    { role: 'user', text: 'goal' },
    { role: 'assistant', text: '## Fold 1 (context ~10 tokens)\n\nold\n' },
  ]
  const { $, calls } = fake('empty-span', {})
  assert.deepEqual(await compact($, { trigger: 'fold', messages }, next), { messages })
  assert.equal(calls.prompts.length, 0, 'no model call without a span')
})

/** Run one fold with `summary` as the model answer and collect the lane's stderr lines. The span
 *  carries ~2,000 characters so a normal body is far under the 15-percent limit. */
const foldWith = async (session, summary, options = {}) => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const messages = options.messages ?? [
    { role: 'user', text: 'goal' },
    { role: 'user', text: `KEY FACT: the port is 4097\n${'z'.repeat(2000)}` },
  ]
  const { $, calls } = fake(session, { summary })
  const errors = []
  const realError = console.error
  console.error = (line) => errors.push(String(line))
  try {
    const result = await compact($, { trigger: 'fold', messages }, next)
    return { result, calls, errors, messages }
  } finally {
    console.error = realError
  }
}

test('a folded body over 15 percent logs exactly one breach line and lands byte for byte', async () => {
  // 600 words are far past 15 percent of the ~2,000-character span. Nothing truncates: the whole
  // narrative lands, and the fold reports its share of the fold input once.
  const long = Array.from({ length: 600 }, (_, i) => `narrative-word-${i}`).join(' ').replace(/^/, 'Goal ')
  const { calls, errors, messages } = await foldWith('breach-long', long)

  assert.equal(calls.writes.length, 1)
  const span = newSpan(messages)
  assert.equal(
    calls.writes[0],
    appendFold('', foldBlocks(1, spanTokens(span), long, span).join('')),
    'the breach line changed no checkpoint byte',
  )
  assert.ok(calls.writes[0].includes('narrative-word-599'), 'the complete narrative landed')
  const breaches = errors.filter((line) => line.startsWith('fold-limit breach pct='))
  assert.equal(breaches.length, 1, 'exactly one breach line per fold')
  const pct = Number(breaches[0].match(/^fold-limit breach pct=(\d+) /)?.[1])
  const inputChars = spanText(span).length
  const bodyChars = long.trim().length // the body is the model's record, header excluded
  assert.ok(Number.isInteger(pct) && pct >= 15, `integer percentage at the limit: ${breaches[0]}`)
  assert.equal(pct, foldOutputPctOf(bodyChars, inputChars), 'pct is body chars over fold-input chars')
  assert.match(breaches[0], new RegExp(`chars=${bodyChars} input=${inputChars} guard=15$`))
})

test('the same body over a large fold input logs no breach', async () => {
  const long = Array.from({ length: 600 }, (_, i) => `narrative-word-${i}`).join(' ').replace(/^/, 'Goal ')
  const messages = [
    { role: 'user', text: 'goal' },
    { role: 'user', text: 'x'.repeat(120_000) },
  ]
  const { calls, errors } = await foldWith('breach-wide', long, { messages })
  assert.equal(calls.writes.length, 1, 'the fold still lands')
  assert.deepEqual(errors.filter((line) => line.includes('fold-limit breach')), [])
})

test('a 300+ word answer under 15 percent logs nothing: the word guard stays silent', async () => {
  // 320 words cross the retained 300-word guard but stay far under 15% of a large fold input, so
  // the guard reports nothing and the complete answer lands unchanged.
  const words = Array.from({ length: 320 }, (_, i) => `w${i}`).join(' ').replace(/^/, 'Goal ')
  const messages = [
    { role: 'user', text: 'goal' },
    { role: 'user', text: 'x'.repeat(40_000) },
  ]
  const { calls, errors, messages: span } = await foldWith('silent-guard', words, { messages })
  const newSpan = span.slice(1)
  assert.equal(calls.writes.length, 1, 'the fold lands')
  assert.equal(
    calls.writes[0],
    appendFold('', foldBlocks(1, spanTokens(newSpan), words, newSpan).join('')),
    'no checkpoint byte changed',
  )
  assert.ok(calls.writes[0].includes('w319'), 'the full 320-word answer lands')
  assert.deepEqual(errors.filter((line) => line.includes('fold-limit breach')), [])
})

test('a normal narrative logs no breach line', async () => {
  const { calls, errors } = await foldWith('breach-normal', 'Work state — Did the work.')
  assert.equal(calls.writes.length, 1, 'the fold still lands')
  assert.deepEqual(errors.filter((line) => line.includes('fold-limit breach')), [])
})

test('a span over the window folds in ordered chunk calls; the records land as ordered blocks', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  // Ten ~85k-character messages ≈ 850k chars ≈ 212k tokens: over the shared 200k floor, so the
  // span must go in two ordered calls, cut at a message boundary (W-1248).
  const span = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    text: `CH-${i + 1} ` + 'q'.repeat(85_000),
  }))
  const messages = [{ role: 'user', text: 'the goal' }, ...span]
  const summaries = ['Work state — record of part one', 'Work state — record of part two']
  const { $, calls } = fake('chunk-session', { summaries })

  const result = await compact($, { trigger: 'fold', messages }, next)

  assert.equal(calls.prompts.length, 2, `the span does not fit one call: ${calls.prompts.length}`)
  // Every message reaches the model's input exactly once, in order, with its text whole.
  const input = calls.prompts.join('\n')
  let at = -1
  span.forEach((message, index) => {
    const marker = `CH-${index + 1} `
    const found = input.indexOf(marker, at + 1)
    assert.ok(found > at, `message ${marker} missing or out of order`)
    at = found
    assert.ok(input.includes(message.text), `message ${marker} text was cut`)
  })
  calls.prompts.forEach((prompt, index) => {
    assert.ok(prompt.startsWith('Fold this work into a working record'), 'the prompt template is unchanged')
    assert.ok(prompt.includes(`(part ${index + 1} of ${calls.prompts.length})`), 'each call names its part')
  })
  // One fold, one checkpoint write, the records in call order.
  assert.equal(calls.writes.length, 1)
  const written = calls.writes[0]
  assert.ok(written.includes(summaries[0]), "part one's record landed")
  assert.ok(written.includes(summaries[1]), "part two's record landed")
  assert.ok(
    written.indexOf(summaries[0]) < written.indexOf(summaries[1]),
    'blocks carry the records in call order',
  )
  // message 0 untouched, then the single fold block.
  assert.equal(result.messages.length, 2)
  assert.equal(result.messages[0], messages[0])
})

const ANCHOR = 'Fold checkpoint. Reply with the single word: ok'

test('ST-135: a fold submits one anchor turn, and the next turn.start does not fold on it', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const turn = handlers.get('turn.start')
  const messages = [
    { role: 'user', text: 'the goal' },
    { role: 'assistant', text: `working ${'x'.repeat(500)}` },
  ]
  const opts = { tokens: 999999 }
  const { $, calls } = fake('anchor-session', opts)
  await compact($, { trigger: 'fold', messages }, next)
  assert.deepEqual(calls.submits, [ANCHOR])
  await turn($, {}, next)
  assert.equal(calls.compact, 0, 'the anchor turn itself never folds')
  await turn($, {}, next)
  assert.equal(calls.compact, 0, 'the turn after it records the floor')
  opts.tokens = 1_000_000
  await turn($, {}, next)
  assert.equal(calls.compact, 1, 'then it checks against the floor')
})

test('ST-135: after an anchor the fold keeps the prefix through its reply and appends only the new block', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const block1 = { role: 'assistant', text: '## Fold 1 (context ~10 tokens)\n\nfirst record\n' }
  const messages = [
    { role: 'user', text: 'the goal' },
    block1,
    { role: 'user', text: ANCHOR },
    { role: 'assistant', text: 'ok' },
    { role: 'user', text: 'next task' },
    { role: 'assistant', text: `doing it ${'y'.repeat(500)}` },
  ]
  const { $, calls } = fake('anchor-keep', { checkpoint: block1.text, summary: 'Work state — second record' })
  const result = await compact($, { trigger: 'fold', messages }, next)
  assert.ok(!calls.prompts[0].includes('first record'), 'the kept block is not re-summarized')
  assert.ok(!calls.prompts[0].includes(ANCHOR), 'the anchor pair is not in the span')
  assert.equal(result.messages.length, 5)
  for (let i = 0; i < 4; i++) assert.equal(result.messages[i], messages[i], `message ${i} kept as is`)
  assert.ok(result.messages[4].text.startsWith('## Fold 2'))
})

test('ST-135: with no prompt.submit the fold still lands, as before the anchor', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const messages = [
    { role: 'user', text: 'the goal' },
    { role: 'assistant', text: `working ${'x'.repeat(500)}` },
  ]
  const { $, calls } = fake('anchor-none', { noSubmit: true })
  const result = await compact($, { trigger: 'fold', messages }, next)
  assert.equal(calls.writes.length, 1)
  assert.equal(result.messages.length, 2)
})

// ST-137: run one fold with the stderr lines captured, so the fork/complete path line is checkable.
const compactWithLog = async (session, options, messages) => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const run = fake(session, options)
  const errors = []
  const realError = console.error
  console.error = (line) => errors.push(String(line))
  try {
    const result = await compact(run.$, { trigger: 'fold', messages: messages ?? [
      { role: 'user', text: 'the goal' },
      { role: 'user', text: `live work ${'w'.repeat(2000)}` },
    ] }, next)
    return { result, calls: run.calls, errors }
  } finally {
    console.error = realError
  }
}

test('ST-137: an answered fork writes the block from its text and never calls complete', async () => {
  const block = '## Fold 1 (context ~10 tokens)\n\nan earlier fold\n'
  const messages = [
    { role: 'user', text: 'the goal' },
    { role: 'assistant', text: block },
    { role: 'user', text: `live work ${'w'.repeat(2000)}` },
  ]
  const { result, calls, errors } = await compactWithLog('fork-answered', {
    checkpoint: block,
    forkText: 'The fork record.\nDecisions — keep the checkpoint append-only',
    summary: 'the complete path must not run',
  }, messages)

  assert.equal(calls.forkArgs.length, 1, 'one fork call')
  assert.equal(calls.completeArgs.length, 0, 'complete is not called on the fork path')
  assert.equal(calls.writes.length, 1)
  const written = calls.writes[0]
  assert.ok(written.startsWith('## Fold 1'), 'the earlier block is kept byte for byte')
  assert.ok(written.includes('## Fold 2'))
  assert.ok(written.includes('The fork record.'), 'the block is the fork text')
  assert.ok(written.includes('Decisions — keep the checkpoint append-only'), 'written whole')
  assert.ok(!written.includes('complete path must not run'))
  assert.ok(errors.includes('fold-call path=fork reason=answered'), errors.join('\n'))
  assert.ok(result.messages.some((m) => (m.text ?? '').includes('The fork record.')))
})

test('ST-137: each fork reason and empty text fall back to complete and still write the block', async () => {
  for (const [index, options] of [
    { forkReason: 'nothing-to-fork' },
    { forkReason: 'api-error' },
    { forkReason: 'empty-reply' },
    { forkReason: 'aborted' },
    { forkText: '' },
    { forkThrows: true },
  ].entries()) {
    const reason = options.forkText !== undefined ? 'empty-text' : options.forkReason ?? 'api-error'
    const session = `fork-fallback-${index}`
    const { calls, errors } = await compactWithLog(session, { ...options, summary: 'Work state — the complete record' })

    assert.equal(calls.forkArgs.length, 1, `one fork call: ${JSON.stringify(options)}`)
    assert.equal(calls.completeArgs.length, 1, `complete ran: ${JSON.stringify(options)}`)
    assert.equal(calls.writes.length, 1, `the block landed: ${JSON.stringify(options)}`)
    assert.ok(calls.writes[0].includes('the complete record'), 'the complete summary is the block')
    assert.ok(errors.includes(`fold-call path=complete reason=${reason}`), errors.join('\n'))
  }
})

test('ST-137: the fork prompt shares the rules, names the last block and embeds no rendered span', async () => {
  const block = '## Fold 1 (context ~10 tokens)\n\nan earlier fold\n'
  const marker = 'ZQX-' + '9'.repeat(1600)
  const messages = [
    { role: 'user', text: 'the goal' },
    { role: 'assistant', text: block },
    { role: 'user', text: `live work ${marker}` },
  ]
  const { calls } = await compactWithLog('fork-prompt-block', {
    checkpoint: block,
    forkText: 'Work state — the record',
  }, messages)

  const request = calls.forkArgs[0]
  assert.deepEqual(Object.keys(request).sort(), ['effort', 'prompt'])
  assert.equal(request.effort, 'low')
  assert.ok(request.prompt.startsWith('Fold this work into a working record for a successor agent'))
  assert.ok(request.prompt.includes('--- transcript ---'))
  assert.ok(request.prompt.includes('## Fold 1 (context ~10 tokens)'), 'the last block is named')
  assert.ok(!request.prompt.includes(marker), 'no rendered span text')
  assert.ok(!request.prompt.includes('live work'), 'no role-rendered turn')
  assert.ok(!request.prompt.includes('an earlier fold'), 'no span content from the record')
})

test('ST-137: with no block the fork prompt scopes to the session start', async () => {
  const messages = [{ role: 'user', text: 'the goal' }, { role: 'user', text: 'first work' }]
  const { calls } = await compactWithLog('fork-prompt-start', { forkText: 'Work state — the record' }, messages)
  const prompt = calls.forkArgs[0].prompt
  assert.ok(prompt.includes('since the session started'))
  assert.ok(prompt.includes('no fold block yet'))
  assert.ok(!prompt.includes('first work'), 'the span is not embedded')
})

test('ST-217: a core-only install strips the claims fence and writes no sidecar', async () => {
  const handlers = await load()
  const compact = handlers.get('session.compact')
  const { $, calls } = fake('claims-block', {
    summary: 'Work state — Did work.\n\n```claims v1\nfact | Reusable fact | file:a.py:4\n```',
  })
  // A span wide enough that the whole record lands in one block (the 15-percent cap grows with it).
  const messages = [{ role: 'user', text: 'goal' }, { role: 'user', text: 'x'.repeat(3_000) }, { role: 'assistant', text: 'work' }]
  await compact($, { trigger: 'fold', messages }, next)
  assert.ok(calls.writes[0].includes('Did work.'), 'the record still lands')
  assert.equal(calls.writes[0].includes('claims v1'), false, 'the fence is not part of the record')
  // The claims sidecar is a deployment feature (`claims: true` in its extension); the core has none.
  assert.equal(Object.keys(calls.files).some((file) => file.includes('/claims/')), false, 'no sidecar')
})

test('hooks modules import only their own files and claude-code (CC loader rule)', async () => {
  const { readFileSync, readdirSync } = await import('node:fs')
  const dir = path.dirname(new URL(import.meta.url).pathname)
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(path.join(dir, name), 'utf8')
    for (const [, spec] of src.matchAll(/from\s+'([^']+)'/g)) {
      assert.ok(spec.startsWith('.') || spec === 'claude-code', `${name} imports ${spec}`)
    }
  }
})
