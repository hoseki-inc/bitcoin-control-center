import { type ParseArgsConfig, parseArgs } from 'node:util'

// The only module in tools/verify that reads the command line (lint enforces it). Parsing is strict: an unknown or
// retired flag, a flag without its value and an extra word are all refused, so a mistyped command stops instead of
// acting on the wrong run or recording the wrong thing. Flags may come anywhere; `--run=ID` works too.

type Options = NonNullable<ParseArgsConfig['options']>
type Strict<T extends Options> = { options: T; strict: true; allowPositionals: true }

/** What `--help` prints. Every flag needs a description, so a new flag can't ship undocumented. */
export interface Help<T extends Options> {
  usage: string
  flags: { readonly [K in keyof T]: string }
}

/** The `--help` text: the usage line, then one line per flag. */
export function formatHelp<T extends Options>(options: T, help: Help<T>): string {
  const rows = Object.entries(options).map(([name, option]) => ({
    flag: `--${name}${option.type === 'string' ? ' <value>' : ''}`,
    text: String(help.flags[name]),
  }))
  const width = Math.max(0, ...rows.map(({ flag }) => flag.length))
  return [`Usage: ${help.usage}`, '', ...rows.map(({ flag, text }) => `  ${flag.padEnd(width)}  ${text}`)].join('\n')
}

export function readArgs<T extends Options>(
  options: T,
  help: Help<T>,
  positionals = 0,
): ReturnType<typeof parseArgs<Strict<T>>> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(formatHelp(options, help))
    return process.exit(0)
  }
  try {
    const parsed = parseArgs({ args: argv, options, strict: true, allowPositionals: true })
    if (parsed.positionals.length > positionals) {
      throw new Error(`Unexpected argument: ${parsed.positionals.slice(positionals).join(' ')}`)
    }
    return parsed
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return process.exit(2)
  }
}
