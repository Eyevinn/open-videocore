// Shared types for the Encore auto-scaler.
//
// The scaler is an Encore-compatible proxy: callers speak the same
// /encoreJobs REST API they would speak to a single Encore instance, but
// submissions are buffered in a Valkey list and dispatched to a pool of
// Encore OSC instances that the scaler spawns and tears down on demand.
//
// Contract sources verified before writing (per CLAUDE.md rule 7):
//   - @osaas/client-core lib/core.d.ts:
//       createInstance(context, serviceId, token, body): Promise<any>
//       removeInstance(context, serviceId, name, token): Promise<void>
//       waitForInstanceReady(serviceId, name, ctx): Promise<void>
//     The returned instance object exposes `url` and `name` (see the
//     ServiceInstance typedef + instanceUrl() in src/routes/provision.ts).
//   - Context.getServiceAccessToken(serviceId): Promise<string>
//     (@osaas/client-core lib/context.d.ts:25)
//   - Encore serviceId is 'encore' (src/services/stack.ts:25,
//     src/routes/provision.ts:343-355).
//   - Encore REST payload shape: src/pipeline/encore-client.ts toEncorePayload().

// S3/MinIO credentials passed to each Encore OSC instance at creation time so
// Encore can read source files from the workspace's MinIO bucket. Without these
// Encore resolves s3:// URIs against AWS S3 and gets a 404.
export type EncoreS3Config = {
  // Full URL. The host's second label is the object-store SERVICE the resolved
  // stack was provisioned on (issue #1404) — `minio-minio` for every stack
  // provisioned before #1401, e.g.
  // https://oscaidev-jonas.minio-minio.auto.prod-se.osaas.io — or, when the
  // in-cluster seam mapped it (issue #991), that service's in-cluster address
  // `http://<service>.<object-store-serviceId>.svc.cluster.local:8080`.
  endpoint: string;
  // The object store's access key id FOR THE RESOLVED STACK (issue #1094),
  // produced by resolveEncoreS3Config from that stack's stored config — per
  // stack, no longer a deployment-wide root user. A stack provisioned before
  // #1094 still resolves to the legacy root user until #1096 migrates it.
  accessKeyId: string;
  // SECRET. Handed to the OSC secret store (saveSecret) by the spawn path and
  // nowhere else: the spawned instance's create body carries only the resulting
  // `{{secrets.<name>}}` reference (instance-pool.ts
  // encoreS3CreateBodyFields, #1287) — never a log line, never an API response.
  secretAccessKey: string;
  region?: string;      // S3 region string — MinIO ignores it but Encore requires a value
  // Name of an OSC secret, scoped to serviceId 'encore', that ALREADY HOLDS
  // `secretAccessKey` because the provisioning path minted it for this stack
  // (src/routes/provision.ts applies encoreCredentialMapping(objectStoreCreds,
  // OBJECT_STORE) under `${stackName}.${purpose}`). Set by
  // resolveEncoreS3Config (src/services/encore-s3-config.ts) only for the
  // per-stack credential, which is exactly the case provisioning mints for.
  //
  // When set, the spawn path REFERENCES this name and does not call saveSecret:
  // OSC service secrets are write-once with no update path and no read-back
  // (ADR-002-credential-storage.md, "Service secrets are write-once, never
  // read-back" / "Rotation = new secret name + reprovision. There is no
  // in-place secret update."), and the pinned SDK exposes only a bare POST
  // (@osaas/client-core lib/core.d.ts:154 `saveSecret`, lib/core.js:355-369),
  // so re-POSTing an existing name is not a supported upsert.
  secretAccessKeyRef?: string;
};

// A job reconcile() observed as silently dropped from an Encore instance's live
// QUEUED/IN_PROGRESS set with no completion callback (issue #449/#704).
//   - encoreJobId: our externalId (the id onDispatched/onJobsDropped resolve by).
//   - reason:      Encore's OWN terminal failure text when reconcile() could
//                  recover it from the job's FAILED encoreJob document (`message`),
//                  else undefined — meaning Encore reported no cause (the genuine
//                  gone-from-active-set case). main.ts surfaces `reason` when set
//                  and reserves the generic wording only for the undefined case.
export type DroppedJob = {
  encoreJobId: string;
  reason?: string;
};

