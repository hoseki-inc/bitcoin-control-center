import assert from 'node:assert/strict'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { describe, it } from 'vitest'
import { ChildEnv, runCommandResult } from '../process'
import { REPO_ROOT } from '../run'
import {
  type TrezorAgentApi,
  type TrezorButton,
  type TrezorLayout,
  approveButtonForScreen,
  classifyTrezorScreen,
  driveTrezorPrompt,
  pressTrezorOnce,
  validatePng,
} from './trezor-driver'

function layout(overrides: Partial<TrezorLayout>): TrezorLayout {
  return {
    layout_type: 'Delizia',
    main_component: 'Homescreen',
    title: '',
    subtitle: '',
    text_content: '',
    all_components: ['Homescreen'],
    page_count: 1,
    ...overrides,
  }
}

interface FakeApiHarness {
  api: TrezorAgentApi
  presses: TrezorButton[]
}

function fakeApi(screens: TrezorLayout[]): FakeApiHarness {
  let idx = 0
  const presses: TrezorButton[] = []
  const current = (): TrezorLayout => {
    const item = screens[Math.min(idx, screens.length - 1)]
    if (item === undefined) {
      throw new Error('fakeApi requires at least one screen')
    }
    return item
  }
  const api: TrezorAgentApi = {
    health: async () => ({ ok: true, screen: current() }),
    features: async () => ({}),
    load: async () => ({ ok: true }),
    publicKey: async () => {
      throw new Error('unused')
    },
    signMessage: async () => {
      throw new Error('unused')
    },
    screen: async () => current(),
    press: async (button) => {
      presses.push(button)
      if (idx < screens.length - 1) {
        idx += 1
      }
      return current()
    },
    screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    cancel: async () => {},
  }
  return { api, presses }
}

