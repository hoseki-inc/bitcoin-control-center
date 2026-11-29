import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { type FastifyTRPCPluginOptions, fastifyTRPCPlugin } from '@trpc/server/adapters/fastify'
import Fastify, { type FastifyBaseLogger } from 'fastify'
import pino from 'pino'
import { z } from 'zod'
import { type AppContextOptions, createAppContext } from './context'
import { walletDetailLogOptions } from './log_redaction'
import { readRequestAuth } from './modules/auth/request'
import type { TRPCContext } from './modules/trpc/init'
import { type AppRouter, appRouter } from './modules/trpc/router'
import { requestLoggerFactory } from './request_logging'
import { registerCorsPolicy, registerRequestSecurity, trustsProxyHeaders } from './request_security'
import { registerStaticAssets } from './static_assets'

export interface SentinelServer {
  port: number
  /** Every route the server answers on, as `METHOD url`. */
  routes: readonly string[]
  shutdown: () => Promise<void>
}

export interface SentinelServerOptions extends AppContextOptions {
  /** Override the configured port; zero lets the OS allocate and bind a free port. */
  listenPort?: number
  /** Register process SIGTERM/SIGINT handlers. Set false when an embedding host (Electron) owns lifecycle signals. */
  registerSignalHandlers?: boolean
}

// Sentinel listens on a host and port, so Fastify reports a TCP address rather than a socket path.
const BoundAddressSchema = z.object({ port: z.number().int() })

export async function main(
  options: SentinelServerOptions = {},
  // Tests supply a context; the application always uses createAppContext.
  createContext: typeof createAppContext = createAppContext,
): Promise<SentinelServer> {
  const isProduction = process.env['NODE_ENV'] === 'production'
  const level = process.env['LOG_LEVEL'] ?? 'info'
  const logger = pino({
    level,
    ...walletDetailLogOptions(level),
    transport: !isProduction ? { target: 'pino-pretty' } : undefined,
  })

  // Initialize application context (database, Electrum connection, etc.)
  const ctxResult = await createContext(logger, options)
  if (ctxResult.isErr()) {
    logger.error({ error: ctxResult.unwrapErr().message }, 'Failed to initialize application context')
    throw new Error(ctxResult.unwrapErr().message)
  }
  const appCtx = ctxResult.unwrap()

  const host = appCtx.env.HOST
  const port = options.listenPort ?? appCtx.env.PORT

  const fastifyLogger: FastifyBaseLogger = logger.child({ module: 'fastify' })
  const server = Fastify({
    loggerInstance: fastifyLogger,
    childLoggerFactory: requestLoggerFactory,
    forceCloseConnections: 'idle',
  })
  const routes: string[] = []
  server.addHook('onRoute', ({ method, url }) => {
    for (const verb of [method].flat()) {
      routes.push(`${verb} ${url}`)
    }
  })

  registerRequestSecurity(server, appCtx.env.SENTINEL_ALLOWED_HOSTS, isProduction, appCtx.env.SENTINEL_ALLOW_IP_HOSTS)

  await registerCorsPolicy(server, isProduction)

  // Health check
  server.get('/health', async () => ({ status: 'ok' }))

  // tRPC
  const trustProxy = trustsProxyHeaders(appCtx.env.SENTINEL_ALLOWED_HOSTS)
  await server.register(fastifyTRPCPlugin, {
    prefix: '/trpc',
    trpcOptions: {
      router: appRouter,
      // One procedure per request, so a sign-in can never carry another route along with it.
      batching: { enabled: false },
      createContext: async ({ req, res }): Promise<TRPCContext> => ({
        app: appCtx,
        request: readRequestAuth(req, res, trustProxy),
      }),
    } satisfies FastifyTRPCPluginOptions<AppRouter>['trpcOptions'],
  })

  // Serve Control Center static assets (when bundled in production / Docker)
  const publicDir = join(appCtx.env.APP_DIR, 'public')
  if (existsSync(publicDir)) {
    await registerStaticAssets(server, publicDir)
    logger.info({ publicDir }, 'Serving static web UI')
  }

  // Start listening
  let snapshotTimer: ReturnType<typeof setInterval> | undefined
  let boundPort: number
  try {
    await server.listen({ host, port })
    // Report the port actually bound, which differs from the request when it is zero.
    boundPort = parseUnknown(BoundAddressSchema, server.addresses()[0]).expect(
      'Sentinel is not listening on a TCP port',
    ).port
  } catch (error) {
    appCtx.stopElectrum()
    appCtx.database.$client.close()
    await server.close()
    throw error
  }
  // Sentinel's own address helps diagnose an unreachable UI, so it isn't logged as a hidden `host`.
  logger.info({ listenHost: host, port: boundPort }, 'api-sentinel is running')

  // Record initial balance snapshots, then every 15 minutes
  let snapshotInFlight = false
  let shuttingDown = false
  const runSnapshotPass = (): void => {
    if (snapshotInFlight || shuttingDown) {
      return
    }
    snapshotInFlight = true
    void (async (): Promise<void> => {
      try {
        const result = await appCtx.controlCenterService.recordAllSnapshots()
        if (result.isErr()) {
          logger.warn('Balance snapshot pass failed')
        }
      } catch {
        logger.warn('Balance snapshot pass failed')
      } finally {
        snapshotInFlight = false
      }
    })()
  }
  runSnapshotPass()
  snapshotTimer = setInterval(runSnapshotPass, 15 * 60 * 1000)
  appCtx.releaseCheckService.start()

  let shutdownPromise: Promise<void> | null = null
  const onSignal = (): void => {
    void shutdown()
  }
  const runShutdown = async (): Promise<void> => {
    shuttingDown = true
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
    logger.info('Starting graceful shutdown')

    clearInterval(snapshotTimer)
    const releaseCheckStopped = appCtx.releaseCheckService.stop()

    try {
      await server.close()
    } catch (err) {
      logger.error({ err }, 'Error closing Fastify')
    }

    await releaseCheckStopped
    appCtx.stopElectrum()
    appCtx.database.$client.close()

    logger.info('Shutdown complete')
  }
  const shutdown = async (): Promise<void> => {
    shutdownPromise ??= runShutdown()
    await shutdownPromise
  }

  if (options.registerSignalHandlers !== false) {
    process.once('SIGTERM', onSignal)
    process.once('SIGINT', onSignal)
  }

  return { port: boundPort, routes, shutdown }
}
