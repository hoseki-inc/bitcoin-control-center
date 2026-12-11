import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

type SpawnTor = (command: string, args: string[], options: SpawnOptions) => ChildProcess

export interface TorStatus {
  state: 'stopped' | 'starting' | 'ready' | 'failed'
  message?: string
  /** Tor's own bootstrap percentage while starting. It marks phases, not elapsed time. */
  progress?: number
  /** Counts start attempts, so callers can tell a new failure from an earlier one. */
  attempt?: number
  /** True once Tor has bound its local loopback SOCKS listener. */
  socksReady?: boolean
  diagnostics?: { events: string[]; exitCode: number | null; signal: NodeJS.Signals | null }
}

export class TorManager {
  private child: ChildProcess | null = null
  private status: TorStatus = { state: 'stopped' }
  private starting: Promise<TorStatus> | null = null
  private finishStart: (() => void) | null = null
  private stopping: Promise<void> | null = null
  private stopped = false
  private attempts = 0

  // Tor chooses a free loopback port when it starts, so no other program can
  // claim the port between selection and binding.
  private socksPort: number | null = null
  private socksBound = false

  private readonly appDataDir: string
  private readonly binaryPath: string
  private readonly bootstrapTimeout: number
  private readonly spawnProcess: SpawnTor
  private readonly ownerPid: number

  public constructor(
    appDataDir: string,
    binaryPath: string,
    bootstrapTimeout = 120_000,
    spawnProcess: SpawnTor = spawn,
    ownerPid = process.pid,
  ) {
    this.appDataDir = appDataDir
    this.binaryPath = binaryPath
    this.bootstrapTimeout = bootstrapTimeout
    this.spawnProcess = spawnProcess
    this.ownerPid = ownerPid
  }

  public getStatus(): TorStatus {
    const status: TorStatus = { ...this.status, attempt: this.attempts }
    if (this.socksBound) {
      status.socksReady = true
    }
    return status
  }

  public getSocksProxy(): { host: string; port: number } | null {
    return this.status.state === 'ready' && this.socksPort !== null ? { host: '127.0.0.1', port: this.socksPort } : null
  }

  public async waitUntilSettled(): Promise<TorStatus> {
    if (this.starting) {
      return this.starting
    }
    return this.getStatus()
  }

  public async start(): Promise<TorStatus> {
    if (this.stopped || this.status.state === 'ready') {
      return Promise.resolve(this.getStatus())
    }
    if (this.starting) {
      return this.starting
    }
    // Report the start immediately so a caller polling status never sees a stale failure.
    this.attempts += 1
    this.socksBound = false
    this.status = { state: 'starting', progress: 0 }
    this.starting = this.launch().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async launch(): Promise<TorStatus> {
    await this.terminateChild()
    if (this.stopped) {
      return this.getStatus()
    }
    this.socksBound = false
    this.status = { state: 'starting', progress: 0 }
    const dataDir = path.join(this.appDataDir, 'tor-data')
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      if (!fs.existsSync(this.binaryPath)) {
        this.status = { state: 'failed', message: 'Bundled Tor is missing. Reinstall the desktop app to use Tor.' }
        return this.getStatus()
      }
      this.child = this.spawnProcess(
        this.binaryPath,
        [
          '--SocksPort',
          '127.0.0.1:auto',
          '--DataDirectory',
          dataDir,
          // A saved dormant client would wait for traffic we withhold until bootstrap.
          '--DormantCanceledByStartup',
          '1',
          '--GeoIPFile',
          '',
          '--GeoIPv6File',
          '',
          '--Log',
          'notice stdout',
          // Exit if the app dies without stopping Tor; an orphaned process would keep
          // the data directory locked and prevent Tor from starting on relaunch.
          '__OwningControllerProcess',
          String(this.ownerPid),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch {
      this.status = { state: 'failed', message: 'Tor could not start.' }
      return this.getStatus()
    }
    const child = this.child
    await new Promise<void>((resolve) => {
      // Keep only recognized events. Even notice lines can contain network details.
      const events: string[] = []
      const record = (event: string): void => {
        events.push(event)
        if (events.length > 16) {
          events.shift()
        }
      }
      const monitor = (source: string) => {
        let tail = ''
        return (chunk: Buffer): void => {
          const text = tail + chunk.toString()
          for (const match of text.matchAll(/Bootstrapped (100|\d{1,2})%|\[(warn|err|notice)\]/g)) {
            if (match.index + match[0].length > tail.length) {
              record(match[1] ? `${source} bootstrap ${match[1]}%` : `${source} ${match[2]}`)
            }
          }
          // Allow a token to span chunks without retaining whole lines.
          tail = text.slice(-18)
        }
      }
      let buffer = ''
      let finished = false
      const finish = (): void => {
        if (finished) {
          return
        }
        finished = true
        clearTimeout(timer)
        child.stdout?.off('data', onData)
        this.finishStart = null
        resolve()
      }
      const fail = (message: string): void => {
        if (!this.stopped && this.child === child && this.status.state !== 'failed') {
          this.status = { state: 'failed', message }
        }
        finish()
      }
      const onData = (chunk: Buffer): void => {
        buffer = (buffer + chunk.toString()).slice(-8192)
        const listener = /Opened Socks listener connection \(ready\) on 127\.0\.0\.1:(\d+)/.exec(buffer)
        if (listener && this.child === child) {
          this.socksPort = Number(listener[1])
          this.socksBound = true
        }
        if (/Bootstrapped 100%[^\n]*Done/.test(buffer)) {
          if (this.socksPort === null) {
            fail('Tor did not open its local proxy.')
            return
          }
          this.status = { state: 'ready' }
          finish()
          return
        }
        const reported = [...buffer.matchAll(/Bootstrapped (\d{1,2})%/g)].map((match) => Number(match[1]))
        const progress = Math.max(this.status.progress ?? 0, ...reported)
        if (this.status.state === 'starting' && progress !== this.status.progress) {
          this.status = { state: 'starting', progress }
        }
      }
      const timer = setTimeout(() => {
        fail('Tor could not connect within two minutes.')
      }, this.bootstrapTimeout)
      this.finishStart = finish
      child.stdout?.on('data', onData)
      child.stdout?.on('data', monitor('stdout'))
      child.stderr?.on('data', monitor('stderr'))
      child.once('error', () => {
        fail('Tor could not start.')
      })
      child.once('exit', () => {
        fail('Tor stopped unexpectedly.')
      })
      child.once('close', (exitCode, signal) => {
        if (this.child === child) {
          if (this.status.state === 'failed') {
            this.status.diagnostics = { events, exitCode, signal }
          }
          this.child = null
          this.socksPort = null
        }
      })
    })
    if (this.status.state === 'failed') {
      await this.terminateChild()
    }
    return this.getStatus()
  }

  public async stop(): Promise<void> {
    if (this.stopping) {
      return this.stopping
    }
    this.stopped = true
    this.socksBound = false
    this.status = { state: 'stopped' }
    this.finishStart?.()
    this.stopping = this.terminateChild()
    return this.stopping
  }

  private async terminateChild(): Promise<void> {
    const child = this.child
    if (!child) {
      return
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
      }, 5000)
      child.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      child.kill('SIGTERM')
    })
    if (this.child === child) {
      this.child = null
      this.socksPort = null
    }
  }
}
