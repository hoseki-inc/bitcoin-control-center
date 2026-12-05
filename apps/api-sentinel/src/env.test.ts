import { describe, expect, it, vi } from 'vitest'
import type { Env } from './env'

async function loadEnvWith(values: Record<string, string | undefined>): Promise<Env> {
  vi.resetModules()
  vi.stubEnv('ELECTRUM_HOST', 'electrum.local')
  for (const [name, value] of Object.entries(values)) {
    vi.stubEnv(name, value)
  }
  try {
    const { loadEnv } = await import('./env')
    return loadEnv()
  } finally {
    vi.unstubAllEnvs()
  }
}

describe('loadEnv', () => {
  it('keeps IP-address hosts off and waits for Electrum unless a package opts in', async () => {
    const env = await loadEnvWith({ SENTINEL_ALLOW_IP_HOSTS: undefined, SENTINEL_WAIT_FOR_ELECTRUM: undefined })

    expect(env.SENTINEL_ALLOW_IP_HOSTS).toBe(false)
    expect(env.SENTINEL_WAIT_FOR_ELECTRUM).toBe(true)
  })

  it('reads the package options', async () => {
    const env = await loadEnvWith({ SENTINEL_ALLOW_IP_HOSTS: 'true', SENTINEL_WAIT_FOR_ELECTRUM: 'false' })

    expect(env.SENTINEL_ALLOW_IP_HOSTS).toBe(true)
    expect(env.SENTINEL_WAIT_FOR_ELECTRUM).toBe(false)
  })

  it('refuses values other than true and false', async () => {
    await expect(loadEnvWith({ SENTINEL_ALLOW_IP_HOSTS: 'TRUE' })).rejects.toThrow('SENTINEL_ALLOW_IP_HOSTS')
    await expect(loadEnvWith({ SENTINEL_WAIT_FOR_ELECTRUM: '0' })).rejects.toThrow('SENTINEL_WAIT_FOR_ELECTRUM')
  })

  it('defaults STRIKE_API_URL when unset or blank and strips a trailing slash', async () => {
    expect((await loadEnvWith({ STRIKE_API_URL: undefined })).STRIKE_API_URL).toBe('https://api.strike.me')
    expect((await loadEnvWith({ STRIKE_API_URL: '' })).STRIKE_API_URL).toBe('https://api.strike.me')
    expect((await loadEnvWith({ STRIKE_API_URL: '   ' })).STRIKE_API_URL).toBe('https://api.strike.me')
    expect((await loadEnvWith({ STRIKE_API_URL: ' https://api.strike.me/ ' })).STRIKE_API_URL).toBe(
      'https://api.strike.me',
    )
  })

  it('accepts http loopback STRIKE_API_URL values with a port and strips a trailing slash', async () => {
    expect((await loadEnvWith({ STRIKE_API_URL: 'http://127.0.0.1:4321/' })).STRIKE_API_URL).toBe(
      'http://127.0.0.1:4321',
    )
    expect((await loadEnvWith({ STRIKE_API_URL: 'http://localhost:4321' })).STRIKE_API_URL).toBe(
      'http://localhost:4321',
    )
    expect((await loadEnvWith({ STRIKE_API_URL: 'http://[::1]:4321/' })).STRIKE_API_URL).toBe('http://[::1]:4321')
  })

  it('refuses non-loopback http, other https hosts, and malformed STRIKE_API_URL values', async () => {
    const invalid = [
      'http://example.com',
      'https://evil.example.com',
      'http://api.strike.me',
      'http://127.0.0.1',
      'https://127.0.0.1:4321',
      'https://api.strike.me/v1',
      'https://user:pass@api.strike.me',
      'not-a-url',
    ]
    for (const value of invalid) {
      await expect(loadEnvWith({ STRIKE_API_URL: value })).rejects.toThrow('STRIKE_API_URL')
    }
  })
})
