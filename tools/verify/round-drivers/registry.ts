import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EMULATOR_DEVICES, type EmulatorDevice } from '../run'
import { FEATURES_DIR, type RecipeDriverFn } from './context'
import { ACCOUNTS_RECIPES } from './recipes-accounts'
import { AUTH_FAULT_RECIPES } from './recipes-auth-fault'
import { CORE_RECIPES } from './recipes-core'
import { DESKTOP_RECIPES } from './recipes-desktop'
import { STATEMENTS_RECIPES } from './recipes-statements'
import { STRIKE_RECIPES } from './recipes-strike'

export const STANDARD_RECIPE_DRIVERS = {
  ...CORE_RECIPES,
  ...ACCOUNTS_RECIPES,
  ...STATEMENTS_RECIPES,
  ...AUTH_FAULT_RECIPES,
  ...DESKTOP_RECIPES,
  ...STRIKE_RECIPES,
} satisfies Readonly<Record<string, RecipeDriverFn>>

const STANDARD_RECIPE_MAP = new Map<string, RecipeDriverFn>(Object.entries(STANDARD_RECIPE_DRIVERS))

export const LEDGER_MAPPED_RECIPES = new Set(['add-ledger', 'hardware-test-page'])

export const TREZOR_MAPPED_RECIPES = new Set(['hardware-test-page-trezor', 'add-trezor', 'multisig-verify-trezor'])

export interface EmulatorDeviceRunnerSpec {
  readonly implemented: boolean
  readonly packagedRecipe: string | null
  readonly mappedRecipes: ReadonlySet<string>
}

export const EMULATOR_DEVICE_RUNNERS = {
  ledger: { implemented: true, packagedRecipe: 'packaged-sign-ledger', mappedRecipes: LEDGER_MAPPED_RECIPES },
  trezor: { implemented: true, packagedRecipe: 'packaged-sign-trezor', mappedRecipes: TREZOR_MAPPED_RECIPES },
  coldcard: { implemented: false, packagedRecipe: null, mappedRecipes: new Set<string>() },
} as const satisfies Readonly<Record<EmulatorDevice, EmulatorDeviceRunnerSpec>>

export function implementedEmulatorDevices(
  runners: Readonly<Record<EmulatorDevice, { implemented: boolean }>> = EMULATOR_DEVICE_RUNNERS,
): readonly EmulatorDevice[] {
  return EMULATOR_DEVICES.filter((device) => runners[device].implemented)
}

export const PACKAGED_EMULATOR_RECIPES = new Set<string>(
  EMULATOR_DEVICES.flatMap((device) => {
    const spec = EMULATOR_DEVICE_RUNNERS[device]
    return spec.implemented ? [spec.packagedRecipe] : []
  }),
)

const DESKTOP_WEB_RECIPES = new Set([
  'settings-electrum',
  'settings-statement-source',
  'notices-dismiss',
  'notices-public-server',
  'onboarding-server-public',
  'onboarding-server-own-node',
])

const ELECTRON_RECIPES = new Set([
  'notices-release',
  'settings-electrum-tor',
  'settings-tor-dormant',
  'onboarding-server-tor',
  'statement-pdf-download',
  'desktop-shell',
  'packaged-sign-trezor',
  'packaged-sign-ledger',
])

const PIN_RECIPES = new Set(['pin-lock', 'settings-security', 'pin-reset'])

const PREREQUISITES = {
  'settings-electrum': ['notices-public-server'],
  'statement-generate-options': ['statement-form'],
  'statement-details': ['statement-form', 'statement-generate-options'],
  'statements-list': ['statements'],
  'statement-details-failed': ['statements-failed'],
} satisfies Readonly<Record<string, readonly string[]>>

const PREREQUISITE_MAP = new Map<string, readonly string[]>(Object.entries(PREREQUISITES))

export interface RecipeLaunchSpec {
  flags: string[]
  seed: boolean
  electron: boolean
  prerequisites: readonly string[]
}

export function launchSpecForMappedRecipe(recipeId: string, appBundle?: string): RecipeLaunchSpec {
  const recipeFile = join(FEATURES_DIR, `${recipeId}.md`)
  const text = existsSync(recipeFile) ? readFileSync(recipeFile, 'utf8') : ''
  const preLine = text.split('Preconditions:')[1]?.split('\n')[0] ?? ''
  const fresh =
    preLine.includes('--fresh') ||
    preLine.includes('fresh run') ||
    preLine.includes('fresh macOS') ||
    recipeId === 'onboarding-server-tor'
  const desktop = DESKTOP_WEB_RECIPES.has(recipeId)
  const electron = ELECTRON_RECIPES.has(recipeId)
  const pin = PIN_RECIPES.has(recipeId)
  const flags: string[] = []
  if (fresh) {
    flags.push('--fresh')
  }
  if (desktop) {
    flags.push('--desktop')
  }
  if (electron) {
    flags.push('--electron')
    if (appBundle !== undefined && existsSync(appBundle)) {
      flags.push('--app', appBundle)
    }
  }
  if (pin) {
    flags.push('--pin')
  }
  if (recipeId === 'settings-tor-dormant') {
    flags.push('--tor-dormant')
  }
  if (recipeId === 'notices-release') {
    flags.push('--release-tag', 'v99.0.0_0')
  }
  if (recipeId === 'desktop-shell') {
    flags.push('--setup-pin-in-ui')
  }
  if (LEDGER_MAPPED_RECIPES.has(recipeId) || recipeId === 'packaged-sign-ledger') {
    flags.push('--emulator', 'ledger', '--ledger-model', 'flex')
  }
  if (TREZOR_MAPPED_RECIPES.has(recipeId) || recipeId === 'packaged-sign-trezor') {
    flags.push('--emulator', 'trezor', '--trezor-model', 'safe5')
    if (recipeId === 'hardware-test-page-trezor') {
      flags.push('--auto-approve')
    }
  }
  return {
    flags,
    seed: !fresh && recipeId !== 'desktop-shell',
    electron,
    prerequisites: PREREQUISITE_MAP.get(recipeId) ?? [],
  }
}

export function getStandardDriver(recipeId: string): RecipeDriverFn | undefined {
  return STANDARD_RECIPE_MAP.get(recipeId)
}

export function hasDriverForMappedRecipe(recipeId: string): boolean {
  return (
    LEDGER_MAPPED_RECIPES.has(recipeId) ||
    TREZOR_MAPPED_RECIPES.has(recipeId) ||
    PACKAGED_EMULATOR_RECIPES.has(recipeId) ||
    STANDARD_RECIPE_MAP.has(recipeId)
  )
}
