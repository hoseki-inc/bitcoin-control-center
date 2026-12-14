import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { recipeCsvBlocks, recipeStrikeCommands } from './recipes-strike'

const FEATURES = join(import.meta.dirname, '../../../.agents/skills/verify-control-center/features')

function recipe(id: string): string {
  return readFileSync(join(FEATURES, `${id}.md`), 'utf8')
}

describe('Strike recipe inputs', () => {
  it('reads the fake Strike commands the drivers run from each recipe, in order', () => {
    assert.deepEqual(recipeStrikeCommands(recipe('statements-empty')), [['strike', 'set', '--main', '0.0125']])
    assert.deepEqual(recipeStrikeCommands(recipe('strike-connect-stacks')), [
      ['strike', 'set', '--main', '0.01', '--stack', 'House fund=0.042', '--stack', "Kids' savings=0.0085"],
      ['strike', 'set', '--main', '0.02', '--stack', 'House fund=0.042', '--stack', "Kids' savings=0.0085"],
    ])
    assert.deepEqual(recipeStrikeCommands(recipe('strike-new-stack')), [
      ['strike', 'set', '--main', '0.01', '--stack', 'House fund=0.042'],
      ['strike', 'set', '--main', '0.01', '--stack', 'House fund=0.042', '--stack', 'Emergency=0.005'],
      ['strike', 'set', '--main', '0.01', '--stack', 'Vacation=0.03', '--stack', 'Emergency=0.005'],
      ['strike', 'revoke'],
      ['strike', 'restore', '--key', 'restored-strike-key'],
      ['strike', 'set', '--main', '0.02', '--stack', 'Vacation=0.03', '--stack', 'Emergency=0.005'],
    ])
    assert.deepEqual(recipeStrikeCommands(recipe('strike-activity-import')), [
      ['strike', 'set', '--main', '0.04', '--stack', 'Savings=0.02'],
    ])
  })

  it('reads the activity recipe CSV fixtures', () => {
    const blocks = recipeCsvBlocks(recipe('strike-activity-import'))
    assert.equal(blocks.length, 4)
    const [headerOnly, , , activity] = blocks
    assert.equal(headerOnly, 'Transaction ID,Time (UTC),Status,Transaction Type,Amount BTC,Description')
    assert.ok(activity !== undefined)
    assert.equal(activity.split('\n').length, 4)
    assert.match(activity, /^act-move-in,2026-01-10 12:00:00,Completed,Stack transfer,0\.02000000,To Savings$/m)
  })
})
