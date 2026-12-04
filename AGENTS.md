# Agent guidance

Bitcoin Control Center is a standalone, local-first product. Sentinel is its only backend; do not reintroduce imports or compatibility endpoints for Hoseki Services or `api-armadillo`.

## Product direction

Help people **understand, grow, protect, and eventually use their Bitcoin savings**. This is the preferred framing for product descriptions and future feature planning.

Design around Bitcoin as a long-term savings asset, with accounting and planning that support that use. Keep current capabilities distinct from the broader product mission when describing the app.

## Safety

- Do not commit or push unless the user explicitly asks.
- Do not change the StartOS manifest ID `hoseki-sentinel` or persistent volume `main` without an explicit migration plan.
- Do not log descriptors, exchange credentials, encryption keys, or full external API responses containing secrets.
- Log wallet details and hosts only under the field names Sentinel hides above Debug (`apps/api-sentinel/src/log_redaction.ts`), such as `address`, `txid` or `host`, never inside message strings.
- Lint keeps Sentinel's tRPC routes behind the PIN, but a plain Fastify route skips that check: give it its own PIN check or don't add it.

## Code conventions

- Prefer `Result` values to exceptions for expected failures.

## Product boundary

- Product and API behavior belongs in `apps/api-sentinel`.
- Shared UI and wallet logic belongs in `packages` only when used by Control Center.
- Distribution-specific configuration belongs in `start9`, `desktop`, or `umbrel`.
- New functionality must preserve local storage, auditability, and the absence of an implicit cloud service.
