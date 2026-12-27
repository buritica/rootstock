/**
 * `@buritica/rootstock/source/push`: the HOLDER's half of the push door. A
 * holder reads a source only it can reach (a person's machine, a local
 * store) and gives it to an app: it sends its complete listing (the
 * manifest), then pushes the records the app lacks, and the app answers its
 * reconcile counts and a verdict per record. The app's half is `receivePush` and `receiveManifest` in
 * `@buritica/rootstock/source`. This half loads nothing from the platform
 * layer, so a holder whose own state is not Postgres can use it:
 * `createPushClient` keeps no state, and `runHolder` keeps its in a store the
 * holder gives it.
 *
 * NEITHER CLIENT CALL EVER THROWS. A push runs inside a holder's write path or
 * tick, where the app being slow, down or misconfigured must cost the caller
 * a degraded answer, never an exception. Every failure comes back as
 * `{ok: false, kind, reason}`, and `kind` says what the holder may do next:
 *
 *   - `"unknown"`: the request timed out. The app's push is synchronous and
 *     keeps writing after the holder hangs up, so it probably landed;
 *     re-pushing a landed record answers `unchanged`, and the next manifest's
 *     `stale` list names whatever truly did not. A manifest that timed out
 *     may have archived; sending the same complete listing again is
 *     idempotent. Not a failure to page on.
 *   - `"unreachable"`: no answer at all (a refused connection, DNS, a reset).
 *   - `"refused"`: the app answered with an error status (`httpStatus`):
 *     400 a malformed envelope, 413 over a ceiling, 401 a bad token, 503 a
 *     misconfigured app. Retrying the same payload cannot fix a 400 or 413.
 *   - `"invalid"`: a 2xx whose body is not the contract's shape. The app is
 *     another service; a wrong shape is a failure, never read optimistically.
 *   - `"rejected"`: refused locally, before any request (a batch over the
 *     ceilings, `emptied` with entries, a `baseUrl` that does not parse, a
 *     payload that does not serialize). Sending it again cannot help.
 *
 * BATCHING IS THE CALLER'S. A batch over the ceilings is refused locally
 * rather than spending a round trip to be told 413, but it is not split: only
 * the caller knows what to do with a partial result. `batchRecords` splits a
 * list for a caller that wants it split, and `runHolder` does it for you.
 *
 * THE MANIFEST IS ALL OR NOTHING. It is the one message that archives: a
 * holder sends its complete listing or nothing (a failed or partial read
 * sends nothing), and `emptied: true` only, and on every tick, while the
 * source is legitimately empty.
 */
export * from "./client.ts";
export * from "./holder.ts";
