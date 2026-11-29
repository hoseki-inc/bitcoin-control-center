import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { loadMappedRecipeIds } from '../round-parity'
import { hasDriverForMappedRecipe, launchSpecForMappedRecipe } from './registry'

describe('round-drivers registry', () => {
  it('registers a committed driver for every mapped recipe in features/map.json', () => {
    const mapped = loadMappedRecipeIds()
    assert.ok(mapped.length > 0)
    const missing = mapped.filter((recipeId) => !hasDriverForMappedRecipe(recipeId))
    assert.deepEqual(missing, [])
  })

  it('computes launch specs for fresh, desktop, electron, pin and ledger recipes', () => {
    const pinLock = launchSpecForMappedRecipe('pin-lock')
    assert.deepEqual(pinLock.flags, ['--pin'])
    assert.equal(pinLock.seed, true)

    const release = launchSpecForMappedRecipe('notices-release')
    assert.equal(release.electron, true)
    assert.equal(release.flags.includes('--release-tag'), true)

    const desktopShell = launchSpecForMappedRecipe('desktop-shell')
    assert.equal(desktopShell.seed, false)
    assert.equal(desktopShell.flags.includes('--setup-pin-in-ui'), true)

    const details = launchSpecForMappedRecipe('statement-details')
    assert.deepEqual(details.prerequisites, ['statement-form', 'statement-generate-options'])
  })
})
