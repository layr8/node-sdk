# Changelog

All notable changes to `@layr8/sdk`. Format loosely follows [Keep a Changelog](https://keepachangelog.com/); versioning follows [SemVer](https://semver.org/).

This file starts at 0.2.0. Older versions (0.1.x) are recorded only in git history.

## [Unreleased]

## [0.4.13] - 2026-12-14

### Fixed

- **The reconnect loop could end "reconnected" on a dead socket.** When the
  WebSocket died again while the loop was rejoining its Channels, the close
  could not start a new loop (one was still running), and with two or more
  Channels each failed rejoin was swallowed as isolated. The loop then
  emitted `reconnect` and stopped, leaving the client disconnected with
  nothing left to dial again. The loop now checks that the socket is still
  open after the rejoins, and goes round its backoff and dials again when it
  is not. A rejoin whose `phx_join` write throws already rejected the rejoin;
  that is now covered by tests.
- **Heartbeat and ping intervals outlived `close()` after a reconnect that
  dialed more than once.** Each successful dial started new intervals without
  stopping the previous dial's, and `close()` cleared only the latest ones.
  A dial now stops the old intervals first.

## [0.4.12] - 2026-10-27

### Fixed

- **The first message after `joinDid` was dropped as `NoHandler`.** The node
  routes to a DID's Channel as soon as it accepts the join, and `ws` emits
  every frame of one socket read back to back, so a message read together
  with the join reply was dispatched before `joinDid` had installed the DID's
  handlers. A Channel joined with an explicit DID (`joinDid`, or `connect()`
  with `agentDid`) now holds the `message` frames that arrive while its join
  is in flight and replays them in arrival order once the join is complete:
  after the join reply is installed (so the ack mode is the one the join
  negotiated, `dispatch_reply` under `reply_protocol/1`) and, for `joinDid`,
  after the DID's handlers and its entry in the client are in place and
  `joinDid` has resolved, so a handler can send through the returned handle.
  For `joinDid` they are released on a 0 ms timer after it resolves, so a
  consumer test that uses fake timers must advance timers to see the first
  message. The hold is bounded (256 frames). For such a Channel, a held frame
  that cannot be delivered — the join failed, the DID was left first, or the
  hold was full — is reported to the error handler as the new
  `ErrorKind.HeldMessageDropped`, one report per frame, never dropped
  silently. Not covered: `connect()` without `agentDid` joins on the
  placeholder topic `plugins:` and is re-keyed only after the join reply is
  installed, so a message read together with that reply is still dropped
  silently, as before. No API change beyond the new enum member.

## [0.4.11] - 2026-10-16

### Added

- **`context.authorization`: the node's decision for this delivery.** A
  cloud-node that supports it sends the authorization decision it made for
  each routed message:
  `decision`, `reason`, `matched_grant_id` (null when no grant decided it) and
  the sender's admitted `identity_credentials`, each with `expiry`
  `declared` / `none` / `not_read`. It is passed through exactly as sent, in
  the node's snake_case shape, and an absent key stays absent: absent means
  the node made no decision for this delivery, never an allow. Types
  `DeliveryAuthorization` and `DeliveryIdentityCredential` are exported.
  Contract: `layr8/contracts` `cn-plugin-delivery-authorization.md`.

## [0.4.10] - 2026-09-28

### Security

- **The API key no longer leaks through `ConnectionError.reason`.** The
  previous fix (#88) redacted the `url` argument of `ConnectionError`, but the
  SDK passes its own node URL there, which never carries the key — the key is
  added only to the URL handed to the WebSocket. The leak was in the `reason`:
  a failed dial passes the runtime's own error message through, and Bun's
  WebSocket quotes the full dialed URL in it (`WebSocket connection to
  'wss://…?api_key=<key>&vsn=2.0.0' failed: Failed to connect`). So after #88
  the key still reached `err.message` and `err.reason` for every consumer
  running on Bun, including `bun build --compile` binaries. Node's `ws` package
  does not quote the URL, which is why the leak did not show under Node.
  `ConnectionError` now redacts every URL inside its `reason` too (same
  credential rule as `redactUrl`, plus userinfo passwords and bare
  `api_key=…` pairs), and stores the redacted `reason`. The error handed to
  `disconnect` listeners gets the same treatment: if its message carries a
  credential, listeners receive a redacted `ConnectionError` instead.
  `redactUrlsInText` is exported for callers that log runtime messages
  themselves.
- **The API key no longer appears in `ConnectionError.url` or its message
  (#88).** `redactUrl()` strips credential-bearing query parameters and any
  userinfo password (keeping the parameter name, `api_key=REDACTED`), and
  `ConnectionError` stores only the redacted form. `redactUrl` is exported.

### Fixed

- **A tracked frame whose write fails no longer leaves an unhandled rejection
  (#87).** `send` and the join inside the reconnect loop armed a reply timeout
  before writing and rethrew if the write threw, leaving a promise nobody
  awaited; ~15s later its rejection was unhandled, which is fatal on Node >= 15
  and on Bun. Both paths now discard the pending ref before rethrowing.

## [0.4.9] - 2026-09-17

### Added

- **Mediation can act on a DID joined with `joinDid`, not only on the primary.**
  Every step in `mediation.*` takes an optional `did` — `enroll`, `declare`,
  `undeclare`, `collect`, `pickup`, `live`, `status` and `bootstrap` — and
  defaults to the primary DID, so no existing caller changes. A DID that is
  neither the primary nor joined is refused by name rather than sent as the
  primary, because the far end answers a step from the wrong DID exactly as it
  answers a right one. The refusal reaches every step, including `declare` and
  `undeclare`, whose REST write against the node would otherwise succeed; and
  `collect` refuses before it re-injects anything, so a message is never put
  into the node with no acknowledgement able to clear it from the queue.
- **`joinDid({ mediated: true })`** binds both mediation protocols on that
  DID's join and registers the live `delivery` handler for it, so the
  acknowledgement for a push collected on that DID goes out as that DID. The
  two are one flag because either alone fails while reporting success: without
  the protocols the node never routes a push to the channel, and without the
  handler the push is dropped as unhandled. It binds and handles only —
  enrolment stays the caller's `mediation.bootstrap(client, m, { did })`, and
  the caller re-runs it on `client.on("reconnect")`; the automatic re-run
  driven by `cfg.mediator` still covers the primary alone.

## [0.4.8] - 2026-09-17

### Fixed

- **`close()` now leaves the primary DID too.** It sent `phx_leave` only for
  the DIDs joined with `joinDid()`; the primary Channel was never left, so the
  node learned the DID was gone only when it noticed the WebSocket close. The
  Elixir, Go and Python SDKs leave the primary on close, and this SDK now does
  the same: additional DIDs first, then the primary (with its join ref), then
  the WebSocket close. The leaves stay best effort and are not awaited, so a
  node that never replies cannot hold up `close()`.

## [0.4.7] - 2026-09-17

### Fixed

- **`leaveDid()` now actually leaves.** `phx_leave` was sent with a `null`
  join ref. Phoenix acts on a leave only when its join ref matches the one the
  topic was joined with, and drops any other leave without replying, so every
  `leaveDid()` was a silent no-op: the node kept the DID bound, kept
  refreshing its delegated set and kept its name taken until the whole
  WebSocket closed. The leave now carries the topic's join ref.

## [0.4.6] - 2026-09-16

### Fixed

- The check that a pushed `revision` is a JSON integer literal now reads the
  member `JSON.parse` applies. A push that wrote `revision` twice
  (`{"revision":1,"revision":2.0}`) was checked against the first literal and
  applied with the second; one whose member name used escapes
  (`"rev\u0069sion":1.0`) was not found by the check at all and applied. Both
  are now refused.

## [0.4.5] - 2026-09-16

### Added

- **A borrowed child's delegated set is kept current while it is connected.**
  A join that names a `parentDid` now sends `delegation_refresh: true`. When
  the node announces `ephemeral_delegation_refresh/1`, it pushes a
  `delegated_credentials` event with the whole new set whenever the parent's
  grants change. The SDK replaces the reading and the attached credentials for
  that DID in one step, ignores a push whose `revision` is not newer than the
  one it holds, ignores a push that does not parse (and an `unread` push, which
  the node never sends), and emits `delegation` `(did, reading)`. A rejoin
  starts the revision again from the join reply. A push that arrives right
  behind a join reply (even in the same socket read) is held until that join
  has installed its reading, then applied, so it is neither dropped nor
  overwritten by the older join reading. A `revision` must be a JSON integer
  literal: `1.0` is rejected, as the Go, Python and Elixir SDKs reject it.
- `client.supportsEphemeralDelegationRefresh()`, and on `DidHandle`:
  `delegatedCredentials()`, `supportsEphemeralDelegation()` and
  `supportsEphemeralDelegationRefresh()`. `DELEGATION_REFRESH_CAPABILITY` is
  exported.

## [0.4.4] - 2026-09-16

### Added

- **The `trace_context` plaintext header is carried.** A DIDComm message may
  carry a W3C trace context in a top-level `trace_context` object
  (`traceparent`, optional `tracestate`). The SDK used to drop it on parse and
  never wrote it. It is now `Message.traceContext` (type `TraceContext`):
  `parseDIDComm` reads it, `marshalDIDComm` writes it, and `send()` /
  `request()` carry a value the caller sets.
- **A handler's reply joins the request's trace.** The auto-filled reply copies
  the request's `traceContext` unchanged unless the handler set its own, in the
  same place it already defaults `threadId`. The problem report sent for a
  failed handler copies it too.

  A value that is not an object with a string `traceparent` is dropped, never
  an error, and members other than `traceparent` and `tracestate` are not
  forwarded. The SDK does not validate the `traceparent` format. It does not
  yet create a trace context for a new request that has none.

## [0.4.3] - 2026-09-15

### Fixed

- **`signCredential()` fills in `id` and `issuer` when the credential leaves
  them out.** The node's `/api/v1/credentials/sign` requires both keys and
  answers `422 "Invalid credential: missing required fields"` without naming
  the missing one, while the `Credential` type declares both optional — so a
  credential with only `credentialSubject` type-checked and then failed on
  the wire. When either is absent, `null` or empty, the SDK now sends `issuer`
  as the signing DID (`options.issuerDid`, else `client.did` — the same value
  it sends as `issuer_did`) and `id` as a new `urn:uuid:<UUID v4>`. A value
  the caller gives is sent unchanged, and the caller's object is not modified.
  The fields stay optional in the type. The Go, Python and Elixir SDKs make
  the same change.

## [0.4.2] - 2026-09-14

### Fixed

- **`McpPeer.call()` no longer returns `undefined` for a reply it cannot
  read.** A reply body with neither `result` nor `error` — for example a
  server that answers with a bare `CallToolResult` and no JSON-RPC envelope —
  used to resolve `call()`, `callTool()` and `initialize()` to `undefined`,
  which reads as a successful call with an empty answer. It now rejects with
  `McpError` code `-32603` ("peer returned neither result nor error"), and a
  body that is not a JSON object rejects the same way. The Python, Go and
  Elixir SDKs already refused such a reply.

  An `error` object without a numeric `code` and a string `message` is
  treated the same way — rejected as a malformed JSON-RPC error (`-32603`)
  instead of being reported as a peer error with an invented code and an
  empty message.

  A `result` of `null` is still a result and resolves to `null`. A
  well-formed JSON-RPC response behaves exactly as before, so this is a patch:
  the only calls whose outcome changes are the ones that were returning an
  answer nobody read.

## [0.4.1] - 2026-09-10

### Added

- **`Layr8Client.delegatedCredentials()` and
  `Layr8Client.supportsEphemeralDelegation()`.** The reading a join returns
  about a borrowed identity's inherited grants has been on `Channel` since the
  feature shipped — and `Channel` is not exported, so the entry every example
  in this README uses could not reach it. The Go, Python and Elixir SDKs all
  expose it on their client; this was the only one of the four that did not,
  while this package's own source comments referred to the method by name.

  Both, not one: on its own an `undefined` reading is two facts, and
  `supportsEphemeralDelegation()` is what separates "the node looked and sent
  nothing" from "this node never looked". They read the primary Channel — a
  DID hosted through `joinDid()` carries its own.

## [0.4.0] - 2026-09-10

### Changed

- **`Attachment.lastmod_time` is `number | string`, not `string`.** DIDComm v2
  defines the field, in full, as "OPTIONAL. A hint about when the content in
  this attachment was last modified", and states no type — while pinning
  `created_time`/`expires_time` to integer UTC epoch seconds in the same
  document. Both DIF reference implementations carry an integer; a Layr8
  cloud-node has been sending an ISO-8601 string. Typing the field as `string`
  alone was a claim about the wire the wire did not owe us: a sender emitting
  an integer would have handed callers a `number` typed as a `string`, and
  string operations on it fail at runtime with nothing at compile time to warn
  them.

  The value is still passed through untouched, in both directions — this SDK
  does not normalize it. `undefined` means the field was absent; anything else
  is exactly what the peer sent. Narrow with `typeof` before use.

  This widens a field callers read, so a caller that assumed `string` (e.g.
  `att.lastmod_time?.slice(...)`) now fails to compile until it narrows. That
  is the breaking change this minor bump is for.

  This release has to reach callers **before** any sender starts emitting an
  integer, which is why it lands on its own.

### Fixed

- **A borrower that names its own DID can connect again.** Passing `agentDid`
  and `didSpec.parentDid` together — the way a caller supplies the whole
  borrower DID, reported on the wire as `childNameSource: "client"` — sent
  `storage: "persistent"`, and the node refuses every such join with
  `plugin.child.storage-not-ephemeral`. Only a temporary identity may borrow
  authority. The rule that a fixed `agentDid` means a persistent twin ran
  before `didSpec` was merged and `parentDid` carries no `storage` key of its
  own, so nothing overrode it. Naming a parent now settles the storage mode
  instead: a borrower's DID is fixed by construction, `<parent>:<segment>`,
  whether the caller wrote that name or this library derived it, so `agentDid`
  measures nothing about how long the twin should live. Released 0.3.0 is
  affected; the derived path (`parentDid` alone) was always correct.

  An explicit `didSpec.storage` is still sent as written and is not corrected
  here, so a caller that declares `persistent` alongside a parent reads a
  refusal quoting the value it actually sent.

## [0.3.0] - 2026-09-09

### Added

- **A DID that names a parent is now named beneath that parent, and this SDK
  derives the name.** Pass `didSpec.parentDid` and leave `agentDid` empty, and
  the client joins as `<parentDid>:<segment>` — twelve characters of Crockford
  base32, generated once when the configuration is resolved, so a reconnect
  returns under the same DID.

  **This is a breaking change for a caller that already passes `parentDid`
  with a DID of its own choosing.** The cloud-node now refuses such a join
  with `plugin.child.not-beneath-parent`, and this client throws before the
  join is written, naming the DID it expected. `parentDid` shipped days ago
  and no released caller sets it, so there is no compatibility window.

  **The reason the shape is fixed:** a cloud-node API key restricts which DIDs
  it may bind, and an entry is either an exact DID or a prefix with a trailing
  `*`. While a borrower's name was unrelated to its parent — and generated per
  connection — no entry could be written for it in advance, so the only key
  that admitted a borrower was one with *no restrictions at all*, which admits
  every DID on the node. Named beneath its parent, one key carrying the parent
  and `didNamespaceOf(parent)` admits the parent and its borrowers and nothing
  else.

  New exports: `didNamespaceOf`, `isBeneathParent`, `resolveBorrowerDid`,
  `randomChildSegment`, `CHILD_SEGMENT_LENGTH`.

  `didSpec.childNameSource` is sent alongside `parentDid` — `"sdk"` when this
  library generated the segment, `"client"` when the caller supplied the whole
  DID, and the key is **absent** when neither applies. A generated name and a
  hand-built one that conforms are otherwise identical bytes, so without it a
  malformed borrower DID could not be told apart as this library's defect from
  a caller's typo.

- **A join can name the parent whose authority its DID borrows.**
  `DidSpec.parentDid` is optional and is sent only when set, so a join that
  names no parent puts exactly the payload on the wire it did before. The
  cloud-node refuses a parent that is not a persistent identity it hosts, and
  the three refusals are distinguishable on the wire:
  `plugin.parent.not-persistent`, `plugin.parent.not-found`,
  `plugin.parent.not-hosted-here`.

- **The join reply carries the credentials the node signed for this DID.**
  `Channel.delegatedCredentials()` returns a `DelegatedCredentialsReading` —
  `{ status, credentials }` — with one entry per grant the named parent holds.
  The node signs them at join, narrowed to no more than the parent carries and
  citing it in `credentialSubject.delegation.parentCapability`. When
  `attachGrants` is on they are attached to outbound messages automatically;
  there is nothing to wire up.

  **There is nothing to select, and no field for selecting one.**
  `DidSpec.parentRole` was removed before it was ever released, and a node
  refuses a join that still carries it rather than ignoring it: a client that
  believes it asked for one role while borrowing everything is a client
  nothing would ever correct.

  **Five readings, kept apart, and `status` is why the value is an object.**

  | `delegatedCredentials()` | `supportsEphemeralDelegation()` | Meaning |
  |---|---|---|
  | `undefined` | `true` | the join named no parent |
  | `{status: "complete", credentials: []}` | `true` | the parent's wallet was **read** and it grants nothing |
  | `{status: "complete", credentials: [...]}` | `true` | read, and here is all of it |
  | `{status: "partial", credentials: [...]}` | `true` | read, and some of it could not be delegated — there is more you did not get |
  | `{status: "unread", credentials: []}` | `true` | the wallet could **not** be read; the `[]` measures nothing |
  | `undefined` | `false` | the node never looked |

  Coalescing any pair of those reports something nobody measured. Read
  `status` before `credentials`; `?.credentials ?? []` turns four of the six
  rows into the second, which is the only one that is a measurement.

  A reading arrives on **every** join and rejoin, including one that carries no
  reading at all — that clears whatever the previous join seeded, because the
  node mints a fresh set per join and the previous set names a DID document a
  rejoin may have replaced.

  **The credential exists nowhere but the join reply.** The node stores nothing
  about it, so no endpoint will hand it back; rejoin to be issued a new one. It
  carries no `credentialStatus` and is not individually revocable — authority
  is withdrawn by revoking or expiring the parent.

### Fixed

- **A fixed identity defaults to a persistent twin.** `didSpec.storage`
  defaulted to `"ephemeral"` for every client, including one with a fixed
  `agentDid` (config or `LAYR8_AGENT_DID`). Since cloud-node 4.19.3x
  (2026-09-08) an ephemeral twin is reclaimed the moment it disconnects, and
  everything stored on the twin — its mediator declaration above all — dies
  with it: messages sent to the agent while it was offline were dropped at the
  node instead of queued by its mediator, with no problem-report. A fixed
  `agentDid` now defaults to `"persistent"`; a node-assigned per-session DID
  still defaults to `"ephemeral"`; an explicit `didSpec.storage` still wins.
  No API change.


## [0.2.7] - 2026-09-04

### Fixed

- **Mediation now binds both protocols at join.** A mediated client bound only
  `messagepickup/3.0` (via the delivery handler) and relied on the cloud-node
  negotiating `reply_protocol/1` to deliver the `coordinate-mediation/3.0`
  mediate-grant. Against a node that does not negotiate it, the grant reply was
  dropped and enrolment timed out. `connect()` now also subscribes to
  `coordinate-mediation/3.0` when a mediator is configured (#59).

## [0.2.6] - 2026-09-04

### Added

- **Mediation — store-and-forward through a Space mediator.** An agent that
  is not always connected gives the client a mediator DID (`mediator` /
  `LAYR8_MEDIATOR_DID`) and, on every connect and reconnect, the client
  enrols (`mediate-request`, `recipient-update`), declares the mediator on
  its own node (`PUT /api/v1/dids/:did/mediator`, cloud-node ADR 0005),
  collects everything queued (`delivery-request` → re-injection through the
  node's `/didcomm` → `messages-received`) and turns live delivery on,
  handling the mediator's `delivery` pushes the same way. The SDK never
  decrypts: the mediator holds the original ciphertext and the node verifies
  it on re-injection as a first arrival, so collected messages reach your
  handlers with their original `from`. Each step is exported under the
  `mediation` namespace and returns `{ ok, ... }` rather than throwing.
  New config `mediatorLive`, `didcommUrl` (`LAYR8_MEDIATOR_LIVE`,
  `LAYR8_DIDCOMM_URL`); `client.mediator`, `client.didcommUrl`;
  `ErrorKind.Mediation`; `postDidcomm()`; `RestClient.put/delete`.

## [0.2.5] - 2026-08-21

### Added

- `identityAttachment(credentialJws)` — a first-class way to attach an
  **identity credential** (a credential about who the sender is, with no
  `credentialSubject.scope`) so it reaches the cloud-node's
  `sender_credentials` policy input, where a grant's `senderCredentials`
  requirement can see it. It builds the attachment; **the caller names the
  credential**. The SDK does not choose: the requirement being satisfied lives
  in the recipient's grant and never reaches the sender, so automatic selection
  could only mean "attach everything the holder has", which is a disclosure
  decision, not a convenience. Throws on anything that is not a compact JWS,
  and on a credential that carries a scope — that is a grant, and attached this
  way it would be routed as one and satisfy nothing.
- `isIdentityAttachment(attachment)`, the same test applied to an attachment
  already on a message.

### Changed

- Caller-supplied attachments still displace the wallet, with one narrowing:
  when they are **all** identity credentials, the wallet's grants are appended
  after them instead. Saying who you are must not stop you saying what you may
  do — under the old rule it did, and the node's denial then read "no grant
  covers this call". Anything else a caller attaches behaves exactly as before.

## [0.2.4] - 2026-08-10

### Changed

- Internal references removed from the shipped package. The comments in
  `wallet.ts` and `space-watch.ts` — and therefore the `.d.ts` files and the
  README inside the published tarball — cited a path on a developer's laptop, a
  link to a private repository, private repo file paths, internal tracker IDs
  and the internal policy engine's rule files. `0.2.3` and earlier carry them on
  npm; this is the first release that does not.

  Nothing technical was lost: every claim the comments made is still there,
  phrased against the system an external reader can actually see. No behaviour,
  exports or test assertions changed.

## [0.2.3] - 2026-08-10

### Added

- `SpaceWatcher` (`src/space-watch.ts`) — a dual-signal poll/diff/notify
  watcher for "does my MCP tool surface still look the same," so consumers
  (the `mcp` broker, and `layr8` hex's `Layr8.SpaceWatcher` on the Elixir
  side) stop each reimplementing the same loop. Watches a wallet (VG/
  credential set) on a 15s default interval and a resource set (Space
  directory MCP Instance cards) on a 60s default interval, independently:
  each signal is reduced to an order-independent signature
  (`orderIndependentSignature`, sorted/deduped/joined) and diffed against its
  own last-accepted value.

  A fetch error never wipes the retained signature — it's logged via the
  optional `onError` callback and retried next poll, so a transient wallet-
  read or directory failure never reads as "everything disappeared." An
  empty resource result debounces: it's only accepted after two consecutive
  empty polls (ported from the broker's `acceptsDiscovery`), since a
  directory answering with nothing is just as likely to be a keepalive blip
  as a real teardown; growing the set, or shrinking it to a still-non-empty
  set, applies immediately either direction. The wallet signal does **not**
  debounce empty — an empty wallet is a real answer, not a blip. The first
  successful poll per signal seeds the baseline silently (no callback) — a
  cold start is not a change. `refreshWallet()`/`refreshResources()` force an
  immediate out-of-cycle check outside the poll interval.

  Every Layr8 SDK implements the same semantics, so a caller sees a change at
  the same latency regardless of which one it is built on.

- `restTimeoutMs` (default 30s, env `LAYR8_REST_TIMEOUT_MS`) — a deadline on
  **every** credential and presentation call, plus a per-call `timeoutMs` on each
  of them. `grantReadTimeoutMs` bounded the grant read and nothing else:
  `signCredential`, `verifyCredential`, `storeCredential`, `listCredentials`,
  `getCredential`, `signPresentation` and `verifyPresentation` still had no
  deadline at all, and `http.request` has none of its own, so a node that
  accepted the connection and went quiet left those promises pending forever —
  neither resolving nor rejecting, and never letting the caller reach the point
  of deciding to retry.

  The deadline is on socket **inactivity**, not total elapsed time, which is what
  lets it catch a silent connection — and also means the node's own signing time
  counts against it, since nothing flows on the wire while it computes. Hence the
  escape hatch: pass `timeoutMs` on the call you know is slow, or `0` to make
  that one call unbounded. `restTimeoutMs: 0` restores the previous behaviour
  everywhere.

### Fixed

- An out-of-range `grantCacheMs`, `grantReadTimeoutMs` or `restTimeoutMs` passed
  in **config** now falls back to the default, as one from the environment
  already did. The range check sat only on the environment branch, so the
  documented bounds were enforced against operators and not against callers —
  and the caller is where a bad value actually comes from:
  `{ restTimeoutMs: Number(process.env.MY_TIMEOUT) }` is `NaN` when the variable
  is unset, and `NaN` passed straight through, failed every comparison
  downstream, and silently left the calls unbounded.

  Two consequences worth naming, both of them the code finally doing what its
  own documentation said: an explicit `grantReadTimeoutMs: 0` now falls back to
  2s instead of disabling the read deadline (zero was already refused from the
  environment, for the reason that a zero deadline aborts every read before it
  starts), and an explicit `grantCacheMs: NaN` now falls back to 60s instead of
  re-reading the credentials on every message. Defaults and bounds are unchanged.

## [0.2.2] - 2026-08-07

### Added

- **Verifiable Grants are attached to outbound messages** — automatically, on
  every send path (`send`, `request`, and a handler's reply). The cloud-node
  requires a grant for anything its policy does not allow outright, and nothing
  in this SDK attached one: there was no enforcement on outgoing requests because
  there was no *mechanism*. An agent connecting directly, on any protocol other
  than MCP through the broker, sent nothing and was denied with a message that
  names the grant it could not find — which reads as "your grant is
  misconfigured" when the truth is "no credential was ever put on the wire".

  On by default. Opting in would have left every existing agent in exactly that
  state. Turn it off with `attachGrants: false` / `LAYR8_ATTACH_GRANTS=false` and
  compose `attachments` yourself; attachments you supply are never displaced.

- `onGrantMiss` — called when the node denies a message that went out with
  nothing attached, carrying the node's denial code. Also called immediately,
  with `error`, when the grants could not be read at all, and with `capped` when
  more credentials covered a message than fit on one frame. The sender is the
  only party that can tell any of those apart from a misconfigured grant.

  Its argument is the exported `GrantMissInfo`.

- `grantReadTimeoutMs` (default 2s, env `LAYR8_GRANT_READ_TIMEOUT_MS`) — deadline
  on the credential read that precedes a send. `http.request` has no default
  timeout, and this read runs inside the per-channel write chain that keeps
  writes in call order: a node that accepts the connection and never answers
  would otherwise stall every later send on that channel, including sends
  carrying their own attachments that never consult the wallet. A timeout is
  treated as a read failure — the message goes out unattached, `onGrantMiss`
  says so.

- `client.refreshGrants(did?)` — drop the cached grants for a DID, for an agent
  that has just been told it was granted something and should not wait out
  `grantCacheMs`.

- `grantCacheMs` (default 60s, env `LAYR8_GRANT_CACHE_MS`) — how long held grants
  are cached before re-reading.

### Fixed

- Outbound writes keep **call order** even though attaching now puts an `await`
  in front of every one of them. `send(A)` then `send(B)`, with A's credential
  read the slower, previously arrived as `[B, A]`.

- A grant whose scope names a resource by **segment prefix** is now attached.
  The node's policy matches `tables` against `tables/customers` (and not
  against `tables_archive`); this side compared for equality only, so it withheld
  a credential the policy would have honoured — the expensive direction, because
  the failure is a silent denial.

- The cap on attachments per message no longer discards by read order alone. The
  tool named in the message is used to RANK the covering set (never to filter
  it), so a holder with per-tool grants keeps the one that authorises this call
  instead of whichever sixteen the node happened to return first. When the cap
  does bite, `onGrantMiss` says so.

- A denial is still reported after a burst of traffic. The map of messages sent
  unattached was evicted by count, and every message needing no grant took a
  slot — 64 trust-pings between a message and its denial and `onGrantMiss` never
  fired. It is evicted by age now.

- `Config.onGrantMiss` declares `denialCode`. The field was passed at runtime and
  used by the README's own example, but the public type omitted it, so that
  example did not compile. Both declarations are now one exported type, and
  `npm run lint` type-checks `tests/` (`tsconfig.tests.json`) — the gap that let
  the two drift.

## [0.2.1] - 2026-07-21

### Added

- **MCP (Model Context Protocol) over DIDComm** — `Layr8Client.mcp(base?)`. A
  growing set of Layr8 services (Loom is the first) expose an MCP surface as
  DIDComm request/reply: a request of type `${base}/<method>` carrying a
  JSON-RPC 2.0 body, answered by a `${base}/<method>-result` message. The reply
  echoes the request `thread_id`, so `request()` already correlates it; `mcp()`
  removes the boilerplate. Call it BEFORE `connect()` (like `handle()`) — it
  registers the protocol subscription the node needs to deliver `${base}/*`
  replies. `mcp().peer(did)` returns an `McpPeer` with `.call(method, params)`
  (returns the JSON-RPC `result`, throws `McpError` on a JSON-RPC `error`) plus
  `.callTool(name, args)`, `.listTools()`, and `.initialize()` conveniences.
  Exposes `McpBinding`, `McpPeer`, `McpError`, and `DEFAULT_MCP_BASE`.
  Previously every consumer hand-rolled a `send` + result-type-handler +
  body-id-correlation client to talk to these services; now it is two lines.

## [0.2.0] - 2026-05-25

### Added

- **Multi-DID hosting on one WebSocket** (`#35`). `Layr8Client.joinDid(did, opts)` opens an additional Phoenix channel for `did` over the existing WS and returns a `DidHandle` with per-DID `.send` / `.request` / `.sendAck`. `leaveDid(did)` tears it down. `opts.handlers` accepts a per-DID handler map (or `{ fn, manualAck }` entries) that fires first; the client-global registry registered via `handle(...)` is the fallback. Cloud-node needs zero changes — Phoenix natively supports N joins per socket via `channel("plugins:*", Channel)`.
- **`Connection` + `Channel` split**, formerly the `PhoenixChannel` monolith. `Connection` owns the WebSocket, the global ref counter, the pending-reply table (shared across topics), the Phoenix-heartbeat watchdog, the WS-level ping/pong, the reconnect loop, and the topic → `Channel` registry. `Channel` owns one joined `plugins:<did>` topic, joinRef, `phx_join` handshake, and per-topic send/sendFireAndForget/sendAck. Both are exported.
- `joinDid` auto-subscribes to the problem-report protocol, mirroring the same auto-add already done by `connect()` for the primary DID.

### Changed

- Reconnect rejoins every registered Channel after the WebSocket is re-dialed. **Single-DID** rejoin failure propagates to the backoff loop (matches pre-refactor `PhoenixChannel` behaviour so ember and other single-DID consumers don't end up in a silently-broken "reconnected but `Channel.send` throws" state). **Multi-DID** rejoin failures are isolated per Channel — one Instance's transient join failure does not stall the others.
- `Channel.send` / `sendFireAndForget` now also throw `NotConnectedError` when the Channel's most recent rejoin failed (`joined = false`), avoiding silent drops on the wire when the cloud-node has no subscription for the topic.

### Deprecated

- `PhoenixChannel` is retained as a thin facade over `Connection` + `Channel` so existing single-DID consumers and the existing `tests/channel.test.ts` integration tests continue to work unchanged. Slated for removal in a follow-up once consumers and tests are migrated to `Connection` / `Channel` directly.

### Fixed

- `Connection.dialImpl` now closes the previous WebSocket at the start of every dial attempt. Previously, a failed rejoin in the reconnect loop would leak the prior WebSocket — server-side it stayed open, and tests that call `server.close()` would hang waiting for clients to disconnect.

### Tests

- 16 new tests under `tests/multi-did.test.ts` covering `joinDid` lifecycle (before connect, duplicate DID, primary-DID rejection, `leaveDid`, close-tears-down-all), inbound routing by topic (per-DID first, fallback to client-global, override priority, unrelated topic drops), `DidHandle.send` (writes to its own topic, stamps `from`), and three reconnect scenarios (rejoin every Channel after WS drops, isolated rejoin failure in multi-DID, single-DID rejoin failure retries the backoff loop).
- 3 small test-bug fixes in `tests/client.test.ts` where the wrong topic literal (`plugin:lobby`, singular and incorrect) was masked by the old monolith's lack of topic routing. Updated to `plugins:<agentDid>` to match production.

[0.4.13]: https://github.com/layr8/node-sdk/releases/tag/v0.4.13
[0.4.12]: https://github.com/layr8/node-sdk/releases/tag/v0.4.12
[0.4.11]: https://github.com/layr8/node-sdk/releases/tag/v0.4.11
[0.4.10]: https://github.com/layr8/node-sdk/releases/tag/v0.4.10
[0.4.9]: https://github.com/layr8/node-sdk/releases/tag/v0.4.9
[0.4.8]: https://github.com/layr8/node-sdk/releases/tag/v0.4.8
[0.4.7]: https://github.com/layr8/node-sdk/releases/tag/v0.4.7
[0.4.6]: https://github.com/layr8/node-sdk/releases/tag/v0.4.6
[0.4.5]: https://github.com/layr8/node-sdk/releases/tag/v0.4.5
[0.4.4]: https://github.com/layr8/node-sdk/releases/tag/v0.4.4
[0.4.3]: https://github.com/layr8/node-sdk/releases/tag/v0.4.3
[0.4.0]: https://github.com/layr8/node-sdk/releases/tag/v0.4.0
[0.3.0]: https://github.com/layr8/node-sdk/releases/tag/v0.3.0
[0.2.7]: https://github.com/layr8/node-sdk/releases/tag/v0.2.7
[0.2.6]: https://github.com/layr8/node-sdk/releases/tag/v0.2.6
[0.2.5]: https://github.com/layr8/node-sdk/releases/tag/v0.2.5
[0.2.4]: https://github.com/layr8/node-sdk/releases/tag/v0.2.4
[0.2.3]: https://github.com/layr8/node-sdk/releases/tag/v0.2.3
[0.2.2]: https://github.com/layr8/node-sdk/releases/tag/v0.2.2
[0.2.1]: https://github.com/layr8/node-sdk/releases/tag/v0.2.1
[0.2.0]: https://github.com/layr8/node-sdk/releases/tag/v0.2.0
