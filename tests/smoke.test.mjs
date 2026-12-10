import test from 'node:test'
import assert from 'node:assert/strict'
import { State, isResidentModule } from '../backend.mjs'

test('module state constants are stable', () => {
  assert.equal(State.NotLoaded, 'not-loaded')
  assert.equal(State.Running, 'running')
})

test('only the autostart scope host is resident', () => {
  assert.equal(isResidentModule({ id: 'plain', autostart: true, isolation: 'scope' }), true)
  assert.equal(isResidentModule({ id: 'example', autostart: true, isolation: 'scope' }), false)
})