// #1071: the last scale-up for a workspace that could not create an instance.
//
// spawnInstance() retries transient OSC errors and then throws; before this the
// throw was only ever logged, so GET /scaler/status could not tell "the pool is
// at maxInstances" apart from "OSC is refusing to create the instance" — both
// present as a pool that stops growing with jobs still queued. One record per
// WORKSPACE, not per instance: the thing that failed is the workspace's
// scale-up, and there is no instance to hang it off.
//   - at:                  epoch ms the failure was recorded.
//   - attempts:            TOTAL createInstance calls the failed spawn made,
//                          summed over BOTH services it creates — the Encore
//                          instance and its paired callback listener, each with
//                          its own maxAttempts loop. It is NOT the attempt number
//                          of a single loop and may exceed maxAttempts (an Encore
//                          create that succeeded on try 2 followed by three failed
//                          listener creates reports 5). Read it as "how much work
//                          this spawn burned before giving up".
//   - consecutiveFailures: how many spawns in a row have failed, carried
//                          forward across records and reset by a success, so a
//                          transient blip is distinguishable from a scaler that
//                          has been unable to grow for an hour.
//   - message:             the error text, REDACTED (src/encore-scaler/
//                          spawn-failure.ts redactSpawnFailureMessage) — it is
//                          served over HTTP, and OSC error text can echo the
//                          credentials/URLs/token the spawn request carried.
//   - httpCode:            the HTTP status the underlying OSC call failed with,
//                          when it had one (@osaas/client-core reports a non-ok
//                          response as a FetchError carrying `httpCode`; a
//                          transport-level failure carries none, so this is
//                          OPTIONAL — see oscHttpCode in
//                          src/encore-scaler/osc-error.ts). #1286 asked for it
//                          both on the wire (the redacted message strips HTML, so
//                          "504" is no longer reliably readable from it) and as
//                          pool state: the scale-up gate backs the NEXT spawn off
//                          when the last one ended in a gateway timeout, and that
//                          decision has to be made structurally rather than by
//                          re-parsing the message.
export type SpawnFailureRecord = {
  at: number;
  attempts: number;
  consecutiveFailures: number;
  message: string;
  httpCode?: number;
};