describe('trezor-driver layout classification and prompt driving', () => {
  it('classifies screens purely by layout structure, ignoring arbitrary screen wording', () => {
    // Delizia (Safe 5)
    assert.equal(
      classifyTrezorScreen(layout({ main_component: 'Homescreen', text_content: 'Sign message' })).kind,
      'idle',
    )
    const deliziaSwipe = classifyTrezorScreen(
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        title: 'Arbitrary localized text',
        all_components: ['Frame', 'Header', 'SwipeContent', 'Paragraphs', 'Footer'],
      }),
    )
    assert.equal(deliziaSwipe.kind, 'review')
    assert.equal(approveButtonForScreen(deliziaSwipe), 'next')

    const deliziaConfirm = classifyTrezorScreen(
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        title: 'Any wording',
        all_components: ['Frame', 'Header', 'SwipeContent', 'PromptScreen', 'HoldToConfirm', 'Footer'],
      }),
    )
    assert.equal(deliziaConfirm.kind, 'confirm')
    assert.equal(approveButtonForScreen(deliziaConfirm), 'yes')

    // Caesar (Safe 3)
    const caesarReview = classifyTrezorScreen(
      layout({
        layout_type: 'Caesar',
        main_component: 'ScrollableFrame',
        all_components: ['ScrollableFrame', 'Title', 'ButtonPage', 'Paragraphs'],
      }),
    )
    assert.equal(caesarReview.kind, 'review')
    assert.equal(approveButtonForScreen(caesarReview), 'yes')

    const caesarHold = classifyTrezorScreen(
      layout({
        layout_type: 'Caesar',
        main_component: 'ScrollableFrame',
        all_components: ['ScrollableFrame', 'Title', 'ButtonPage', 'HoldToConfirm'],
      }),
    )
    assert.equal(caesarHold.kind, 'confirm')
    assert.equal(approveButtonForScreen(caesarHold), 'yes')

    // Bolt (Model T)
    const boltPrompt = classifyTrezorScreen(
      layout({
        layout_type: 'Bolt',
        main_component: 'Frame',
        all_components: ['Frame', 'Label', 'ButtonPage', 'Paragraphs'],
      }),
    )
    assert.equal(boltPrompt.kind, 'review')
    assert.equal(approveButtonForScreen(boltPrompt), 'yes')

    // Unknown / locked fails closed
    assert.equal(
      classifyTrezorScreen(layout({ main_component: 'Lockscreen', all_components: ['Lockscreen'] })).kind,
      'unknown',
    )
    assert.equal(
      classifyTrezorScreen(layout({ main_component: 'MysteryWidget', all_components: ['MysteryWidget'] })).kind,
      'unknown',
    )
  })

  it('carries a multi-screen Delizia prompt through to idle', async () => {
    const { api, presses } = fakeApi([
      layout({
        main_component: 'Frame',
        title: 'Signing address',
        all_components: ['Frame', 'SwipeContent', 'Paragraphs', 'Footer'],
      }),
      layout({
        main_component: 'Frame',
        title: 'Confirm message',
        all_components: ['Frame', 'SwipeContent', 'Paragraphs', 'Footer'],
      }),
      layout({
        main_component: 'Frame',
        title: 'Confirm message',
        all_components: ['Frame', 'SwipeContent', 'PromptScreen', 'HoldToConfirm', 'Footer'],
      }),
      layout({ main_component: 'Homescreen', all_components: ['Homescreen', 'Label'] }),
    ])
    const outcome = await driveTrezorPrompt(api, 'approve', { waitPromptMs: 200, stepTimeoutMs: 500, pollMs: 10 })
    assert.equal(outcome.kind, 'decided')
    assert.equal(outcome.action, 'approve')
    assert.equal(outcome.steps, 3)
    assert.equal(outcome.ended.kind, 'idle')
    assert.deepEqual(presses, ['next', 'next', 'yes'])
  })

  it('rejects a prompt with a single no press', async () => {
    const { api, presses } = fakeApi([
      layout({
        main_component: 'Frame',
        title: 'Signing address',
        all_components: ['Frame', 'SwipeContent', 'Paragraphs', 'Footer'],
      }),
      layout({ main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const outcome = await driveTrezorPrompt(api, 'reject', { waitPromptMs: 200, stepTimeoutMs: 500, pollMs: 10 })
    assert.equal(outcome.kind, 'decided')
    assert.equal(outcome.action, 'reject')
    assert.equal(outcome.steps, 1)
    assert.deepEqual(presses, ['no'])
  })

  it('refuses when no prompt appears (screen stays idle)', async () => {
    const { api, presses } = fakeApi([layout({ main_component: 'Homescreen' })])
    const outcome = await driveTrezorPrompt(api, 'approve', { waitPromptMs: 50, pollMs: 10 })
    assert.equal(outcome.kind, 'stopped')
    assert.match(outcome.detail, /no prompt on Trezor screen/)
    assert.deepEqual(presses, [])
  })

  it('stops fail-closed with a diagnostic screenshot on an unknown screen', async () => {
    const { api, presses } = fakeApi([
      layout({ main_component: 'UnexpectedModal', all_components: ['UnexpectedModal'] }),
    ])
    const outcome = await driveTrezorPrompt(api, 'approve', { waitPromptMs: 50, pollMs: 10 })
    assert.equal(outcome.kind, 'stopped')
    assert.match(outcome.detail, /unknown Trezor screen/)
    assert.ok(outcome.screenshot !== null)
    assert.deepEqual(presses, [])
  })

  it('single-steps with pressTrezorOnce', async () => {
    const { api, presses } = fakeApi([
      layout({ main_component: 'Frame', all_components: ['Frame', 'SwipeContent'] }),
      layout({ main_component: 'Frame', all_components: ['Frame', 'PromptScreen'] }),
    ])
    const outcome = await pressTrezorOnce(api, 'next')
    assert.equal(outcome.kind, 'stepped')
    assert.equal(outcome.button, 'next')
    assert.equal(outcome.ended.kind, 'confirm')
    assert.deepEqual(presses, ['next'])
  })

  it('reject stops fail-closed when no is ignored', async () => {
    const prompt = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      title: 'Signing address',
      all_components: ['Frame', 'SwipeContent', 'Paragraphs'],
    })
    const { api, presses } = fakeApi([prompt, prompt])
    const outcome = await driveTrezorPrompt(api, 'reject', { waitPromptMs: 100, stepTimeoutMs: 60, pollMs: 10 })
    assert.equal(outcome.kind, 'stopped')
    assert.match(outcome.detail, /did not change after reject/)
    assert.ok(outcome.screenshot !== null)
    assert.deepEqual(presses, ['no'])
  })

  it('reject stops fail-closed on unrelated dialog and never presses yes on non-Bolt IconDialog', async () => {
    const { api, presses } = fakeApi([
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        title: 'Signing address',
        all_components: ['Frame', 'SwipeContent', 'Paragraphs'],
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'IconDialog',
        title: 'Unexpected',
        all_components: ['IconDialog', 'Button'],
      }),
    ])
    const outcome = await driveTrezorPrompt(api, 'reject', { waitPromptMs: 100, stepTimeoutMs: 60, pollMs: 10 })
    assert.equal(outcome.kind, 'stopped')
    assert.match(outcome.detail, /did not leave prompt after reject/)
    assert.ok(outcome.screenshot !== null)
    assert.deepEqual(presses, ['no'])
  })

  it('reject confirms Bolt Quit IconDialog and fails closed if Quit dialog stays stuck', async () => {
    const boltReview = layout({
      layout_type: 'Bolt',
      main_component: 'Frame',
      title: 'Sign message',
      all_components: ['Frame', 'ButtonPage', 'Paragraphs'],
    })
    const boltQuit = layout({
      layout_type: 'Bolt',
      main_component: 'IconDialog',
      title: 'Quit?',
      all_components: ['IconDialog', 'BlendedImage', 'Paragraphs', 'FixedHeightBar', 'Split', 'Button'],
    })
    const { api: okApi, presses: okPresses } = fakeApi([
      boltReview,
      boltQuit,
      layout({ layout_type: 'Bolt', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const okOutcome = await driveTrezorPrompt(okApi, 'reject', { waitPromptMs: 100, stepTimeoutMs: 100, pollMs: 10 })
    assert.equal(okOutcome.kind, 'decided')
    assert.equal(okOutcome.action, 'reject')
    assert.equal(okOutcome.steps, 2)
    assert.deepEqual(okPresses, ['no', 'yes'])

    const { api: stuckApi, presses: stuckPresses } = fakeApi([boltReview, boltQuit, boltQuit])
    const stuckOutcome = await driveTrezorPrompt(stuckApi, 'reject', {
      waitPromptMs: 100,
      stepTimeoutMs: 60,
      pollMs: 10,
    })
    assert.equal(stuckOutcome.kind, 'stopped')
    assert.match(stuckOutcome.detail, /Quit dialog did not close/)
    assert.ok(stuckOutcome.screenshot !== null)
    assert.deepEqual(stuckPresses, ['no', 'yes'])
  })

  it('initial wait settles through transient frames and fails closed if stuck in transition', async () => {
    let reads = 0
    const emptyFrame = layout({ layout_type: 'Delizia', main_component: '', all_components: [] })
    const statusFrame = layout({
      layout_type: 'Delizia',
      main_component: 'SwipeUpScreen',
      all_components: ['StatusScreen'],
    })
    const confirmFrame = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
    })
    const idleFrame = layout({ layout_type: 'Delizia', main_component: 'Homescreen', all_components: ['Homescreen'] })
    const initialFrames = [emptyFrame, statusFrame, confirmFrame]
    let pressed = false
    const api: TrezorAgentApi = {
      health: async () => ({ ok: true }),
      features: async () => ({}),
      load: async () => ({ ok: true }),
      publicKey: async () => {
        throw new Error('unused')
      },
      signMessage: async () => {
        throw new Error('unused')
      },
      screen: async () => {
        if (pressed) {
          return idleFrame
        }
        const cur = initialFrames[Math.min(reads, initialFrames.length - 1)] ?? confirmFrame
        reads += 1
        return cur
      },
      press: async () => {
        pressed = true
        return idleFrame
      },
      screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      cancel: async () => {},
    }
    const okOutcome = await driveTrezorPrompt(api, 'approve', { waitPromptMs: 300, stepTimeoutMs: 200, pollMs: 10 })
    assert.equal(okOutcome.kind, 'decided')
    assert.equal(okOutcome.steps, 1)

    const { api: stuckApi } = fakeApi([layout({ layout_type: 'Delizia', main_component: '', all_components: [] })])
    const stuckOutcome = await driveTrezorPrompt(stuckApi, 'approve', { waitPromptMs: 50, pollMs: 10 })
    assert.equal(stuckOutcome.kind, 'stopped')
    assert.match(stuckOutcome.detail, /stayed in transition/)
    assert.ok(stuckOutcome.screenshot !== null)
  })

  it('returns decided when reaching idle on the final allowed maxSteps press', async () => {
    const { api, presses } = fakeApi([
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        title: 'Page 1',
        all_components: ['Frame', 'SwipeContent', 'Paragraphs'],
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        title: 'Confirm',
        all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
      }),
      layout({ layout_type: 'Delizia', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const outcome = await driveTrezorPrompt(api, 'approve', {
      waitPromptMs: 100,
      stepTimeoutMs: 200,
      pollMs: 10,
      maxSteps: 2,
    })
    assert.equal(outcome.kind, 'decided')
    assert.equal(outcome.steps, 2)
    assert.equal(outcome.ended.kind, 'idle')
    assert.deepEqual(presses, ['next', 'yes'])
  })

  it('rejects unfamiliar Frame+Button layouts, allows same-looking review pages, and refuses extra confirm on text-only change', async () => {
    // Unfamiliar Frame+Button layout stops fail-closed with zero presses
    const { api: unfamiliarApi, presses: unfamiliarPresses } = fakeApi([
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        title: 'Settings',
        all_components: ['Frame', 'Button'],
      }),
    ])
    const unfamiliarOutcome = await driveTrezorPrompt(unfamiliarApi, 'approve', { waitPromptMs: 50, pollMs: 10 })
    assert.equal(unfamiliarOutcome.kind, 'stopped')
    assert.match(unfamiliarOutcome.detail, /unknown Trezor screen/)
    assert.deepEqual(unfamiliarPresses, [])

    // Same-looking successive review pages advance cleanly
    const { api: pagedApi, presses: pagedPresses } = fakeApi([
      layout({
        layout_type: 'Caesar',
        main_component: 'ScrollableFrame',
        title: 'Message',
        text_content: 'Part 1',
        all_components: ['ScrollableFrame', 'ButtonPage', 'Paragraphs'],
      }),
      layout({
        layout_type: 'Caesar',
        main_component: 'ScrollableFrame',
        title: 'Message',
        text_content: 'Part 2',
        all_components: ['ScrollableFrame', 'ButtonPage', 'Paragraphs'],
      }),
      layout({
        layout_type: 'Caesar',
        main_component: 'ScrollableFrame',
        title: 'Confirm',
        all_components: ['ScrollableFrame', 'HoldToConfirm'],
      }),
      layout({ layout_type: 'Caesar', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const pagedOutcome = await driveTrezorPrompt(pagedApi, 'approve', {
      waitPromptMs: 100,
      stepTimeoutMs: 200,
      pollMs: 10,
    })
    assert.equal(pagedOutcome.kind, 'decided')
    assert.deepEqual(pagedPresses, ['yes', 'yes', 'yes'])

    // Text-only change on a confirm screen does not grant an extra approve
    const { api: doubleConfirmApi, presses: doubleConfirmPresses } = fakeApi([
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        title: 'Confirm 1',
        all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        title: 'Confirm 2',
        all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
      }),
    ])
    const doubleConfirmOutcome = await driveTrezorPrompt(doubleConfirmApi, 'approve', {
      waitPromptMs: 100,
      stepTimeoutMs: 200,
      pollMs: 10,
    })
    assert.equal(doubleConfirmOutcome.kind, 'stopped')
    assert.match(doubleConfirmOutcome.detail, /unexpected successor after confirm \(yes\): expected idle/)
    assert.ok(doubleConfirmOutcome.screenshot !== null)
    assert.deepEqual(doubleConfirmPresses, ['yes'])
  })

  it('reject refuses unrelated or one-button Bolt IconDialog', async () => {
    const boltReview = layout({
      layout_type: 'Bolt',
      main_component: 'Frame',
      title: 'Sign message',
      all_components: ['Frame', 'ButtonPage', 'Paragraphs'],
      button_request_code: 'SignMessage',
    })
    const boltOneButtonDialog = layout({
      layout_type: 'Bolt',
      main_component: 'IconDialog',
      title: 'Notice',
      all_components: ['IconDialog', 'BlendedImage', 'Paragraphs', 'Button'],
      button_request_code: 'SignMessage',
    })
    const { api: oneButtonApi, presses: oneButtonPresses } = fakeApi([
      boltReview,
      boltOneButtonDialog,
      layout({ layout_type: 'Bolt', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const oneButtonOutcome = await driveTrezorPrompt(oneButtonApi, 'reject', {
      waitPromptMs: 100,
      stepTimeoutMs: 100,
      pollMs: 10,
    })
    assert.equal(oneButtonOutcome.kind, 'stopped')
    assert.match(oneButtonOutcome.detail, /did not leave prompt after reject/)
    assert.deepEqual(oneButtonPresses, ['no'])

    const boltBlockedIconDialog = layout({
      layout_type: 'Bolt',
      main_component: 'IconDialog',
      title: 'Enter PIN',
      all_components: ['IconDialog', 'FixedHeightBar', 'Split', 'Button', 'PinKeyboard'],
      button_request_code: 'PinEntry',
    })
    const { api: blockedApi, presses: blockedPresses } = fakeApi([
      boltReview,
      boltBlockedIconDialog,
      layout({ layout_type: 'Bolt', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const blockedOutcome = await driveTrezorPrompt(blockedApi, 'reject', {
      waitPromptMs: 100,
      stepTimeoutMs: 100,
      pollMs: 10,
    })
    assert.equal(blockedOutcome.kind, 'stopped')
    assert.match(blockedOutcome.detail, /did not leave prompt after reject/)
    assert.deepEqual(blockedPresses, ['no'])

    const boltChangedCodeDialog = layout({
      layout_type: 'Bolt',
      main_component: 'IconDialog',
      title: 'Other dialog',
      all_components: ['IconDialog', 'BlendedImage', 'Paragraphs', 'FixedHeightBar', 'Split', 'Button'],
      button_request_code: 'Warning',
    })
    const { api: changedApi, presses: changedPresses } = fakeApi([
      boltReview,
      boltChangedCodeDialog,
      layout({ layout_type: 'Bolt', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const changedOutcome = await driveTrezorPrompt(changedApi, 'reject', {
      waitPromptMs: 100,
      stepTimeoutMs: 100,
      pollMs: 10,
    })
    assert.equal(changedOutcome.kind, 'stopped')
    assert.deepEqual(changedPresses, ['no'])
  })

  it('maps AbortSignal.timeout / TimeoutError from screen reads to a clean stop with screenshot and propagates unexpected errors', async () => {
    const presses: TrezorButton[] = []
    const timeoutApi: TrezorAgentApi = {
      health: async () => ({ ok: true }),
      features: async () => ({}),
      load: async () => ({ ok: true }),
      publicKey: async () => {
        throw new Error('unused')
      },
      signMessage: async () => {
        throw new Error('unused')
      },
      screen: async (timeoutMs) =>
        new Promise<TrezorLayout>((_resolve, reject) => {
          const signal = AbortSignal.timeout(timeoutMs ?? 50)
          signal.addEventListener('abort', () => {
            reject(signal.reason instanceof Error ? signal.reason : new Error('TimeoutError'))
          })
        }),
      press: async (button) => {
        presses.push(button)
        return layout({ layout_type: 'Delizia', main_component: 'Homescreen', all_components: ['Homescreen'] })
      },
      screenshot: async () => Buffer.from('png'),
      cancel: async () => undefined,
    }
    const stopped = await driveTrezorPrompt(timeoutApi, 'approve', { waitPromptMs: 30, stepTimeoutMs: 100, pollMs: 5 })
    assert.equal(stopped.kind, 'stopped')
    assert.match(stopped.detail, /timed out/)
    assert.equal(stopped.screenshot, Buffer.from('png').toString('base64'))
    assert.deepEqual(stopped.trace, [])
    assert.deepEqual(presses, [])

    const brokenApi: TrezorAgentApi = {
      ...timeoutApi,
      screen: async () => {
        throw new Error('ECONNREFUSED')
      },
    }
    await assert.rejects(
      async () => driveTrezorPrompt(brokenApi, 'approve', { waitPromptMs: 50, stepTimeoutMs: 100, pollMs: 5 }),
      /ECONNREFUSED/,
    )
  })

  it('rejects a prompt first observed after the waitPromptMs deadline expires during a slow screen read', async () => {
    let calls = 0
    const presses: TrezorButton[] = []
    const api: TrezorAgentApi = {
      health: async () => ({ ok: true }),
      features: async () => ({}),
      load: async () => ({ ok: true }),
      publicKey: async () => {
        throw new Error('unused')
      },
      signMessage: async () => {
        throw new Error('unused')
      },
      screen: async () => {
        calls += 1
        if (calls === 1) {
          return layout({ layout_type: 'Delizia', main_component: '', all_components: [] })
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 80)
        })
        return layout({
          layout_type: 'Delizia',
          main_component: 'Frame',
          all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
        })
      },
      press: async (button) => {
        presses.push(button)
        return layout({ layout_type: 'Delizia', main_component: 'Homescreen', all_components: ['Homescreen'] })
      },
      screenshot: async () => Buffer.from('png'),
      cancel: async () => undefined,
    }
    const outcome = await driveTrezorPrompt(api, 'approve', { waitPromptMs: 25, stepTimeoutMs: 100, pollMs: 5 })
    assert.equal(outcome.kind, 'stopped')
    assert.deepEqual(presses, [])
  })

  it('enforces successor states: stops if Delizia warning info does not open VerticalMenu or if terminal confirm leads to another review', async () => {
    const { api: badWarningApi, presses: badWarningPresses } = fakeApi([
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'Header', 'SwipeContent', 'Paragraphs', 'Footer'],
        button_request_code: 'UnknownDerivationPath',
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
        button_request_code: 'Other',
      }),
      layout({ layout_type: 'Delizia', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const badWarningOutcome = await driveTrezorPrompt(badWarningApi, 'approve', {
      waitPromptMs: 100,
      stepTimeoutMs: 100,
      pollMs: 10,
    })
    assert.equal(badWarningOutcome.kind, 'stopped')
    assert.match(
      badWarningOutcome.detail,
      /unexpected successor after delizia-warning-review \(info\): expected delizia-warning-menu/,
    )
    assert.deepEqual(badWarningPresses, ['info'])

    const { api: chainedRequestApi, presses: chainedRequestPresses } = fakeApi([
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'SwipeContent', 'Paragraphs'],
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
      }),
      layout({ layout_type: 'Delizia', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const chainedOutcome = await driveTrezorPrompt(chainedRequestApi, 'approve', {
      waitPromptMs: 100,
      stepTimeoutMs: 100,
      pollMs: 10,
    })
    assert.equal(chainedOutcome.kind, 'stopped')
    assert.match(chainedOutcome.detail, /unexpected successor after confirm \(yes\): expected idle/)
    assert.deepEqual(chainedRequestPresses, ['yes'])
  })

  it('rejects disallowed successor transitions including premature Homescreen and repeated warning menu', async () => {
    const deliziaWarningReview = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      all_components: ['Frame', 'Header', 'SwipeContent', 'Paragraphs', 'Footer'],
      button_request_code: 'UnknownDerivationPath',
    })
    const deliziaWarningMenuA = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      text_content: 'Continue?',
      all_components: ['Frame', 'Header', 'VerticalMenu'],
      button_request_code: 'UnknownDerivationPath',
    })
    const deliziaWarningMenuB = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      text_content: 'Still warning',
      all_components: ['Frame', 'Header', 'VerticalMenu'],
      button_request_code: 'UnknownDerivationPath',
    })
    const deliziaPlainReview = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      all_components: ['Frame', 'Header', 'SwipeContent', 'Paragraphs', 'Footer'],
      button_request_code: 'Other',
    })
    const deliziaConfirm = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
      button_request_code: 'Other',
    })
    const deliziaIdle = layout({
      layout_type: 'Delizia',
      main_component: 'Homescreen',
      all_components: ['Homescreen'],
    })

    const cases: ReadonlyArray<{
      label: string
      frames: TrezorLayout[]
      expectedPresses: TrezorButton[]
      detailPattern: RegExp
    }> = [
      {
        label: 'UnknownDerivationPath -> info -> Homescreen',
        frames: [deliziaWarningReview, deliziaIdle],
        expectedPresses: ['info'],
        detailPattern:
          /unexpected successor after delizia-warning-review \(info\): expected delizia-warning-menu, got idle/,
      },
      {
        label: 'next -> Homescreen',
        frames: [deliziaPlainReview, deliziaIdle],
        expectedPresses: ['next'],
        detailPattern: /unexpected successor after review-swipe \(next\):.*, got idle/,
      },
      {
        label: 'info -> menu -> yes -> Homescreen',
        frames: [deliziaWarningReview, deliziaWarningMenuA, deliziaIdle],
        expectedPresses: ['info', 'yes'],
        detailPattern: /unexpected successor after delizia-warning-menu \(yes\):.*, got idle/,
      },
      {
        label: 'warning-menu text change (info, yes, yes)',
        frames: [
          deliziaWarningReview,
          deliziaWarningMenuA,
          deliziaWarningMenuB,
          deliziaPlainReview,
          deliziaConfirm,
          deliziaIdle,
        ],
        expectedPresses: ['info', 'yes'],
        detailPattern: /unexpected successor after delizia-warning-menu \(yes\):.*, got delizia-warning-menu/,
      },
      {
        label: 'info -> yes -> HoldToConfirm with review skipped',
        frames: [deliziaWarningReview, deliziaWarningMenuA, deliziaConfirm, deliziaIdle],
        expectedPresses: ['info', 'yes'],
        detailPattern: /unexpected successor after delizia-warning-menu \(yes\):.*, got confirm/,
      },
    ]

    for (const testCase of cases) {
      const { api, presses } = fakeApi(testCase.frames)
      const outcome = await driveTrezorPrompt(api, 'approve', { waitPromptMs: 100, stepTimeoutMs: 100, pollMs: 10 })
      assert.equal(outcome.kind, 'stopped', testCase.label)
      assert.match(outcome.detail, testCase.detailPattern, testCase.label)
      assert.ok(outcome.screenshot !== null, testCase.label)
      assert.deepEqual(presses, testCase.expectedPresses, testCase.label)
    }
  })

  it('carries Delizia UnknownDerivationPath warning through info + VerticalMenu without text matching', async () => {
    const { api, presses } = fakeApi([
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'Header', 'SwipeContent', 'Paragraphs', 'Footer'],
        button_request_code: 'UnknownDerivationPath',
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'Header', 'VerticalMenu'],
        button_request_code: 'UnknownDerivationPath',
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'Header', 'SwipeContent', 'Paragraphs', 'Footer'],
        button_request_code: 'Other',
      }),
      layout({
        layout_type: 'Delizia',
        main_component: 'Frame',
        all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
        button_request_code: 'Other',
      }),
      layout({ layout_type: 'Delizia', main_component: 'Homescreen', all_components: ['Homescreen'] }),
    ])
    const outcome = await driveTrezorPrompt(api, 'approve', { waitPromptMs: 100, stepTimeoutMs: 200, pollMs: 10 })
    assert.equal(outcome.kind, 'decided')
    assert.equal(outcome.steps, 4)
    assert.deepEqual(presses, ['info', 'yes', 'next', 'yes'])
    assert.deepEqual(outcome.trace, [
      'review (Frame) [UnknownDerivationPath] -> info',
      'confirm (Frame) [UnknownDerivationPath] -> yes',
      'review (Frame) -> next',
      'confirm (Frame) -> yes',
    ])
  })

  it('validatePng accepts valid 1x1 RGBA PNG and rejects invalid row filters, incomplete rows and bad CRCs', () => {
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.byteLength, 0)
      const typeBuf = Buffer.from(type, 'ascii')
      const crcBuf = Buffer.alloc(4)
      crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0)
      return Buffer.concat([len, typeBuf, data, crcBuf])
    }
    const buildRgba1x1 = (scanline: Buffer): Buffer => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const ihdr = Buffer.alloc(13)
      ihdr.writeUInt32BE(1, 0)
      ihdr.writeUInt32BE(1, 4)
      ihdr[8] = 8
      ihdr[9] = 6
      ihdr[10] = 0
      ihdr[11] = 0
      ihdr[12] = 0
      return Buffer.concat([
        sig,
        makeChunk('IHDR', ihdr),
        makeChunk('IDAT', deflateSync(scanline)),
        makeChunk('IEND', Buffer.alloc(0)),
      ])
    }

    assert.equal(validatePng(buildRgba1x1(Buffer.from([0, 255, 0, 0, 255]))), null)
    assert.match(validatePng(buildRgba1x1(Buffer.from([5, 255, 0, 0, 255]))) ?? '', /invalid PNG row filter 5/)
    assert.match(
      validatePng(buildRgba1x1(Buffer.from([0, 255, 0]))) ?? '',
      /unexpected decompressed PNG size 3, expected 5/,
    )
    const badCrc = buildRgba1x1(Buffer.from([0, 255, 0, 0, 255]))
    badCrc[badCrc.byteLength - 1] = (badCrc[badCrc.byteLength - 1] ?? 0) ^ 0xff
    assert.match(validatePng(badCrc) ?? '', /PNG CRC mismatch/)
  })

  it('agent.py cancel returns ok=false when wire_lock stays held on Homescreen and ok=true when idle', () => {
    const agentPath = join(REPO_ROOT, 'tools/verify/emulators/trezor-image/agent.py')
    const pyScript = `
import importlib.util, json, sys, types

class _FakeEnum:
    SPENDADDRESS = 0
    SPENDMULTISIG = 1
    SPENDWITNESS = 2
    SPENDP2SHWITNESS = 3
    SPENDTAPROOT = 4

trezorlib = types.ModuleType("trezorlib")
for sub in ("btc", "debuglink", "device", "exceptions", "messages", "models", "protocol_v1", "tools", "transport", "transport.udp", "client", "thp", "thp.pairing"):
    mod = types.ModuleType(f"trezorlib.{sub}")
    sys.modules[f"trezorlib.{sub}"] = mod
    setattr(trezorlib, sub.split(".")[-1], mod)
sys.modules["trezorlib"] = trezorlib
sys.modules["trezorlib.messages"].InputScriptType = _FakeEnum
sys.modules["trezorlib.tools"].parse_path = lambda p: []
sys.modules["trezorlib.client"].AppManifest = object
sys.modules["trezorlib.client"].TrezorClient = object
sys.modules["trezorlib.client"].get_client = lambda **kw: None
sys.modules["trezorlib.debuglink"].DebugLink = object
sys.modules["trezorlib.transport.udp"].UdpTransport = object
sys.modules["trezorlib.exceptions"].Cancelled = Exception
sys.modules["trezorlib.exceptions"].TrezorFailure = Exception
sys.modules["trezorlib.exceptions"].UnexpectedMessageError = Exception
sys.modules["trezorlib.protocol_v1"].TrezorClientV1 = object
sys.modules["trezorlib.transport"].Timeout = Exception
sys.modules["trezorlib.thp.pairing"].default_pairing_flow = lambda *a, **kw: None

spec = importlib.util.spec_from_file_location("agent", sys.argv[1])
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)

class _FakeLayout:
    def layout_type(self): return "Delizia"
    def main_component(self): return "Homescreen"
    def title(self): return ""
    def subtitle(self): return ""
    def text_content(self): return ""
    def all_components(self): return ["Homescreen"]
    def page_count(self): return 1

class _FakeDebug:
    def read_layout(self): return _FakeLayout()

rt = agent.EmulatorRuntime.__new__(agent.EmulatorRuntime)
rt.wire_lock = agent.threading.Lock()
rt.debug_lock = agent.threading.Lock()
rt.last_button_request_code = None
rt.debug = _FakeDebug()
rt.wire_lock.acquire()
held = rt.cancel()
rt.wire_lock.release()
released = rt.cancel()
print(json.dumps({"held": held["ok"], "released": released["ok"]}))
`
    const res = runCommandResult('python3', ['-c', pyScript, agentPath], { env: ChildEnv.with(), timeoutMs: 10_000 })
    assert.equal(res.status, 0, res.stderr)
    const parsed: unknown = JSON.parse(res.stdout.trim())
    assert.deepEqual(parsed, { held: false, released: true })
  })

  it('agent.py load_seed on Trezor One: handshake first, presses only a pending ButtonRequest, drains one stray Failure', () => {
    const agentPath = join(REPO_ROOT, 'tools/verify/emulators/trezor-image/agent.py')
    const pyScript = `
import importlib.util, json, sys, threading, time, types

trezorlib = types.ModuleType("trezorlib")
for sub in ("btc", "debuglink", "device", "exceptions", "messages", "models", "protocol_v1", "tools", "transport", "transport.udp", "client", "thp", "thp.pairing"):
    mod = types.ModuleType(f"trezorlib.{sub}")
    sys.modules[f"trezorlib.{sub}"] = mod
    setattr(trezorlib, sub.split(".")[-1], mod)
sys.modules["trezorlib"] = trezorlib

class Timeout(Exception):
    pass

class UnexpectedMessageError(Exception):
    def __init__(self, expected, actual):
        super().__init__(f"Expected Features but Trezor sent {actual}")
        self.actual = actual

class FailureType:
    UnexpectedMessage = 1

class Failure:
    def __init__(self, code, message):
        self.code = code
        self.message = message
    def __repr__(self):
        return f"<Failure {self.message}>"

class TrezorClientV1:
    pass

events = []
sys.modules["trezorlib.messages"].InputScriptType = type("E", (), {"SPENDADDRESS": 0, "SPENDMULTISIG": 1, "SPENDWITNESS": 2, "SPENDP2SHWITNESS": 3, "SPENDTAPROOT": 4})
sys.modules["trezorlib.messages"].Failure = Failure
sys.modules["trezorlib.messages"].FailureType = FailureType
sys.modules["trezorlib.tools"].parse_path = lambda p: []
sys.modules["trezorlib.client"].AppManifest = object
sys.modules["trezorlib.client"].TrezorClient = object
sys.modules["trezorlib.client"].get_client = lambda **kw: None
sys.modules["trezorlib.debuglink"].DebugLink = object
sys.modules["trezorlib.transport"].Timeout = Timeout
sys.modules["trezorlib.transport.udp"].UdpTransport = object
sys.modules["trezorlib.exceptions"].Cancelled = Exception
sys.modules["trezorlib.exceptions"].TrezorFailure = Exception
sys.modules["trezorlib.exceptions"].UnexpectedMessageError = UnexpectedMessageError
sys.modules["trezorlib.protocol_v1"].TrezorClientV1 = TrezorClientV1
sys.modules["trezorlib.thp.pairing"].default_pairing_flow = lambda *a, **kw: None

stale = ["late Features"]
def fake_read(transport, timeout=None, _ignore_bad_magic=False):
    if stale:
        events.append("drained " + stale.pop())
        return (17, b"")
    raise Timeout()
sys.modules["trezorlib.protocol_v1"].read = fake_read
sys.modules["trezorlib.device"].wipe = lambda session: events.append("wipe")

spec = importlib.util.spec_from_file_location("agent", sys.argv[1])
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
assert agent.LEGACY

rt = agent.EmulatorRuntime.__new__(agent.EmulatorRuntime)
rt.wire_lock = threading.Lock()
rt.debug_lock = threading.Lock()
rt.button_requests = 0
rt.answered_button_requests = 0
rt.last_button_request_code = None
rt.transport = object()

class Features:
    initialized = False
    label = "Verify Trezor"
    model = "1"
    internal_model = None

class Client(TrezorClientV1):
    def __init__(self):
        self.calls = 0
        self.features = Features()
    def refresh_features(self):
        self.calls += 1
        events.append("features")
        if self.calls == 1:
            raise UnexpectedMessageError(None, Failure(FailureType.UnexpectedMessage, "messages.c:256:Unknown message"))
        return self.features
    def get_session(self, passphrase=None):
        events.append("session")
        return object()

class Debug:
    def press_yes(self, wait=None):
        events.append("press yes")
    def read_layout(self, *a, **kw):
        # What trezorlib returns for Trezor One: no layout tokens at all.
        return types.SimpleNamespace(main_component=lambda: "no main component", all_components=lambda: [])

def load_device(session, **kw):
    time.sleep(0.5)  # idle: the confirming thread must not press
    rt.button_requests += 1
    events.append("button request")
    deadline = time.monotonic() + 5
    while rt.answered_button_requests < rt.button_requests and time.monotonic() < deadline:
        time.sleep(0.02)
    events.append("loaded")
sys.modules["trezorlib.debuglink"].load_device = load_device

rt.client = Client()
rt.debug = Debug()
result = rt.load_seed("all all all all all all all all all all all all")
print(json.dumps({"events": events, "model": result["internal_model"]}))
`
    const res = runCommandResult('python3', ['-c', pyScript, agentPath], {
      env: ChildEnv.with({ TREZOR_MODEL: 'T1B1' }),
      timeoutMs: 20_000,
    })
    assert.equal(res.status, 0, res.stderr)
    assert.match(
      res.stderr,
      /first Features got <Failure messages\.c:256:Unknown message>; drained 1 more wire message/,
    )
    const parsed: unknown = JSON.parse(res.stdout.trim())
    assert.deepEqual(parsed, {
      events: [
        'features',
        'drained late Features',
        'features',
        'session',
        'button request',
        'press yes',
        'loaded',
        'features',
      ],
      model: 'T1B1',
    })
  })

  it('fails closed when a prompt buttonRequestCode mismatches expectedMethod', async () => {
    const publicKeyScreen = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      title: 'XPUB',
      all_components: ['Frame', 'SwipeContent', 'Paragraphs'],
      button_request_code: 'PublicKey',
    })
    const { api, presses } = fakeApi([publicKeyScreen])
    const outcome = await driveTrezorPrompt(api, 'approve', {
      expectedMethod: 'signMessage',
      waitPromptMs: 100,
      stepTimeoutMs: 100,
      pollMs: 10,
    })
    assert.equal(outcome.kind, 'stopped')
    assert.match(outcome.detail, /unexpected Trezor screen for signMessage/)
    assert.deepEqual(presses, [])
  })

  it('re-checks the positive method allowlist before every subsequent approval screen', async () => {
    const validFirstScreen = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      title: 'SIGN MESSAGE',
      all_components: ['Frame', 'SwipeContent', 'Paragraphs', 'Footer'],
      button_request_code: 'SignMessage',
    })
    const mismatchedSecondConfirm = layout({
      layout_type: 'Delizia',
      main_component: 'Frame',
      title: 'CONFIRM OUTPUT',
      all_components: ['Frame', 'PromptScreen', 'HoldToConfirm'],
      button_request_code: 'ConfirmOutput',
    })
    const idleScreen = layout({
      layout_type: 'Delizia',
      main_component: 'Homescreen',
      all_components: ['Homescreen'],
    })
    const { api, presses } = fakeApi([validFirstScreen, mismatchedSecondConfirm, idleScreen])
    const outcome = await driveTrezorPrompt(api, 'approve', {
      expectedMethod: 'signMessage',
      waitPromptMs: 100,
      stepTimeoutMs: 100,
      pollMs: 10,
    })
    assert.equal(outcome.kind, 'stopped')
    assert.match(outcome.detail, /unexpected Trezor screen for signMessage.*ConfirmOutput/)
    assert.deepEqual(presses, ['next'])
  })

  it('agent.py legacy press retries a dropped UDP decision only on unchanged prompt and never double-answers', () => {
    const agentPath = join(REPO_ROOT, 'tools/verify/emulators/trezor-image/agent.py')
    const pyScript = `
import importlib.util, json, sys, threading, types

trezorlib = types.ModuleType("trezorlib")
for sub in ("btc", "debuglink", "device", "exceptions", "messages", "models", "protocol_v1", "tools", "transport", "transport.udp", "client", "thp", "thp.pairing"):
    mod = types.ModuleType(f"trezorlib.{sub}")
    sys.modules[f"trezorlib.{sub}"] = mod
    setattr(trezorlib, sub.split(".")[-1], mod)
sys.modules["trezorlib"] = trezorlib
sys.modules["trezorlib.messages"].InputScriptType = type("E", (), {"SPENDADDRESS": 0, "SPENDMULTISIG": 1, "SPENDWITNESS": 2, "SPENDP2SHWITNESS": 3, "SPENDTAPROOT": 4})
sys.modules["trezorlib.tools"].parse_path = lambda p: []
sys.modules["trezorlib.client"].AppManifest = object
sys.modules["trezorlib.client"].TrezorClient = object
sys.modules["trezorlib.client"].get_client = lambda **kw: None
sys.modules["trezorlib.debuglink"].DebugLink = object
sys.modules["trezorlib.transport"].Timeout = Exception
sys.modules["trezorlib.transport.udp"].UdpTransport = object
sys.modules["trezorlib.exceptions"].Cancelled = Exception
sys.modules["trezorlib.exceptions"].TrezorFailure = Exception
sys.modules["trezorlib.exceptions"].UnexpectedMessageError = Exception
sys.modules["trezorlib.protocol_v1"].TrezorClientV1 = object
sys.modules["trezorlib.thp.pairing"].default_pairing_flow = lambda *a, **kw: None

spec = importlib.util.spec_from_file_location("agent", sys.argv[1])
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
assert agent.LEGACY
agent.LEGACY_PRESS_SETTLE_S = 0.05
agent.LEGACY_PRESS_POLL_S = 0.005

FRAME_PROMPT1 = b"\\x11" * 1024
FRAME_PROMPT2 = b"\\x22" * 1024
FRAME_IDLE = b"\\x00" * 1024

def make_rt(on_yes):
    rt = agent.EmulatorRuntime.__new__(agent.EmulatorRuntime)
    rt.wire_lock = threading.Lock()
    rt.debug_lock = threading.Lock()
    rt.button_requests = 2
    rt.answered_button_requests = 1
    rt.last_button_request_code = "PublicKey"
    rt.wire_lock.acquire()
    state = {"frame": FRAME_PROMPT2, "yes_calls": 0}
    class Debug:
        def state(self):
            return types.SimpleNamespace(layout=state["frame"])
        def press_yes(self, wait=None):
            state["yes_calls"] += 1
            on_yes(rt, state)
        def press_no(self, wait=None):
            pass
    rt.debug = Debug()
    return rt, state

# 1. First press dropped, second press lands -> reaches Homescreen.
def drop_first(rt, state):
    if state["yes_calls"] == 2:
        state["frame"] = FRAME_IDLE
        rt.wire_lock.release()
rt1, st1 = make_rt(drop_first)
out1 = rt1.press("yes")

# 2. Next ButtonRequest arrives immediately on first press -> answered_button_requests only advances to before_br (2), leaving BR #3 pending.
def advance_to_next_br(rt, state):
    state["frame"] = FRAME_PROMPT1
    rt.button_requests = 3
rt2, st2 = make_rt(advance_to_next_br)
out2 = rt2.press("yes")

# 3. Every press attempt ignored -> answered_button_requests stays 1, screen stays LegacyPrompt (not empty).
rt3, st3 = make_rt(lambda rt, state: None)
out3 = rt3.press("yes")

# 4. No pending prompt -> zero presses sent.
rt4, st4 = make_rt(lambda rt, state: None)
rt4.answered_button_requests = rt4.button_requests
out4 = rt4.press("yes")

print(json.dumps({
    "case1": {"yes_calls": st1["yes_calls"], "main": out1["main_component"], "answered": rt1.answered_button_requests},
    "case2": {"yes_calls": st2["yes_calls"], "main": out2["main_component"], "answered": rt2.answered_button_requests, "br": rt2.button_requests},
    "case3": {"yes_calls": st3["yes_calls"], "main": out3["main_component"], "answered": rt3.answered_button_requests},
    "case4": {"yes_calls": st4["yes_calls"], "main": out4["main_component"]},
}))
`
    const res = runCommandResult('python3', ['-c', pyScript, agentPath], {
      env: ChildEnv.with({ TREZOR_MODEL: 'T1B1' }),
      timeoutMs: 10_000,
    })
    assert.equal(res.status, 0, res.stderr)
    const parsed: unknown = JSON.parse(res.stdout.trim())
    assert.deepEqual(parsed, {
      case1: { yes_calls: 2, main: 'Homescreen', answered: 2 },
      case2: { yes_calls: 1, main: 'LegacyPrompt', answered: 2, br: 3 },
      case3: { yes_calls: 3, main: 'LegacyPrompt', answered: 1 },
      case4: { yes_calls: 0, main: '' },
    })
  })

  it('agent.py legacy press pauses at least LEGACY_PRESS_POLL_S after every decision before the first GetState', () => {
    const agentPath = join(REPO_ROOT, 'tools/verify/emulators/trezor-image/agent.py')
    const pyScript = `
import importlib.util, json, sys, threading, types

trezorlib = types.ModuleType("trezorlib")
for sub in ("btc", "debuglink", "device", "exceptions", "messages", "models", "protocol_v1", "tools", "transport", "transport.udp", "client", "thp", "thp.pairing"):
    mod = types.ModuleType(f"trezorlib.{sub}")
    sys.modules[f"trezorlib.{sub}"] = mod
    setattr(trezorlib, sub.split(".")[-1], mod)
sys.modules["trezorlib"] = trezorlib
sys.modules["trezorlib.messages"].InputScriptType = type("E", (), {"SPENDADDRESS": 0, "SPENDMULTISIG": 1, "SPENDWITNESS": 2, "SPENDP2SHWITNESS": 3, "SPENDTAPROOT": 4})
sys.modules["trezorlib.tools"].parse_path = lambda p: []
sys.modules["trezorlib.client"].AppManifest = object
sys.modules["trezorlib.client"].TrezorClient = object
sys.modules["trezorlib.client"].get_client = lambda **kw: None
sys.modules["trezorlib.debuglink"].DebugLink = object
sys.modules["trezorlib.transport"].Timeout = Exception
sys.modules["trezorlib.transport.udp"].UdpTransport = object
sys.modules["trezorlib.exceptions"].Cancelled = Exception
sys.modules["trezorlib.exceptions"].TrezorFailure = Exception
sys.modules["trezorlib.exceptions"].UnexpectedMessageError = Exception
sys.modules["trezorlib.protocol_v1"].TrezorClientV1 = object
sys.modules["trezorlib.thp.pairing"].default_pairing_flow = lambda *a, **kw: None

spec = importlib.util.spec_from_file_location("agent", sys.argv[1])
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
assert agent.LEGACY
poll_s = agent.LEGACY_PRESS_POLL_S
assert poll_s >= 0.02, f"expected LEGACY_PRESS_POLL_S >= 0.02, got {poll_s}"

FRAME_PROMPT = b"\\x22" * 1024
FRAME_IDLE = b"\\x00" * 1024

def run_trace(mode):
    now = [0.0]
    events = []
    agent.time.monotonic = lambda: now[0]
    def fake_sleep(dt):
        events.append(("sleep", dt))
        now[0] += dt
    agent.time.sleep = fake_sleep

    rt = agent.EmulatorRuntime.__new__(agent.EmulatorRuntime)
    rt.wire_lock = threading.Lock()
    rt.debug_lock = threading.Lock()
    rt.button_requests = 2
    rt.answered_button_requests = 1
    rt.last_button_request_code = "PublicKey"
    rt.wire_lock.acquire()
    state = {"frame": FRAME_PROMPT, "decisions": 0}

    class Debug:
        def state(self):
            events.append(("get_state", None))
            return types.SimpleNamespace(layout=state["frame"])
        def press_yes(self, wait=None):
            state["decisions"] += 1
            events.append(("decision", state["decisions"]))
            if mode == "early_return":
                state["frame"] = FRAME_IDLE
                rt.wire_lock.release()
            elif mode == "retry_then_frame_change" and state["decisions"] == 2:
                state["frame"] = FRAME_IDLE
        def press_no(self, wait=None):
            pass

    rt.debug = Debug()
    rt.press("yes")

    # Verify every decision is followed by a sleep >= poll_s before any get_state.
    decision_indices = [i for i, (kind, _) in enumerate(events) if kind == "decision"]
    after_each = []
    for idx in decision_indices:
        slept = 0.0
        saw_get_state = False
        for kind, val in events[idx + 1 :]:
            if kind == "sleep":
                slept += val
            elif kind == "get_state":
                saw_get_state = True
                break
            elif kind == "decision":
                break
        after_each.append({"slept_before_get_state": round(slept, 6), "saw_get_state": saw_get_state})
    return {"decisions": state["decisions"], "after_each": after_each}

early = run_trace("early_return")
retry = run_trace("retry_then_frame_change")
print(json.dumps({"poll_s": poll_s, "early": early, "retry": retry}))
`
    const res = runCommandResult('python3', ['-c', pyScript, agentPath], {
      env: ChildEnv.with({ TREZOR_MODEL: 'T1B1' }),
      timeoutMs: 10_000,
    })
    assert.equal(res.status, 0, res.stderr)
    const parsed: unknown = JSON.parse(res.stdout.trim())
    assert.deepEqual(parsed, {
      poll_s: 0.02,
      early: {
        decisions: 1,
        after_each: [{ slept_before_get_state: 0.02, saw_get_state: true }],
      },
      retry: {
        decisions: 2,
        after_each: [
          { slept_before_get_state: 0.02, saw_get_state: true },
          { slept_before_get_state: 0.02, saw_get_state: true },
        ],
      },
    })
  })

  it('settles through a brief Legacy empty transition to Homescreen and fails closed with stayed-in-transition if stuck', async () => {
    const legacyPrompt1 = layout({
      layout_type: 'Legacy',
      main_component: 'LegacyPrompt',
      all_components: ['LegacyPrompt'],
      button_request_code: 'PublicKey',
      frame: '1:aaaa',
    })
    const legacyPrompt2 = layout({
      layout_type: 'Legacy',
      main_component: 'LegacyPrompt',
      all_components: ['LegacyPrompt'],
      button_request_code: 'PublicKey',
      frame: '2:bbbb',
    })
    const legacyEmpty = layout({
      layout_type: 'Legacy',
      main_component: '',
      all_components: [],
      frame: '2:bbbb',
    })
    const legacyIdle = layout({
      layout_type: 'Legacy',
      main_component: 'Homescreen',
      all_components: ['Homescreen'],
      frame: '2:0000',
    })

    // Brief empty transition after press #2 settles to Homescreen.
    let step = 0
    let postPress2Reads = 0
    const pressesOk: TrezorButton[] = []
    const apiOk: TrezorAgentApi = {
      health: async () => ({ ok: true }),
      features: async () => ({}),
      load: async () => ({ ok: true }),
      publicKey: async () => {
        throw new Error('unused')
      },
      signMessage: async () => {
        throw new Error('unused')
      },
      screen: async () => {
        if (step === 0) {
          return legacyPrompt1
        }
        if (step === 1) {
          return legacyPrompt2
        }
        postPress2Reads += 1
        return postPress2Reads < 3 ? legacyEmpty : legacyIdle
      },
      press: async (button) => {
        pressesOk.push(button)
        step += 1
        return step === 1 ? legacyPrompt2 : legacyEmpty
      },
      screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      cancel: async () => {},
    }
    const okOutcome = await driveTrezorPrompt(apiOk, 'approve', { waitPromptMs: 100, stepTimeoutMs: 200, pollMs: 10 })
    assert.equal(okOutcome.kind, 'decided')
    assert.equal(okOutcome.steps, 2)
    assert.equal(okOutcome.ended.kind, 'idle')
    assert.deepEqual(pressesOk, ['yes', 'yes'])

    // Permanently stuck empty transition after press #2 fails closed with stayed-in-transition detail.
    const { api: stuckApi, presses: stuckPresses } = fakeApi([legacyPrompt1, legacyPrompt2, legacyEmpty])
    const stuckOutcome = await driveTrezorPrompt(stuckApi, 'approve', {
      waitPromptMs: 100,
      stepTimeoutMs: 60,
      pollMs: 10,
    })
    assert.equal(stuckOutcome.kind, 'stopped')
    assert.match(stuckOutcome.detail, /stayed in transition after pressing yes/)
    assert.ok(stuckOutcome.screenshot !== null)
    assert.deepEqual(stuckPresses, ['yes', 'yes'])
  })

  it('agent.py non-legacy press(yes) clears stale warning button_request_code while info and no preserve it', () => {
    const agentPath = join(REPO_ROOT, 'tools/verify/emulators/trezor-image/agent.py')
    const pyScript = `
import importlib.util, json, sys, threading, types

trezorlib = types.ModuleType("trezorlib")
for sub in ("btc", "debuglink", "device", "exceptions", "messages", "models", "protocol_v1", "tools", "transport", "transport.udp", "client", "thp", "thp.pairing"):
    mod = types.ModuleType(f"trezorlib.{sub}")
    sys.modules[f"trezorlib.{sub}"] = mod
    setattr(trezorlib, sub.split(".")[-1], mod)
sys.modules["trezorlib"] = trezorlib
sys.modules["trezorlib.messages"].InputScriptType = type("E", (), {"SPENDADDRESS": 0, "SPENDMULTISIG": 1, "SPENDWITNESS": 2, "SPENDP2SHWITNESS": 3, "SPENDTAPROOT": 4})
sys.modules["trezorlib.tools"].parse_path = lambda p: []
sys.modules["trezorlib.client"].AppManifest = object
sys.modules["trezorlib.client"].TrezorClient = object
sys.modules["trezorlib.client"].get_client = lambda **kw: None
sys.modules["trezorlib.debuglink"].DebugLink = object
sys.modules["trezorlib.transport"].Timeout = Exception
sys.modules["trezorlib.transport.udp"].UdpTransport = object
sys.modules["trezorlib.exceptions"].Cancelled = Exception
sys.modules["trezorlib.exceptions"].TrezorFailure = Exception
sys.modules["trezorlib.exceptions"].UnexpectedMessageError = Exception
sys.modules["trezorlib.protocol_v1"].TrezorClientV1 = object
sys.modules["trezorlib.thp.pairing"].default_pairing_flow = lambda *a, **kw: None

spec = importlib.util.spec_from_file_location("agent", sys.argv[1])
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
assert not agent.LEGACY

class FakeLayout:
    def layout_type(self): return "Eckhart"
    def main_component(self): return "TextScreen"
    def title(self): return "Signing address"
    def subtitle(self): return ""
    def text_content(self): return ""
    def all_components(self): return ["TextScreen", "ActionBar"]
    def page_count(self): return 1

class FakeDebug:
    layout_type = "Eckhart"
    def read_layout(self): return FakeLayout()
    def press_yes(self, wait=False): pass
    def press_no(self, wait=False): pass
    def press_info(self, wait=False): pass

rt = agent.EmulatorRuntime.__new__(agent.EmulatorRuntime)
rt.wire_lock = threading.Lock()
rt.debug_lock = threading.Lock()
rt.debug = FakeDebug()

rt.last_button_request_code = "UnknownDerivationPath"
after_info = rt.press("info")
after_no = rt.press("no")
after_yes = rt.press("yes")
print(json.dumps({
    "after_info": after_info["button_request_code"],
    "after_no": after_no["button_request_code"],
    "after_yes": after_yes["button_request_code"],
}))
`
    const res = runCommandResult('python3', ['-c', pyScript, agentPath], {
      env: ChildEnv.with({ TREZOR_MODEL: 'T3W1' }),
      timeoutMs: 10_000,
    })
    assert.equal(res.status, 0, res.stderr)
    const parsed: unknown = JSON.parse(res.stdout.trim())
    assert.deepEqual(parsed, {
      after_info: 'UnknownDerivationPath',
      after_no: 'UnknownDerivationPath',
      after_yes: null,
    })
  })
})
