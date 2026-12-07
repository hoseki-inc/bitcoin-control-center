import { VersionInfo } from '@start9labs/start-sdk'

export const v1_5_0_0 = VersionInfo.of({
  version: '1.5.0:0',
  releaseNotes: `Strike Stacks support and more accurate history.

- Strike: Control Center now counts the bitcoin in your Strike Stacks, so your Strike balance matches Strike. When you connect, you pick which Stacks count, and new Stacks count unless you turn that off. Change it any time with Choose Stacks on the account page.
- Strike history: importing Strike's activity export leaves out moves into and out of Stacks you don't count, and Portfolio history follows your choice.
- ETFs: an ETF holding saved without a purchase date no longer lands on the wrong day in Portfolio history.
- Reliability: more precise bitcoin amounts in Portfolio and statements, and updated third-party components.

Existing accounts, settings, and statements carry over automatically. If you already connected Strike, open its account page and check which Stacks count.`,
  migrations: {},
})