export type EncoreScalerConfig = {
  workspaceId: string;
  maxInstances: number;
  // Optional operator-configured job-throughput cap (issue #580): the maximum
  // number of OUTSTANDING jobs (pending in the queue + being dispatched) the
  // deployment will admit at once. Unset => no cap (opt-in; submission behaviour
  // unchanged). Enforced at submit time against the scaler's own Valkey queue /
  // inflight state — NOT a second accounting path (ADR-020 Decision 2 applied to
  // jobs). See src/encore-scaler/job-throughput-cap.ts.
  maxQueuedJobs?: number;
  // Minimum instances to keep warm even when idle (default 0). When >= 1 the
  // scaler pre-warms up to this many instances regardless of pending work.
  minInstances?: number;
  idleTimeoutMs: number; // default 5 * 60 * 1000
  // Bounded wait (ms) for an instance's outbound TLS trust probe to its paired
  // per-instance callback-listener ingress to succeed before that instance is
  // marked eligible for its FIRST job (issue #463). The probe is a real HTTPS
  // request whose failure surfaces a PKIX/handshake/connection error — a
  // race exists between the callback-listener ingress certificate becoming
  // ready/trusted and the instance beginning to process (and fail) its first
  // job. On timeout the instance is quarantined from job assignment rather than
  // dispatched to. Default 60_000; override via ENCORE_CALLBACK_TRUST_TIMEOUT_MS.
  callbackTrustTimeoutMs?: number;
  // Per-REQUEST bound (ms) for a single callback-trust probe HTTP request
  // (issue #1171). Distinct from callbackTrustTimeoutMs, which is the
  // cross-tick bounded WAIT: before this existed the 60s wait value doubled as
  // the per-request AbortSignal window, so one hung probe could hold a tick —
  // and therefore instance readiness and job assignment — for a full minute.
  // Default DEFAULT_PROBE_REQUEST_TIMEOUT_MS (5_000); override via
  // ENCORE_CALLBACK_PROBE_TIMEOUT_MS.
  callbackProbeRequestTimeoutMs?: number;
  // #708: grace window (ms) during which reconcile() will NOT re-raise a job as
  // silently dropped if the callback poller recorded its completion very
  // recently (keys.jobCompletionSeen). Closes the narrow race where reconcile
  // diffs the active set AFTER Encore drops the finished job but BEFORE the
  // poller has decremented record.activeJobs (observed ~4.4s in production).
  // Default DEFAULT_RECONCILE_GRACE_MS (10_000); override via
  // ENCORE_RECONCILE_GRACE_MS.
  reconcileGraceMs?: number;
  // #778: how often (ms) the tick sweeps OSC for scaler-owned Encore instances
  // that have NO pool record at all — instances orphaned by a spawn that died
  // between createInstance and the pool write, a wiped Valkey, or a deleted
  // deployment. Nothing else can ever tear those down: every teardown path
  // (scale-down, teardown()) iterates the pool hash, so an instance missing
  // from it bills forever. Unset or <= 0 disables the sweep (the default for
  // tests and any caller that has not opted in); the registry wires
  // DEFAULT_ORPHAN_REAP_INTERVAL_MS in production.
  orphanReapIntervalMs?: number;
  // #778 (review finding 4): bound (ms) on how long spawnInstance waits for an
  // OSC instance to report `running`. @osaas/client-core's waitForInstanceReady
  // polls getInstanceHealth in a `while` loop with NO timeout and no abort
  // (lib/core.js:343-353, v0.24.0), so without this a spawn can hang forever
  // while holding a live,
  // billing OSC instance that has no pool record — the very state the orphan
  // reaper's grace window is supposed to be able to outlast. Unset uses
  // DEFAULT_SPAWN_READY_TIMEOUT_MS.
  //
  // #1071: this budget must cover NODE provisioning, not just pod start. OSC may
  // have to bring up a whole new worker node to place the instance (which is also
  // why createInstance can answer 504 while the work continues behind the
  // gateway), and that takes minutes. The default was raised to 15 minutes
  // accordingly; a deployment on a cluster with spare capacity can lower it with
  // ENCORE_SPAWN_READY_TIMEOUT_MS. On timeout the spawn no longer destroys the
  // instance: it records it as a PENDING pool entry (EncoreInstanceRecord
  // .pendingReadySince) that the next tick waits on, which counts against
  // maxInstances and carries its own destroy deadline — this same budget again.
  spawnReadyTimeoutMs?: number;
  // #778 (review round 2): how often (ms) that bounded wait re-checks
  // getInstanceHealth. The scaler owns the poll loop instead of racing a timer
  // against waitForInstanceReady, because the SDK helper exposes no abort and
  // would keep polling forever after we stopped waiting. Unset uses
  // DEFAULT_SPAWN_READY_POLL_INTERVAL_MS (1s, the SDK's own cadence).
  spawnReadyPollIntervalMs?: number;
  // #1286: bound (ms) on the ADOPT PROBE that runs after every create attempt
  // has ended in a gateway timeout. The create behind a 504 usually completes on
  // the platform side, so the spawn keeps asking for the SAME name for a while
  // before giving up — otherwise the next tick invents a new name and the
  // instance that lands later is never adopted (it becomes the extra instance
  // the orphan reaper has to remove). Unset uses
  // DEFAULT_SPAWN_ADOPT_PROBE_TIMEOUT_MS.
  spawnAdoptProbeTimeoutMs?: number;
  // #1286: how often (ms) that probe re-asks. Unset uses
  // DEFAULT_SPAWN_ADOPT_PROBE_INTERVAL_MS.
  spawnAdoptProbeIntervalMs?: number;
  // #1286: how long (ms) after a spawn that ended in a gateway timeout the
  // scale-up gate refuses to start ANOTHER create for this workspace. A 504 is
  // the platform telling us it is slow; starting a second create against it on
  // the very next tick adds load to the thing that is already struggling and
  // risks a second instance nobody asked for. Unset uses
  // DEFAULT_SPAWN_GATEWAY_BACKOFF_MS; set to 0 to disable.
  spawnGatewayBackoffMs?: number;
  // #1322: ceiling (ms) on that hold-off once it has been lengthened by repeated
  // failures. The window doubles per consecutive failed spawn
  // (spawnBackoffWindowMs, spawn-failure.ts) so a platform that keeps refusing
  // the create is asked less and less often, and the cap stops an afternoon of
  // failures from parking scale-up for hours. Unset uses
  // DEFAULT_SPAWN_BACKOFF_MAX_MS. A value below spawnGatewayBackoffMs is ignored
  // in favour of the base window; it can never SHORTEN the first hold-off.
  spawnBackoffMaxMs?: number;
  // #1322: the deployment-wide spawn concurrency limiter, SHARED by every
  // per-workspace loop in this process (workspace-registry.ts creates one and
  // passes the same object to each loop's config). A loop that cannot take a slot
  // skips the spawn for this tick, logs why, and carries on with scale-down, the
  // orphan sweep and dispatch.
  //
  // Unset => no cross-workspace cap, which is the pre-#1322 behaviour and what
  // every single-loop unit test gets. Production is wired by the registry, so
  // "unset" never happens for a real deployment. See
  // src/encore-scaler/spawn-admission.ts for why the counter is in-process while
  // the hold-off above is in Valkey.
  spawnSlots?: import('./spawn-admission.js').SpawnConcurrencyLimiter;
  // #778: how long (ms) an instance must have been continuously observed as
  // orphaned before the reaper destroys it. Guards a spawn in progress, which
  // holds a live OSC instance with no pool record for as long as
  // waitForInstanceReady takes. Unset uses DEFAULT_ORPHAN_GRACE_MS.
  orphanGraceMs?: number;
  // Redis connection string, passed to each paired callback listener so it can
  // put completion messages on the packaging queue.
  redisUrl: string;
  // OSC config for spawning instances.
  oscContext: import('@osaas/client-core').Context;
  // Valkey connection (IORedis instance).
  redis: import('ioredis').Redis;
  // Base URL of this API (for progressCallbackUri forwarding).
  callbackBaseUrl?: string;
  // Resolves a fresh OSC service access token for the Encore instances. The
  // instance URLs returned by OSC require a bearer token exactly as the
  // existing makeHttpEncoreClient does (src/pipeline/encore-client.ts).
  getToken: () => Promise<string>;
  // MinIO S3 credentials injected into every spawned Encore instance. Required
  // for Encore to read source files from the workspace's MinIO bucket.
  s3Config?: EncoreS3Config;
  // Full URL of the Encore profile index each spawned instance should load its
  // transcoding profiles from (its `profilesUrl` config). When set, points at
  // this API's own public GET /api/v1/profiles/index.yml so Encore uses the
  // operator-managed profiles in CouchDB (issue #84). When unset the Encore
  // instance uses its service default.
  profilesUrl?: string;
  // Multipart part size, in BYTES, every spawned instance uploads its outputs
  // with (issue #1221). Set on the instance-create body as the service's
  // `s3MultipartMinPartsize` option. An operator tunable, not a fix: whether it
  // affects the large-output upload failure seen in #1221 is not established, and
  // lowering it also lowers the multipart threshold (see
  // src/encore-scaler/upload-part-size.ts, which also holds the bounds and the
  // contract sources). Unset => the option is omitted and the instance keeps the
  // service default, which is the behaviour when ENCORE_S3_MULTIPART_PART_SIZE_BYTES
  // is not set.
  uploadPartSizeBytes?: number;
  // Invoked after a queued job is successfully dispatched to an Encore instance
  // (after the Redis mapping/status writes). The scaler has no job repository of
  // its own, so main.ts wires this up to advance the corresponding Job from
  // `queued` to `running`. Best-effort: failures are swallowed so a repo hiccup
  // never re-queues an already-dispatched job.
  onDispatched?: (encoreJobId: string) => Promise<void>;
  // Invoked after each successful dispatch to durably capture the encode attempt
  // (ADR-012, #380). The scaler has no job repository of its own, so main.ts
  // wires this to jobRepository.appendEncodeAttempt so the attempt history is
  // written to CouchDB alongside the TTL'd Valkey retry counter — and therefore
  // survives after the Valkey key expires or is cleared on re-dispatch/settle.
  // `attempt` is the same dispatch number recorded in Valkey (1 on first
  // dispatch). Best-effort: failures are swallowed so a durable-write hiccup
  // never re-queues an already-dispatched job.
  onEncodeDispatched?: (encoreJobId: string, attempt: number) => Promise<void>;
  // Invoked once per tick to reconcile transcode jobs stuck in a non-terminal
  // state against Encore's terminal FAILED/404 outcomes (issue #273). The scaler
  // has no job repository of its own, so main.ts wires this up to run the
  // failed-transcode reconciliation sweep (src/pipeline/failed-transcode-
  // reconciler.ts). Best-effort: failures are swallowed so a sweep error never
  // breaks the tick's scaling/dispatch work.
  reconcileFailedTranscodes?: () => Promise<void>;
  // Invoked by reconcile() when it detects that one or more tracked jobs have
  // silently vanished from an Encore instance's live QUEUED/IN_PROGRESS set
  // without ever producing a completion callback (issue #449, ADR-016 Direction
  // 2 — reconcile-driven terminal settle). The scaler owns no repositories, so
  // it only raises the signal; main.ts wires this up to drive each dropped job
  // to a terminal `failed` state via the shared idempotent settle path. Each
  // entry carries our externalId (encoreJobId) and, when reconcile() could
  // recover Encore's OWN terminal failure text for that job (its FAILED
  // encoreJob document's `message` field — the same field the callback poller
  // surfaces, src/routes/internal.ts encoreCallbackSchema:95), the `reason`
  // string (issue #704). `reason` is left undefined for the genuine
  // gone-from-active-set case (Encore reported no cause), so main.ts can reserve
  // the generic wording only for that case. Best-effort: failures are swallowed
  // so a repo/settle hiccup never breaks the tick's scaling/dispatch work.
  onJobsDropped?: (drops: DroppedJob[]) => Promise<void>;
  // Invoked when a job is classified 'interrupted_by_scaledown' at the drain/
  // teardown boundary (#514) and re-enqueued for auto-retry (#515). The scaler
  // owns no repositories, so main.ts wires this up to annotate the caller-facing
  // Job record with the distinguishable, recoverable interruption reason
  // (interrupted=true, interruptionReason='interrupted_by_scaledown') WITHOUT
  // changing the job's status — the job stays `running` while it is auto-retried,
  // so the existing status enum stays backward compatible. `encoreJobId` is our
  // externalId (same id onDispatched/onJobsDropped resolve by). Best-effort: the
  // scaler swallows a thrown hook so a repo hiccup never blocks the re-enqueue.
  onJobInterrupted?: (encoreJobId: string, reason: 'interrupted_by_scaledown') => Promise<void>;
  // Operational log store the control loop appends its spawn/dispatch/reap/tick
  // FAILURES to (issue #998, parent #985). Before this the loop reported those
  // failures with `console.error` only — visible in the container's stdout and
  // nowhere else, so the one subsystem with no API/UI visibility stayed invisible
  // exactly when an operator needed it.
  //
  // Narrowed to the single write method (`ScalerLogSink.append`,
  // src/encore-scaler/scaler-log.ts) so the loop can never reach the store's
  // read/pagination surface. Satisfied by the in-memory `LogStore`, the durable
  // `CouchLogStore` (#996) and the stack-delegating `PerWorkspaceLogStore` that
  // main.ts registers — the SAME instance GET /api/v1/logs reads and the
  // pipeline-step producer (#995) writes to.
  //
  // Optional, and emission is a no-op when unset: tests and embedders that have
  // not wired a store behave exactly as before. Every append is fire-and-forget
  // and never throws (see logScalerEvent), and the existing `console.error` at
  // each call site is kept, so this is purely additive.
  //
  // Two obligations on whoever wires this (#998 review):
  //   - A STACK-DELEGATING sink must use the `ScalerLogContext.workspaceId`
  //     passed to `append()`, not the ambient request stack: the loop runs on a
  //     `setInterval` with no request context, so a sink that resolves the
  //     ambient stack writes every workspace's failures to the default one.
  //     main.ts wraps its PerWorkspaceLogStore accordingly.
  //   - Appends are already RATE-LIMITED per (workspace, phase) by the loop
  //     (ScalerLogThrottle), so a sink does not need its own throttle — and
  //     must not assume one entry per failure: an entry can report collapsed
  //     repeats.
  logSink?: import('./scaler-log.js').ScalerLogSink;
};

