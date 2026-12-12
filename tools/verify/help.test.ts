import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, onTestFinished } from 'vitest'
import { formatHelp } from './args'
import { ChildEnv, runAsync } from './process'
import { HELPER, REPO_ROOT } from './run'

/** The subcommands the wrapper accepts, read from its own case line. */
function wrapperCommands(): string[] {
  const wrapper = readFileSync(join(REPO_ROOT, HELPER), 'utf8')
  const line = /^\s+([a-z |-]+)\) shift ;;$/m.exec(wrapper)?.[1] ?? ''
  return line.split('|').map((command) => command.trim())
}

it('prints one described line per flag', () => {
  const text = formatHelp(
    { run: { type: 'string' }, keep: { type: 'boolean' } },
    { usage: 'x [--run <id>] [--keep]', flags: { run: 'Which run.', keep: 'Leave it up.' } },
  )
  assert.equal(text, 'Usage: x [--run <id>] [--keep]\n\n  --run <value>  Which run.\n  --keep         Leave it up.')
})

describe.concurrent('helpers/verify <command> --help', { timeout: 30_000 }, () => {
  const commands = wrapperCommands()
  it('finds the wrapper commands', () => {
    assert.ok(commands.includes('tor-history'), commands.join(' '))
    assert.ok(commands.length >= 10, commands.join(' '))
  })
  it.each(commands)('%s explains every flag and exits 0', async (command) => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-help-'))
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true })
    })
    const result = await runAsync(join(REPO_ROOT, HELPER), [command, '--help'], {
      cwd: REPO_ROOT,
      env: ChildEnv.with({ TMPDIR: dir }),
    })
    assert.equal(result.code, 0, result.stderr)
    const [usage = '', blank, ...flags] = result.stdout.trimEnd().split('\n')
    assert.match(usage, new RegExp(`^Usage: .*\\b${command}\\b`))
    assert.equal(blank, '')
    assert.ok(flags.length > 0)
    for (const line of flags) {
      assert.match(line, /^ {2}--[a-z-]+(?: <value>)?\s{2,}\S.*\.$/, line)
    }
  })
})
