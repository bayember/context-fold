// The fold trigger's re-entrancy guard, tested with plain `node --test`:
//   npm test
import test from 'node:test'
import assert from 'node:assert/strict'

import { createFoldGuard } from './guard.ts'

test('a second trigger for a session already folding is refused', () => {
  const guard = createFoldGuard()
  assert.equal(guard.begin('session-a'), true)
  // turn.start fires again before the fold lands: one compaction, not two.
  assert.equal(guard.begin('session-a'), false)
  assert.equal(guard.has('session-a'), true)
  // another session is independent.
  assert.equal(guard.begin('session-b'), true)
  guard.end('session-a')
  assert.equal(guard.has('session-a'), false)
  assert.equal(guard.begin('session-a'), true, 'the slot is usable after the fold lands')
  assert.equal(guard.begin('session-b'), false, 'ending one session keeps the other in flight')
})

test('ending a session that never began is harmless', () => {
  const guard = createFoldGuard()
  guard.end('never-started')
  assert.equal(guard.has('never-started'), false)
  assert.equal(guard.begin('never-started'), true)
})

test('endAll releases a slot whose session could not be read', () => {
  const guard = createFoldGuard()
  assert.equal(guard.begin('session-a'), true)
  guard.endAll()
  assert.equal(guard.has('session-a'), false)
  assert.equal(guard.begin('session-a'), true, 'the session can fold again')
})