export type EncoreInstanceRecord = {
  instanceId: string; // OSC instance id (its `name`)
  url: string; // HTTP base URL of the Encore instance
  // HTTP base URL of the paired callback listener spawned alongside this
  // Encore instance. Undefined until the listener is ready.
  callbackListenerUrl?: string;
  // Set once the scaler has confirmed this instance's OUTBOUND TLS trust path
  // to its per-instance callback-listener ingress hostname is established
  // (issue #463): a real HTTPS probe to callbackListenerUrl that would surface
  // a PKIX/handshake/connection failure. Until this is set the instance is NOT
  // eligible for its first job. Once set it is never re-probed (no added
  // latency for already-warm instances). `callbackTrustConfirmedAt` records the
  // epoch-ms the probe passed (observability); `callbackTrustReady` is the gate.
  callbackTrustReady?: boolean;
  callbackTrustConfirmedAt?: number;
  // Epoch-ms of the FIRST trust probe attempt for this instance (issue #463).
  // The trust gate is a bounded WAIT across re-probes, not a single shot: an
  // early probe can fail with a transient PKIX/handshake error because the
  // per-instance callback-listener ingress certificate becomes trusted ~35s
  // after spawn. We therefore re-probe on later ticks and only quarantine once
  // (Date.now() - callbackTrustFirstProbeAt) exceeds callbackTrustTimeoutMs.
  // Persisted so the deadline survives across ticks and instance reloads.
  callbackTrustFirstProbeAt?: number;
  // Set when the trust probe fails to pass within the bounded wait
  // callbackTrustTimeoutMs (issue #463): the instance is quarantined from job
  // assignment and NOT dispatched to. Records the epoch-ms the quarantine was
  // applied so the condition is queryable rather than silently retried forever.
  callbackTrustQuarantinedAt?: number;
  // Set when the trust probe kept getting an authorisation rejection (HTTP
  // 401/403) from the paired callback-listener ingress for the whole bounded
  // wait (issue #813). The TLS trust path is fine but the callback path is NOT
  // usable: Encore's progress/completion POST will be rejected the same way, so
  // this instance's jobs are completed by the terminal-job reconciliation sweep
  // (src/pipeline/encore-callback-poller.ts sweepTerminalJobs) instead of by
  // callbacks. This is a DEGRADED state, explicitly distinct from
  // `callbackTrustReady` (callback path confirmed working): the instance is
  // still dispatched to — halting the pool would be worse than sweep-only
  // completion — but the condition is persisted (and logged) so an operator or
  // an alert can see it. `callbackPathUnusableStatus` records the rejecting
  // status for triage.
  callbackPathUnusableAt?: number;
  callbackPathUnusableStatus?: number;
  activeJobs: number; // jobs currently running on this instance
  lastIdleAt: number; // epoch ms when activeJobs last reached 0
  // Epoch ms at which this instance entered the pool ready to take work (#778).
  // The idle clock's FALLBACK basis: `lastIdleAt` only advances when a job
  // COMPLETES (encore-callback-poller.ts:320, routes/internal.ts:194), so an
  // instance that is spawned and never dispatched a job has no completion to
  // key off. Recording readiness explicitly means "never dispatched" is idle
  // from the moment it became ready and the existing idleTimeoutMs applies to
  // it like any other idle instance. Optional so records written by an earlier
  // version (or hand-repaired out of band) still load; the scale-down path
  // fails CLOSED when neither timestamp is a usable number — see
  // resolveIdleSince() in scaler-loop.ts.
  readyAt?: number;
  // Set when scale-down has selected this instance for teardown but it still
  // has real in-flight work (issue #513, drain-don't-kill). A draining instance
  // is removed from routing (never dispatched a new job) and is only torn down
  // once its real active-job count reaches zero. This prevents scale-down from
  // ever killing an instance with a genuine in-flight transcode when the tracked
  // activeJobs count has diverged from the instance's real IN_PROGRESS state.
  draining?: boolean;
  // #1219: epoch ms at which `draining` was set by an OPERATOR CANCEL
  // (cancelled-job-reclaim.ts recordOperatorCancel) rather than by scale-down.
  //
  // The provenance matters because `draining` carries two different meanings to
  // scale-down. A drain written by scale-down itself implies the instance was
  // ALREADY a teardown candidate (idle-and-aged, or holding abandoned work) and
  // is only being held until its real work clears — so destroying it the moment
  // that work clears is correct. A drain written by a cancel implies nothing of
  // the kind: the instance may be warm, healthy and nowhere near its idle
  // timeout, and the cancel may well be honoured in seconds. Destroying it then
  // would turn every routine cancel into instance churn (the exact failure
  // cancelled-job-reclaim.ts:50-55 promises not to cause).
  //
  // So scale-down treats this stamp as "keep out of routing, but do NOT count
  // as evidence for teardown": an instance whose ONLY candidacy reason is a
  // cancel-set drain is destroyed only on positive evidence — a job that has
  // demonstrably ignored its cancel, or the ordinary idle-and-aged condition.
  // Cleared again (with `draining`) once Encore confirms the cancel was
  // honoured, which returns the instance to service. Only ever set on a record
  // that was NOT already draining, so it can never overwrite or clear an
  // operator- or scale-down-initiated drain.
  cancelDrainingSince?: number;
  // #1071: epoch ms at which a spawn gave up waiting for this instance to report
  // `running` and left it ALIVE rather than destroying it. The instance exists on
  // OSC and is probably still coming up (node provisioning), so it is tracked
  // here as a PENDING pool entry instead of being thrown away or leaked:
  //   - it counts towards maxInstances, so repeated readiness timeouts cannot
  //     pile up uncapped behind a cap computed from this hash;
  //   - the next tick waits on it (resolvePendingSpawns) rather than spawning a
  //     sibling for the node that is already being provisioned;
  //   - it is NEVER dispatched to while this is set — it has never reported
  //     healthy;
  //   - and it has a deadline: resolvePendingSpawns promotes it the moment OSC
  //     reports `running`, and destroys it once this timestamp is older than the
  //     readiness budget with OSC still not reporting `running` (an instance OSC
  //     says is not running cannot be mid-transcode), so the billing leak is
  //     bounded rather than left to the orphan sweep's conservative refusal to
  //     act on an unconfirmable instance.
  // Absent on every normal record.
  pendingReadySince?: number;
  // #1109: back-off bookkeeping for the ONE piece of work resolvePendingSpawns
  // does on a pending record — creating (or adopting) the paired callback
  // listener the timed-out spawn never got to. Only ever set while
  // `pendingReadySince` is set, and cleared the moment the listener exists.
  //
  // Without these the resolver re-attempted the create on EVERY tick until the
  // readiness deadline: ~90 createInstance calls per stuck instance at a 10s
  // tick and a 15-minute budget, with no distinction between a 500 that will
  // pass and a 422 that never will. The spawn path has always classified its
  // own create failures (spawnPooledInstance, instance-pool.ts) — these fields
  // give the resolver, which retries ACROSS ticks rather than inside one call,
  // somewhere to keep the same decision between ticks.
  //
  // How many listener creates the resolver has attempted for this instance.
  // Drives the exponential back-off interval.
  listenerCreateAttempts?: number;
  // Epoch ms before which the resolver must not attempt another listener
  // create. Set after a RETRYABLE failure (5xx/408/429/transport, or a "name
  // already taken" the follow-up getInstance could not confirm).
  listenerCreateNextAttemptAt?: number;
  // Epoch ms at which a listener create failed PERMANENTLY (a rejected body, a
  // bad token, an exhausted quota — anything isTransientOscError calls
  // non-transient). No further create is attempted for this instance: it stays
  // pending, is never dispatched to, and is destroyed on its normal deadline so
  // a clean spawn can replace it. Recorded rather than inferred so the
  // condition is visible on the record instead of being a silent stall.
  listenerCreateBlockedAt?: number;
};

