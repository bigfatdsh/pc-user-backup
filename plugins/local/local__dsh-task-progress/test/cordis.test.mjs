import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { probeCordis } from '../tools/cordis-probe.mjs'

const asar = process.env.DSH_APP_ASAR ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
const skip = existsSync(asar) ? false : `DSH app.asar not found at ${asar} (set DSH_APP_ASAR to run this probe)`

test('real Cordis runtime registers, reads and unregisters the host projection', { skip }, async () => {
  const result = await probeCordis()
  assert.deepEqual(result.keysBefore, [])
  assert.deepEqual(result.keysAfterApply, ['taskProgressTurn'])
  assert.deepEqual(result.keysAfterDispose, [])
  assert.ok(result.registeredKeys.includes('taskProgressTurn'))
  assert.equal(result.state.endedCount, 1)
  assert.equal(result.state.lastKind, 'completed')
  assert.equal(result.state.running, false)
})
