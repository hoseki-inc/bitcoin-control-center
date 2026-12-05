import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'

const DEFAULT_STRIKE_API_URL = 'https://api.strike.me'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function parseStrikeApiUrl(raw: string, ctx: z.RefinementCtx): string {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return DEFAULT_STRIKE_API_URL
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    ctx.addIssue({ code: 'custom', message: 'STRIKE_API_URL must be https://api.strike.me or an http loopback URL' })
    return z.NEVER
  }
  const hasOnlyRootPath = parsed.pathname === '' || parsed.pathname === '/'
  const hasNoExtras = parsed.username === '' && parsed.password === '' && parsed.search === '' && parsed.hash === ''
  const isProductionOrigin =
    parsed.protocol === 'https:' &&
    parsed.hostname === 'api.strike.me' &&
    parsed.port === '' &&
    hasOnlyRootPath &&
    hasNoExtras
  const port = Number(parsed.port)
  const isLoopback =
    parsed.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(parsed.hostname) &&
    parsed.port !== '' &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65_535 &&
    hasOnlyRootPath &&
    hasNoExtras
  if (!isProductionOrigin && !isLoopback) {
    ctx.addIssue({
      code: 'custom',
      message: 'STRIKE_API_URL must be https://api.strike.me or an http loopback URL with a port',
    })
    return z.NEVER
  }
  return parsed.origin
}

const EnvSchema = z.object({
  /** Host to bind the server to. Defaults to 'localhost'. */
  HOST: z.string().default('localhost'),
  /** Port number. Defaults to 3400. */
  PORT: z.coerce.number().int().positive().default(3400),

  /** Electrum server host. Required. */
  ELECTRUM_HOST: z.string(),
  /** Electrum server port. Defaults to 50001. */
  ELECTRUM_PORT: z.coerce.number().int().positive().default(50001),
  /** Electrum connection protocol. Defaults to 'tcp'. */
  ELECTRUM_PROTOCOL: z.enum(['tcp', 'ssl']).default('tcp'),

  /** Bitcoin network. Defaults to 'mainnet'. */
  BITCOIN_NETWORK: z.enum(['mainnet', 'testnet']).default('mainnet'),

  /** Directory to store the SQLite database and generated files. Defaults to './data'. */
  DATA_DIR: z.string().default('./data'),

  /** Directory containing bundled public assets. Defaults to the process working directory. */
  APP_DIR: z.string().default(process.cwd()),

  /** Primary mempool URL; statement quotes can fall back to public mempool.space. */
  MEMPOOL_API_URL: z.string().default('https://mempool.space'),

  /** Strike API base URL. Defaults to https://api.strike.me; verify runs point it at a local loopback fake. */
  STRIKE_API_URL: z.string().default(DEFAULT_STRIKE_API_URL).transform(parseStrikeApiUrl),

  /** Log level. Defaults to 'info'. */
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  /** Comma-separated hostnames allowed to serve the API. */
  SENTINEL_ALLOWED_HOSTS: z.string().optional(),
  /** Also allow any IP-literal host, for platforms that cannot report their addresses. Defaults to false. */
  SENTINEL_ALLOW_IP_HOSTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** Whether startup fails until Electrum connects. Set false where the server may be unavailable at startup. Defaults to true. */
  SENTINEL_WAIT_FOR_ELECTRUM: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  /** Turns the PIN on for a packaged server: `startos` or `umbrel`. The desktop app passes its own setting. */
  SENTINEL_PIN: z.enum(['startos', 'umbrel']).optional(),

  /** SOCKS proxy host (set by desktop Electron shell when bundled Tor is running). */
  SOCKS_PROXY_HOST: z.string().optional(),
  /** SOCKS proxy port (set by desktop Electron shell when bundled Tor is running). */
  SOCKS_PROXY_PORT: z.coerce.number().int().positive().optional(),
})

export type Env = z.infer<typeof EnvSchema>

let cached: Env | null = null

export function loadEnv(): Env {
  if (cached) {
    return cached
  }
  const env = parseUnknown(EnvSchema, process.env)
  if (env.isErr()) {
    // Fail startup with Zod's own error, which names each bad variable.
    throw env.unwrapErr().cause
  }
  cached = env.unwrap()
  return cached
}