export type QueuedJob = {
  jobId: string; // Our correlation id (encoreJobId / externalId)
  payload: Record<string, unknown>; // The raw Encore job payload to POST
  enqueuedAt: number;
  // Epoch ms before which this job must NOT be dispatched. Set when a job is
  // re-queued after a transport-class failure so the backoff (#295) is honoured
  // without the scaler loop blocking. Absent/0 => dispatch immediately.
  notBefore?: number;
  // How many times this job has already been dispatched to an Encore instance.
  // Absent on a first-time submission (treated as 0); set to the current attempt
  // count when a job is re-queued for a transport-class retry (#295).
  attempts?: number;
};

// Per-instance job capacity. OSC Encore instances process one job at a time by
// default; the scaler treats an instance as "busy" once it hits this count.
export const JOBS_PER_INSTANCE = 1;

// Valkey key builders — the single source of truth for the key schema so the
// loop and the router never drift.
export const keys = {
  queue: (workspaceId: string) => `encore:queue:${workspaceId}`,
  inflight: (workspaceId: string) => `encore:inflight:${workspaceId}`,
  pool: (workspaceId: string) => `encore:pool:${workspaceId}`,
  jobInstance: (workspaceId: string) => `encore:job-instance:${workspaceId}`,
  jobStatus: (workspaceId: string) => `encore:job-status:${workspaceId}`,
  // Encore-assigned UUID for a job (stored at dispatch time, TTL 24h).
  // Keyed by our encoreJobId (externalId) across workspaces since it's unique.
  jobUuid: (encoreJobId: string) => `encore:job-uuid:${encoreJobId}`,
  // Reverse mapping: Encore UUID → our externalId (encoreJobId). Stored at
  // dispatch time alongside jobUuid so the callback poller can resolve the
  // correct Encore instance URL even when the callback listener's built-in URL
  // points at the wrong (non-scaler) instance.
  uuidToExternalId: (encoreUuid: string) => `encore:uuid-ext:${encoreUuid}`,
  // Full Encore job URL (instanceUrl/encoreJobs/uuid) stored at dispatch time
  // with a 24h TTL. Lets the callback poller resolve the packaging URL without
  // depending on the instance still being in the pool — the scaler may have
  // already torn down the instance by the time the transcode callback arrives.
  jobEncoreUrl: (encoreJobId: string) => `encore:job-url:${encoreJobId}`,
  // The instance a job ran on, retained AFTER the job goes terminal (issue
  // #739). `jobInstance` is the live mapping and is hdel'd the moment a
  // transcode succeeds (encore-callback-poller.ts) so the finished job stops
  // being a drop candidate — but two things still need to know which instance
  // ran it once it is terminal: the packaging pin/unpin (#525 pt.2) and the
  // package-only pipeline, which dispatches packaging for a transcode that
  // completed minutes-to-hours ago. Written by the poller from the same read it
  // uses for `terminalInstanceId`, immediately before the hdel, with the same
  // 24h TTL as `jobEncoreUrl` so URL and instance stay resolvable for the same
  // window. Keyed by our encoreJobId (externalId, globally unique).
  jobTerminalInstance: (encoreJobId: string) => `encore:job-terminal-instance:${encoreJobId}`,
  // Original Encore job payload, stored at dispatch time with a 24h TTL so a
  // transport-class failure can be re-dispatched (#295) without the caller
  // re-submitting. Keyed by our externalId (encoreJobId), which is globally
  // unique. Cleared once the job settles (success or exhausted retries).
  jobPayload: (encoreJobId: string) => `encore:job-payload:${encoreJobId}`,
  // How many times this job has been *dispatched* to an Encore instance (#295).
  // Starts at 1 on first dispatch and increments on each transport-class
  // re-dispatch. Bounded by MAX_ENCODE_ATTEMPTS. 24h TTL; cleared on settle.
  jobAttempts: (encoreJobId: string) => `encore:job-attempts:${encoreJobId}`,
  // #708: short-lived timestamp (Unix ms, stored as a string) written by the
  // callback poller the moment it accepts a job's completion, keyed by our
  // externalId (encoreJobId, globally unique like jobUuid). reconcile() reads it
  // to close the ~4.4s race in which it may diff the active-job set AFTER Encore
  // has dropped the finished job but BEFORE the poller has decremented
  // record.activeJobs — a job seen completing within the grace window
  // (reconcileGraceMs) is NOT re-raised as silently dropped. Given a PX TTL just
  // over the grace window so the key self-expires; the poller also deletes it on
  // the same completion path once the decrement is durably applied.
  jobCompletionSeen: (encoreJobId: string) => `encore:job-completion-seen:${encoreJobId}`,
  // #769 review finding 4: how many CONSECUTIVE reconcile passes have classified
  // this job as dropped while pool visibility was PARTIAL (at least one pool
  // instance unreachable, unparseable, or returning a truncated active page).
  // Stored as a decimal string keyed by our externalId (encoreJobId, globally
  // unique like jobUuid/jobCompletionSeen), with a PX TTL so an abandoned
  // counter self-expires rather than leaking a field forever.
  //
  // A drop decided on a partial view of the pool cannot distinguish "gone" from
  // "running on the instance we could not read" — the exact false-drop class
  // #769 exists to fix. reconcile() therefore withholds such a drop until this
  // counter reaches PARTIAL_VISIBILITY_DROP_PASSES, and deletes the key the
  // moment the job is seen active anywhere or the drop finally lands. A
  // full-visibility pass never consults it.
  partialVisibilityDropPasses: (encoreJobId: string) =>
    `encore:partial-visibility-drop:${encoreJobId}`,
  // #525 pt.2: set of encoreJobIds (externalIds) whose packaging has been
  // handed off but not yet confirmed complete, keyed per Encore instance. The
  // scaler's teardown eligibility check treats a non-empty set here as real
  // work, even when Encore itself already reports the instance's transcode
  // job(s) terminal — closing the race where scale-down destroys an instance
  // (minInstances:0, short idleTimeoutMs) before the packager has had a
  // chance to GET that instance's /encoreJobs/{uuid} endpoint. See
  // src/encore-scaler/packaging-pin.ts.
  pendingPackaging: (instanceId: string) => `encore:pending-packaging:${instanceId}`,
  // #1219: epoch ms (decimal string) at which an OPERATOR cancelled this job,
  // written by the scaler client's cancel path for a job that had already been
  // dispatched. Keyed by our externalId (encoreJobId, globally unique like
  // jobUuid) with the same 24h TTL as the other dispatch-time keys, so it stays
  // resolvable for exactly as long as the job URL it refers to.
  //
  // Why the timestamp is recorded at all: a delivered cancel does not guarantee
  // the job STOPS. A frozen transcode answers the cancel endpoint 200 and keeps
  // running (#1219), so the job stays QUEUED/IN_PROGRESS in Encore's own active
  // set forever. Scale-down reads "real in-flight work" from that set and so
  // drains — never tears down — the instance holding it, which is why the only
  // way to stop such a job used to be destroying the Encore instance by hand.
  //
  // This key is what lets the scaler tell the two apart: an active Encore job
  // the operator explicitly cancelled MORE than the grace window ago is work
  // nobody wants, so it stops protecting its instance from teardown. The
  // timestamp (not a bare flag) is what provides the grace window — a cancel
  // Encore is about to honour normally must not trigger a teardown.
  // See src/encore-scaler/cancelled-job-reclaim.ts.
  jobCancelRequested: (encoreJobId: string) => `encore:job-cancel-requested:${encoreJobId}`,
  // #778: hash of orphan-candidate instanceId -> epoch ms (string) of the FIRST
  // sweep that saw a scaler-owned Encore instance running on OSC with no pool
  // record. The orphan reaper only destroys an instance that is still orphaned
  // after the grace window, so an instance mid-spawn (created on OSC, pool
  // record not yet written — instance-pool.ts spawnInstance) is never reaped
  // out from under the spawn that is still in progress. Entries are deleted as
  // soon as the instance is adopted into the pool, reaped, or disappears.
  orphanSeen: (workspaceId: string) => `encore:orphan-seen:${workspaceId}`,
  // #1071: JSON SpawnFailureRecord for the workspace's most recent failed
  // scale-up, written by spawnInstance's failure path (instance-pool.ts) and
  // read by GET /scaler/status (routes/scaler.ts) so a scaler that cannot grow
  // is distinguishable from one that is simply at its cap. Cleared on the next
  // successful spawn; given a PX TTL (SPAWN_FAILURE_TTL_MS) so a record nothing
  // ever clears self-expires instead of reporting ancient history forever.
  spawnFailure: (workspaceId: string) => `encore:spawn-failure:${workspaceId}`
};
