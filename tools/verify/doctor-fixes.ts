import { HELPER } from './run'

const RELAUNCH = `Clean up with ${HELPER} cleanup and launch again.`

/** What to do when each doctor check fails. Every check needs one, so a FAIL line always says how to recover. */
export const DOCTOR_FIXES = {
  run: `Launch a run with ${HELPER} launch; cleanup still clears an old run folder.`,
  'sentinel process': RELAUNCH,
  'electron process': RELAUNCH,
  'fakes process': RELAUNCH,
  ports: `${RELAUNCH} Never drive a port another process holds.`,
  isolation: RELAUNCH,
  build: `The running app is not the code under test. ${RELAUNCH} Edits to the skill's own files do not count.`,
  app: RELAUNCH,
  health: "Sentinel is up but not serving. Read logs/sentinel.log or logs/electron.log in the run's folder.",
  'web app': "Sentinel is up but not serving. Read logs/sentinel.log or logs/electron.log in the run's folder.",
  pin: 'The PIN mode does not match the launch flags: off for a standalone run, umbrel with --pin, desktop with --electron. Launch again with the right flags.',
  electrum: `Sentinel is not connected to this run's fake Electrum. Put any fault right, then run the doctor again; if it still fails, ${RELAUNCH}`,
  prices: 'A journey changed the price settings. Launch a new run for journeys that need the fake price source.',
  seed: `Run ${HELPER} seed, or launch a new run for later journeys that need the baseline.`,
  emulators: 'Each problem in the detail says how to clear it.',
  faults: `Put each fault right with ${HELPER} fault <target> ok before the recipe ends.`,
  'fake coverage':
    'A fake could not serve a request, so the journey may have shown an error the real services would not. Extend tools/verify/fakes.ts before trusting the result.',
} as const

export type DoctorCheckName = keyof typeof DOCTOR_FIXES

/** One line of doctor output; a FAIL also says how to fix it. */
export function doctorLine(name: DoctorCheckName, ok: boolean, detail: string): string {
  const line = `${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(16)} ${detail}`
  return ok ? line : `${line}\n      fix: ${DOCTOR_FIXES[name]}`
}
