import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { Context, createInstance, getInstance, getPortsForInstance } from '@osaas/client-core';
// The config-service Valkey readiness wait goes through this bounded helper, NOT
// @osaas/client-core's waitForInstanceReady (issue #1055, follow-up to #1038).
// The SDK helper has no deadline (lib/core.js:343-353, v0.24.0), so a Valkey
// that never reported `running` hung this deployment's startup bootstrap with no
// error at all.
import { waitForInstanceReadyBounded } from './services/instance-readiness.js';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler
} from 'fastify-type-provider-zod';
import { provisionRouter } from './routes/provision.js';
import { optionalServicesRouter } from './routes/optional-services.js';
import { OperationStore } from './services/operation-store.js';
import {
  ensureParameterStore,
  paramStoreFromEnv,
  configKvStoreFromEnv,
  makeScalerConfigStore,
  type StackConfig
} from './services/param-store.js';
// Shared default bucket names (issue #1301). Same module the provision route
// resolves bound buckets from, so the process-wide fallback below and the
// buckets a stack is actually created with have one definition.
import {
  DEFAULT_PACKAGED_BUCKET,
  DEFAULT_SOURCE_BUCKET
} from './services/custom-buckets.js';
import { saveSecret } from '@osaas/client-core';
import {
  StorageBackendRegistry,
  ParamStoreBackendRecordStore,
  InMemoryBackendRecordStore,
  type SecretStore
} from './services/storage-backend-registry.js';
import { PACKAGER_SERVICE_ID } from './services/stack.js';
import { resolveDefaultObjectStoreServiceId } from './services/object-store-service-id.js';
// Separate import statement from the same module ON PURPOSE: the startup-refusal
// test pins the exact source text of the line above (object-store-service-id.
// test.ts, "startup refusal — production read site"), so the per-stack READ
// symbols (#1404) are imported here instead of being merged into it.
import {
  LEGACY_OBJECT_STORE_SERVICE_ID,
  resolveObjectStoreServiceId
} from './services/object-store-service-id.js';
import { resolveScalerBootConfig } from './services/scaler-boot-config.js';
import { assetsRouter } from './routes/assets.js';
import { assetUploadRouter, type StorageFactory } from './routes/asset-upload.js';
import { jobsRouter } from './routes/jobs.js';
import { pipelinesRouter } from './routes/pipelines.js';
import { searchRouter } from './routes/search.js';
import { WebhookDispatcher } from './services/webhook-dispatcher.js';
import { webhooksRouter } from './routes/webhooks.js';
import { collectionsRouter } from './routes/collections.js';
import { auditRouter } from './routes/audit.js';
import { storageRouter } from './routes/storage.js';
import { exportDestinationsRouter } from './routes/export-destinations.js';
import { drmConfigRouter } from './routes/drm-config.js';
import { UPLOAD_CONTENT_TYPES } from './data/media-types.js';
import { WorkspaceStorage } from './data/storage.js';
import { couchServer, StackCouch } from './data/couchdb.js';
import {
  StorageQuotaGuard,
  CouchStorageQuotaStore,
  InMemoryStorageQuotaStore,
  storageCapBytesFromEnv,
  type StorageQuotaStore
} from './data/storage-quota.js';
import { StorageQuotaReconciler } from './data/storage-quota-reconcile.js';
import {
  makePerStackQuotaSum,
  PerStackQuotaSumIncomplete
} from './data/storage-quota-stack-sum.js';
import { makeS3Reader } from './pipeline/source.js';
import { WorkspaceStackResolver, STACK_CONFIG_NAMESPACE, stackResolvedMinioEndpoint, type WorkspaceConnections } from './services/workspace-stack.js';
import {
  makeRequestScopedStorageFactory,
  requestStackNameFromHeaders,
  runWithRequestStack,
  runWithRequestedStack,
  runWithPersistedStack,
  adoptResolvedStackName,
  currentRequestStackName,
  currentDocumentStackName,
  PERSISTED_STACK_FALLBACK_MESSAGE
} from './services/request-stack-context.js';
import { forEachStack, perStackSweepRunner } from './services/for-each-stack.js';
import { reconcileWatchFolders } from './services/watch-folder-wiring.js';
import { makePostUploadThumbnailTrigger } from './services/post-upload-thumbnail.js';
import { ResolverHealthSignal } from './services/resolver-health.js';
import {
  resolveStackRedisUrl,
  logScalerNotActivated,
  type StackRedisResolution
} from './services/scaler-redis-url.js';
import { resolveEncoreS3Config } from './services/encore-s3-config.js';
import { resolveObjectStoreCredential } from './services/object-store-credentials.js';
import {
  makeInternalEndpointResolver,
  makeOscInternalEndpointLookup,
  resolveInternalEndpointSettings
} from './services/internal-minio-endpoint.js';
import {
  PerWorkspaceAssetRepository,
  PerWorkspaceJobRepository,
  PerWorkspaceSearchRepository,
  PerWorkspaceWebhookRepository,
  PerWorkspaceCollectionRepository,
  PerWorkspaceAuditRepository,
  PerWorkspaceProfileRepository,
  PerWorkspaceAuditEmitter,
  PerWorkspaceLogStore
} from './data/per-workspace-repos.js';
import type { AssetRepository } from './data/asset-repo.js';
import { withTamsReadyIndexing, isTamsConfigured, type AssetIndexer } from './tams/tams-ready-hook.js';
import { makeOscProbeRunner } from './pipeline/osc-ffprobe.js';
import { extractTechnicalMetadata, type ProbeRunner } from './pipeline/metadata-extractor.js';
import { makeOscSubtitleGenerator } from './pipeline/osc-auto-subtitles.js';
import type { SubtitleGenerator } from './pipeline/subtitle-generator.js';
import {
  makeFfmpegS3SceneDetector,
  configuredScenePollBudgetMs
} from './pipeline/osc-scene-detect-ffmpeg-s3.js';
import { sceneUrlTtlSeconds } from './pipeline/scene-detector.js';
import type { SceneDetector } from './pipeline/scene-detector.js';
import type { SceneDetectObjectStore } from './services/workspace-stack.js';
import { makeOscThumbnailExtractor } from './pipeline/osc-thumbnail.js';
import {
  makeOscWaveformStep,
  configuredWaveformPollBudgetMs,
  type WaveformStepRunner
} from './pipeline/osc-waveform.js';
import type { FrameExtractor } from './pipeline/thumbnail.js';
import { makeOscRewrapRunner } from './pipeline/osc-rewrap.js';
import type { RewrapRunner } from './pipeline/rewrap.js';
import { makeOscClipRunner } from './pipeline/osc-clip.js';
import type { ClipRunner } from './pipeline/clip.js';
import { runnerFactory } from './pipeline/runner-option.js';
import { registerPrincipal } from './auth/principal.js';
import { registerAuth } from './auth/middleware.js';
import { internalRouter } from './routes/internal.js';
import { encoreCompatRouter } from './routes/encore-compat.js';
import { profilesRouter } from './routes/profiles.js';
import { bootstrapProfiles } from './services/profile-bootstrap.js';
import { checkProfilesIndexReachable } from './services/profiles-reachability.js';
import {
  PerWorkspaceCommentRepository,
  PerWorkspacePipelineRepository
} from './data/per-workspace-repos.js';
// Media ID backfill startup migration (issue #1367), OFF by default behind
// MEDIA_ID_BACKFILL_ENABLED.
import { runMediaIdBackfillOnStartup } from './data/media-id-backfill.js';
import { adminRouter } from './routes/admin.js';
import { scalerRouter } from './routes/scaler.js';
import { usageRouter } from './routes/usage.js';
import {
  retentionRouter,
  archiveRetentionMsFromEnv,
  auditRetentionMsFromEnv,
  logRetentionMsFromEnv
} from './routes/retention.js';
import { logsRouter } from './routes/logs.js';
import type { LogReader, LogSink } from './services/log-store.js';
import {
  ArchivedAssetPurgeLoop,
  archivePurgeIntervalMsFromEnv
} from './pipeline/archived-asset-purge-loop.js';
import type { PurgeStorage } from './pipeline/archived-asset-purge-sweep.js';
import {
  AuditRetentionPurgeLoop,
  auditPurgeIntervalMsFromEnv
} from './pipeline/audit-retention-purge-loop.js';
import {
  LogRetentionPurgeLoop,
  logPurgeIntervalMsFromEnv
} from './pipeline/log-retention-purge-loop.js';
import {
  AbandonedUploadSweepLoop,
  abandonedUploadIntervalMsFromEnv,
  abandonedUploadThresholdMsFromEnv
} from './pipeline/abandoned-upload-loop.js';
import {
  WatchFolderService,
  watchFolderEnabled,
  classifyWatchFolderConfig,
  watchFolderMisconfiguredMessage
} from './pipeline/watch-folder.js';
import { healthRouter } from './routes/health.js';
import { resolveBuildInfo } from './build-info.js';
import { startEncoreCallbackPoller, type PollerDeps } from './pipeline/encore-callback-poller.js';
import {
  RemovedStackQueues,
  StackCallbackPollerRegistry
} from './pipeline/stack-callback-poller-registry.js';
import {
  reconcileFailedTranscodes,
  settleFailedTranscode
} from './pipeline/failed-transcode-reconciler.js';
import { reconcileStalledPackages } from './pipeline/stalled-package-reconciler.js';
import { reconcileInterruptedIngests } from './pipeline/interrupted-ingest-reconciler.js';
import { PackagingService, packagingPublicBaseUrl } from './pipeline/packaging.js';
import {
  PackagerEnsureSingleFlight,
  packagerOscApiFromContext,
  packagerQueueForStack,
  packagingStackName
} from './services/packager-provisioning.js';
import { makeOscPackagerQueue } from './pipeline/osc-packager-queue.js';
import {
  resolvePublicBaseUrl,
  resolveEncoreProfilesUrlWithOrigin,
  resolveEncoreProfilesUrlFromParamStore
} from './services/public-base-url.js';
import { makeStackScopedProfileIndexPublisher } from './services/profile-index-publisher.js';
import { makePerStackProfilesUrlResolver } from './services/per-stack-profiles-url.js';
import type { EncoreClient } from './pipeline/encore-client.js';
import { Redis as IORedis } from 'ioredis';
import { Client as MinioClient } from 'minio';
import type { StackReachabilityDeps } from './services/stack-reachability.js';
import { WorkspaceEncoreScalerRegistry } from './encore-scaler/workspace-registry.js';
import { valkeyConnectionId } from './encore-scaler/valkey-connection-id.js';
import { resolveJobThroughputCap } from './encore-scaler/job-throughput-cap.js';
import { resolveUploadPartSizeBytes } from './encore-scaler/upload-part-size.js';
import { resolveMaxConcurrentSpawns } from './encore-scaler/spawn-admission.js';
import { decideRetry, clearRetryState, makePriorAttemptCanceler } from './encore-scaler/retry-store.js';
// #1218: the drop/failure signal shape the stall detector reuses, so a silently
// hung transcode converges on the same handler as a reconcile-detected drop.
import type { DroppedJob } from './encore-scaler/types.js';
import { DEFAULT_TRANSCODE_STALL_TIMEOUT_MS } from './pipeline/transcode-stall-detector.js';
import { decodeEncoreJobId } from './data/job-repo.js';
import { DEPLOYMENT_CONTEXT } from './auth/workspace.js';
import {
  createJob,
  getJob,
  getLogsForInstance,
  removeJob,
} from '@osaas/client-core';

declare module 'fastify' {
  interface FastifyRequest {
    // Backing-service connections for the resolved stack, set by the global
    // preHandler hook. Null on unauthenticated routes.
    connections: WorkspaceConnections | null;
  }
}

// maxParamLength defaults to 100 in Fastify, but object-storage multipart
// upload IDs are longer (~132 chars), so a real uploadId path parameter would
// otherwise fail to match the /:id/multipart/:uploadId/... routes (404). Raise
// the cap so the part-url / complete / abort routes accept real upload IDs.
const app = Fastify({ logger: true, maxParamLength: 500 });

// Single source of truth for the API RELEASE LINE: read package.json's version
// at startup rather than hardcoding it in the OpenAPI info block (issue #542).
// The spec served at /api-docs, the /api-docs/json document, and the committed
// openapi.json (generated from that document by generate-openapi.sh) all flow
// from info.version below, so pinning it to the package version keeps the docs
// badge and the live Swagger UI from drifting away from the real release.
//
// This is deliberately NOT the build identity (issue #827): package.json is
// only bumped at release, so every build between two tags carries the earlier
// tag's number and two different images report the same string here. The build
// identity is injected by the image build and reported on GET /health as
// `build` — see src/build-info.ts and the Dockerfile.
const PACKAGE_VERSION: string = (() => {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

app.setValidatorCompiler(validatorCompiler);
app.setSerializerCompiler(serializerCompiler);

// Route inventory for the spec/route parity check (issue #480). The onRoute
// hook fires synchronously for every route as it is registered — added here,
// before any router, so it captures the complete surface. It is a pure
// read-only collector with no request-path effect; the collected list is only
// consumed when OPENAPI_ROUTE_DUMP points at a file (see after app.listen).
const registeredRoutes: Array<{ method: string | string[]; url: string }> = [];
app.addHook('onRoute', (routeOptions) => {
  registeredRoutes.push({ method: routeOptions.method, url: routeOptions.url });
});

// Pass binary/media upload bodies through as a stream for PUT /:id/upload.
// Registered before plugins so child scopes inherit these parsers.
// The route handler reads request.body as a Readable and pipes it to storage.
// The list itself lives in data/media-types.ts because the search `mimeType`
// filter has to agree with it about which media types can enter the system
// (issue #822) — one array, no restatement to drift out of step.
for (const ct of UPLOAD_CONTENT_TYPES) {
  app.addContentTypeParser(ct, (_req, payload, done) => {
    done(null, payload);
  });
}

await app.register(fastifySwagger, {
  openapi: {
    info: {
      title: 'open-videocore API',
      description: 'OSC-native media asset management — ingest, transcode, package, search, and deliver video assets.',
      version: PACKAGE_VERSION
    },
    tags: [
      { name: 'assets', description: 'Asset lifecycle, metadata, tracks, thumbnails, clip, export' },
      { name: 'jobs', description: 'Background job status' },
      { name: 'search', description: 'Full-text and metadata search' },
      { name: 'collections', description: 'Named asset groups' },
      { name: 'webhooks', description: 'Event notification registrations' },
      { name: 'provision', description: 'OSC stack provisioning and teardown' },
      { name: 'optional-services', description: 'Per-optional-service (auto-subtitles, scene-detect) provision, deprovision, and status' },
      { name: 'storage', description: 'Bucket and object-storage management' },
      { name: 'admin', description: 'Operational status and background service control' },
      { name: 'logs', description: 'Cursor-paged operational log stream' },
    ],
    // Both headers the auth middleware accepts are declared, so the published
    // contract matches src/auth/middleware.ts extractToken (issue #1256):
    // `Authorization: Bearer <token>` first, `x-jwt: Bearer <token>` as the
    // fallback. Declaring only bearerAuth told generated clients and the
    // api-docs "Authorize" dialog that the x-jwt route did not exist.
    //
    // `x-jwt` is modelled as an apiKey-in-header scheme because that is the
    // only OpenAPI 3 scheme type for a named custom header; the VALUE is still
    // `Bearer <token>`, which the description states since the scheme type
    // cannot express it.
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'OSC access token (injected by the OSC login wall in production)' },
        xJwtAuth: { type: 'apiKey', in: 'header', name: 'x-jwt', description: 'OSC access token as `Bearer <token>` in the platform ingress header. Accepted as a fallback when Authorization is absent or carries no token, so a caller following OSC tooling (which sends the service access token in `x-jwt`) is not rejected 401 (issue #1256). Include the `Bearer ` prefix in the value.' }
      }
    },
    // Either scheme alone is sufficient — separate array members are OR, a
    // single member with both keys would mean AND.
    security: [{ bearerAuth: [] }, { xJwtAuth: [] }]
  },
  transform: jsonSchemaTransform
});

await app.register(fastifySwaggerUi, {
  routePrefix: '/api-docs',
  uiConfig: { docExpansion: 'list', deepLinking: true },
  staticCSP: false
});

await app.register(cors);
await app.register(helmet, {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      upgradeInsecureRequests: null
    }
  }
});

// Default object-store serviceId for NEW stacks (issue #1403), from
// DEFAULT_OBJECT_STORE_SERVICE_ID. VALIDATED HERE, AT STARTUP: an unrecognised
// value throws UnknownObjectStoreServiceIdError from this module-scope call and
// the process refuses to boot with a message naming the variable, the bad value
// and the accepted set. That is the point of reading it here rather than at
// first use — a serviceId is an OSC catalog key, so a typo would otherwise
// surface as an opaque 404 on the first provision, possibly days later.
//
// Unset (the normal case) resolves to the legacy id, so existing deployments
// boot and provision exactly as before.
//
// WHAT THE RESOLVED VALUE DOES AND DOES NOT DO, so this log line cannot be read
// as more than it is (review finding 2 on PR #1407): routes/provision.ts reads
// the same variable and RECORDS the resolved id on every stack it provisions
// (StackConfig.objectStoreServiceId). It does NOT change which service is
// CREATED — the create mapping for the second object store is deferred to the
// #1401 consumer tickets (#1404/#1405) — so a value naming a store this build
// cannot create is refused per provision request, not applied. This call exists
// to make an unknown value a startup refusal; the value logged below is
// informational.
const defaultObjectStoreServiceId = resolveDefaultObjectStoreServiceId(
  process.env
);
app.log.info(
  { defaultObjectStoreServiceId },
  'DEFAULT_OBJECT_STORE_SERVICE_ID accepted at startup; recorded on newly provisioned stacks (the created object store is unchanged until the #1401 consumer tickets land)'
);

// OSC context — reads OSC_ACCESS_TOKEN from environment.
// On OSC this is injected at runtime; locally set it in .env.
const oscContext = new Context();

// Aggregate degraded-resolution signal for the stack resolver (issue #422).
// Created before the health endpoints and the resolver so both share one
// instance: the resolver writes it on every degraded fallback and /health reads
// it, giving operators a queryable/alertable signal that an instance is serving
// no-storage or stale last-known-good connections — without reading logs.
const resolverHealth = new ResolverHealthSignal();

// Health endpoints are intentionally unauthenticated for liveness probing. The
// `resolver` field (issue #422) reports the aggregate degraded-resolution state
// so a degraded-but-not-crashed instance is alertable from /health alone.
//
// The `ingest` field (issue #644) reports per-method ingest availability
// (direct upload, URL pull, watch folder) so operators/integrators can verify
// configuration state — in particular whether the opt-in watch-folder is
// actually active — programmatically, without reading server logs. The signals
// are read at request time (via closures) so the report always reflects the
// current storage + watch-folder configuration.
//
// The `build` field (issue #827) reports the build identity injected by the
// image build, so two instances running different images are distinguishable
// from the outside even when they carry the same package.json version. Resolved
// once at startup: the values are baked into the image and cannot change while
// the process runs.
await app.register(healthRouter, {
  buildInfo: resolveBuildInfo(process.env, PACKAGE_VERSION),
  resolverSnapshot: () => resolverHealth.snapshot(),
  ingestSignals: () => ({
    storageAvailable,
    hasEnvMinio: Boolean(process.env['MINIO_URL'])
  }),
  // Read per request against the ROOT instance, so it reflects the
  // registerAuth(app) call further down this file rather than this router's
  // registration-time view of the decorators (see HealthRouterOptions).
  authGateRegistered: () => app.hasDecorator('authenticate')
});
app.get('/healthz', async () => ({ status: 'ok' }));

// OSC parameter store (issue #31, ADR-002). Persists provisioned stack
// coordinates so the API can rediscover a named stack at runtime. Configured
// via PARAMETER_STORE_INSTANCE_NAME + PARAMETER_STORE_API_KEY; the instance URL
// is resolved from the name via the OSC SDK and cached. When unset the provision
// route still works but skips persistence and GET /:name responds 501.
const paramStore = await paramStoreFromEnv(
  {
    getServiceAccessToken: (serviceId) => oscContext.getServiceAccessToken(serviceId),
    getInstance: (serviceId, name, sat) => getInstance(oscContext, serviceId, name, sat)
  },
  () => oscContext.getServiceAccessToken('eyevinn-app-config-svc'),
  // Diagnostic logger (issue #415): emits the exact StackConfig key written vs.
  // read so a persistence/read-back failure is attributable to one path.
  app.log
);
if (!paramStore) {
  app.log.warn(
    'PARAMETER_STORE_API_KEY not set (or config instance unresolved) — provisioned stack coordinates will not be persisted'
  );
} else {
  await ensureParameterStore({
    osc: {
      getServiceAccessToken: (serviceId) => oscContext.getServiceAccessToken(serviceId),
      getInstance: (serviceId, name, sat) => getInstance(oscContext, serviceId, name, sat),
      createInstance: (serviceId, sat, body) => createInstance(oscContext, serviceId, sat, body),
      // Bounded (#1055): the bootstrap waits for the config service's dedicated
      // Valkey. With the SDK's unbounded helper a Valkey that never reported
      // `running` hung startup forever; this gives up at the shared 5-minute
      // deadline (DEFAULT_INSTANCE_READY_TIMEOUT_MS) with an error naming the
      // instance, which ensureParameterStore already warn-logs and swallows
      // (param-store.ts catch block), so startup continues without the store.
      waitForInstanceReady: (serviceId, name) =>
        waitForInstanceReadyBounded(oscContext, serviceId, name, {
          label: 'config queue'
        }),
      getPortsForInstance: (serviceId, name, sat) => getPortsForInstance(oscContext, serviceId, name, sat)
    },
    log: app.log
  });
}

// External storage-backend registry (issue #547, ADR-017). Persists NON-SECRET
// registration records to the config service (or an in-memory fallback when the
// param store is unconfigured), and fans the access key + secret out to OSC
// per-serviceId secrets via saveSecret (ADR-017 D1). The SecretStore wraps the
// verified saveSecret(serviceId, name, value, osc) calling convention
// (provision.ts:591); when it is present the /backends POST route can honour the
// credential contract, otherwise it responds 501.
const backendKvStore = await configKvStoreFromEnv(
  {
    getServiceAccessToken: (serviceId) => oscContext.getServiceAccessToken(serviceId),
    getInstance: (serviceId, name, sat) => getInstance(oscContext, serviceId, name, sat)
  },
  () => oscContext.getServiceAccessToken('eyevinn-app-config-svc')
);
const backendRecordStore = backendKvStore
  ? new ParamStoreBackendRecordStore(backendKvStore)
  : new InMemoryBackendRecordStore();
const backendSecretStore: SecretStore = {
  saveSecret: (serviceId, name, value) => saveSecret(serviceId, name, value, oscContext)
};
// Issue #550: run the registration-time reachability + permission probe before
// persisting a backend, so a misconfigured endpoint / bad credentials /
// insufficient permissions are caught at registration rather than at ingest or
// job time. Enabled by default; set STORAGE_BACKEND_VALIDATE=false to opt out
// (12-factor: config via env). The default probe-client factory reaches the
// registered bucket directly via the minio client.
const storageBackendValidateEnabled =
  (process.env['STORAGE_BACKEND_VALIDATE'] ?? 'true').toLowerCase() !== 'false';
const storageBackendRegistry = new StorageBackendRegistry(
  backendRecordStore,
  backendSecretStore,
  { enabled: storageBackendValidateEnabled }
);

// Per-workspace backing-service resolver (replaces the global singleton
// connection config). Each request's connections are resolved at request time
// from the parameter store (or an explicit env-var override for local dev),
// keyed by the caller's workspace and an optional X-Stack-Name header. The
// resolver caches results and is invalidated after a provision/teardown.
// OPTIONAL, opt-in pipeline steps are activated from the STACK RECORD, not
// boot-time env vars (issue #217). The resolver reads the ACTIVE stack's
// StackConfig.autoSubtitlesInstanceName / sceneDetectInstanceName at resolve
// time and, when present, builds the corresponding generator via these
// builders — so a freshly provisioned optional service is picked up on the next
// pipeline run with NO API restart. When object storage is unavailable the
// builders are omitted and the steps stay disabled (graceful skip). The
// runner-tuning knobs (AUTO_SUBTITLES_WRITES_S3, and for scene detection
// SCENE_POLL_BUDGET_SECONDS paired with SCENE_URL_TTL_SECONDS) are NOT
// activation switches and remain here.
const storageBackedForOptionalSteps = Boolean(process.env['MINIO_URL']) || Boolean(paramStore);
const optionalStepBuilders = storageBackedForOptionalSteps
  ? {
      subtitleGenerator: (instanceName: string): SubtitleGenerator =>
        makeOscSubtitleGenerator({
          context: oscContext,
          getInstance,
          instanceName,
          writesToS3: process.env['AUTO_SUBTITLES_WRITES_S3'] === 'true'
        }),
      // Scene detection runs as an ephemeral eyevinn-ffmpeg-s3 job (issue
      // #1192, ADR-027 D1) — NOT against an eyevinn-function-scenes instance,
      // which cannot return cut timecodes through any documented endpoint
      // (#797). `instanceName` therefore no longer selects the service: it stays
      // the stack record's ACTIVATION flag for this optional step (issue #217),
      // and retiring the field itself is #1193's job. The legacy runner
      // (makeOscSceneDetector) and its pinned request contract are left in place
      // for that issue to remove.
      sceneDetector: (instanceName: string, s3: SceneDetectObjectStore): SceneDetector =>
        makeFfmpegS3SceneDetector({
          context: oscContext,
          createJob,
          getJob,
          getLogsForInstance,
          removeJob,
          s3Endpoint: s3.endpoint,
          s3AccessKey: s3.accessKey,
          s3SecretKey: s3.secretKey,
          s3Bucket: s3.bucket,
          readCutObject: s3.readObject,
          removeCutObject: s3.removeObject,
          // Poll budget comes from configuration, not from the runner's own
          // default (ADR-027 D8.2): SCENE_POLL_BUDGET_SECONDS if set, else the
          // 25-minute default — and in either case clamped by the runner to the
          // presigned-GET lifetime that SCENE_URL_TTL_SECONDS configures, so the
          // two env vars cannot drift into a guaranteed mid-decode 403.
          pollBudgetMs: configuredScenePollBudgetMs(),
          urlTtlSeconds: sceneUrlTtlSeconds()
        })
    }
  : {};

const stackResolver = new WorkspaceStackResolver({
  paramStore,
  oscContext,
  minioPassword: process.env['MINIO_ROOT_PASSWORD'] ?? '',
  couchPassword: process.env['COUCHDB_ADMIN_PASSWORD'] ?? '',
  optionalSteps: optionalStepBuilders,
  // Key scanner for the BOUNDED one-shot migration of pre-#804 stack configs
  // (issue #804). The namespace segment itself is now the constant
  // STACK_CONFIG_NAMESPACE on both the read and the write side; this store only
  // lets the resolver notice a stack config a PRE-#804 build left under a
  // derived namespace segment in this deployment's own config service, adopt it
  // once, and rewrite it under the constant. See the REMOVAL CONDITION block in
  // services/workspace-stack.ts.
  ...(backendKvStore ? { staleNamespaceScanner: backendKvStore } : {}),
  // Aggregate degraded-resolution signal (issue #422): the resolver emits on
  // every no-storage / stale fallback so /health reports a degraded-but-not-
  // crashed instance without reading logs.
  resolverHealth,
  // Diagnostic/observability logger. Read-path diagnostics (issue #415): logs
  // the (namespace, stack name) the resolver reads with so a read-back miss
  // correlates with the write key. Also surfaces transient parameter-store
  // refresh failures instead of swallowing them (issue #419) so a subsequent
  // 501 from the storage routes is traceable.
  log: app.log
});

// 401 presence gate (ADR-018 decision 5, issue #711). Decorates the
// `authenticate` preHandler that each protected router attaches plugin-scoped.
// In production every request first passes the OSC Service Access Token wall
// (which authenticates the caller upstream); this gate only rejects anonymous
// traffic that reaches the process WITHOUT a bearer token (e.g. an instance
// accidentally exposed without the wall), returning 401 + `WWW-Authenticate:
// Bearer`. It is a PURE presence gate — it admits any bearer token and does NOT
// resolve a per-request workspace, so it does not reintroduce the scoping #64
// removed. Must run before the routers register, since they reference
// app.authenticate at registration time.
registerAuth(app);

// Establish the request-scoped stack identity BEFORE anything resolves a stack
// (issue #1058). Everything the data plane resolves while serving this request —
// the PerWorkspace* repositories and the object-storage factory — reads this
// ambient name, so asset/job documents and object bytes land on the SAME stack
// the transcode control plane routes to (issue #615). Running `done()` inside
// the AsyncLocalStorage scope keeps the store attached for every later hook, the
// handler, and any work the handler detaches (the URL-pull worker and its
// follow-on metadata extraction).
//
// The header is UNTRUSTED, so it enters through `runWithRequestedStack`: it
// ROUTES this request (unchanged), but it is not eligible to be persisted on a
// document until the resolver below confirms it names a provisioned stack
// (issue #1097 review, BLOCKING 2).
app.addHook('onRequest', (request, _reply, done) => {
  runWithRequestedStack(requestStackNameFromHeaders(request.headers), done);
});

// Resolve per-request connections. Auth is handled by the OSC SAT gate upstream;
// the app trusts every request that reaches it.
app.decorateRequest('connections', null);
app.addHook('preHandler', async (request) => {
  const stackName = currentRequestStackName();
  try {
    request.connections = await stackResolver.resolve(stackName);
    // The identity the connections were ACTUALLY built from
    // (WorkspaceConnections.stackName, services/workspace-stack.ts:188) becomes
    // the value documents created later in this request are stamped with (issue
    // #1097). Taken from the resolution we already awaited, so it costs no extra
    // parameter-store read, and it is by construction a provisioned stack name —
    // never the raw header — so a persisted stackName can never name a different
    // stack than the one the document was written into.
    adoptResolvedStackName(request.connections.stackName);
  } catch (err) {
    // A bad or partially-provisioned stack config (e.g. empty couchdbUrl) must
    // not take down every route including health probes. Degrade to no connections
    // so workspace-scoped routes fail with 503, but infrastructure routes stay up.
    app.log.warn({ err }, 'stack resolver failed — connections unavailable for this request');
    request.connections = null;
  }
});

// Resolve the caller's principal + role once per request and attach it alongside
// `request.connections` (ADR-018 decisions 1 & 5, issues #553/#554). This reads
// the `X-OVC-Role` header, mirroring the trusted `x-stack-name` read above, and
// decorates request.principal. It is the TRUST BOUNDARY (ADR-018 decision 5):
// unless the deployment opts into distinct per-caller roles, any client-supplied
// `X-OVC-Role` is stripped here so it can never be spoofed downstream. Resolution
// itself returns no 403 — the fail-closed 403 is the router-layer gate's job
// (src/auth/authorize.ts, ADR-018 decision 2).
//
// OVC_TRUST_ROLE_HEADER=true tells the app the fronting layer (a reverse proxy or
// self-deployed IdP, ADR-018 decision 1) sets the role on the already-gated path.
// Absent/false ⇒ header stripped ⇒ admin default ⇒ identical to today's
// authenticated-⇒-full-access behaviour (backwards compatible, decision 5).
registerPrincipal(app, {
  trustRoleHeader: process.env['OVC_TRUST_ROLE_HEADER'] === 'true'
});

const operationStore = new OperationStore();

// Operational log store backing GET /api/v1/logs (issue #473), PERSISTED to the
// resolved stack's CouchDB since issue #996: it was a process-local array, so
// every restart emptied the Logs tab. This wrapper holds no connection — each
// append/list resolves the active stack and delegates to its CouchLogStore
// (src/data/couch-log-repo.ts, the CouchAuditRepository document pattern), or to
// the process-local LogStore on the no-Couch dev paths. Registered by reference,
// exactly as before, so every producer below appends to the same store the
// router reads; the GET /api/v1/logs request/response contract is unchanged.
const logStore: LogSink & LogReader = new PerWorkspaceLogStore(stackResolver);

// Parse a millisecond override that must be a finite, strictly positive
// integer. A malformed value (e.g. a non-numeric PROVISION_READY_TIMEOUT_MS,
// which parseInt turns into NaN) falls back to undefined so the route keeps its
// built-in default. waitForInstanceReadyBounded validates again before its poll
// loop, so a bad value can never reach the loop even if a future caller skips
// this — but warn loudly HERE so the operator sees the misconfiguration at boot
// rather than silently running on the default (issue #1038 review).
const parsePositiveMsEnv = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const parsed = parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  app.log.warn(
    { env: name, value: raw },
    'ignoring malformed %s (expected a positive integer in ms); using the built-in default',
    name
  );
  return undefined;
};
const provisionReadyTimeoutMs = parsePositiveMsEnv('PROVISION_READY_TIMEOUT_MS');
const provisionReadyPollIntervalMs = parsePositiveMsEnv(
  'PROVISION_READY_POLL_INTERVAL_MS'
);

await app.register(provisionRouter, {
  prefix: '/api/v1/provision',
  osc: oscContext,
  paramStore,
  operationStore,
  publicBaseUrl: resolvePublicBaseUrl(),
  // Bound (ms) on each backing instance's readiness wait during provisioning
  // (issue #1038). Unset leaves the route on its own 5-minute default
  // (DEFAULT_INSTANCE_READY_TIMEOUT_MS); a timeout routes into the existing
  // rollback with an error naming the service and the last probe error, instead
  // of the unbounded SDK wait that a single dropped poll could abort.
  ...(provisionReadyTimeoutMs !== undefined
    ? { readyTimeoutMs: provisionReadyTimeoutMs }
    : {}),
  ...(provisionReadyPollIntervalMs !== undefined
    ? { readyPollIntervalMs: provisionReadyPollIntervalMs }
    : {}),
  // Invalidate the resolver cache after a successful provision/teardown so the
  // new (or removed) stack is picked up on the next request without a restart.
  // Then reconcile the scaler/queue wiring: activate it against the freshly
  // provisioned stack's Valkey (or tear it down on the last deprovision) so
  // transcoding comes online immediately with no restart (#103).
  onStackChange: () => {
    stackResolver.invalidate();
    void reconcileScaler().catch((err) =>
      app.log.warn({ err }, 'encore-scaler: reconcile after stack change failed')
    );
    // Wire (or rewire) the watch-folder from the just-provisioned stack's
    // parameter-store-backed object storage (issue #643). On a fresh OSC
    // deployment the storage endpoint only becomes known here, so this is the
    // moment watch-folder ingest can first come online — with no restart.
    void wireWatchFolderFromStack().catch((err) =>
      app.log.warn({ err }, 'watch-folder: wire after stack change failed')
    );
  },
  // Seed the newly-provisioned stack's profile store (issue #701). The startup
  // bootstrapProfiles below only ever seeds whatever the resolver returns at
  // boot; with no stack yet provisioned that is the no-storage in-memory
  // fallback, NOT the stack a later provision creates — so the provisioned
  // stack's profile store would otherwise be empty by construction and
  // GET /profiles/index.yml would serve `{}`, failing every Encore job. This
  // callback re-runs the SAME idempotent bootstrap against `profileRepository`
  // after the provision route has invalidated the resolver cache (onStackChange
  // above), so the repository now resolves the just-provisioned ready stack's
  // real profile store and seeds it. Idempotent + best-effort (the route logs a
  // failure and does not fail the provision). Declared below (const
  // profileRepository / encoreProfilesUrl); this closure is only invoked at
  // provision-request time, long after those bindings initialise.
  //
  // The republish below closes issue #1167 review finding 2. `bootstrapProfiles`
  // MUTATES stored profile YAML (it seeds the index and adds level-safe bounding
  // widths to already-stored ladders — services/profile-bootstrap.ts), and since
  // ADR-026 the document the transcoding service actually reads is the
  // object-store MIRROR, not this store. The other two bootstrap call sites
  // refresh that mirror (the boot path awaits `publishProfileIndexToObjectStore`
  // below; `POST /api/v1/profiles/bootstrap` fires `onProfilesChanged`), but this
  // one did neither — so a stack provisioned after a ladder fix was seeded with
  // correct profiles whose published mirror was stale (or, on a fresh stack,
  // absent). The publish is scoped to the stack this seed ran against:
  // `currentRequestStackName()` is set by the provision route, which invokes this
  // callback inside `runWithRequestStack(name, ...)`
  // (routes/provision.ts:368 `seedProfiles?: () => Promise<void>`, :1863), so it
  // is the SAME stack `profileRepository` just resolved — the same pairing
  // `onProfilesChanged` uses. AWAITED (the publisher is fail-soft and never
  // throws, returning a PublishOutcome) so the provision does not report success
  // until the newly-seeded index is on the stack's object store, before the
  // scaler can spawn an instance that fetches it.
  seedProfiles: async () => {
    await bootstrapProfiles({
      repository: profileRepository,
      indexUrl: encoreProfilesUrl,
      log: app.log
    });
    await publishProfileIndexToObjectStore(currentRequestStackName());
  },
  // Release the background work bound to a stack's Valkey before that Valkey is
  // removed (#1213). Declared below (stopCallbackPollersForStack); the route
  // only calls this at teardown time, long after the binding initialises.
  onStackTeardownStart: (name) => stopCallbackPollersForStack(name),
  // Remember what a teardown that KEPT the stored config established about the
  // stack's Valkey (#1213), so the reconcile that follows does not re-arm a
  // poller against a store that teardown already removed. Declared below
  // (removedStackQueues); only invoked at request time.
  onStackQueuePresence: (name, present) => {
    if (!removedStackQueues.record(name, present)) return;
    app.log.info(
      { stackKey: name, queuePresent: present },
      present
        ? 'encore-callback-poller: stack Valkey reported present again; it may be polled'
        : 'encore-callback-poller: stack Valkey reported removed; not polling it until the stack is gone'
    );
  },
  // Late-bound accessor for the scaler registry. scalerRegistry is a
  // module-level binding created lazily by reconcileScaler() only once a stack
  // exists (and reset to undefined on the last deprovision), which is *after*
  // this register() call runs. This getter reads that outer binding on demand
  // so the DELETE route can reach the current registry for teardown (#123)
  // without depending on registration-time ordering.
  getScalerRegistry: () => scalerRegistry,
  // Build per-stack reachability probe clients for GET /:name/reachability
  // (issue #617) from the SAME stored StackConfig coordinates the resolver and
  // scaler use — never process-global endpoints. The queue probe is a lazily-
  // connected IORedis on the stack's Valkey URL (config.redisUrl, credential-
  // free `redis://host:port` — see redisUrlFrom in routes/provision.ts); the
  // storage probe is a MinioClient on config.minioEndpoint with the PROBED
  // STACK's own object-store credential, resolved from that same stored config
  // (issue #1094 — identical construction to
  // workspace-stack.ts buildConnectionsFromStack). Probe clients are
  // short-lived per request: the lazyConnect IORedis is not kept resident.
  reachabilityProbeFactory: (config): StackReachabilityDeps => {
    const deps: StackReachabilityDeps = {};
    if (config.redisUrl && config.redisUrl.length > 0) {
      deps.queueClient = new IORedis(config.redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: null
      });
    }
    const minioPassword = process.env['MINIO_ROOT_PASSWORD'];
    if (config.minioEndpoint && config.minioEndpoint.length > 0 && minioPassword) {
      try {
        const url = new URL(config.minioEndpoint);
        const useSSL = url.protocol === 'https:';
        // Probe with the PROBED STACK's own object-store credential (issue
        // #1094), resolved from the same stored config the endpoint comes from —
        // identical construction to workspace-stack.ts
        // buildConnectionsFromStack. Probing a per-stack object store with the
        // legacy deployment-wide root credential would report every migrated
        // stack's storage as unreachable.
        const probeCredential = resolveObjectStoreCredential({
          storedAccessKeyId: config.objectStoreAccessKeyId,
          seed: minioPassword,
          legacySecretAccessKey: minioPassword
        });
        deps.storageClient = new MinioClient({
          endPoint: url.hostname,
          port: url.port ? Number(url.port) : useSSL ? 443 : 80,
          useSSL,
          accessKey: probeCredential.accessKeyId,
          secretKey: probeCredential.secretAccessKey
        });
      } catch {
        // A malformed stored endpoint leaves storageClient unset: the storage
        // dependency is then reported not_configured rather than crashing the
        // diagnostics read.
      }
    }
    return deps;
  }
});

// Per-optional-service provision/deprovision/status endpoints (issue #195).
// Shared contract for the #187 (auto-subtitles) and #188 (scene-detect)
// provision cards. Reuses the SAME OperationStore as the whole-stack provision
// route so 202 operations poll the same GET /api/v1/provision/operations/:id.
// Status reports the AUTO_SUBTITLES_INSTANCE_NAME / SCENE_DETECT_INSTANCE_NAME
// env vars via the optional-services registry. NOTE: as of issue #217 the
// PIPELINE steps are activated from the stack record (StackConfig), not these
// env vars — so the card's env-var view reflects the deployment's intended
// configuration, while the runtime step activation follows what was actually
// provisioned into the active stack.
await app.register(optionalServicesRouter, {
  prefix: '/api/v1/optional-services',
  osc: oscContext,
  operationStore
});

// Workspace-scoped resource repositories. These hold NO connection of their
// own: each delegates to the concrete repository in the stack resolved for the
// request's workspace (CouchDB-backed when a stack is provisioned, in-memory
// otherwise — WorkspaceStackResolver decides). The router option interfaces and
// route handlers are unchanged; only the backing connection is now resolved
// lazily per workspace at request time instead of as a startup singleton.
// Base asset repository. Wrapped below by the TAMS "ready" indexing decorator
// so no other wiring changes are needed.
const baseAssetRepository = new PerWorkspaceAssetRepository(stackResolver);

// TAMS "ready"-transition indexing trigger (issue #172, epic #116). SINGLE
// chokepoint: `withTamsReadyIndexing` decorates the asset repository so every
// `update()` that transitions an asset INTO `ready` fires the injected indexer
// once — covering all four pipeline call sites (metadata-extractor, transcode,
// clip, rewrap) without editing any of them (see src/tams/tams-ready-hook.ts
// for the trigger-mechanism justification: an inline transition hook, since the
// ADR-005 CouchDB `_changes` projector does not exist — issue #168).
//
// Decoupling: the concrete single-asset index-write path (#170) and the shared
// config gate (#171) are not yet on main, so we import NEITHER here. The indexer
// is INJECTED. Until #170 lands there is no concrete indexer to inject, so
// `tamsIndexer` is undefined and the repository is left unwrapped (indexing is a
// no-op). When #170 provides `(asset) => Promise<void>`, assign it here and the
// decorator activates. The config gate is the inline ADR-009 `TAMS_STORE_URL`
// check inside the hook; #171 will supply the shared gate.
const tamsIndexer: AssetIndexer | undefined = undefined;
const assetRepository: AssetRepository = tamsIndexer
  ? withTamsReadyIndexing(baseAssetRepository, { indexer: tamsIndexer, log: app.log })
  : baseAssetRepository;
if (tamsIndexer && !isTamsConfigured()) {
  app.log.info('TAMS_STORE_URL not set — TAMS ready-transition indexing disabled (config-gated)');
}

const jobRepository = new PerWorkspaceJobRepository(stackResolver);
const searchRepository = new PerWorkspaceSearchRepository(stackResolver);
const webhookRepository = new PerWorkspaceWebhookRepository(stackResolver);
const collectionRepository = new PerWorkspaceCollectionRepository(stackResolver);
const auditRepository = new PerWorkspaceAuditRepository(stackResolver);
const profileRepository = new PerWorkspaceProfileRepository(stackResolver);
// Best-effort audit emitter (issue #564). Resolves the active stack's audit
// store per call; no-ops on the in-memory fallback. Wired into the asset,
// collection, and job (transcode/package) mutation paths so each meaningful
// mutation emits exactly one audit entry — fire-and-forget (a failed write is
// logged, never propagated).
const auditEmitter = new PerWorkspaceAuditEmitter(stackResolver);

// Synchronous, per-workspace object-storage factory (issue #4). Reads the
// connections already warmed into the resolver cache by the global preHandler
// hook, so it can stay the sync StorageFactory the asset routers expect. When
// the resolved stack has no object storage (in-memory fallback) it throws — the
// routes only call this when the asset has an objectKey, and upload routes are
// gated by `storageAvailable` below.
//
// Keyed by the REQUEST's stack (issue #1058): the factory reads the ambient
// request stack name, so the bytes it writes/presigns live on the same stack as
// the documents the repositories write and the stack the transcoder is pointed
// at. Outside a request the name is undefined and the workspace default
// resolves, unchanged.
const storageFor: StorageFactory = makeRequestScopedStorageFactory(stackResolver);

// Whether any object storage is reachable at all (explicit env override OR a
// provisioned stack). Upload/URL-pull routes and the watch-folder are only
// wired when true. A bare local run with no COUCHDB_URL/MINIO_URL leaves this
// false and those routes degrade to 501 / are skipped.
const storageAvailable = Boolean(process.env['MINIO_URL']) || Boolean(paramStore);
if (!storageAvailable) {
  app.log.warn('no MINIO_URL and no parameter store — upload + URL-pull routes disabled');
}

// Operator-configured total storage cap (issue #579, ADR-020). Single
// instance-wide counter keyed by DEPLOYMENT_CONTEXT (ADR-020 Decision 1 —
// NEVER a per-request tenant dimension). The running total is the source of
// truth (ADR-020 Decision 2): a CouchDB-backed counter (transactional via
// updateWithRetry MVCC) when COUCHDB_URL is set, otherwise an in-memory counter
// for bare local runs. The guard is always constructed; when STORAGE_CAP_BYTES
// is unset/<=0 the guard is a pass-through and ingest behaviour is unchanged
// (opt-in). Mirrors the env-read + direct StackCouch construction convention in
// src/services/workspace-stack.ts:257,277.
const quotaCouchUrl = process.env['COUCHDB_URL'];
const quotaStore: StorageQuotaStore = quotaCouchUrl
  ? new CouchStorageQuotaStore(
      new StackCouch(couchServer(quotaCouchUrl), process.env['COUCHDB_ASSETS_DB'] ?? 'assets')
    )
  : new InMemoryStorageQuotaStore();
const storageQuota = new StorageQuotaGuard({ store: quotaStore, capBytes: storageCapBytesFromEnv });
if (storageCapBytesFromEnv() !== undefined) {
  app.log.info(
    { capBytes: storageCapBytesFromEnv() },
    'total storage cap configured (issue #579) — ingest admitted through running-total counter'
  );
}

// Webhook event dispatcher (issue #13). Fired from the internal OSC callbacks
// when assets/jobs reach a terminal state so integrators are notified without
// polling. Delivery is best-effort and fire-and-forget; failures are logged.
const webhookDispatcher = new WebhookDispatcher({
  repository: webhookRepository,
  log: app.log
});

// Technical metadata extraction (issue #6) runs on the OSC eyevinn-ffmpeg-s3
// ephemeral ffprobe job. It needs both an OSC context (to dispatch the job) and
// object storage (to mint the presigned source URL). When either is missing the
// probe runner is undefined and extraction is disabled (routes respond 501).
const probe: ProbeRunner | undefined = storageAvailable
  ? makeOscProbeRunner({
      context: oscContext,
      createJob,
      getJob,
      getLogsForInstance,
      removeJob
    })
  : undefined;

// Thumbnail / poster-frame extraction (issue #7) reuses the OSC
// eyevinn-ffmpeg-s3 ephemeral job to seek + emit JPEG frames, writing each back
// to MinIO via a presigned PUT URL. Like the probe runner it needs both an OSC
// context and object storage; when either is missing the thumbnail routes
// respond 501.
// Thumbnail extractor: a TAGGED factory (issue #838) so the route can supply
// the workspace's MinIO credentials (resolved from the stack config) at request
// time. The tag is what lets the route tell a factory from a plain runner; a
// factory reaching a stack with no s3Config is an explicit 501 rather than a
// call that dispatches no job.
//
// ENDPOINT (issue #991): the three ephemeral ffmpeg-job runners below
// (thumbnail, re-wrap, clip) keep the stack's PUBLIC object-store endpoint. It
// arrives as `s3.endpoint` on request.connections.s3Config, which the stack
// resolver populates from the stored public StackConfig.minioEndpoint
// (services/workspace-stack.ts buildConnectionsFromStack). They are left public
// DELIBERATELY: reachability of the job-runner namespace to the in-cluster
// Service address was NOT verified, and unlike a full transcode these jobs are
// short seeks / stream copies rather than one multi-minute single-connection read
// of the whole source, so they are not the failure mode #991 fixes. Documented in
// docs/investigations/991-internal-object-store-endpoint-paths.md; revisit once a
// runner-side probe exists.
const thumbnailExtractor = storageAvailable
  ? runnerFactory(
      (s3): FrameExtractor =>
        // Output goes to `s3://bucket/key` via the ffmpeg-s3 native S3 writer, so
        // the runner needs the MinIO credentials + bucket in the job body. A
        // presigned PUT URL does NOT work with the image2 muxer (issue #92).
        makeOscThumbnailExtractor({
          context: oscContext,
          createJob,
          getJob,
          getLogsForInstance,
          removeJob,
          s3Endpoint: s3.endpoint,
          s3AccessKey: s3.accessKey,
          s3SecretKey: s3.secretKey,
          s3Bucket: s3.bucket
        })
    )
  : undefined;

// Waveform payloads per probed audio stream (issue #1387). One ephemeral
// eyevinn-ffmpeg-s3 decode per audio stream, writing mono s16le PCM to
// `s3://bucket/key` with the native S3 writer — so, like the thumbnail / re-wrap
// / clip runners, it is a FACTORY that the route builds with the workspace's
// object-store credentials at request time.
//
// OFF BY DEFAULT TWICE OVER. This factory existing only means the step CAN run:
// `generateWaveforms` returns an empty index unless `WAVEFORM_ENABLED` is
// exactly `true`, so no presigned URL is minted and no job is created on a
// default deployment. `WAVEFORM_POLL_BUDGET_SECONDS` / `WAVEFORM_URL_TTL_SECONDS`
// are runner-tuning knobs, not activation switches (ADR-027 D8.2), and the
// runner clamps the former to 5/6 of the latter.
const waveformStep = storageAvailable
  ? runnerFactory(
      (s3): WaveformStepRunner =>
        makeOscWaveformStep({
          context: oscContext,
          createJob,
          getJob,
          getLogsForInstance,
          removeJob,
          s3Endpoint: s3.endpoint,
          s3AccessKey: s3.accessKey,
          s3SecretKey: s3.secretKey,
          s3Bucket: s3.bucket,
          pollBudgetMs: configuredWaveformPollBudgetMs()
        })
    )
  : undefined;

// Export / re-wrap (issue #19) reuses the OSC eyevinn-ffmpeg-s3 ephemeral job to
// remux a stored object into a different container with `-c copy` (no
// re-encode), writing the new child asset back to MinIO. Like the thumbnail
// extractor it is a factory so the route can supply the workspace's MinIO
// credentials (resolved from the stack config) at request time: the output goes
// to `s3://bucket/key` via the ffmpeg-s3 native S3 writer, so the runner needs
// the MinIO credentials + bucket in the job body. A presigned PUT URL does NOT
// work with ffmpeg's output muxer (issue #316). When object storage is missing
// POST /:id/export responds 501.
const rewrapRunner = storageAvailable
  ? runnerFactory(
      (s3): RewrapRunner =>
        makeOscRewrapRunner({
          context: oscContext,
          createJob,
          getJob,
          getLogsForInstance,
          removeJob,
          s3Endpoint: s3.endpoint,
          s3AccessKey: s3.accessKey,
          s3SecretKey: s3.secretKey,
          s3Bucket: s3.bucket
        })
    )
  : undefined;

// Clip / trim (issue #17) reuses the OSC eyevinn-ffmpeg-s3 ephemeral job to seek
// to a window and stream-copy it into a new child asset. Like the thumbnail
// extractor and the re-wrap runner it is a TAGGED factory (issue #838) so the
// route can supply the workspace's MinIO credentials (resolved from the stack
// config) at request time: the clip is written to `s3://bucket/key` via the
// ffmpeg-s3 native S3 writer, because ffmpeg cannot mux an MP4 to a presigned
// HTTPS PUT URL (issue #786 — the job "succeeded" and no object was written).
// The tag is what lets the route tell a factory from a plain runner; a factory
// reaching a stack with no s3Config is an explicit 501 rather than a call that
// dispatches no job. When object storage is missing POST /:id/clip responds 501.
const clipRunner = storageAvailable
  ? runnerFactory(
      (s3): ClipRunner =>
        makeOscClipRunner({
          context: oscContext,
          createJob,
          getJob,
          getLogsForInstance,
          removeJob,
          s3Endpoint: s3.endpoint,
          s3AccessKey: s3.accessKey,
          s3SecretKey: s3.secretKey,
          s3Bucket: s3.bucket
        })
    )
  : undefined;

// Auto-subtitles (issue #114) and scene detection (issue #115) are OPTIONAL,
// opt-in pipeline steps. As of issue #217 their activation is derived from the
// STACK RECORD (StackConfig.autoSubtitlesInstanceName / sceneDetectInstanceName)
// rather than boot-time env vars: the stack resolver builds the per-stack
// generator (via optionalStepBuilders above) at resolve time and exposes it on
// request.connections, so the assets router reads it live per pipeline run. A
// freshly provisioned optional service is therefore picked up on the next run
// with NO restart; when the record carries no instance name the step stays
// disabled and skips gracefully (fire-and-forget, never throws).

// ABR transcoding via auto-scaling Encore pool (ADR-006). The scaler exposes
// the same EncoreClient interface as the old static client but manages a
// per-workspace pool of Encore OSC instances. Set ENCORE_MAX_INSTANCES=1 to
// cap the pool at a single instance (equivalent to the previous static behaviour).
// Requires a Redis connection (resolved from the parameter store after provisioning).
// When Redis is unavailable transcoding degrades to 501.
const encoreMaxInstancesFromEnv = parseInt(process.env['ENCORE_MAX_INSTANCES'] || '3', 10);
const encoreMinInstancesFromEnv = parseInt(process.env['ENCORE_MIN_INSTANCES'] || '0', 10);
const encoreIdleTimeoutMsFromEnv = parseInt(
  process.env['ENCORE_IDLE_TIMEOUT_MS'] || String(5 * 60 * 1000),
  10
);

// Boot-time restore of an operator's persisted scaler config (issue #1078).
//
// The env values above are the FALLBACK, not the winner. A PATCH
// /api/v1/scaler/config has been written durably since #1077, but nothing read
// it back, so every restart silently reverted an operator's cap to
// ENCORE_MAX_INSTANCES. Boot now loads the stored snapshot first and the
// resolved values feed BOTH the scaler registry/loops (below) and the config
// endpoint (scalerRouterOptions), so GET /api/v1/scaler/config and the effective
// instance cap cannot disagree.
//
// Contract sources verified (CLAUDE.md rule 7):
//   - services/param-store.ts `makeScalerConfigStore(kv)` /
//     `ScalerConfigStore.load(): Promise<ScalerRuntimeConfig | undefined>` and
//     `SCALER_CONFIG_KEY` ('openvideocore/scalerconfig') — the complete
//     {maxInstances,minInstances,idleTimeoutMs} snapshot PATCH persists.
//   - services/scaler-boot-config.ts `resolveScalerBootConfig` — precedence,
//     the never-reject fallback contract and the logged fallback reasons.
//   - `backendKvStore` (configKvStoreFromEnv, above) is the same KV handle the
//     PATCH route writes through, so read and write cannot diverge on key, auth
//     or instance.
// Undefined store (parameter store unconfigured) => env values, and PATCH
// answers 501, so there is nothing persisted to miss.
const scalerBootConfig = await resolveScalerBootConfig({
  env: {
    maxInstances: encoreMaxInstancesFromEnv,
    minInstances: encoreMinInstancesFromEnv,
    idleTimeoutMs: encoreIdleTimeoutMsFromEnv
  },
  store: backendKvStore ? makeScalerConfigStore(backendKvStore) : undefined,
  log: app.log
});
const encoreMaxInstances = scalerBootConfig.maxInstances;
const encoreMinInstances = scalerBootConfig.minInstances;
const encoreIdleTimeoutMs = scalerBootConfig.idleTimeoutMs;
// Optional operator-configured job-throughput cap (issue #580, ADR-020). Caps the
// number of OUTSTANDING transcode/package jobs (pending in the scaler queue +
// being dispatched) the deployment will admit at once; an over-limit submission
// is rejected with a 429 `job_throughput_cap_exceeded` rather than growing an
// unbounded backlog. This is a SUBMISSION-admission guardrail layered on top of
// the scaler's existing `maxInstances` pool ceiling (which bounds live compute
// cost) — it reuses the scaler's own Valkey queue state, NOT a second counter.
// Unset/0/invalid => no cap (opt-in; submission behaviour unchanged).
const encoreMaxQueuedJobs = resolveJobThroughputCap(process.env);
// Bounded wait (issue #463) for the outbound TLS-trust probe to a freshly
// spawned instance's per-instance callback-listener ingress before that instance
// is eligible for its FIRST job. Closes the race between the ingress certificate
// becoming ready/trusted and the instance beginning to process (and fail) its
// first job. On timeout the instance is quarantined from job assignment rather
// than dispatched to. Defaults to 60s; override via ENCORE_CALLBACK_TRUST_TIMEOUT_MS.
//
// VALIDATED, not just parsed (#1171 review finding C). Both of these timeouts
// end up inside `AbortSignal.timeout(...)` via probeCallbackTrust's
// `Math.min(timeoutMs, requestTimeoutMs)`, and `AbortSignal.timeout(NaN)`
// throws a RangeError on node 22 (verified by the reviewer) — which would make
// every probe throw out of the tick and halt the pool. `parseInt` happily
// returns NaN for a malformed value and NaN survives a `?? default` check, so
// these go through parsePositiveMsEnv (defined above), which rejects
// NaN/zero/negative values, warns at boot, and falls back to the default here.
const encoreCallbackTrustTimeoutMs =
  parsePositiveMsEnv('ENCORE_CALLBACK_TRUST_TIMEOUT_MS') ?? 60 * 1000;
// Per-REQUEST bound (issue #1171) for ONE callback-trust probe request, as
// opposed to the cross-tick bounded wait above. The wait value used to double as
// the request timeout, so a hung probe held a tick — and instance readiness and
// job assignment with it — for a full minute. A handshake plus a HEAD against a
// live per-instance ingress completes in well under a second.
// Defaults to 5s; override via ENCORE_CALLBACK_PROBE_TIMEOUT_MS.
const encoreCallbackProbeTimeoutMs =
  parsePositiveMsEnv('ENCORE_CALLBACK_PROBE_TIMEOUT_MS') ?? 5 * 1000;
// Grace window (issue #708) for the reconcile loop's dropped-job diff. reconcile
// can diff Encore's active set AFTER Encore drops a finished job but BEFORE the
// callback poller has decremented the tracked activeJobs count (observed ~4.4s
// in production). The poller stamps keys.jobCompletionSeen when it accepts a
// completion; reconcile skips any job seen completing within this window rather
// than re-raising it as silently dropped. Defaults to 10s; override via
// ENCORE_RECONCILE_GRACE_MS.
const encoreReconcileGraceMs = parseInt(process.env['ENCORE_RECONCILE_GRACE_MS'] || String(10 * 1000), 10);
// Bounded wait (issue #1071) for a freshly created Encore instance (and its
// paired callback listener) to report `running` before the spawn gives up. This
// has to cover OSC provisioning a NEW WORKER NODE to place the instance on, not
// just a pod starting on a node that already exists — the same latency that makes
// createInstance answer 504 while the create continues behind the gateway. A
// budget sized for pod start made every node-provisioning spawn fail and destroy
// the instance it had just waited minutes for. Defaults to 15 minutes
// (DEFAULT_SPAWN_READY_TIMEOUT_MS); lower it with ENCORE_SPAWN_READY_TIMEOUT_MS
// on a cluster that always has spare capacity. Invalid/absent => the built-in
// default.
const encoreSpawnReadyTimeoutMsRaw = parseInt(
  process.env['ENCORE_SPAWN_READY_TIMEOUT_MS'] || '',
  10
);
const encoreSpawnReadyTimeoutMs =
  Number.isFinite(encoreSpawnReadyTimeoutMsRaw) && encoreSpawnReadyTimeoutMsRaw > 0
    ? encoreSpawnReadyTimeoutMsRaw
    : undefined;
// Multipart part size (bytes) every spawned transcoder uploads its OUTPUTS with
// (issue #1221). OBSERVED: a single multi-GB output (an archive/mastering
// profile's one large file) fails its upload after a complete, successful
// encode with a connection-pool acquisition timeout, while many-small-output
// profiles on the same source and object store upload in about a second.
// HYPOTHESIS, NOT ESTABLISHED: that the transcoder's default multipart part size
// (100 MB) causes it. The deployed service's own source says the credentialed
// upload path is the CRT client, whereas that error text comes from the standard
// client (built only on the anonymous branch, which never reads this option), so
// this setting may have no effect on the path that fails. It is a tunable, not a
// fix for #1221. The default sent is the service's own 100 MB, i.e. no behaviour
// change unless an operator sets ENCORE_S3_MULTIPART_PART_SIZE_BYTES. Invalid or
// out-of-bounds values fall back to the default and say so. See
// src/encore-scaler/upload-part-size.ts.
const encoreUploadPartSizeBytes = resolveUploadPartSizeBytes(
  process.env['ENCORE_S3_MULTIPART_PART_SIZE_BYTES'],
  (reason) =>
    app.log.warn(
      { reason },
      'ENCORE_S3_MULTIPART_PART_SIZE_BYTES ignored — transcoder output uploads use the built-in part size'
    )
);
// Issue #1286. Two bounds on how a create that timed out AT THE GATEWAY is
// handled, both optional and both defaulted in the scaler itself
// (DEFAULT_SPAWN_ADOPT_PROBE_TIMEOUT_MS / DEFAULT_SPAWN_GATEWAY_BACKOFF_MS):
//   ENCORE_SPAWN_ADOPT_PROBE_TIMEOUT_MS — how long the spawn keeps asking for the
//     SAME instance name after every attempt 504'd, because the create behind a
//     504 usually completes and the instance that lands is the one we want (the
//     alternative is a new name next tick and an extra instance for the reaper).
//   ENCORE_SPAWN_GATEWAY_BACKOFF_MS — how long the next scale-up is held off
//     after such a spawn, so the scaler does not start a second create against a
//     platform that just told us it was slow. 0 disables the hold-off.
// Invalid/absent => the built-in default. Negative is treated as absent; 0 is
// honoured for the back-off only, where it has a meaning.
const encoreSpawnAdoptProbeTimeoutMsRaw = parseInt(
  process.env['ENCORE_SPAWN_ADOPT_PROBE_TIMEOUT_MS'] || '',
  10
);
const encoreSpawnAdoptProbeTimeoutMs =
  Number.isFinite(encoreSpawnAdoptProbeTimeoutMsRaw) &&
  encoreSpawnAdoptProbeTimeoutMsRaw > 0
    ? encoreSpawnAdoptProbeTimeoutMsRaw
    : undefined;
const encoreSpawnGatewayBackoffMsRaw = parseInt(
  process.env['ENCORE_SPAWN_GATEWAY_BACKOFF_MS'] || '',
  10
);
const encoreSpawnGatewayBackoffMs =
  Number.isFinite(encoreSpawnGatewayBackoffMsRaw) && encoreSpawnGatewayBackoffMsRaw >= 0
    ? encoreSpawnGatewayBackoffMsRaw
    : undefined;
// Issue #1322. Two bounds on how HARD this deployment pushes the platform when
// it scales up, both optional and both defaulted in the scaler itself
// (DEFAULT_MAX_CONCURRENT_SPAWNS / DEFAULT_SPAWN_BACKOFF_MAX_MS):
//   ENCORE_MAX_CONCURRENT_SPAWNS — how many spawns may be in flight at once
//     ACROSS ALL WORKSPACES. Each spawn creates two instances, so two ingresses
//     through the cluster's admission webhook; the per-workspace gates could not
//     see each other, so independently ticking loops burst together.
//   ENCORE_SPAWN_BACKOFF_MAX_MS — the ceiling the hold-off grows to. The window
//     doubles per consecutive failed spawn and resets on the first success; the
//     cap stops a bad afternoon from parking scale-up for hours.
// Invalid/absent => the built-in default. Below the minimum is NOT honoured for
// the spawn cap (a cap of 0 would stop the deployment scaling up at all).
const encoreMaxConcurrentSpawns = resolveMaxConcurrentSpawns(
  process.env['ENCORE_MAX_CONCURRENT_SPAWNS'],
  (reason) =>
    app.log.warn(
      { reason },
      'ENCORE_MAX_CONCURRENT_SPAWNS ignored — transcoder scale-up uses the built-in spawn cap'
    )
);
const encoreSpawnBackoffMaxMsRaw = parseInt(
  process.env['ENCORE_SPAWN_BACKOFF_MAX_MS'] || '',
  10
);
const encoreSpawnBackoffMaxMs =
  Number.isFinite(encoreSpawnBackoffMaxMsRaw) && encoreSpawnBackoffMaxMsRaw > 0
    ? encoreSpawnBackoffMaxMsRaw
    : undefined;
// Bounded timeout (issue #273) for the failed-transcode reconciliation sweep: a
// transcode still non-terminal after this long whose Encore record has been
// garbage-collected (getJobStatus -> 404/undefined) is declared failed rather
// than left running forever. Defaults to 30 minutes.
const encoreStallTimeoutMs = parseInt(process.env['ENCORE_STALL_TIMEOUT_MS'] || String(30 * 60 * 1000), 10);
// Bounded timeout (issue #336) for the stalled-package reconciliation sweep: a
// pipeline `package` step still `running` after this long — because no packager
// instance consumed the queued job, the packager stalled, or its completion
// callback was never delivered — is declared failed with a diagnostic message
// rather than left running forever (observed 22 min / 7 min stuck runs). The
// packager callback settles a healthy job long before this fires. Defaults to
// 15 minutes; override via PACKAGE_STALL_TIMEOUT_MS.
const packageStallTimeoutMs = parseInt(process.env['PACKAGE_STALL_TIMEOUT_MS'] || String(15 * 60 * 1000), 10);

// Instance-global archive retention window in ms (issue #325, foundation for
// #323). Read from ARCHIVE_RETENTION_MS at boot; unset/0 = never purge, which is
// behaviourally identical to today's every-deployment default. Held as a live
// mutable var so PATCH /api/v1/retention/config hot-swaps it with no restart,
// mirroring how the scaler config PATCH mutates its live vars.
let archiveRetentionMs = archiveRetentionMsFromEnv();

// Instance-global AUDIT-LOG retention window in ms (issue #566), aligned with
// the archived-asset purge lifecycle. Read from AUDIT_RETENTION_MS at boot;
// unset/0 = indefinite retention (never purge), preserving #563's store-only
// behaviour for every deployment that does not opt in. Held as a live mutable
// var so PATCH /api/v1/retention/config hot-swaps it with no restart, exactly
// as archiveRetentionMs is.
let auditRetentionMs = auditRetentionMsFromEnv();

// Instance-global OPERATIONAL-LOG retention window in ms (issue #1067),
// parallel to `auditRetentionMs` above. Read from LOG_RETENTION_MS at boot;
// unset/0 = indefinite retention (never purge), preserving #996's persist-only
// behaviour for every deployment that does not opt in. Held as a live mutable
// var so PATCH /api/v1/retention/config hot-swaps it with no restart, exactly as
// the other two windows are.
let logRetentionMs = logRetentionMsFromEnv();

// Shared logger for every background sweep that runs once per provisioned stack
// (issue #1098). Mirrors the varargs-collapsing wrappers the sweep loops already
// take (`info: (...a) => app.log.info(a)`), so a per-stack failure is logged
// exactly like the rest of a tick's output.
const sweepLogger = {
  info: (...a: unknown[]) => app.log.info(a),
  warn: (...a: unknown[]) => app.log.warn(a),
  error: (...a: unknown[]) => app.log.error(a)
};

// The default Encore profile index used to seed the profile store on first
// startup / on bootstrap. Same URL + default as before (issue #84).
const encoreProfilesUrl =
  process.env['ENCORE_PROFILES_URL'] ??
  'https://raw.githubusercontent.com/Eyevinn/encore-test-profiles/refs/heads/main/profiles.yml';

// Publicly-reachable base URL of this API, used to build the `profilesUrl` we
// hand to each Encore instance the scaler spawns so Encore fetches profiles
// from our own GET /api/v1/profiles/index.yml. Resolved via the single
// resolvePublicBaseUrl() seam (issue #219): explicit PUBLIC_BASE_URL override →
// OSC-derived app URL (none available today) → unset. When unset the scaler
// falls back to the remote default index (previous behaviour), so Encore still
// works.
// Precedence (see resolveEncoreProfilesUrl): explicit ENCORE_PROFILES_URL_OVERRIDE
// direct override → derived ${PUBLIC_BASE_URL}/api/v1/profiles/index.yml → remote
// default (encoreProfilesUrl). Either operator-set env var lets an operator point
// Encore at the local profile store; #283 confirmed OSC exposes no runtime self-URL,
// so an explicit value is the only lever.
const publicBaseUrl = resolvePublicBaseUrl();

// ADR-026 D1/D2 (issue #1207): publish the profile index into the DEDICATED
// `openvideocore-profiles` bucket and make that bucket's index.yml the PRIMARY
// profilesUrl. The object store's reachability is a property this app configures
// itself (the anonymous-read GetObject policy, ADR-026 D3/C6) and can read back,
// whereas the derived app path depends on an orchestrator-level auth-gate
// exemption no OSC contract can set, read, or assert (ADR-026 C3) — the standing
// wager behind the customer-observed 401 on /api/v1/profiles/index.yml.
//
// Reuses the hardened in-cluster seam (ADR-026 C7): the resolver is opt-out
// (ENCORE_S3_INTERNAL_ENDPOINT=off), PROBED before use and fail-soft back to the
// stack's stored public endpoint, so the preferred
// http://<service>.<object-store-serviceId>.svc.cluster.local:8080 form — the
// namespace is the service the stack was provisioned on (issue #1404), which is
// `minio-minio` for every stack provisioned before #1401 — is used only when it
// is actually reachable. That form matches the `routing: INTERNAL` OSC itself
// models for Encore -> object store (C2).
//
// Fail-soft end to end: `publishProfileIndex` never throws, and tier 2 is only
// offered to the resolver on `ok: true`. A deployment with no provisioned object
// store (env-override/in-memory), or a stack provisioned before this change and
// therefore without the bucket (which stack provisioning creates — issue #1208),
// resolves exactly as it did before ADR-026.
const profilesObjectStoreSettings = resolveInternalEndpointSettings(process.env);
const resolveProfilesObjectStoreEndpoint = makeInternalEndpointResolver({
  enabled: profilesObjectStoreSettings.enabled,
  lookup: makeOscInternalEndpointLookup({ oscContext, log: app.log }),
  port: profilesObjectStoreSettings.port,
  probeTimeoutMs: profilesObjectStoreSettings.probeTimeoutMs,
  log: app.log
});

/**
 * The object-store service a given stack was provisioned on (issue #1404), read
 * from that stack's own `StackConfig.objectStoreServiceId` record through
 * `resolveObjectStoreServiceId`.
 *
 * Needed because `WorkspaceConnections` carries the object-store ENDPOINT and
 * credential but not the serviceId, and the in-cluster seam needs the service to
 * know which namespace to derive in and which catalog entry to ask about. One
 * parameter-store read per publish, which happens at boot and on profile
 * mutations — not on a request hot path.
 *
 * FAIL SOFT, like everything else on the ADR-026 publish path: no parameter
 * store, no stack name, no stored config, or a failed read all answer with the
 * legacy id, which is what a stack with no record resolves to anyway. A profile
 * index must never fail to publish because the serviceId could not be read — the
 * worst case is the pre-#1404 behaviour (the legacy namespace, which then fails
 * its probe and falls back to the public endpoint).
 *
 * Contract: `ParamStore.loadStackConfig(workspaceId, name): Promise<StackConfig
 * | undefined>` (services/param-store.ts) and `resolveObjectStoreServiceId(stack:
 * ObjectStoreServiceIdRecord | undefined): string`
 * (services/object-store-service-id.ts:198-212).
 */
const stackObjectStoreServiceId = async (
  stackName: string | undefined
): Promise<string> => {
  if (!paramStore || !stackName) return LEGACY_OBJECT_STORE_SERVICE_ID;
  try {
    const config = await paramStore.loadStackConfig(STACK_CONFIG_NAMESPACE, stackName);
    return resolveObjectStoreServiceId(config);
  } catch (err) {
    app.log.warn(
      { err, stackName, namespace: STACK_CONFIG_NAMESPACE },
      'could not read the stack\'s object-store service id; assuming the legacy object store for the in-cluster profiles endpoint (issue #1404)'
    );
    return LEGACY_OBJECT_STORE_SERVICE_ID;
  }
};
// SINGLE-SCOPED by construction (issue #1207 review, BLOCKING 1). `stackName` is
// the ONE stack this publish reads from and writes to: it keys BOTH
// `stackResolver.resolve()` (which selects the object store the bytes land in,
// services/workspace-stack.ts `resolve(stackName?)`, cache key `stackName ?? ''`)
// AND the profile list that is rendered into the index
// (`connections.profiles.list()`).
//
// It deliberately does NOT read profiles through the ambient
// `profileRepository`: `PerWorkspaceProfileRepository` resolves per call via
// `currentRequestStackName()` (src/data/per-workspace-repos.ts), and because
// `onProfilesChanged` fires synchronously inside a mutation handler the
// `void`-detached publish INHERITS that request's AsyncLocalStorage store
// (services/request-stack-context.ts). Mixing the two scopes meant a
// `PUT /api/v1/profiles/:name` with `X-Stack-Name: stack-b` rendered stack-b's
// profiles and wrote them into the DEFAULT stack's `openvideocore-profiles`
// bucket — clobbering the index Encore fetches and exposing another workspace's
// profile YAML under D3's anonymous-read policy. Passing one name through both
// sides makes that unrepresentable.
//
// Scope chosen: PER-STACK (the mutated stack publishes into its OWN stack's
// bucket). ADR-026 §4 costs the design as "one more provisioning step and one
// more bucket PER STACK", the bucket is provisioned and torn down with the stack
// (#1208), and the scaler already points each stack's Encore at that stack's own
// index (`resolveProfilesUrl` / `stackScopedProfilesIndexUrl`, issue #1164). So
// a mutation on stack-b must refresh stack-b's bucket, not the default's.
const publishProfileIndexToObjectStore = makeStackScopedProfileIndexPublisher({
  log: app.log,
  // ONE `stackResolver.resolve(stackName)` produces the write target AND the
  // read source, so the two can never name different stacks.
  resolveTarget: async (stackName) => {
    const connections = await stackResolver.resolve(stackName);
    return {
      storageClient: connections.storageClient,
      // The stack's stored PUBLIC object-store endpoint (StackConfig.minioEndpoint).
      // `stackResolvedMinioEndpoint` deliberately returns undefined for the
      // env-override and in-memory paths, which is precisely the
      // "no provisioned object store" case ADR-026 D2 reason 1 keeps on the
      // fallback tiers.
      objectStoreEndpoint: stackResolvedMinioEndpoint(connections),
      resolveEndpoint: async (publicEndpoint: string) => {
        // The object-store INSTANCE this stack's bytes live in. Its name is the
        // stack name (every STACK_SERVICES instance is created under it), which
        // is what `s3Config.stackName` carries — undefined on the env-override
        // path, where there is no stack record to read.
        const instanceName = connections.s3Config?.stackName;
        // ...and the SERVICE that instance belongs to, from that stack's own
        // record (issue #1404). Omitted when it is the legacy store, which is
        // both the resolver's default and what a stack with no record resolves
        // to — so every stack provisioned before #1403 resolves its profiles
        // endpoint exactly as it did before this change.
        const objectStoreServiceId = await stackObjectStoreServiceId(instanceName);
        return objectStoreServiceId === LEGACY_OBJECT_STORE_SERVICE_ID
          ? resolveProfilesObjectStoreEndpoint(publicEndpoint, instanceName)
          : resolveProfilesObjectStoreEndpoint(
              publicEndpoint,
              instanceName,
              objectStoreServiceId
            );
      },
      // Same resolution as the write target above — the profile store that
      // belongs to `stackName`, never the ambient request-scoped repository.
      listProfiles: () => connections.profiles.list()
    };
  }
});
// Boot-time publish: explicitly the DEFAULT stack (no ambient request exists
// here), because the URL it returns seeds the process-global `profilesUrl` the
// resolver below computes.
const publishedProfilesIndex = await publishProfileIndexToObjectStore(undefined);
const publishedProfilesIndexUrl = publishedProfilesIndex.ok
  ? publishedProfilesIndex.indexUrl
  : undefined;

// Tier 4 (issue #315): resolve an operator-supplied full profiles-index URL from
// the provisioned stack record at boot, where the parameter store is already
// awaited (see paramStore above). Undefined when there is no store, no stack, or
// the field is unset — in which case resolveEncoreProfilesUrl falls through to
// the remote default, byte-identical to pre-#315 behaviour.
//
// Read even when a PUBLISHED index exists (issue #1271): the published URL is
// the DEFAULT stack's, and the per-stack resolver below re-runs this same tier
// chain for each stack. A stack that cannot publish to its own bucket must be
// able to fall through to tier 4 for THIS deployment rather than skipping
// straight to the remote default seed index — so the value has to be resolved
// at boot, where the parameter store is awaited. The two env-var tiers above
// still short-circuit it: they outrank tier 4 for every stack alike.
const paramStoreProfilesUrl =
  publicBaseUrl || process.env['ENCORE_PROFILES_URL_OVERRIDE']
    ? undefined // a higher tier (override / app path) wins for every stack; skip the param-store read entirely
    : await resolveEncoreProfilesUrlFromParamStore({
        paramStore,
        namespace: STACK_CONFIG_NAMESPACE,
        onError: (err) =>
          app.log.warn(
            { err },
            'profiles URL: failed to resolve from parameter store; falling back to remote default index'
          )
      });
const resolvedProfilesUrl = resolveEncoreProfilesUrlWithOrigin(
  encoreProfilesUrl,
  paramStoreProfilesUrl,
  publishedProfilesIndexUrl
);
const encoreScalerProfilesUrl = resolvedProfilesUrl.url;
// Log the RESOLVED TIER and URL (ADR-026 §4, the five-tier-resolver trade-off):
// with a fifth tier an operator must be able to read, from one line, which
// origin Encore will actually fetch.
app.log.info(
  {
    profilesUrl: encoreScalerProfilesUrl,
    origin: resolvedProfilesUrl.origin,
    publishOutcome: publishedProfilesIndex.ok ? 'published' : publishedProfilesIndex.reason
  },
  'Encore profilesUrl resolved (ADR-026 tier order: override -> published object-store index -> app path -> parameter store -> remote default)'
);
if (resolvedProfilesUrl.origin === 'remote-default') {
  app.log.warn('profiles URL unresolved to local store (neither PUBLIC_BASE_URL nor ENCORE_PROFILES_URL_OVERRIDE set, no parameter-store value / no OSC-derived app URL) — Encore instances will fetch profiles from the remote default index instead of the local profile store');
}

// Live scaler/queue wiring. These are mutable holders, not startup-time
// constants: when the API boots with no provisioned stack there is no Valkey,
// so the scaler, packaging service, and callback poller all start disabled.
// The moment a stack is provisioned (POST /api/v1/provision writes its redisUrl
// to the parameter store and fires onStackChange), reconcileScaler() activates
// them against that stack's Valkey — no restart required (#103). On deprovision
// the same reconcile tears them back down.
//
// The router option objects registered below (assetRouterOptions,
// jobsRouterOptions, internalRouterOptions, encoreCompatRouterOptions,
// scalerRouterOptions) hold these same connections by reference. Fastify handlers
// read them from `opts` live on each request, so mutating the option objects here
// after (de)activation is picked up without re-registering any plugin.
let encore: EncoreClient | undefined;
let sharedRedis: IORedis | undefined;
let packaging: PackagingService | undefined;
let scalerRegistry: WorkspaceEncoreScalerRegistry | undefined;
let stopEncoreCallbackPoller: (() => void) | undefined;
// Everything the callback poller needs except the Valkey it drains, captured at
// activation so a poller can be started per stack Valkey later.
let callbackPollerOptions: Omit<PollerDeps, 'redis'> | undefined;
let activationConnectionId: string | undefined;
// Callback pollers for every stack Valkey other than the activation one, keyed
// by connectionId and tracking which stacks each one serves (#1213). See
// syncStackCallbackPollers and stopCallbackPollersForStack.
const stackCallbackPollers = new StackCallbackPollerRegistry();
// Stacks a teardown reported as having lost their Valkey while their stored
// config survives (#1213). Fed by the DELETE route's onStackQueuePresence hook
// and consulted by syncStackCallbackPollers, which refuses to arm a poller
// against a store a teardown has already removed.
const removedStackQueues = new RemovedStackQueues();
// The stack whose Valkey the activation poller (stopEncoreCallbackPoller) is
// bound to, when that connection is a stack's OWN store (#1213). Set by
// syncStackCallbackPollers, which is the only place a stack is matched to the
// activation connectionId; undefined on a single-Valkey env-override
// deployment, where no stack owns the connection.
let activationPollerStackKey: string | undefined;

// The Valkey a stack's scaler state lives on. Since #615 each provisioned stack
// has its own Valkey and its scaler loop, the callback listeners paired with its
// Encore instances, its packaging pins and its retry bookkeeping all live there;
// the "activation" connection (`sharedRedis`) is merely the first-listed stack's
// Valkey plus the fallback for the fixed single-stack deployment context. Every
// consumer outside a scaler loop — routes, hooks, the packaging queue — resolves
// its connection through these two accessors, which go through the registry so
// they hand out the identical connection object the stack's loop uses.
//
// `stackRedisForEncoreJob`: by the stack encoded in the job id (the loop key).
// `stackRedisForAmbientStack`: by the stack the current request or background
// worker runs in (the resolver-confirmed identity, never the raw header). With
// no ambient stack, the first-listed stack's connection.
async function stackRedisForEncoreJob(encoreJobId: string): Promise<IORedis | undefined> {
  if (!scalerRegistry) return undefined;
  return scalerRegistry.redisForEncoreJob(encoreJobId);
}
async function stackRedisForAmbientStack(): Promise<IORedis | undefined> {
  if (!scalerRegistry) return undefined;
  const stackName = currentDocumentStackName();
  if (!stackName) return sharedRedis;
  return (await scalerRegistry.resolveStackRedis(stackName)).redis;
}

// PROCESS-WIDE FALLBACK bucket names, for the env-override (single global
// object store) path and for a request that resolves to no stack.
//
// NOT the per-stack truth. Since issue #1301 a stack may be bound to an
// operator-named bucket (`sourceStorage.bucket` / `packagedStorage.bucket` with
// `HONOUR_CUSTOM_BUCKETS` on), recorded as `StackConfig.sourceBucket` /
// `StackConfig.packagedBucket`. Every per-stack consumer resolves THOSE:
// `WorkspaceConnections.{sourceBucket,packagedBucket}` come from the stored
// config (services/workspace-stack.ts), and the on-demand packager reads
// `stackCfg.packagedBucket` below. These two constants are only the last
// fallback when no stack config supplies one, which is why they stay
// env-overridable (12-factor, ADR-002) rather than hard-coded.
//
// The defaults are the shared ones from services/custom-buckets.ts so this
// fallback and the bucket names the provision route creates cannot drift.
const sourceBucket =
  process.env['MINIO_SOURCE_BUCKET'] ?? DEFAULT_SOURCE_BUCKET;
const outputBucket =
  process.env['MINIO_PACKAGED_BUCKET'] ?? DEFAULT_PACKAGED_BUCKET;

// #1226: object storage for the transcode OUTPUT bucket of the stack the caller
// is currently running inside. Both transcode-completion paths (the callback
// poller and POST /api/v1/internal/encore-callback) hand this to
// completeTranscode, which invokes it ONLY when a completion arrives for a job
// the user already CANCELLED — the output of the stopped run is then reclaimed
// so the job record (`cancelled`), its renditionCount (0) and the files in the
// bucket agree. `resolve()` (not `resolveCached`) so it also warms the entry on
// the poller path, which re-enters the job's PERSISTED stack rather than a
// request-warmed one; `conns.packagedBucket` is the stack's own output bucket,
// the same value the transcode submit paths resolve for `outputBucket`
// (src/routes/assets.ts). Returns undefined when the stack has no object
// storage, in which case the discard is still recorded durably on the job.
//
// #1044 widened it to take an optional bucket so the SAME binding also serves
// the superseded-output delete path (a re-run removing the generation it just
// replaced). `bucket` omitted keeps the #1226 meaning — this stack's own output
// bucket — so a rendition recorded as a plain key and the packaged subfolder
// both resolve there; an explicit bucket covers a rendition recorded as
// `s3://<other-bucket>/<key>` (the same per-bucket handling the archived-asset
// purge sweep does via `storageForBucket`). A function with an optional
// parameter still satisfies the zero-argument `resolveOutputStorage` contract,
// so the #1226 call sites are untouched.
const resolveStackObjectStorage = async (
  bucket?: string
): Promise<WorkspaceStorage | undefined> => {
  const conns = await stackResolver.resolve(currentRequestStackName());
  if (!conns.storageClient) return undefined;
  return new WorkspaceStorage(conns.storageClient, bucket ?? conns.packagedBucket);
};
const resolveTranscodeOutputStorage = resolveStackObjectStorage;

// S3 reader for URL-pull ingest of s3:// sources (issue #5). This reads the
// source object via a MinIO client. With per-workspace stacks the worker runs
// detached and the global pullDeps cannot carry a per-request workspace, so we
// bind it only for the explicit env-override (single global MinIO) path. In the
// provisioned multi-stack case s3:// pull is unsupported (http/https pull still
// works); this is tracked for follow-up route plumbing.
const envMinioClient = process.env['MINIO_URL']
  ? (await stackResolver.resolve()).storageClient
  : undefined;
const pullDeps = envMinioClient ? { openS3: makeS3Reader(envMinioClient) } : undefined;

// PipelineExecution tracking (PipelineExecution feature). In-memory: executions
// are ephemeral orchestration state advanced by OSC completion callbacks. Shared
// between the assets router (creates executions) and the internal router
// (advances them from transcode/package callbacks). Declared up front so the
// callback poller (started on scaler activation) can advance executions.
const pipelineRepository = new PerWorkspacePipelineRepository(stackResolver);

// Asset comments (issue #135), persisted since issue #1046. Review comments are
// durable editorial content, so they live in the resolved stack's CouchDB and
// survive a restart.
//
// Wired through the SAME per-workspace path as every other durable repository —
// the `comments` field on WorkspaceConnections (src/services/workspace-stack.ts),
// reached through this facade exactly like pipelineRepository above. NOT gated on
// COUCHDB_URL: that env var only activates the deployment-global override
// (buildEnvConnections), so a deployment that provisions its stack via
// POST /api/v1/provision — where the CouchDB URL comes from the parameter store
// via buildConnectionsFromStack — would never have reached the Couch-backed store
// and #1046 would reproduce. The facade warns (app.log) on any resolution that
// lands on the in-memory implementation, naming the reason.
// Shared with the assets router, which owns POST/GET /:id/comments.
const commentRepository = new PerWorkspaceCommentRepository(stackResolver, app.log);

// Read the first provisioned stack's Valkey URL from the parameter store, or a
// classified reason why none could be resolved. Self-discovered: there is no
// REDIS_URL env var — the URL only exists once POST /api/v1/provision has run.
//
// Issue #780: this used to open-code its own parameter-store read, which
// disagreed with the namespace the rest of the app used, so it resolved nothing
// and the scaler silently never activated. It now goes through
// stackResolver.resolveStackConfig() — the SAME read path every other consumer
// uses — so the two cannot diverge again.
//
// Since #804 that read path is the CONSTANT STACK_CONFIG_NAMESPACE on both the
// read and the write side (there is no derived namespace and no legacy fallback
// any more), plus a bounded one-shot migration that adopts a pre-#804 stack
// config written under a derived namespace and rewrites it under the constant.
// See services/scaler-redis-url.ts.
async function resolveStackRedis(): Promise<StackRedisResolution> {
  return resolveStackRedisUrl(stackResolver);
}

// The queue key to enqueue the ambient stack's packaging jobs onto: the key its
// packager was created with (StackConfig.packagerQueue), or `defaultKey` for a
// packager provisioned before per-stack keys existed and for deployments
// without a parameter store.
async function packagingQueueKey(defaultKey: string): Promise<string> {
  if (!paramStore) return defaultKey;
  const names = await paramStore.listStackNames(STACK_CONFIG_NAMESPACE);
  const stackName = packagingStackName(names, currentRequestStackName());
  if (!stackName) return defaultKey;
  const cfg = await paramStore.loadStackConfig(STACK_CONFIG_NAMESPACE, stackName);
  return cfg?.packagerQueue ?? defaultKey;
}

// Bring the scaler, packaging service, and callback poller up against a stack's
// Valkey. Idempotent: a no-op when already active on the same URL. This is
// invoked at startup (if a stack already exists) and from onStackChange the
// moment a stack is first provisioned (#103).
function activateScaler(redisUrl: string): void {
  if (sharedRedis) return; // already active

  // ENCORE_S3_ENDPOINT et al. allow the operator to pass MinIO credentials to
  // every Encore instance the scaler spawns. Without these Encore resolves
  // s3:// URIs against AWS S3 and fails with 404.
  const encoreS3Endpoint = process.env['ENCORE_S3_ENDPOINT'];
  const encoreS3AccessKey = process.env['ENCORE_S3_ACCESS_KEY'] ?? process.env['MINIO_ACCESS_KEY'] ?? 'admin';
  const encoreS3SecretKey = process.env['ENCORE_S3_SECRET_KEY'] ?? process.env['MINIO_SECRET_KEY'] ?? process.env['MINIO_ROOT_PASSWORD'];

  // Hand each spawned transcoder the IN-CLUSTER object-store endpoint instead of
  // the public ingress URL (issue #991), so one long single-connection read of a
  // large source is not severed mid-stream by the ingress
  // (docs/investigations/294-minio-ingress-longlived-connections.md). Env vars are
  // read HERE ONLY and passed to the resolver as typed options; the resolver
  // itself is opt-out, probe-gated, and falls back to the public endpoint with a
  // logged warning (it never throws, and it cannot fail startup). Client-facing
  // URLs are untouched — see the sibling-path audit in
  // docs/investigations/991-internal-object-store-endpoint-paths.md.
  // The in-cluster address comes from the platform's own contract first —
  // `getInternalEndpoint(context, serviceId, instanceName, token)` returning
  // `{ serviceDns, ports, publicAccess }` (@osaas/client-core
  // lib/core.d.ts:130-148) — with derivation from the stored public endpoint
  // kept only as the fallback (the platform reports `ports: []` for
  // object-store, so the PORT still comes from ENCORE_S3_INTERNAL_PORT /
  // the 8080 default).
  //
  // WHICH object store it addresses is per stack (issue #1404) and is NOT
  // decided here: `resolveEncoreS3Config` resolves the spawning stack's own
  // recorded serviceId from the config it has already loaded and passes it into
  // this resolver per call (services/encore-s3-config.ts). One resolver instance
  // therefore serves stacks on different object-store services, and its caches
  // are keyed by (serviceId, instance) so two stacks cannot share an answer.
  const internalEndpointSettings = resolveInternalEndpointSettings(process.env);
  const resolveTranscoderEndpoint = makeInternalEndpointResolver({
    enabled: internalEndpointSettings.enabled,
    lookup: makeOscInternalEndpointLookup({ oscContext, log: app.log }),
    port: internalEndpointSettings.port,
    probeTimeoutMs: internalEndpointSettings.probeTimeoutMs,
    log: app.log
  });

  const redis = new IORedis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: null });
  sharedRedis = redis;

  // Best-effort probe (issue #336): does a packager instance currently exist for
  // this stack? The packager instance shares the stack name (like every
  // STACK_SERVICES instance — see services/packager-provisioning.ts), so a
  // getInstance(name = stackName) is the ground-truth existence check. Used ONLY
  // to shape the stalled-package diagnostic (present=true => "no completion
  // signal"; present=false => "no packager instance"). Any failure surfaces as a
  // thrown probe, which the reconciler catches and renders as present=unknown —
  // it never gates the bounded timeout.
  const probePackagerPresent = async (): Promise<boolean> => {
    if (!paramStore) {
      throw new Error('parameter store unavailable; cannot resolve stack name');
    }
    const names = await paramStore.listStackNames(STACK_CONFIG_NAMESPACE);
    // The ambient stack's packager: the stalled-package sweep runs once inside
    // each provisioned stack, and each stack has its own packager.
    const stackName = packagingStackName(names, currentRequestStackName());
    if (!stackName) {
      throw new Error('no provisioned stack; cannot resolve packager instance');
    }
    const packagerApi = packagerOscApiFromContext(oscContext);
    const sat = await packagerApi.getServiceAccessToken(PACKAGER_SERVICE_ID);
    const instance = await packagerApi.getInstance(
      PACKAGER_SERVICE_ID,
      stackName,
      sat
    );
    return instance !== undefined && instance !== null;
  };

  // #1218: stall bound for a silently hung encode, in milliseconds. A
  // non-numeric or non-positive value is ignored in favour of the detector's
  // default (DEFAULT_TRANSCODE_STALL_TIMEOUT_MS) — a misconfigured bound must
  // never shorten to zero and start failing healthy encodes.
  const parsedStallTimeout = Number(process.env['ENCORE_TRANSCODE_STALL_TIMEOUT_MS']);
  const encoreTranscodeStallTimeoutMs =
    Number.isFinite(parsedStallTimeout) && parsedStallTimeout > 0
      ? parsedStallTimeout
      : DEFAULT_TRANSCODE_STALL_TIMEOUT_MS;

  scalerRegistry = new WorkspaceEncoreScalerRegistry({
    // Process-global fallback connection (env-override single-stack / tests):
    // used only when resolveRedisUrl below cannot resolve a per-stack URL.
    redis,
    redisUrl,
    // Resolve each stack's OWN Valkey URL from the parameter store at loop
    // creation time (issue #615), mirroring resolveS3Config's per-stack MinIO
    // resolution below. Each provisioned stack has its own valkey-io-valkey
    // instance (routes/provision.ts step 3) and its own StackConfig.redisUrl
    // (services/param-store.ts). `stackKey` is the EFFECTIVE stack identity the
    // transcode request resolved to (decoded from the encoreJobId contextId), so
    // we load that stack's config by name directly and return its redisUrl.
    // Only when that exact stack has no stored config (e.g. the fixed
    // DEPLOYMENT_CONTEXT of a single-stack env-override deployment, which is not
    // itself a stack name) do we fall back to the first-provisioned stack — so a
    // named stack's queue is never mis-routed to the first-provisioned Valkey,
    // while single-stack behaviour is unchanged. Returns undefined when nothing
    // resolves, and the registry then reuses the process-global connection.
    resolveRedisUrl: async (stackKey: string): Promise<string | undefined> => {
      if (!paramStore) return undefined;
      try {
        let config = await paramStore.loadStackConfig(STACK_CONFIG_NAMESPACE, stackKey);
        if (!config) {
          const names = await paramStore.listStackNames(STACK_CONFIG_NAMESPACE);
          if (names.length > 0) {
            config = await paramStore.loadStackConfig(STACK_CONFIG_NAMESPACE, names[0]!);
          }
        }
        return config?.redisUrl && config.redisUrl.length > 0 ? config.redisUrl : undefined;
      } catch (err) {
        app.log.warn({ err, stackKey }, 'encore-scaler: failed to resolve per-stack Valkey URL from parameter store');
        return undefined;
      }
    },
    // Open a Valkey connection for a resolved per-stack URL (issue #615). Same
    // construction as the process-global connection in activateScaler above so
    // lifecycle semantics (lazyConnect, unbounded per-request retries) match.
    makeRedis: (url: string) => new IORedis(url, { lazyConnect: true, maxRetriesPerRequest: null }),
    // Enumerate the provisioned stacks so a read-only observer can cover a stack
    // whose loop has not been created in this process yet (issue #1074). Same
    // namespace and same read path as resolveRedisUrl above, so the two cannot
    // disagree about which stacks exist. Returns [] when the parameter store is
    // unconfigured; the registry then reports only the stacks it already holds a
    // connection for.
    listStackKeys: async (): Promise<string[]> => {
      if (!paramStore) return [];
      return paramStore.listStackNames(STACK_CONFIG_NAMESPACE);
    },
    // Warm floor. Resolved at boot (#1078): a persisted minInstances from a
    // previous PATCH wins over ENCORE_MIN_INSTANCES, which stays the value for a
    // deployment never configured through the API. This is the floor the loops
    // actually enforce, so a restored config reaches the live loops rather than
    // only being echoed by GET /scaler/config.
    minInstances: encoreMinInstances,
    oscContext,
    maxInstances: encoreMaxInstances,
    // Optional opt-in job-throughput cap (issue #580, ADR-020). Forwarded to
    // every per-workspace scaler client; the submit path rejects over-limit
    // submissions with a 429 `job_throughput_cap_exceeded`. Unset => no cap.
    maxQueuedJobs: encoreMaxQueuedJobs,
    idleTimeoutMs: encoreIdleTimeoutMs,
    // Gate first-job dispatch on confirmed outbound callback-listener TLS trust
    // (issue #463): bounded wait before a freshly spawned instance is eligible.
    callbackTrustTimeoutMs: encoreCallbackTrustTimeoutMs,
    // Per-request bound for a single probe request (issue #1171).
    callbackProbeRequestTimeoutMs: encoreCallbackProbeTimeoutMs,
    // Grace window for reconcile's dropped-job diff (issue #708): skip jobs the
    // callback poller recorded completing (keys.jobCompletionSeen) within this
    // window rather than re-raising them as silently dropped.
    reconcileGraceMs: encoreReconcileGraceMs,
    // Readiness budget for a freshly created instance (issue #1071): sized for
    // OSC provisioning a new worker node, not just a pod start.
    spawnReadyTimeoutMs: encoreSpawnReadyTimeoutMs,
    // Gateway-timeout handling for a create that 504'd (issue #1286): adopt the
    // instance the platform is still building instead of asking for a new name
    // next tick, and hold the next create off while the platform is slow.
    spawnAdoptProbeTimeoutMs: encoreSpawnAdoptProbeTimeoutMs,
    spawnGatewayBackoffMs: encoreSpawnGatewayBackoffMs,
    // Bound the load scale-up itself puts on the platform (issue #1322): at most
    // this many spawns in flight across every workspace this process serves, and
    // a hold-off that lengthens per consecutive failure up to this ceiling.
    maxConcurrentSpawns: encoreMaxConcurrentSpawns,
    spawnBackoffMaxMs: encoreSpawnBackoffMaxMs,
    // Point each spawned Encore instance at our own public profile index so it
    // loads the operator-managed profiles from CouchDB (issue #84).
    profilesUrl: encoreScalerProfilesUrl,
    // Size each spawned instance's OUTPUT upload (issue #1221): an operator-set
    // tunable for the transcoder's multipart part size. Unset sends the service's
    // own default (no behaviour change). Whether it affects the large-output
    // upload failure is not established; see upload-part-size.ts.
    uploadPartSizeBytes: encoreUploadPartSizeBytes,
    // …and point it at THAT STACK's profile index (issue #1164), resolved from
    // the stack itself on EVERY boot (issue #1271). The scaler's loop key is the
    // EFFECTIVE stack identity the transcode request resolved to (issue #615),
    // and a spawned instance fetches its profilesUrl with a header-less,
    // tokenless GET — so unless the stack is in the URL, every stack's Encore
    // reads the FIRST listed stack's profile store and a profile created against
    // a non-first stack cannot be used by the stack it was created on.
    //
    // Rewriting the process-global `encoreScalerProfilesUrl` was only ever
    // sufficient while that URL was the app-path form: once the boot-time
    // publish into the DEFAULT stack's bucket succeeds (which is what a RESTART
    // changes — on a fresh instance no bucket exists yet), the global URL is the
    // default stack's bucket index and has no stack-scoped rewrite, so every
    // stack inherited it (#1271). The resolver below re-runs the whole ADR-026
    // tier chain per stack with THAT stack's own published index as tier 2, and
    // returns undefined for a loop key that is not a stack name — leaving the
    // single-stack/env-override deployments on the process-global URL unchanged.
    resolveProfilesUrl: makePerStackProfilesUrlResolver({
      defaultProfilesUrl: encoreProfilesUrl,
      ...(paramStoreProfilesUrl ? { paramStoreProfilesUrl } : {}),
      // The stack-scoped publisher already wired above: ONE stack name selects
      // both the bucket written to and the profile store read from, so a
      // per-stack resolution can never mix two stacks' scopes (#1207 BLOCKING 1).
      publishForStack: (stackName: string) => publishProfileIndexToObjectStore(stackName),
      log: app.log
    }),
    // Local-dev fallback only: ENCORE_S3_ENDPOINT is used verbatim for all
    // workspaces when set. On OSC this is unset and resolveS3Config below
    // resolves the MinIO endpoint per workspace from the parameter store.
    s3Config: encoreS3Endpoint && encoreS3SecretKey ? {
      endpoint: encoreS3Endpoint,
      accessKeyId: encoreS3AccessKey,
      secretAccessKey: encoreS3SecretKey
    } : undefined,
    // Resolve the MinIO endpoint from the parameter store at loop creation time
    // so no static ENCORE_S3_ENDPOINT env var is required on OSC. The scaler's
    // pool key is the EFFECTIVE stack identity the transcode request resolved to
    // (issue #615 — see assets router transcodeContext), so `stackKey` IS the
    // named stack: load its config by name directly. Only when that exact stack
    // has no stored config (e.g. the fixed DEPLOYMENT_CONTEXT of a single-stack
    // env-override deployment, which is not itself a stack name) do we fall back
    // to the first provisioned stack — so single-stack behaviour is unchanged
    // while a named stack is never mis-resolved to the first-provisioned one.
    //
    // FAIL LOUD (issue #804). Delegated to resolveEncoreS3Config
    // (services/encore-s3-config.ts), which reads the stack config under the
    // CONSTANT namespace — the same segment the provision route writes under —
    // and THROWS rather than returning undefined when no endpoint is resolvable
    // and no static ENCORE_S3_ENDPOINT fallback is configured. Returning
    // undefined there is what turned a config miss into an Encore instance with
    // no s3Endpoint (instance-pool.ts:368-372), an `s3://` input resolved
    // against the wrong endpoint, and an unexplained 404.
    resolveS3Config: (stackKey: string) =>
      resolveEncoreS3Config(
        {
          paramStore,
          secretAccessKey: encoreS3SecretKey,
          // Seed for the per-stack object-store credential (issue #1094). The
          // resolver uses it only when the resolved stack's stored config
          // carries an `objectStoreAccessKeyId`; otherwise the legacy
          // deployment-wide secret above is used, unchanged.
          objectStoreCredentialSeed: process.env['MINIO_ROOT_PASSWORD'],
          // A configured static endpoint is a complete, intentional
          // configuration: defer to it (the registry reads undefined as "use
          // the static s3Config", workspace-registry.ts:206-209) instead of
          // throwing.
          staticFallbackConfigured: Boolean(encoreS3Endpoint && encoreS3SecretKey),
          log: app.log,
          // Issue #991: map the stack's PUBLIC endpoint to the in-cluster Service
          // address for the TRANSCODER ONLY. Applied to BOTH scaler spawn paths,
          // because both take this one resolver
          // (workspace-registry.ts:206-209 getOrCreate and :346-351
          // resumeExistingWorkspaces).
          //
          // This hook only ever sees an endpoint that came from the STACK
          // CONFIG, so it always applies. A static ENCORE_S3_ENDPOINT never
          // reaches it: in that case resolveEncoreS3Config returns undefined
          // and the registry uses the `s3Config` above verbatim. See
          // mapEndpointForTranscoder in encore-s3-config.ts.
          resolveEndpoint: resolveTranscoderEndpoint
        },
        stackKey
      ),
    // When the scaler dispatches a queued job to an Encore instance, advance the
    // Job record queued->running and the source asset to `processing`. The
    // scaler has no repositories of its own, so we resolve the job here by the
    // encoreJobId (our externalId) it was submitted with.
    onDispatched: (encoreJobId: string) =>
      inEncoreJobStack(encoreJobId, async () => {
        const found = await jobRepository.findByEncoreJobId(encoreJobId);
        if (!found) return;
        const { job } = found;
        if (job.status === 'queued' || job.status === 'pending') {
          await jobRepository.update(job.id, { status: 'running' });
        }
        if (job.assetId) {
          await assetRepository.update(job.assetId, { status: 'processing' });
        }
      }),
    // Durably capture each Encore dispatch on the Job record (ADR-012, #380).
    // The scaler already records the attempt count in the TTL'd Valkey key and
    // clears it on re-dispatch/settle; this appends the same attempt to the
    // CouchDB-backed encodeAttemptLog so the history survives after the Valkey
    // key expires (#374 reads attempts after the job finishes). The scaler owns
    // no repositories, so we resolve the job here by its encoreJobId. Best-
    // effort: the scaler swallows failures so a durable-write hiccup never
    // re-queues an already-dispatched job.
    onEncodeDispatched: (encoreJobId: string, attempt: number) =>
      inEncoreJobStack(encoreJobId, async () => {
        const found = await jobRepository.findByEncoreJobId(encoreJobId);
        if (!found) return;
        await jobRepository.appendEncodeAttempt(found.job.id, { index: attempt });
      }),
    // Once per tick, reconcile transcode jobs stuck non-terminal against Encore's
    // terminal FAILED / garbage-collected (404) outcomes (issue #273). A failed
    // Encore job never produces a completion message (the callback listener only
    // enqueues SUCCESSFUL jobs), so without this the VideoCore job stays
    // `running` and its asset `processing` forever. The scaler owns no repos, so
    // we supply the repo-driven sweep here; `scalerRegistry` is the EncoreClient
    // whose getJobStatus() polls Encore. Best-effort: errors are swallowed inside
    // the sweep so a reconcile failure never breaks the tick.
    reconcileFailedTranscodes: async () => {
      // Both sweeps below are repository-driven, and the repositories resolve the
      // AMBIENT request stack (issue #1058) — of which a scaler tick has none, so
      // they previously only ever enumerated the first-listed stack. A transcode
      // on any other stack then had no terminal-state path at all: the
      // reproduction in #1058 was settled by exactly this reconciler. Run the
      // sweeps once inside EACH provisioned stack's context instead. With no
      // parameter store (env override / bare local run) the list is empty and the
      // single default resolution runs, byte-identical to before.
      //
      // #1098: the inline per-stack loop this used to carry is now the shared
      // `forEachStack` helper, which the four retention/quota sweeps below use
      // too — one mechanism, and it adds per-stack failure isolation here.
      const runSweepsForCurrentStack = async (): Promise<void> => {
        await reconcileFailedTranscodes({
          jobs: jobRepository,
          assets: assetRepository,
          pipeline: pipelineRepository,
          // scalerRegistry implements EncoreClient; getJobStatus() decodes the
          // workspace from the encore job id and polls the right instance. It is
          // assigned below (encore = scalerRegistry) before any tick fires.
          encore: scalerRegistry!,
          stallTimeoutMs: encoreStallTimeoutMs,
          // #829: this sweep is one of the three paths that apply a transcode
          // terminal state, and the only one that can see a job whose Encore
          // record was garbage-collected (404 past the stall timeout) — the
          // completion poller's sweep cannot, since it only reconciles jobs Encore
          // still reports. Same dispatcher instance the internal router and the
          // poller get, so the failure events are identical whichever path noticed.
          webhookDispatcher,
          logger: {
            info: (...a: unknown[]) => app.log.info(a),
            warn: (...a: unknown[]) => app.log.warn(a)
          }
        });
        // Bound the `package` pipeline step (issue #336) on the same tick: a
        // `package` step still `running` past packageStallTimeoutMs is failed with
        // a diagnostic distinguishing "no packager instance" from "no completion
        // signal". The packager step is advanced ONLY by the packager completion
        // callback, so without this bound a missing packager / lost callback /
        // stalled packager job leaves it running forever. Best-effort: the sweep
        // swallows per-execution errors and never throws into the tick.
        await reconcileStalledPackages({
          pipeline: pipelineRepository,
          // #976: settle the stalled step's `package` job with the same
          // diagnostic, so a swept run is explained in GET /api/v1/jobs too.
          jobs: jobRepository,
          // Best-effort presence probe used ONLY to shape the diagnostic message.
          // It resolves the stack name (the packager instance shares it) and asks
          // OSC whether a packager instance exists. Any failure -> undefined, and
          // the message degrades to present=unknown rather than mis-attributing a
          // cause. Never gates the timeout.
          packagerPresent: probePackagerPresent,
          // #1265: a swept run is one of the two places a packaging failure is
          // attributed, so settle a pending DRM protection for it too —
          // otherwise an encrypted run whose completion signal never arrives
          // stays `drm.status='pending'` forever (ADR-008 §12). Read through the
          // module-scoped service at CALL time: the sweep closure is built
          // before `packaging` is constructed below. Best-effort and a no-op for
          // every clear asset.
          settleProtectionFailure: async (assetId, failingPackageJobId) =>
            packaging?.settleProtectionFailure(assetId, failingPackageJobId),
          stallTimeoutMs: packageStallTimeoutMs,
          logger: {
            info: (...a: unknown[]) => app.log.info(a),
            warn: (...a: unknown[]) => app.log.warn(a)
          }
        });
      };
      await forEachStack(
        { resolver: stackResolver, label: 'encore-reconcile', logger: sweepLogger },
        runSweepsForCurrentStack
      );
    },
    // When the scaler's reconcile() detects that tracked jobs have silently
    // vanished from an Encore instance's live QUEUED/IN_PROGRESS set with no
    // completion callback (issue #449, ADR-016 Direction 2 — reconcile-driven
    // terminal settle), it raises the ids here. The scaler owns no repositories,
    // so main.ts performs the terminal write: resolve each id to its Job (by the
    // encoreJobId / externalId it was submitted with, as onDispatched does) and
    // route it through the SAME idempotent settle path the #273 sweep uses
    // (completeTranscode({ success: false }) + pipeline-lock release). Reusing
    // settleFailedTranscode guarantees identical asset/pipeline side-effects and
    // first-terminal-write-wins idempotency, so a late SUCCESSFUL callback cannot
    // clobber the settle. Best-effort per id: one job's failure never blocks the
    // rest, and the scaler already swallows a thrown hook.
    // #515: when the scaler classifies a job 'interrupted_by_scaledown' at the
    // drain boundary (#514) and re-enqueues it for auto-retry, annotate the
    // caller-facing Job record with the distinguishable, recoverable reason so a
    // Media Developer can tell an interruption apart from a genuine media
    // failure. This is an ADDITIVE annotation ONLY: the job stays `running`
    // (it is being auto-retried), so the status enum is untouched and existing
    // consumers are unaffected. The scaler owns no repositories, so we resolve
    // the job here by its encoreJobId (externalId), exactly as onDispatched does.
    // Best-effort: the scaler swallows a thrown hook so a repo hiccup never
    // blocks the re-enqueue that already succeeded.
    // #1058: the repositories resolve the AMBIENT request stack, and a scaler
    // hook fires outside any request — so run the lookup/update inside the stack
    // decoded from the encore job id, exactly as onDispatched/onJobsDropped do.
    onJobInterrupted: (encoreJobId: string, reason: 'interrupted_by_scaledown') =>
      inEncoreJobStack(encoreJobId, async () => {
        const found = await jobRepository.findByEncoreJobId(encoreJobId);
        if (!found) return;
        await jobRepository.update(found.job.id, {
          interrupted: true,
          interruptionReason: reason
        });
      }),
    // Second operational-log producer (issue #998, parent #985): every scaler
    // control-loop spawn/dispatch/reap/tick FAILURE is appended here as well as
    // written to the container's stdout. The SAME store GET /api/v1/logs reads
    // (`logStore` above, durable since #996) and the pipeline-step producer
    // (#995) writes to — scaler entries carry `category: 'encore-scaler'` and an
    // `encore-scaler/<phase>: ` message prefix, so they are filterable with the
    // existing `q` parameter and never confusable with pipeline-step entries.
    //
    // Additive, not a substitute for the pipeline-step producer (architect's
    // note on #998): the scaler is opt-in per deployment, so it does not fire on
    // every ingest run and cannot alone populate the tab.
    //
    // WRAPPED IN THE EMITTING WORKSPACE'S STACK (#998 review finding 2).
    // `logStore` is a PerWorkspaceLogStore: every call resolves the AMBIENT
    // request stack (src/data/per-workspace-repos.ts) and the scaler runs on a
    // `setInterval`, outside any request — so a bare `logSink: logStore` wrote
    // EVERY workspace's failures to the default stack, where
    // GET /api/v1/logs for any other workspace could never see them. The sink
    // therefore enters the stack the loop names before delegating, which is the
    // same fix #1058 applied to the sibling repo-bridge hooks above
    // (onDispatched / onJobInterrupted / onJobsDropped, all via
    // inEncoreJobStack). `logScalerEvent` is fire-and-forget and swallows the
    // rejection, so returning the promise cannot break the loop.
    logSink: {
      // `async` because LogSink.append is declared `LogRecord |
      // Promise<LogRecord>` (src/services/log-store.ts LogSink.append) while
      // inScalerStack takes a promise-returning callback. The append is still
      // INVOKED synchronously inside the stack context, which is what the
      // AsyncLocalStorage read in PerWorkspaceLogStore.store() needs.
      append: (input, context) =>
        inScalerStack(context?.workspaceId, async () => logStore.append(input))
    },
    // #1218: hoisted below so the stall path can converge on this EXACT
    // handler (see settleOrRetryEncoreJobDrops).
    onJobsDropped: (drops) => settleOrRetryEncoreJobDrops(drops)
  });
  encore = scalerRegistry;

  // The ONE handler every detected transcode failure signal converges on.
  //
  // Extracted from the inline `onJobsDropped` hook above (unchanged body) by
  // issue #1218 so the stall detector can reach the SAME path rather than grow a
  // parallel settle/retry: a silently hung encode is raised here as a drop whose
  // `reason` carries the synthesized stall text, and from this point on it is
  // handled identically to the fast "Stream ends prematurely" failure (#727) —
  // decideRetry() classifies it, re-dispatches it with backoff after cancelling
  // the still-active prior attempt (#745, which is exactly what a frozen ffmpeg
  // needs), or settles it terminal through settleFailedTranscode once the bound
  // is exhausted.
  //
  // A function DECLARATION (hoisted within activateScaler) so the registry config
  // above can name it without reordering that config.
  //
  // CONTRACT: `DroppedJob = { encoreJobId: string; reason?: string }` and
  // `ScalerConfig.onJobsDropped?: (drops: DroppedJob[]) => Promise<void>` —
  // src/encore-scaler/types.ts:45 / :259.
  async function settleOrRetryEncoreJobDrops(drops: DroppedJob[]): Promise<void> {
      for (const { encoreJobId, reason } of drops) {
        await inEncoreJobStack(encoreJobId, async () => {
          try {
            const found = await jobRepository.findByEncoreJobId(encoreJobId);
            if (!found) return;
            // #704: when reconcile() recovered Encore's OWN terminal failure text
            // (the FAILED encoreJob document's `message`, e.g. "Job execution
            // failed: Could not find location for profile program! Profiles: {}"),
            // surface THAT as the caller-facing failure so a user can tell a
            // configuration problem from a platform one. The generic
            // gone-from-active-set wording is reserved for the genuine
            // no-reported-cause case (Encore stopped reporting the job without
            // ever telling us why) — `reason` undefined.
            const failureText =
              reason && reason.trim().length > 0
                ? `dropped by Encore: ${reason}`
                : 'dropped by Encore: gone from active set with no completion';

            // #727: route reconcile-detected drops through the SAME retry gate as
            // callback-detected failures (encore-callback-poller.ts:481). #295 made
            // transport- and IO-class encode failures retriable, but a read severed
            // mid-encode produces no FAILED callback — Encore never signals FAILED,
            // the job simply leaves QUEUED/IN_PROGRESS and reconcile() observes it as
            // a drop. That was the ONE class #295 was built to retry that could never
            // structurally reach the gate. So before settling terminal, ask
            // decideRetry whether the recovered Encore message (carried on `reason`,
            // #704) is a transport/IO-retryable signature that should be
            // re-dispatched, honouring its contract exactly as the callback poller
            // does:
            //   - action:'retry' — the job has already been re-queued with backoff
            //     and pinned back to RUNNING; do NOT settle (that would fail the
            //     caller-facing job while the retry is pending).
            //   - action:'settle' — settle terminal exactly as today.
            // Classification is on `failureText`: a case-insensitive substring match
            // (retry-policy.ts classifyEncoreFailure), so the `dropped by Encore: `
            // prefix does not interfere with matching a signature carried in `reason`.
            // When `reason` is undefined the text is the generic gone-from-active-set
            // wording — no signature matches, so it classifies `deterministic` and
            // settles exactly as before (no behaviour change; composes safely with
            // #728). interrupted_by_scaledown (#514) never reaches here: it is
            // classified structurally at the drain boundary
            // (scaler-loop.requeueScaleDownInterruptions -> onJobInterrupted) and
            // re-enqueued before reconcile()'s drop diff, so it is never raised as a
            // drop while its payload is available.
            //
            // Only route jobs that are still non-terminal through the gate. A job
            // already settled terminal must NOT be re-dispatched (its Valkey attempts
            // could otherwise re-queue a completed job); fall straight through to the
            // idempotent settle, which no-ops via completeTranscode. This preserves
            // #709's conditional settle for the still-`running` case below.
            const decoded = decodeEncoreJobId(encoreJobId);
            const isTerminal =
              found.job.status === 'done' ||
              found.job.status === 'failed' ||
              found.job.status === 'cancelled';
            // The retry bookkeeping (job payload / attempts, written by the
            // loop at dispatch) and the queue the retry is pushed back onto are
            // on THIS job's stack's Valkey, not the activation one: on any other
            // stack the gate found no payload there and settled terminal
            // without ever retrying.
            const stackRedis = await scalerRegistry!.redisForEncoreJob(encoreJobId);
            if (decoded && !isTerminal) {
              let decision;
              try {
                decision = await decideRetry(
                  stackRedis,
                  decoded.workspaceId,
                  encoreJobId,
                  failureText,
                  // #745: a reconcile-detected "drop" can be a FALSE POSITIVE (the
                  // job is still IN_PROGRESS on its instance). Cancel that prior
                  // attempt before re-dispatching so the same externalId is never
                  // active on two instances at once. Encore's serviceId is 'encore'
                  // (src/encore-scaler/types.ts:16).
                  makePriorAttemptCanceler(() => oscContext.getServiceAccessToken('encore'))
                );
              } catch (err) {
                // If the retry gate itself errors, fall through to the normal
                // terminal settle rather than leaving the job hung — mirrors
                // encore-callback-poller.ts:487.
                app.log.warn(
                  { err, encoreJobId },
                  'encore-scaler: onJobsDropped retry gate error — settling terminal'
                );
                decision = undefined;
              }
              if (decision?.action === 'retry') {
                // decideRetry has already re-queued the job (with backoff) and pinned
                // the caller-facing status back to RUNNING, so the job stays
                // non-terminal until the retry succeeds or the bound is exhausted. Do
                // NOT settle.
                app.log.warn(
                  {
                    encoreJobId,
                    attempt: decision.attempt,
                    failureClass: decision.failureClass,
                    backoffMs: decision.backoffMs,
                    failureText
                  },
                  'encore-scaler: reconcile-detected drop — transport-class failure, re-dispatching'
                );
                return; // retry pending; do not settle this drop.
              }
              if (decision?.action === 'skip') {
                // #743: a retry entry for this job is already queued/inflight, so
                // decideRetry did NOT enqueue a duplicate. The pending retry keeps
                // the job non-terminal, so do NOT settle this drop.
                app.log.info(
                  {
                    encoreJobId,
                    failureClass: decision.failureClass,
                    failureText
                  },
                  'encore-scaler: reconcile-detected drop — retry already queued/inflight, skipping duplicate re-dispatch'
                );
                return; // retry already pending; do not settle this drop.
              }
              if (decision?.action === 'settle') {
                app.log.info(
                  {
                    encoreJobId,
                    reason: decision.reason,
                    failureClass: decision.failureClass
                  },
                  'encore-scaler: reconcile-detected drop settling terminal'
                );
                // Retries exhausted / non-retryable: fall through to the terminal
                // settle below, then clear the #295 retry bookkeeping.
              }
            }

            await settleFailedTranscode(
              {
                jobs: jobRepository,
                assets: assetRepository,
                pipeline: pipelineRepository,
                // #829: the scaler's dropped-job settle is the third path that
                // applies a transcode terminal state, and it is invisible to both
                // the poller's sweep and the #273 sweep (the job is gone from the
                // instance's active set, so Encore no longer reports it). Without a
                // dispatcher here the job goes `failed`, the asset goes `failed`,
                // and the subscriber is told nothing. This settle is CONDITIONAL
                // (#709) — see the documented failed -> complete correction
                // sequence at the dispatch site in failed-transcode-reconciler.ts.
                webhookDispatcher,
                logger: {
                  info: (...a: unknown[]) => app.log.info(a),
                  warn: (...a: unknown[]) => app.log.warn(a)
                }
              },
              found.job,
              // #704: surface Encore's OWN recovered failure text when reconcile()
              // captured one, else the generic gone-from-active-set wording.
              failureText,
              // #709: a gone-from-active-set drop is an INFERENCE (the job vanished
              // from Encore's live set with no callback, ADR-016), not proof of
              // failure. Settle it CONDITIONALLY so a genuine SUCCESSFUL callback
              // arriving out of order can still correct the job to `done` and resume
              // the pipeline (package / playback URL), rather than being frozen out
              // by first-terminal-write-wins.
              'gone-from-active-set'
            );
            // #727/#295: the job has now settled terminal (exhausted / non-retryable
            // / no recovered reason). Drop the retry bookkeeping so it does not linger
            // for the full TTL — matches the callback poller's terminal path
            // (encore-callback-poller.ts:633). Best-effort: a stray key self-expires.
            if (decoded) {
              await clearRetryState(stackRedis, encoreJobId).catch(() => {});
            }
          } catch (err) {
            app.log.warn({ err, encoreJobId }, 'encore-scaler: onJobsDropped settle failed');
          }
        });
      }
  }

  // HLS/DASH packaging (issue #9). The eyevinn-encore-packager consumes a Valkey
  // queue and writes CMAF output to the packaged MinIO bucket; we enqueue jobs
  // and receive a completion callback.
  packaging = new PackagingService({
    assets: assetRepository,
    // Enqueue on the ambient stack's Valkey (its packager consumes its own
    // stack's Valkey — see ensurePackaging below) and onto the key recorded for
    // that stack's packager.
    queue: makeOscPackagerQueue(
      async () => (await stackRedisForAmbientStack()) ?? redis,
      undefined,
      app.log,
      packagingQueueKey
    ),
    publicBaseUrl: packagingPublicBaseUrl(),
    // Observable `package` Job records (issue #976): created at enqueue time,
    // stamped onto the execution's `package` step as `steps[].jobId`, and
    // settled from the packager's success/failure callbacks. Same repositories
    // the routers and sweeps use.
    jobs: jobRepository,
    pipeline: pipelineRepository,
    // Best-effort package-job audit emission (issue #564): submit + terminal
    // (success/failure) callbacks each emit one entry, fire-and-forget.
    audit: auditEmitter,
    auditLog: app.log,
    // Operational log records for the `package` stage (issue #995): the enqueue
    // and the packager's success/failure callbacks each append one entry to the
    // SAME store GET /api/v1/logs reads (`logStore` above) — durable since
    // issue #996.
    pipelineLog: logStore,
    // #1044: a packaging re-run writes a NEW per-run subfolder beside the
    // previous one (ADR-011), so once the asset is confirmed repointed at it the
    // superseded subfolder is removed through this handle. Invoked only when the
    // asset already carried a different packaged prefix.
    resolveStorage: resolveStackObjectStorage,
    logWarn: (detail) => app.log.warn(detail)
  });

  // On-demand packager provisioning (epic #226, issue #244). The packager is no
  // longer provisioned at stack-provision time (issue #243): this closure is
  // invoked the first time a pipeline reaches a `package` step (assets router
  // `ensurePackaging`). It resolves the stack's coordinates from the parameter
  // store, then provisions + wires the packager to THIS activated stack Valkey
  // (`redisUrl`) and packaged-output storage if absent, waiting for readiness
  // before returning so the packaging job is only enqueued once the packager is
  // live. It is idempotent (reconciles against OSC ground truth via getInstance)
  // and reuses the running instance on subsequent executions. Issue #245 wraps
  // this in a per-stack single-flight guard for concurrent first executions.
  //
  // Requires the deployment object-store credential material (from which the
  // packager's per-stack S3 secret is resolved, issue #1094) and the OSC PAT
  // (packager fetches Encore job data). When either is missing this is a no-op
  // (undefined), so packaging degrades to the pre-#244 behaviour rather than
  // failing the pipeline.
  // Hold the ensure closure in a local so the SAME reference can be handed both to
  // the assets router (manual package-start path) and to the callback poller (the
  // automatic transcode->package handoff, #496). deactivateScaler() clears
  // assetRouterOptions.ensurePackaging on teardown, so the poller must NOT read
  // that field at call time — it would go stale independently. Since the poller's
  // lifecycle is bound to this same activation (started below, stopped in
  // deactivateScaler), capturing the closure directly keeps it valid for exactly
  // as long as the poller runs.
  let ensurePackaging: (() => Promise<void>) | undefined;
  const packagerMinioPassword = process.env['MINIO_ROOT_PASSWORD'];
  const packagerPat = oscContext.getPersonalAccessToken();
  if (packagerMinioPassword && packagerPat) {
    const packagerApi = packagerOscApiFromContext(oscContext);
    // Per-stack single-flight guard (issue #245): N concurrent first-execution
    // requests collapse onto one ensure run per stack, so exactly one packager
    // is provisioned. Combined with the ground-truth reconciliation inside
    // ensurePackagerProvisioned (getInstance check + "already taken" tolerance),
    // a restart mid-provision self-heals without orphaning/duplicating. One
    // guard per activation; cleared implicitly when the scaler deactivates and
    // the ensurePackaging closure is dropped.
    const packagerEnsureGuard = new PackagerEnsureSingleFlight();
    ensurePackaging = async () => {
      // Resolve the stack (name + MinIO endpoint + packaged bucket) the packaging
      // work belongs to: the ambient stack (packagingStackName), which both
      // callers establish — the assets router from the request's X-Stack-Name,
      // the callback poller from the job's persisted stackName (#1097). It used
      // to always take the first provisioned stack, so a transcode on any other
      // stack handed its renditions to the first stack's packager, which read
      // the first stack's object store and failed every HeadObject with a 404.
      //
      // Issue #335: this resolution used to swallow failures — a param-store
      // error was warn-logged, and an unresolvable stack returned silently — so
      // the packager was never created, no error surfaced, and packaging hung
      // invisibly. It now FAILS LOUDLY: a param-store error and unresolvable
      // coordinates both throw, so the package step transitions to `failed` with
      // a message identifying the cause instead of no-op'ing.
      if (!paramStore) {
        throw new Error(
          'on-demand packager: parameter store is not configured, cannot resolve stack coordinates for provisioning'
        );
      }
      let stackName: string | undefined;
      let minioEndpoint: string | undefined;
      let packagedBucket = outputBucket;
      let stackCfg: StackConfig | undefined;
      try {
        const names = await paramStore.listStackNames(STACK_CONFIG_NAMESPACE);
        stackName = packagingStackName(names, currentRequestStackName());
        if (stackName) {
          stackCfg = await paramStore.loadStackConfig(
            STACK_CONFIG_NAMESPACE,
            stackName
          );
          if (stackCfg?.minioEndpoint) minioEndpoint = stackCfg.minioEndpoint;
          if (stackCfg?.packagedBucket) packagedBucket = stackCfg.packagedBucket;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        app.log.error(
          { err },
          'on-demand packager: failed to resolve stack coordinates'
        );
        throw new Error(
          `on-demand packager: failed to resolve stack coordinates: ${message}`
        );
      }
      if (!stackName || !minioEndpoint) {
        // No resolvable stack coordinates — cannot provision the packager onto a
        // known stack. Fail loudly (issue #335) rather than silently skipping,
        // which left packaging jobs on a queue with no consumer.
        app.log.error(
          { stackName },
          'on-demand packager: stack coordinates unavailable, cannot provision'
        );
        throw new Error(
          'on-demand packager: stack coordinates unavailable (no provisioned stack or missing MinIO endpoint), cannot provision packager'
        );
      }
      const resolvedStackName = stackName;
      const result = await packagerEnsureGuard.run({
        osc: packagerApi,
        coords: {
          stackName: resolvedStackName,
          // The stack's OWN Valkey (StackConfig.redisUrl), where its scaler
          // loop, its completion poller and the producers of its packaging
          // queue all are — never the activation connection, which is another
          // stack's Valkey for every stack but the first. A packager created
          // before per-stack packaging was the first stack's, on that same
          // Valkey, so it keeps working unchanged.
          redisUrl: stackCfg?.redisUrl && stackCfg.redisUrl.length > 0 ? stackCfg.redisUrl : redisUrl,
          // Only used when the packager is created; an already-running packager
          // keeps the key it was built with (StackConfig.packagerQueue).
          redisQueue: packagerQueueForStack(resolvedStackName),
          // PUBLIC endpoint, deliberately (issue #991 sibling-path audit). The
          // packager's `S3EndpointUrl` is fixed in its create body at provision
          // time (services/packager-provisioning.ts buildPackagerCreateBody), so
          // unlike the transcoder there is no per-spawn seam to flip: changing it
          // for an existing packager means re-provisioning it. Whether that is
          // safe, and whether the packager namespace can reach the in-cluster
          // Service address at all, were both left UNVERIFIED by #991 — so this
          // stays public rather than being changed on an assumption. See
          // docs/investigations/991-internal-object-store-endpoint-paths.md.
          minioEndpoint,
          packagedBucket,
          publicBaseUrl,
          // The resolved stack's own object-store access key id (issue #1094),
          // read from the SAME stored config the endpoint and bucket come from.
          // Absent for a stack provisioned before #1094, in which case the
          // packager keeps the legacy root user.
          ...(stackCfg?.objectStoreAccessKeyId
            ? { objectStoreAccessKeyId: stackCfg.objectStoreAccessKeyId }
            : {})
        },
        secrets: {
          minioRootPassword: packagerMinioPassword,
          // The matching per-stack secret, derived from the stored (non-secret)
          // access key id plus the deployment seed (issue #1094). For a
          // not-yet-migrated stack this resolves to the legacy pair, so the
          // packager's credential is unchanged there.
          objectStoreSecretAccessKey: resolveObjectStoreCredential({
            storedAccessKeyId: stackCfg?.objectStoreAccessKeyId,
            seed: packagerMinioPassword,
            legacySecretAccessKey: packagerMinioPassword
          }).secretAccessKey,
          oscPersonalAccessToken: packagerPat
        },
        log: app.log,
        // Record the created packager in the stack's service inventory (issue
        // #335 acceptance). The packager shares the stack name and is NOT part of
        // STACK_SERVICES, so it was previously absent from services[]. We append
        // it (idempotently) so the inventory reflects reality and deprovision can
        // see it. Best-effort ground-truth read-modify-write against the stored
        // config; a failure here rethrows into the ensure step (fail loud).
        recordInInventory: async (instanceName) => {
          const current = await paramStore.loadStackConfig(
            STACK_CONFIG_NAMESPACE,
            resolvedStackName
          );
          if (!current) {
            app.log.warn(
              { stackName: resolvedStackName },
              'on-demand packager: stack config missing, cannot record packager in inventory'
            );
            return;
          }
          const already = current.services.some(
            (s) =>
              s.serviceId === PACKAGER_SERVICE_ID &&
              s.instanceName === instanceName
          );
          const packagerQueue = packagerQueueForStack(resolvedStackName);
          if (already && current.packagerQueue === packagerQueue) return;
          const updated: StackConfig = {
            ...current,
            services: already
              ? current.services
              : [
                  ...current.services,
                  { serviceId: PACKAGER_SERVICE_ID, instanceName }
                ],
            packagerQueue
          };
          await paramStore.storeStackConfig(
            STACK_CONFIG_NAMESPACE,
            resolvedStackName,
            updated
          );
          app.log.info(
            { stackName: resolvedStackName, serviceId: PACKAGER_SERVICE_ID },
            'on-demand packager: recorded instance in stack inventory'
          );
        }
      });
      if (result.status === 'created') {
        app.log.info({ stackName: resolvedStackName }, 'on-demand packager provisioned');
      }
    };
    // Manual package-start path (src/routes/assets.ts:1484) reads this off opts.
    assetRouterOptions.ensurePackaging = ensurePackaging;
  }

  // Encore completion callback poller (background). Drains the Valkey sorted set
  // the callback listener writes to and applies transcode completions even when
  // the public callback route is unreachable (e.g. local runs).
  callbackPollerOptions = {
    jobRepository,
    assetRepository,
    pipelineRepository,
    oscContext,
    queueKey: process.env['ENCORE_CALLBACK_QUEUE_KEY'],
    // The eyevinn-encore-packager's input queue (#94). Defaults to
    // "packaging-queue"; overridable so the poller can target a differently
    // named packager queue without a code change.
    packagingQueueKey: process.env['PACKAGING_QUEUE_KEY'],
    // Per-stack packager queues: resolves the key the job's stack's packager
    // consumes, falling back to packagingQueueKey above.
    resolvePackagingQueueKey: packagingQueueKey,
    // #464: bounds for the independent job-status reconciliation sweep. All keep
    // the poller's own defaults (30s interval, page size 100, no instance cap)
    // when the env var is unset, so behaviour is unchanged out of the box.
    sweepIntervalMs: process.env['ENCORE_SWEEP_INTERVAL_MS']
      ? parseInt(process.env['ENCORE_SWEEP_INTERVAL_MS'], 10)
      : undefined,
    sweepPageSize: process.env['ENCORE_SWEEP_PAGE_SIZE']
      ? parseInt(process.env['ENCORE_SWEEP_PAGE_SIZE'], 10)
      : undefined,
    sweepMaxInstances: process.env['ENCORE_SWEEP_MAX_INSTANCES']
      ? parseInt(process.env['ENCORE_SWEEP_MAX_INSTANCES'], 10)
      : undefined,
    // #830: minimum gap between two persisted progress writes for the same
    // transcode job, as the sweep copies Encore's reported `progress` off the
    // IN_PROGRESS page it already fetches. Unset => the poller's own 10s default.
    progressWriteIntervalMs: process.env['ENCORE_PROGRESS_WRITE_INTERVAL_MS']
      ? parseInt(process.env['ENCORE_PROGRESS_WRITE_INTERVAL_MS'], 10)
      : undefined,
    // #1218: how long an Encore job may sit on the SAME progress value before the
    // sweep declares it stalled. A source connection dropped mid-encode can freeze
    // ffmpeg silently — no error, Encore stays IN_PROGRESS, the job stays `running`
    // forever and no retry fires. Unset => the detector's own 60-minute default
    // (DEFAULT_TRANSCODE_STALL_TIMEOUT_MS), which is also what an unparseable value
    // falls back to so a typo cannot start failing healthy encodes immediately.
    transcodeStallTimeoutMs: encoreTranscodeStallTimeoutMs,
    // #1218: raise a detected stall through the SAME handler the scaler's
    // onJobsDropped uses, so it reaches decideRetry -> settleFailedTranscode
    // exactly like the fast "Stream ends prematurely" failure (#727). The stall
    // reason is carried on `reason` and classifies as the retryable 'transport'
    // class (retry-policy.ts TRANSCODE_STALL_SIGNATURE), so the existing bounded
    // retry re-dispatches the attempt instead of the job hanging forever.
    onTranscodeStalled: (stalls) => settleOrRetryEncoreJobDrops([...stalls]),
    // #708: grace window the poller uses for the keys.jobCompletionSeen PX TTL so
    // reconcile's dropped-job diff can skip a just-completed job. Uses the SAME
    // value forwarded to the scaler loop (ENCORE_RECONCILE_GRACE_MS) so the write
    // side (poller) and read side (reconcile) agree on the window.
    reconcileGraceMs: encoreReconcileGraceMs,
    // On-demand packager provisioning for the automatic transcode->package handoff
    // (#496). The SAME closure the assets router uses for the manual package-start
    // path — captured directly (not read off assetRouterOptions, which
    // deactivateScaler clears independently). undefined when the packager secrets
    // are absent, exactly as for the manual path, so the handoff is a no-op then.
    ensurePackaging,
    // #829: webhook delivery for transcode terminal states. The poller is the
    // path that completes transcodes on any deployment where Encore's callback
    // does not reach POST /api/v1/internal/encore-callback (and on every
    // completion recovered by its sweep), so without this the four events
    // `transcode.complete` / `asset.ready` / `transcode.failed` / `asset.failed`
    // were never dispatched. Same dispatcher instance the internal router gets
    // (see the internalRouter registration below), so both terminal-state paths
    // deliver identical payloads to the same registrations.
    webhookDispatcher,
    // Operational log records for the `transcode` stage (issue #995). The SAME
    // store GET /api/v1/logs reads (`logStore` above, durable since #996), so a transcode
    // that settles through this poller shows up in the Logs tab.
    pipelineLog: logStore,
    // #1226: object storage for the output bucket of the stack a completion
    // belongs to, used only when the completion arrives for a CANCELLED job so
    // the stopped run's output is reclaimed instead of left orphaned in the
    // bucket. Same closure the internal callback route gets, so both
    // transcode-completion paths apply the identical rule.
    resolveTranscodeOutputStorage,
    logger: app.log
  };
  stopEncoreCallbackPoller = startEncoreCallbackPoller({ redis, ...callbackPollerOptions });
  activationConnectionId = valkeyConnectionId(redisUrl);

  // Publish the freshly-live connections into the router option objects so every
  // already-registered plugin picks them up on its next request/tick (#103).
  assetRouterOptions.encore = encore;
  assetRouterOptions.packaging = packaging;
  assetRouterOptions.packagingRedis = redis;
  jobsRouterOptions.redis = redis;
  encoreCompatRouterOptions.encore = encore;
  pipelinesRouterOptions.encoreClient = encore;
  internalRouterOptions.packaging = packaging;
  internalRouterOptions.redis = redis;
  scalerRouterOptions.redis = redis;
  // Label the process-global connection with the same non-secret identifier the
  // registry derives for a per-stack connection (issue #1074), so a stack that
  // falls back to this Valkey reports the SAME connectionId instead of looking
  // like a second store. The URL itself never reaches the wire.
  scalerRouterOptions.redisConnectionId = valkeyConnectionId(redisUrl);
  usageRouterOptions.redis = redis;

  // Start loops for any workspaces that had pool entries from a previous run.
  // This triggers reconcile() on the first tick, correcting stale activeJobs
  // counts left by jobs that completed while the server was down.
  // The per-workspace callback logs a stack that could not be resumed (e.g. one
  // whose object-store endpoint no longer resolves, which now throws) without
  // aborting the resume for the others. The outer .catch stays for a failure of
  // the discovery scan itself, which is not per-workspace.
  void scalerRegistry
    .resumeExistingWorkspaces((msg, err) => app.log.warn({ err }, msg))
    .catch((err) => app.log.warn({ err }, 'encore-scaler: failed to resume existing workspaces'));

  app.log.info({ redisUrl }, 'encore-scaler: activated against provisioned stack Valkey');
}

// Tear down the scaler, packaging service, and callback poller when the stack
// they were bound to is deprovisioned: stop every scaler loop and poller, close
// the Valkey client, and clear the live wiring from the router option objects so
// transcoding/packaging degrade back to 501 (#103).
async function deactivateScaler(): Promise<void> {
  if (!sharedRedis) return; // already inactive

  stopEncoreCallbackPoller?.();
  stopEncoreCallbackPoller = undefined;
  activationPollerStackKey = undefined;
  stackCallbackPollers.stopAll();
  // No stack is being polled any more, so the per-stack "its Valkey is gone"
  // records have nothing to gate (#1213). A later activation re-enumerates from
  // the parameter store and starts clean.
  removedStackQueues.clear();
  callbackPollerOptions = undefined;
  activationConnectionId = undefined;

  // Destroy all pooled OSC Encore instances before stopping loops.
  // Without this, instances accumulate across restarts because the Valkey pool
  // can be cleared (Valkey restart, new deployment) while OSC instances keep
  // running — the next server startup finds an empty pool and spawns fresh ones.
  if (scalerRegistry) {
    await scalerRegistry
      .teardownAll((msg, err) => app.log.warn({ err }, msg))
      .catch((err) => app.log.warn({ err }, 'encore-scaler: teardownAll failed'));
  }
  scalerRegistry?.stopAll();
  scalerRegistry = undefined;

  const redis = sharedRedis;
  sharedRedis = undefined;
  encore = undefined;
  packaging = undefined;

  assetRouterOptions.encore = undefined;
  assetRouterOptions.packaging = undefined;
  assetRouterOptions.packagingRedis = undefined;
  assetRouterOptions.ensurePackaging = undefined;
  jobsRouterOptions.redis = undefined;
  encoreCompatRouterOptions.encore = undefined;
  pipelinesRouterOptions.encoreClient = undefined;
  internalRouterOptions.packaging = undefined;
  internalRouterOptions.redis = undefined;
  scalerRouterOptions.redis = undefined;
  scalerRouterOptions.redisConnectionId = undefined;
  usageRouterOptions.redis = undefined;

  try {
    // The Valkey client is created lazyConnect, so it may never have opened a
    // socket (no transcoding happened before teardown). quit() would reject on a
    // never-connected client; disconnect() closes it cleanly either way and does
    // not wait on the (empty) command queue.
    redis.disconnect();
  } catch (err) {
    app.log.warn({ err }, 'encore-scaler: failed to close Valkey connection on deprovision');
  }

  app.log.info('encore-scaler: deactivated (stack deprovisioned)');
}

// Bring the scaler in line with the current set of provisioned stacks: activate
// against the first stack's Valkey when one exists and we are not yet active;
// deactivate when the last stack is gone. Invoked at startup and after every
// provision/teardown via onStackChange.
// Run a scaler hook inside the stack its job was dispatched on. The scaler loops
// run outside any request — a loop resumed at boot carries no ambient stack —
// so a hook's job lookup resolved the first-listed stack's repositories and
// missed every job on any other stack: onDispatched never advanced the job to
// `running`, and its completion was then rejected as `queued -> done`. The
// encoreJobId's prefix is the scaler's stack key; DEPLOYMENT_CONTEXT (a
// single-stack env-override deployment) is not a stack name and keeps the
// default resolution.
function inEncoreJobStack<T>(encoreJobId: string, fn: () => Promise<T>): Promise<T> {
  return inScalerStack(decodeEncoreJobId(encoreJobId)?.workspaceId, fn);
}

// Run a scaler-originated callback inside the stack it belongs to, given the
// stack key directly. The shared core of inEncoreJobStack above: the loop's own
// `workspaceId` IS that stack key, so a callback that already knows its
// workspace (the #998 log sink) needs no job id to decode. DEPLOYMENT_CONTEXT —
// a single-stack env-override deployment — is not a stack name and keeps the
// default resolution, exactly as before.
function inScalerStack<T>(stackKey: string | undefined, fn: () => Promise<T>): Promise<T> {
  return runWithRequestStack(
    stackKey && stackKey !== DEPLOYMENT_CONTEXT ? stackKey : undefined,
    fn
  );
}

// Run a callback poller on every stack's Valkey, not just the activation one.
//
// Since #615 each stack's scaler loop dispatches on its own stack's Valkey, and
// the callback listener paired with each Encore instance writes completions to
// that same Valkey. The poller was only ever started on the activation Valkey,
// so a completion on any other stack was never drained: the reconcile then saw
// the job leave Encore's active set with no completion recorded and failed it
// as "dropped by Encore: gone from active set with no completion", although
// Encore had finished it successfully.
//
// One poller per DISTINCT connection (the registry's connectionId, #1074), so a
// stack that shares the activation Valkey is not drained twice. Each poller
// hands packaging off on the Valkey it drains, which is where that stack's
// packager listens (ensurePackaging). Called on every reconcile (startup and
// each provision/deprovision), so a stack provisioned later gets its poller
// without a restart; a connection no longer listed has its poller stopped. The
// enumeration is read fresh, bypassing the registry's status-poll cache, so the
// stack that was just provisioned is not missed for its lifetime.
async function syncStackCallbackPollers(): Promise<void> {
  if (!scalerRegistry || !sharedRedis || !callbackPollerOptions) return;
  const options = callbackPollerOptions;
  const connections: Array<{ stackKey: string; connectionId: string }> = [];
  // The connection object each poller must drain, by connectionId. Always the
  // identical client the stack's scaler loop uses (resolveStackRedis), never a
  // second socket to the same store.
  const redisByConnection = new Map<string, IORedis>();
  // Which stack OWNS the activation Valkey, if any (#1213). Recomputed on every
  // sync from the same enumeration, so a stack whose own store is the
  // activation connection can have its poller stopped at teardown time instead
  // of polling a removed Valkey until the next reconcile.
  activationPollerStackKey = undefined;
  const listedStackKeys: string[] = [];
  for (const connection of await scalerRegistry.listStackConnections({ fresh: true })) {
    const { connectionId, redis, stackKey } = connection;
    listedStackKeys.push(stackKey);
    if (!connectionId || !redis) continue;
    // #1213: a stack whose Valkey a teardown already removed is NOT pollable,
    // however healthy its stored config still looks. The config is kept on the
    // failed-teardown path precisely so the DELETE can be retried, and
    // TEARDOWN_ORDER removes the queue second, so `redis` here can be a
    // connection to a store that is gone — arming a poller on it would re-create
    // the once-a-second ECONNREFUSED loop this issue is about, against a Valkey
    // the same process just removed. Skipped entirely: no poller, and no claim
    // on the activation connection either, so a live stack sharing that store
    // owns it instead. The record is dropped (below) as soon as the stack stops
    // being enumerated, or when a later run reports the queue present again.
    if (removedStackQueues.isRemoved(stackKey)) continue;
    if (connectionId === activationConnectionId) {
      // Only a real stack can OWN this connection. The fixed DEPLOYMENT_CONTEXT
      // ('default', src/auth/workspace.ts) also resolves to it — it is the
      // fallback identity of a single-Valkey env-override deployment, not a
      // provisioned stack — and must never claim it, or a DELETE of the stack
      // that genuinely owns the store would not stop this poller. First real
      // stack wins; a second stack on the same store is the shared-Valkey case,
      // where the owner is whichever one was enumerated first.
      if (stackKey !== DEPLOYMENT_CONTEXT && activationPollerStackKey === undefined) {
        activationPollerStackKey = stackKey;
      }
      // #1213: re-arm the activation poller when it was stopped for a teardown
      // that then left this Valkey IN PLACE — a teardown whose Valkey removal
      // itself failed, or one that failed before reaching it. Without this the
      // deployment would stay active with nothing draining its completions
      // until a restart. Reaching this line already means the store survived:
      // the removedStackQueues gate above skipped the stack otherwise.
      if (!stopEncoreCallbackPoller) {
        stopEncoreCallbackPoller = startEncoreCallbackPoller({ ...options, redis });
        app.log.info(
          { stackKey, connectionId },
          'encore-callback-poller: re-started for the activation stack Valkey'
        );
      }
      continue;
    }
    connections.push({ stackKey, connectionId });
    redisByConnection.set(connectionId, redis);
  }
  const { started, stopped } = stackCallbackPollers.sync(connections, (connection) =>
    startEncoreCallbackPoller({
      ...options,
      redis: redisByConnection.get(connection.connectionId)!
    })
  );
  for (const connectionId of started) {
    app.log.info({ connectionId }, 'encore-callback-poller: started for stack Valkey');
  }
  for (const connectionId of stopped) {
    app.log.info({ connectionId }, 'encore-callback-poller: stopped for stack Valkey');
  }
  // A stack that is no longer enumerated has had its stored config deleted —
  // the retry finished the teardown — so the "its Valkey is gone" record has
  // nothing left to protect and must not outlive the name (#1213).
  for (const stackKey of removedStackQueues.forgetUnlisted(listedStackKeys)) {
    app.log.info(
      { stackKey },
      'encore-callback-poller: forgot the removed-Valkey record for a stack that is gone'
    );
  }
}

// Stop the callback pollers bound to a stack's Valkey BEFORE that Valkey is
// removed (#1213).
//
// Wired to the provision router's onStackTeardownStart hook, so it runs at the
// start of DELETE /api/v1/provision/:name — ahead of the scaler teardown and
// of every instance removal. Previously the only thing that stopped a stack's
// poller was the reconcile at the END of a SUCCESSFUL teardown, so from the
// moment the stack's Valkey instance was removed the poller's dedicated
// blocking connection retried it about once a second with ECONNREFUSED, and a
// teardown that reported failures (which never reaches that reconcile) left it
// retrying for the lifetime of the process.
//
// Stops are exact: a per-stack poller is released only when this stack was the
// last one using its connection (StackCallbackPollerRegistry.stopForStack), and
// the activation poller only when this stack is the one whose own store that
// connection is. Both stop functions are idempotent, and the reconcile that
// follows the teardown re-arms whatever is still needed.
function stopCallbackPollersForStack(stackName: string): void {
  for (const connectionId of stackCallbackPollers.stopForStack(stackName)) {
    app.log.info(
      { stackKey: stackName, connectionId },
      'encore-callback-poller: stopped for a stack being torn down'
    );
  }
  if (stopEncoreCallbackPoller && activationPollerStackKey === stackName) {
    stopEncoreCallbackPoller();
    stopEncoreCallbackPoller = undefined;
    // Drop the ownership claim with the poller: the next sync re-establishes it
    // (and re-arms the poller) only if this Valkey is still there.
    activationPollerStackKey = undefined;
    app.log.info(
      { stackKey: stackName, connectionId: activationConnectionId },
      'encore-callback-poller: stopped for the activation stack being torn down'
    );
  }
}

async function reconcileScaler(): Promise<void> {
  if (!storageAvailable) return;
  const resolution = await resolveStackRedis();
  if (resolution.outcome === 'resolved') {
    if (!sharedRedis) activateScaler(resolution.redisUrl);
    await syncStackCallbackPollers();
    return;
  }
  if (sharedRedis) {
    // Unchanged pre-#780 semantics: anything that does not resolve to a URL
    // (including a failed parameter-store read) tears the active scaler down.
    await deactivateScaler();
    return;
  }
  // Not active and nothing to activate against. Previously a completely silent
  // branch (issue #780): the deployment looked healthy while no transcode could
  // ever be dispatched. Always say why.
  logScalerNotActivated(app.log, resolution);
}

// Encore transcoding profile catalogue + management (issue #84). Profiles are
// persisted in CouchDB (per-tenant) and surfaced/managed through this router.
// Unauthenticated by design: it exposes profile management + a public
// index.yml that the Encore instances the scaler spawns fetch directly (no
// bearer token). ENCORE_PROFILES_URL is the *bootstrap* seed source (the
// default Encore profile index), configurable and defaulting to the Eyevinn
// test profiles.
await app.register(profilesRouter, {
  prefix: '/api/v1/profiles',
  repository: profileRepository,
  bootstrapIndexUrl: encoreProfilesUrl,
  // ADR-026 §4 mitigation: with the index published as objects, a profile edit
  // is no longer instantaneously visible to Encore, so EVERY mutation
  // (create/update/delete/bootstrap) republishes. Fire-and-forget and fail-soft:
  // a publish failure must never change the profiles HTTP contract (ADR-026 §6),
  // and Encore instances read `profilesUrl` at startup, so the requirement is
  // only that a publish completes before the next spawn — not that it is
  // synchronous with the edit.
  //
  // The stack the mutation actually landed on is captured SYNCHRONOUSLY here,
  // while the handler's AsyncLocalStorage store is still the current one, and
  // passed explicitly into the detached publish (issue #1207 review, BLOCKING
  // 1). `currentRequestStackName()` is exactly the key
  // `PerWorkspaceProfileRepository` just resolved the mutation on
  // (src/data/per-workspace-repos.ts), so the republish reads and writes the
  // SAME stack the edit changed — never a mix of stack-b's profiles into the
  // default stack's bucket.
  onProfilesChanged: () => {
    const mutatedStackName = currentRequestStackName();
    void publishProfileIndexToObjectStore(mutatedStackName);
  }
});

// Seed profiles from the default Encore index on first startup. Skipped when
// profiles already exist (survives restarts). Best-effort: a fetch failure
// (e.g. offline local run) is logged and does not block boot; operators can
// retry via POST /api/v1/profiles/bootstrap.
//
// AWAITED, not fire-and-forget (issue #689): this must complete its first pass
// BEFORE the server becomes reachable (app.listen, main.ts) and BEFORE
// reconcileScaler() (below) can activate the scaler and spawn an Encore instance
// that fetches /api/v1/profiles/index.yml. Fire-and-forget left a startup
// ORDERING race: a fetch of /index.yml in the window before the first pass
// completed returned a valid-but-EMPTY map (`{}\n`), making Encore transcode
// jobs fail with "Could not find location for profile program! Profiles: {}".
// This is distinct from #456/#459/#460/#461 (empty store returns valid empty
// YAML) and #662/#669 (retry-skip guard) — those do not address the race.
//
// Best-effort semantics are preserved: the .catch() below swallows a genuine
// remote-index fetch FAILURE (logged, does not block boot). Built-ins are seeded
// by bootstrapProfiles BEFORE it attempts the remote fetch, so they are present
// even when the remote index is unreachable. Only the ORDERING changes here:
// built-ins + one remote-index attempt (success OR logged failure) complete
// before any route can be served or the scaler can spawn Encore.
await bootstrapProfiles({
  repository: profileRepository,
  indexUrl: encoreProfilesUrl,
  log: app.log
}).catch((err) => app.log.warn({ err }, 'profile bootstrap on startup failed'));

// Republish the object-store index now that the store is seeded (ADR-026 D1).
// The first publish above ran before bootstrap (it has to: its URL is the input
// to the resolver), so on a first boot it published an empty index. AWAITED for
// the same ordering reason bootstrapProfiles is: it must complete before
// reconcileScaler() can spawn an Encore instance that fetches the published
// index. Fail-soft — `publishProfileIndex` never throws, and a failure leaves
// Encore on whichever tier the resolver already chose. Explicitly the DEFAULT
// scope, like the boot publish above: `bootstrapProfiles` seeded the default
// stack's store (there is no request in flight at boot).
await publishProfileIndexToObjectStore(undefined);

// Assets router also owns POST /ingest-url (issue #5) and POST /:id/transcode
// (issue #8). It shares the same job repository so a job created here is
// readable by the jobs router. The per-workspace storage factory + S3 reader
// resolve the caller's stack at request time.
// The option objects below are held by reference: activateScaler /
// deactivateScaler mutate their `encore` / `packaging` / `redis` /
// `packagingRedis` fields when a stack is provisioned or torn down, and the
// Fastify handlers read those fields from `opts` live on each request. This is
// what lets the scaler and queue services come online (or go offline) without a
// server restart (#103). At startup these fields are undefined; reconcileScaler()
// at the end of boot fills them in if a stack already exists.
const assetRouterOptions: Parameters<typeof assetsRouter>[1] & { prefix: string } = {
  prefix: '/api/v1/assets',
  repository: assetRepository,
  jobRepository,
  storageFor: storageAvailable ? storageFor : undefined,
  pullDeps,
  // Total storage cap for URL-pull ingest (issue #579). The worker admits the
  // pull through this running-total counter.
  quota: storageQuota,
  probe,
  // External storage-backend registry (issue #548): lets POST /ingest-url
  // reference a registered external backend as the source (ADR-017 D4).
  //
  // Also the registry POST /:id/deliver resolves its `destination` reference
  // through (issue #1131) — the SAME records /api/v1/export-destinations
  // registers and lists, so an operator-registered destination is deliverable
  // with no second registration. The delivery route deliberately takes NO
  // client option here: its copy + landing verification must run against the
  // store THIS request's bytes live in, so it uses the per-request stack client
  // and endpoint (`request.connections.storageClient` / `.s3Config.endpoint`,
  // src/services/workspace-stack.ts:148,152) rather than a process-wide handle
  // that could belong to a different stack (the issue #1058 class of split).
  storageBackendRegistry,
  encore,
  // Resolve the EFFECTIVE stack identity a transcode request routes to (issue
  // #615) so the scaler pool / Valkey queue / MinIO endpoint are keyed per
  // request by the named stack rather than the first-provisioned one. Delegates
  // to the same per-stack resolver the preHandler uses for storage/DB, reading
  // the request's X-Stack-Name; undefined (no stack / store unconfigured) makes
  // the transcode path fall back to the fixed deployment context.
  resolveStackContext: (requestedStackName?: string) =>
    stackResolver.resolveStackName(requestedStackName),
  sourceBucket,
  outputBucket,
  thumbnailExtractor,
  // Waveform step (issue #1387) — flagged off by default inside the
  // orchestrator; see the factory above.
  waveformStep,
  rewrapRunner,
  clipRunner,
  packaging,
  packagingRedis: sharedRedis,
  packagingRedisForJob: stackRedisForEncoreJob,
  packagingRedisForStack: stackRedisForAmbientStack,
  pipelineRepository,
  commentRepository,
  // Profile store for per-profile profileParams key validation (issue #290)
  // and for validating a named transcode profile so a GPU-only (NVENC/CUDA)
  // profile that cannot run on this platform is rejected 422 before submission
  // (issue #286).
  profileRepository,
  // Collection membership lookup (issue #570): the asset DELETE route uses it to
  // block archiving an asset still a member of one or more collections (ADR-020
  // reason `member_of_collection`). Same repo instance the collections router
  // uses, so the membership view is consistent.
  collectionRepository,
  // Best-effort audit emission for asset mutations (issue #564).
  audit: auditEmitter,
  // Per-asset retention window on the read contract (issue #1034). Bound to the
  // SAME live instance global the purge loop ticks on (`archiveRetentionMs`,
  // hot-swapped by PATCH /api/v1/retention/config), read per request — so the
  // window a read reports and the window the sweep enforces are one value, and a
  // config change is reflected on the next read with no restart.
  retentionMs: () => archiveRetentionMs,
  // Operational log records for the pipeline steps this router drives (issue
  // #995): the `ingest` stage (URL-pull worker + the synchronous
  // extract-metadata / thumbnail / subtitles / scene-detect steps) and the
  // `transcode` submission. Appends to the SAME store
  // GET /api/v1/logs reads (`logStore` above), which is what makes the Logs tab
  // populate during a normal run.
  pipelineLog: logStore
};
await app.register(assetsRouter, assetRouterOptions);

const jobsRouterOptions: Parameters<typeof jobsRouter>[1] & { prefix: string } = {
  prefix: '/api/v1/jobs',
  repository: jobRepository,
  redis: sharedRedis,
  redisForJob: stackRedisForEncoreJob,
  pipelineRepository,
  // Read-time `assetName` enrichment on the jobs listing + detail (issue #988).
  // The SAME repository instance the pipelines router below resolves its own
  // `assetName` from, so the two listings can never name an asset differently.
  assetRepository
};
await app.register(jobsRouter, jobsRouterOptions);

// Cross-asset pipeline execution visibility (issue #161).
const pipelinesRouterOptions: Parameters<typeof pipelinesRouter>[1] & { prefix: string } = {
  prefix: '/api/v1/pipelines',
  pipelineRepository,
  jobRepository,
  assetRepository,
  encoreClient: encore
};
await app.register(pipelinesRouter, pipelinesRouterOptions);

// Encore-compatible transcode submission (migration surface). Lets integrators
// who POST directly to an Encore OSC instance repoint at this API with only a
// base-URL swap — same payloads. Unauthenticated by design (matches Encore's
// own submit API; OSC terminates auth at the edge). Shares the same deps as the
// assets router so a job submitted here is observable everywhere else.
const encoreCompatRouterOptions: Parameters<typeof encoreCompatRouter>[1] & { prefix: string } = {
  prefix: '/api/v1/encore',
  repository: assetRepository,
  jobRepository,
  encore,
  // Resolve the EFFECTIVE stack a compat submit routes to (issue #615) so this
  // sibling processing route keys the scaler pool / Valkey queue / MinIO endpoint
  // per request by the named stack, exactly like POST /assets/:id/transcode —
  // rather than pinning to the fixed deployment context (first-provisioned
  // stack). Delegates to the same per-stack resolver reading X-Stack-Name.
  resolveStackContext: (requestedStackName?: string) =>
    stackResolver.resolveStackName(requestedStackName),
  sourceBucket,
  outputBucket
};
await app.register(encoreCompatRouter, encoreCompatRouterOptions);

// Internal OSC callbacks. Unauthenticated by design — see routes/internal.ts.
// Hosts both the issue #9 packager-callback and the issue #8 encore-callback
// (transcode completion), which resolves its workspace + job from the embedded
// encoreJobId and creates ready child assets for each rendition.
const internalRouterOptions: Parameters<typeof internalRouter>[1] & { prefix: string } = {
  prefix: '/api/v1/internal',
  packaging,
  jobRepository,
  repository: assetRepository,
  webhookDispatcher,
  redis: sharedRedis,
  redisForJob: stackRedisForEncoreJob,
  pipelineRepository,
  // Post-package relocation (issue #208, ADR-011). Resolve the stack's MinIO
  // client + packaged/staging bucket at callback time so a packaging success can
  // server-side-copy this execution's output to a per-execution
  // `destinationBucket` override. Reuses the resolver-built MinioClient
  // (workspace-stack.ts) — no new client construction here. Returns undefined
  // when the resolved stack has no storage configured (no override relocation is
  // then possible; executions without an override are unaffected regardless).
  resolveRelocation: async () => {
    const conns = await stackResolver.resolve();
    if (!conns.storageClient) return undefined;
    return { client: conns.storageClient, packagedBucket: conns.packagedBucket };
  },
  // Best-effort audit emission for the transcode terminal-state callback (#564).
  audit: auditEmitter,
  // The packager's callbacks carry no stack identity of ours (issue #1058), so
  // they search the provisioned stacks for the asset/execution the callback
  // belongs to. The Encore callback needs no list — its stack is encoded in the
  // externalId we issued.
  listStackNames: () => stackResolver.listStackNames(),
  // Operational log record for the transcode terminal-state callback (issue
  // #995). Same store GET /api/v1/logs reads (`logStore` above).
  pipelineLog: logStore,
  // #1226: reclaim the output of a run cancelled before its completion landed,
  // so this path and the callback poller apply the identical rule.
  resolveTranscodeOutputStorage
};
await app.register(internalRouter, internalRouterOptions);

// Poster frame on ingest (issue #7). The stack's object-store coordinates are
// resolved INSIDE the detached continuation with the full resolve() keyed by
// the stack name captured at trigger time, not with a cache read — a cache read
// returns undefined once the resolver TTL has passed and silently demoted the
// write to the boot-default bucket (issue #1100). See
// services/post-upload-thumbnail.ts.
const triggerPostUploadThumbnail = thumbnailExtractor
  ? makePostUploadThumbnailTrigger({
      resolver: stackResolver,
      assets: assetRepository,
      extractor: thumbnailExtractor,
      defaultSourceBucket: sourceBucket,
      log: app.log
    })
  : undefined;

// On object storage (upload-complete OR watch-folder ingest), fire-and-forget
// ffprobe extraction (issue #6) and thumbnail extraction (issue #7). Shared by
// the upload route and the watch-folder service. The upload route resolves the
// caller's workspace before invoking this, so the sync storageFor() can be read
// synchronously.
// `stackName` is the asset's persisted stack identity (`Asset.stackName`, issue
// #1097). An upload/watch-folder asset is created OUTSIDE any job, so this is
// the only durable record of where it lives; the whole detached continuation
// below runs inside it so the extraction and the thumbnail trigger's own
// `resolve(currentRequestStackName())` (services/post-upload-thumbnail.ts) see
// that stack rather than the first-listed one. This is precisely the follow-up
// the #1100 fix left open in that file's header comment. Absent (pre-#1097
// asset, or a path with no ambient stack) keeps today's behaviour and is
// reported at debug level.
const onObjectStored =
  storageAvailable
    ? (
        assetId: string,
        objectKey: string,
        storage?: WorkspaceStorage,
        stackName?: string
      ) =>
        runWithPersistedStack(
          stackName,
          () => onObjectStoredInStack(assetId, objectKey, storage),
          () =>
            app.log.debug(
              { assetId, objectKey },
              `post-object-stored pipeline: ${PERSISTED_STACK_FALLBACK_MESSAGE}`
            )
        )
    : undefined;

function onObjectStoredInStack(
  assetId: string,
  objectKey: string,
  storage?: WorkspaceStorage
): void {
  const effectiveStorage = storage ?? storageFor();
  // The stack this work is running in: the request's (issue #1058) or the
  // asset's persisted one, re-entered by the wrapper above (issue #1097).
  const stackName = currentRequestStackName();
  if (probe) {
    void extractTechnicalMetadata(
      // Passed explicitly as well, so the extractor re-enters the stack on its
      // own and stays correct however it is invoked.
      { assetId, objectKey, ...(stackName ? { stackName } : {}) },
      { assets: assetRepository, storage: effectiveStorage, probe, stackLog: app.log }
    );
  }
  // Poster frame (issue #7). The trigger captures the AMBIENT stack name
  // synchronously and then does a REAL resolve() from inside its own detached
  // continuation (issue #1100, services/post-upload-thumbnail.ts) — so because
  // the wrapper above has already re-entered the asset's persisted stack, the
  // name it captures is that stack, with no cache-timing dependency.
  triggerPostUploadThumbnail?.(assetId, objectKey, effectiveStorage);
}

// Registered UNCONDITIONALLY (mirroring assetsRouter above, main.ts:1184) so
// the upload/multipart routes always enter the route tree and therefore the
// generated OpenAPI spec (issue #479). When object storage is not wired,
// storageFor is undefined and every storage-backed handler responds 501
// not_configured rather than the whole router silently disappearing.
await app.register(assetUploadRouter, {
  prefix: '/api/v1/assets',
  repository: assetRepository,
  storageFor: storageAvailable ? storageFor : undefined,
  // Total storage cap for direct-upload ingest (issue #579): proxied PUT
  // reserves + commits, upload-complete admits post-hoc against the real size.
  quota: storageQuota,
  onObjectStored
});

// Watch-folder ingest (issue #16, #642, #643). Opt-in via
// WATCH_FOLDER_ENABLED=true. It is a background service watching a single source
// bucket, so it needs a concrete MinIO client + bucket. Two sources, preferred
// in order:
//   1. Explicit env override (MINIO_URL) — local dev / ops: the client is known
//      at boot and never changes.
//   2. Platform parameter store (Open Source Cloud) — the object-storage
//      endpoint, access key, and secret are provisioned into the running
//      instance via the OSC parameter store (ADR-001 Day-1 deploy plan, steps
//      2-3) and surface on the resolved stack's `storageClient` / `sourceBucket`
//      (services/workspace-stack.ts:buildConnectionsFromStack). The stack does
//      NOT exist at boot on a fresh OSC deployment — it is created by
//      POST /api/v1/provision — so we (re)wire the watch-folder from the
//      resolved stack both now (if a stack already exists) and again from
//      onStackChange the moment one is provisioned, mirroring activateScaler.
//      This closes the gap in issue #643/#636 where the watch-folder was only
//      ever built from MINIO_URL and therefore silently did nothing on OSC.
//      ONE INSTANCE PER PROVISIONED STACK since issue #1099: the parameter-store
//      path enumerates stacks with stackResolver.listStackNames() and resolves
//      each BY NAME, because a watcher watches exactly one bucket on one client
//      and the previous no-name resolve() only ever reached the FIRST listed
//      stack — so drops into stack B's bucket were never ingested at all. See
//      services/watch-folder-wiring.ts for the reconciliation + the
//      global-config / per-stack-source-location decision.
//
// Fail-loud config validation (issue #642): we CLASSIFY the config first and,
// when the feature is requested (WATCH_FOLDER_ENABLED=true) but its storage
// dependency is missing at boot (no env MinIO and no resolvable stack storage),
// log a clear, actionable error naming the missing variable and the affected
// ingest method rather than silently no-op'ing. A 'misconfigured' classification
// does not prevent the parameter-store rewire path below (#643) from later
// wiring the watch-folder once a stack is provisioned.
//
// `watchFolder` is a mutable binding rebindable by wireWatchFolderFromStack();
// admin + storage routers read it late via getWatchFolder so a post-boot rewire
// takes effect with no restart.
const watchFolderConfigState = classifyWatchFolderConfig(
  watchFolderEnabled(),
  storageAvailable
);
if (watchFolderConfigState === 'misconfigured') {
  app.log.error({ ingestMethod: 'watch-folder' }, watchFolderMisconfiguredMessage());
}
let watchFolder: WatchFolderService | undefined =
  envMinioClient && watchFolderEnabled()
    ? new WatchFolderService({
        client: envMinioClient,
        bucket: sourceBucket,
        repository: assetRepository,
        log: app.log,
        // Account direct-drop bytes against the running total (issue #579).
        quota: storageQuota,
        onObjectStored
      })
    : undefined;

// True when the watch-folder is wired from the explicit env override. In that
// case the client is fixed for the process lifetime and we must NOT let the
// parameter-store path clobber it (the env override wins for ALL config, see
// workspace-stack.ts:buildEnvConnections).
const watchFolderFromEnv = watchFolder !== undefined;

// Live watch-folder instances on the parameter-store path, keyed by stack name
// (issue #1099; `''` is the default/unnamed resolution — see
// services/watch-folder-wiring.ts stackRegistryKey). Reconciled in place so
// boot and every onStackChange converge on "one watcher per provisioned stack".
// Empty on the env-override path, which owns `watchFolder` exclusively.
const watchFoldersByStack = new Map<string, WatchFolderService>();

// (Re)build the watch-folder from each provisioned stack's parameter-store-backed
// storage connection (issue #643, per-stack since #1099). No-op unless
// WATCH_FOLDER_ENABLED=true and we are NOT already wired from the env override.
// Idempotent: a watcher already pointed at its stack's resolved bucket and
// running is left alone; otherwise it is (re)created against that stack's
// storage client + source bucket and started. Never throws — a per-stack resolve
// failure leaves that stack's watcher as-is, is logged, and does not stop the
// other stacks from being wired.
async function wireWatchFolderFromStack(): Promise<void> {
  if (!watchFolderEnabled() || watchFolderFromEnv) return;
  const { defaultWatchFolder } = await reconcileWatchFolders({
    listStackNames: () => stackResolver.listStackNames(),
    resolveStack: (stackName) => stackResolver.resolve(stackName),
    registry: watchFoldersByStack,
    log: app.log,
    createWatchFolder: ({ stackName, client, bucket }) =>
      new WatchFolderService({
        client,
        bucket,
        repository: assetRepository,
        log: app.log,
        onObjectStored,
        // Pin this watcher's ingest to the stack it was built from (issue
        // #1099). `assetRepository` is the stack-delegating
        // PerWorkspaceAssetRepository and `onObjectStored` reads the
        // request-scoped storage factory, both of which key on the stack name
        // (services/request-stack-context.ts), so without this every drop —
        // whichever stack's bucket it landed in — would be written to the first
        // listed stack. The resolve() re-warms this stack's resolver cache entry
        // first, because the synchronous resolveCached() reads inside
        // onObjectStored would otherwise miss once the entry ages past the
        // resolver TTL between reconciles.
        runInStackContext: (fn) =>
          runWithRequestStack(stackName, async () => {
            await stackResolver.resolve(stackName);
            return fn();
          })
      })
  });
  // Keep the single `watchFolder` binding the admin + storage routers read
  // pointed at the DEFAULT stack's watcher — the stack a request with no
  // X-Stack-Name resolves to — so single-stack behaviour is byte-for-byte
  // unchanged. Those two routers still expose one instance (their response
  // shapes are part of the published contract); on a multi-stack installation
  // they therefore report and toggle the default stack's watcher, while ingest
  // itself now runs on every stack.
  if (defaultWatchFolder) watchFolder = defaultWatchFolder;
}

// Operational status (issue #16). Unauthenticated; reports background service
// state without exposing workspace data. The getWatchFolder accessor (issue
// #643) lets these routes reach a watch-folder rewired after boot from the
// parameter store, not just the boot-time env-override instance.
await app.register(adminRouter, {
  prefix: '/api/v1/admin',
  watchFolder,
  getWatchFolder: () => watchFolder
});

// Encore auto-scaler status (ADR-006). Unauthenticated read-only introspection
// of the per-workspace scaler pool for the ops UI. `redis` is undefined when the
// scaler is off; the endpoint then reports scalerActive:false with an empty
// workspace list. The option object is held by reference so activateScaler /
// deactivateScaler flip `redis` on (or off) when a stack is provisioned or torn
// down, and GET /status reports scalerActive:true immediately with no restart (#103).
const scalerRouterOptions: Parameters<typeof scalerRouter>[1] & { prefix: string } = {
  prefix: '/api/v1/scaler',
  redis: sharedRedis,
  // Fan the status read out over the SAME per-stack Valkeys the scaler loops use
  // (issue #1074). `scalerRegistry` is a module-level binding assigned by
  // activateScaler, so the closure picks up the live registry (or its absence)
  // per request, exactly like onConfigChange below. Returns [] while the scaler
  // is off, which leaves the response reporting the process-global connection
  // only — and `connections` states that explicitly.
  listStackConnections: async () => (scalerRegistry ? scalerRegistry.listStackConnections() : []),
  // Boot values, already resolved by resolveScalerBootConfig (#1078): the
  // persisted snapshot when one exists, else the environment. The SAME three
  // numbers the registry/loops above were initialised from, so the endpoint
  // reports the cap the scaler is really enforcing.
  //
  // minInstances: before #1078 this was a hardcoded 0 (ENCORE_MIN_INSTANCES was
  // never forwarded here). It still is for an unconfigured deployment —
  // scalerBootConfig.minInstances falls back to ENCORE_MIN_INSTANCES, which
  // defaults to 0 — but a RESTORED snapshot's minInstances is now reported, and
  // was applied to the registry above.
  maxInstances: encoreMaxInstances,
  minInstances: encoreMinInstances,
  idleTimeoutMs: encoreIdleTimeoutMs,
  // Provenance for `sources` (#1079 + #1078): 'persisted' makes a restored
  // operator value report source "runtime" instead of masquerading as an env
  // value. See the bootSource comment in routes/scaler.ts.
  configSource: scalerBootConfig.source === 'persisted' ? 'persisted' : 'env',
  // Durable scaler runtime config (#1077). Reuses the SAME generic
  // eyevinn-app-config-svc key/value store the storage-backend registry writes
  // through (`backendKvStore`, built with configKvStoreFromEnv above) — one
  // dedicated instance-global key, `openvideocore/scalerconfig`. Undefined when
  // the parameter store is unconfigured, in which case PATCH /scaler/config
  // responds 501 instead of accepting a change that cannot survive a restart.
  // The boot-time read of this key is issue #1078.
  ...(backendKvStore ? { configStore: makeScalerConfigStore(backendKvStore) } : {}),
  onConfigChange: (cfg) => {
    if (scalerRegistry) {
      scalerRegistry.setMaxInstances(cfg.maxInstances);
      scalerRegistry.setIdleTimeoutMs(cfg.idleTimeoutMs);
    }
  }
};
await app.register(scalerRouter, scalerRouterOptions);

// Usage read surface (issue #581). Unauthenticated read-only report of current
// consumption vs. the opt-in caps for BOTH governed resources — storage bytes
// and outstanding jobs — so a Media Developer can see remaining headroom before
// hitting a limit. Every number is read from the SAME authoritative accounting
// source enforcement uses (no parallel counter, no drift):
//   - storage: the running-total counter (quotaStore.read) + guard cap the ingest
//     admission path enforces against (storageQuota.cap()).
//   - jobs: the scaler's own Valkey depths (outstandingJobCount, via redis) + the
//     env-resolved throughput cap the submit path enforces (resolveJobThroughputCap).
// `redis` is held by reference and flipped by activateScaler/deactivateScaler so
// outstanding-job numbers appear the moment a stack is provisioned (no restart);
// while the scaler is off it reports 0 outstanding, exactly like GET /scaler/status.
const usageRouterOptions: Parameters<typeof usageRouter>[1] & { prefix: string } = {
  prefix: '/api/v1/usage',
  readStorageCounter: () => quotaStore.read(),
  storageCap: () => storageQuota.cap(),
  jobsCap: () => resolveJobThroughputCap(process.env),
  redis: sharedRedis
};
await app.register(usageRouter, usageRouterOptions);

// Archive retention config (issue #325, foundation for #323). Instance-global,
// hot-reloadable retention window read from ARCHIVE_RETENTION_MS at boot (unset/0
// = never purge, identical to today). Registered by reference and mirrors the
// scaler config mechanism: PATCH /api/v1/retention/config hot-swaps the window
// via a live mutable var + onConfigChange, no restart required.
const retentionRouterOptions: Parameters<typeof retentionRouter>[1] & { prefix: string } = {
  prefix: '/api/v1/retention',
  retentionMs: archiveRetentionMsFromEnv(),
  // Boot-time audit-log retention window (issue #566). Exposed on GET
  // /api/v1/retention/config so an operator can see the effective policy.
  auditRetentionMs: auditRetentionMsFromEnv(),
  // Boot-time operational-log retention window (issue #1067). Exposed on the
  // same GET /api/v1/retention/config surface so an operator sees one policy
  // view across archived assets, the audit partition and the log partition.
  logRetentionMs: logRetentionMsFromEnv(),
  onConfigChange: (cfg) => {
    archiveRetentionMs = cfg.retentionMs;
    auditRetentionMs = cfg.auditRetentionMs;
    logRetentionMs = cfg.logRetentionMs;
  }
};
await app.register(retentionRouter, retentionRouterOptions);

// Operational logs listing (issue #473). Cursor/sequence-paged, newest-first,
// append-only log stream over the durable `logStore` above (CouchDB-backed per
// issue #996). Offset paging is
// deliberately excluded (#371): only a bounded `limit` + opaque `cursor`, so
// appended entries never shift an in-flight page.
await app.register(logsRouter, { prefix: '/api/v1/logs', logStore });

// Archived-asset retention purge sweep (issue #327, part of #323). An
// INDEPENDENT unref'd, overlap-guarded interval — NOT folded into the Encore
// scaler tick — that purges archived assets past the retention window and
// replaces each with a tombstone. Wired here alongside startEncoreCallbackPoller
// (started inside activateScaler above). It reads the LIVE `archiveRetentionMs`
// each tick, so it honours PATCH /api/v1/retention/config and is skipped
// entirely while retention is unset (0/disabled). All sweep deps are resolved
// per tick from the CURRENT stack's connections so the sweep targets the same
// concrete repo + buckets the request path uses.
//
// ONCE PER PROVISIONED STACK (issue #1098). A sweep runs outside a request, so
// before #1098 every dep here resolved with NO stack name — the first listed
// stack — and archived assets on stacks 2..N were never purged. `forEachStack`
// re-reads listStackNames() each tick and runs the sweep inside each stack's
// request-stack context, so `assetRepository` enumerates that stack's documents
// and the deps below resolve that stack's connections. One stack's failure is
// logged and the rest are still swept. Single-stack / no-parameter-store: one
// iteration, unchanged.
//
// purgeToTombstone is NOT on the AssetRepository interface (it is a concrete
// method on CouchAssetRepository / InMemoryAssetRepository), so the sweep's
// `purge` callback resolves the concrete `.assets` repo and invokes it directly.
const archivedAssetPurgeLoop = new ArchivedAssetPurgeLoop({
  retentionMs: () => archiveRetentionMs,
  logger: sweepLogger,
  forEachStack: perStackSweepRunner({
    resolver: stackResolver,
    label: 'archived-asset-purge',
    logger: sweepLogger
  }),
  sweepDeps: {
    assets: assetRepository,
    // Resolve the concrete repo and call its purgeToTombstone (doc-replace to a
    // tombstone). Present on both concrete implementations; typed loosely here
    // because it is not on the shared AssetRepository interface.
    purge: async (assetId: string) => {
      const conns = await stackResolver.resolve(currentRequestStackName());
      const concrete = conns.assets as unknown as {
        purgeToTombstone?: (id: string) => Promise<string | undefined> | boolean;
      };
      if (typeof concrete.purgeToTombstone !== 'function') {
        throw new Error('resolved asset repository does not support purgeToTombstone');
      }
      return concrete.purgeToTombstone(assetId);
    },
    // Build a WorkspaceStorage per target bucket from the resolved stack's MinIO
    // client (mirrors GET /:id/files). Returns undefined when object storage is
    // not configured — the sweep then records the tombstone without object
    // removal, and a later tick reclaims stragglers once storage is available.
    // The cache entry for the swept stack is warmed by forEachStack before the
    // sweep body runs, exactly as the request preHandler warms it per request.
    storageForBucket: (bucket: string): PurgeStorage | undefined => {
      const conns = stackResolver.resolveCached(currentRequestStackName());
      if (!conns?.storageClient) return undefined;
      return new WorkspaceStorage(conns.storageClient, bucket);
    },
    sourceBucket
  }
});
archivedAssetPurgeLoop.start(archivePurgeIntervalMsFromEnv());

// Audit-log retention purge sweep (issue #566), aligned with — and clearly
// SEPARABLE from — the archived-asset purge sweep above. An INDEPENDENT unref'd,
// overlap-guarded interval (mirrors ArchivedAssetPurgeLoop, NOT a parallel
// mechanism) that expires WHOLE audit entries aged past the audit-retention
// window. It reads the LIVE `auditRetentionMs` each tick, so it honours PATCH
// /api/v1/retention/config and is skipped entirely while the audit window is
// unset (0 = indefinite retention). The audit store is ALWAYS present on the
// resolved connection (issue #565: CouchAuditRepository on Couch-backed stacks,
// InMemoryAuditRepository on the env-no-couch / in-memory fallback paths), and
// every concrete store implements the retention surface (listOldestPage /
// purgeEntry), so each tick resolves the active stack's audit store and drives
// the sweep directly. On the in-memory fallback the store is empty, so the sweep
// enumerates nothing and purges nothing — a natural no-op, not a special case.
//
// ONCE PER PROVISIONED STACK (issue #1098): each stack keeps its OWN audit log,
// so the retention window has to be applied to each of them. Before #1098 only
// the first-listed stack's log was expired and every other stack retained
// indefinitely in spite of the configured policy.
const auditRetentionPurgeLoop = new AuditRetentionPurgeLoop({
  retentionMs: () => auditRetentionMs,
  logger: sweepLogger,
  forEachStack: perStackSweepRunner({
    resolver: stackResolver,
    label: 'audit-retention-purge',
    logger: sweepLogger
  }),
  sweepDeps: {
    // Resolve the CURRENT stack's audit store per call. The sweep drives it via
    // listOldestPage (enumerate aged tail) + purgeEntry (whole-entry expiry).
    // `conns.audit` is always present (issue #565), so no null-guard is needed.
    audit: {
      listOldestPage: async (opts: { limit: number; offset?: number }) => {
        const conns = await stackResolver.resolve(currentRequestStackName());
        return conns.audit.listOldestPage(opts);
      },
      purgeEntry: async (id: string) => {
        const conns = await stackResolver.resolve(currentRequestStackName());
        return conns.audit.purgeEntry(id);
      }
    }
  }
});
auditRetentionPurgeLoop.start(auditPurgeIntervalMsFromEnv());

// Operational-log retention purge sweep (issue #1067), parallel to the
// audit-retention sweep above and built on the same shape (unref'd,
// overlap-guarded interval; NOT a new mechanism). It expires WHOLE log records
// aged past the log-retention window from the persisted log partition
// (CouchLogStore, src/data/couch-log-repo.ts, issue #996), which until now had
// no age-based retention at all — its only removal path bounds the record COUNT
// (the retained-window eviction), not record AGE.
//
// It reads the LIVE `logRetentionMs` each tick, so it honours PATCH
// /api/v1/retention/config and is skipped entirely while the log window is unset
// (0 = indefinite retention). The log store is ALWAYS present on the resolved
// connection (issue #996: CouchLogStore on Couch-backed stacks, the
// process-local LogStore on the no-Couch dev/test paths) and both concrete
// stores implement the retention surface (listOldestPage / purgeEntry,
// src/services/log-store.ts `LogRetentionStore`), so each tick resolves the
// active stack's log store and drives the sweep directly — the same per-tick
// resolution the audit loop uses, rather than going through the request-scoped
// PerWorkspaceLogStore.
//
// ONCE PER PROVISIONED STACK (issue #1098): each stack keeps its OWN log
// partition, so the retention window has to be applied to each of them. As
// written on main this sweep resolved with no stack name, which outside a
// request means the FIRST listed stack only — so stacks 2..N retained their
// operational log indefinitely in spite of the configured policy. Wired here on
// merge because #1067 landed on main after this branch forked; identical shape
// to the audit loop above.
const logRetentionPurgeLoop = new LogRetentionPurgeLoop({
  retentionMs: () => logRetentionMs,
  logger: sweepLogger,
  forEachStack: perStackSweepRunner({
    resolver: stackResolver,
    label: 'log-retention-purge',
    logger: sweepLogger
  }),
  sweepDeps: {
    // Resolve the CURRENT stack's log store per call. The sweep drives it via
    // listOldestPage (enumerate the aged tail) + purgeEntry (whole-record
    // expiry). `conns.logs` is always present (issue #996), so no null-guard.
    logs: {
      listOldestPage: async (opts: { limit: number; offset?: number }) => {
        const conns = await stackResolver.resolve(currentRequestStackName());
        return conns.logs.listOldestPage(opts);
      },
      purgeEntry: async (id: string) => {
        const conns = await stackResolver.resolve(currentRequestStackName());
        return conns.logs.purgeEntry(id);
      }
    }
  }
});
logRetentionPurgeLoop.start(logPurgeIntervalMsFromEnv());

// Abandoned-upload settle sweep (issue #726). An INDEPENDENT unref'd, overlap-
// guarded interval (mirrors ArchivedAssetPurgeLoop, NOT a parallel mechanism)
// that settles assets wedged in `uploading` past the liveness threshold to
// `failed`, so a failed or interrupted upload no longer leaves a permanent orphan
// in the asset list. No object is written and no quota headroom is held for an
// abandoned upload (the reservation is already released — src/data/storage-quota.ts:32,
// src/routes/asset-upload.ts:203), so storage/quota accounting is unaffected. It
// reads the LIVE threshold each tick and is skipped entirely while it is
// 0/disabled. `assetRepository` exposes both list() (enumerate `uploading`) and
// update() (transition to `failed`) directly, so — unlike the archived purge —
// no concrete-repo callback is needed.
//
// ONCE PER PROVISIONED STACK (issue #1098): an upload lands on whichever stack
// the request named (#1058), so a wedged `uploading` record can be on any stack.
// Before #1098 only the first-listed stack's wedged uploads were ever settled
// and the others stayed in the asset list forever.
const abandonedUploadSweepLoop = new AbandonedUploadSweepLoop({
  thresholdMs: abandonedUploadThresholdMsFromEnv,
  logger: sweepLogger,
  forEachStack: perStackSweepRunner({
    resolver: stackResolver,
    label: 'abandoned-upload-sweep',
    logger: sweepLogger
  }),
  sweepDeps: {
    assets: assetRepository
  }
});
abandonedUploadSweepLoop.start(abandonedUploadIntervalMsFromEnv());

// Interrupted-ingest reconciliation (issue #1084). A ONE-SHOT boot-time scan, not
// a loop: an ingest-url job's lifecycle is owned in-process by runPull
// (src/pipeline/url-pull-worker.ts), so a job left `running` by a process that
// died mid-pull has nobody left to settle it and no existing sweep covers it
// (reconcileFailedTranscodes above handles transcode jobs only). The boundary is
// this process's start time: a `running` ingest-url job stamped before it cannot
// belong to a live worker here, while anything stamped at or after it may be a
// pull streaming bytes right now and is left strictly alone. Settles the JOB
// record and, in the same pass, the asset it was pulling into (#1085: moved
// `uploading -> failed` with a reason naming the interrupted pull, distinct from
// the abandoned-upload sweep's) and the partial bytes the dead pull left in the
// bucket (#1086: the asset's `objectKey` is deleted and any multipart upload
// still open for it is discarded, best-effort — a storage failure is logged and
// never un-settles the records). The pull is neither resumed nor
// re-queued. Idempotent, so a crash
// between boots cannot double-settle. Detached + swallowed: a reconcile failure
// must never block the API from serving.
//
// The settle is the job's TERMINAL transition, so it carries the same `job.failed`
// audit entry the in-process worker emits when it settles a pull itself
// (src/pipeline/url-pull-worker.ts:324-334, issue #1000/#1032) — otherwise a
// reconciler-settled job would keep its `job.submitted` entry and never get a
// closing one. The scan also runs once per provisioned stack (#1058/#1062): both
// the job repository and the audit emitter resolve the AMBIENT stack, and boot has
// no request, so without this it would see the first-listed stack only and leave
// every other stack's interrupted jobs stuck forever.
// Adapter for the printf-style sweep loggers: pino takes the format string as
// its MESSAGE and the remaining values as interpolation args, so '%s'/'%d'/'%o'
// actually interpolate. Handing pino the whole arg ARRAY instead (as the older
// sweep wiring above does) makes it treat the array as a merging object and log
// {"0":"...","1":"..."} with the format string never interpolated.
function printfToPino(
  sink: (msg: string, ...args: unknown[]) => void,
  args: unknown[]
): void {
  const [format, ...rest] = args;
  sink(typeof format === 'string' ? format : String(format), ...rest);
}

void reconcileInterruptedIngests({
  jobs: jobRepository,
  // Issue #1085: settle the pull's ASSET in the same pass. Without this the
  // asset keeps claiming `uploading` — with nothing left alive to finish the
  // upload — until the 24h abandoned-upload sweep above settles it under the
  // WRONG reason ('upload abandoned', which blames the client for a server-side
  // interruption). Only an asset still in `uploading` is touched. Resolved
  // per-stack like the job repository, via the same runInStack below.
  assets: assetRepository,
  // Issue #1086: reclaim the bytes. Resolved per settled job and INSIDE the
  // per-stack context below (`runInStack`), so the object is deleted from the
  // bucket of the stack whose job we just settled and never from another
  // stack's — the same reason the archived-asset purge builds its
  // `storageForBucket` handle per tick instead of once at boot. `resolve()`
  // (not `resolveCached`) because this reconciler runs ONCE AT BOOT with no
  // request having warmed the cache for the stack being scanned, so a cached
  // read would be a miss and silently skip cleanup. `conns.storageFor` is
  // undefined on a stack with no object storage (in-memory fallback), which the
  // reconciler treats as "nothing to reclaim"; a resolve that throws is logged
  // there and leaves the already-durable job/asset settles untouched.
  storage: async () => {
    const conns = await stackResolver.resolve(currentRequestStackName());
    return conns.storageFor?.();
  },
  audit: auditEmitter,
  auditLog: app.log,
  stacks: {
    listStackNames: () => stackResolver.listStackNames(),
    runInStack: (stackName, fn) => runWithRequestStack(stackName, fn)
  },
  logger: {
    // The reconciler logs printf-style ('%s'/'%d'/'%o'), and pino's info/warn
    // take (msg, ...interpolationArgs) — so SPREAD the args instead of handing
    // pino the array as its first argument, which it would treat as a merging
    // OBJECT and render as {"0":"...","1":"..."} with the format string never
    // interpolated.
    info: (...a: unknown[]) => printfToPino(app.log.info.bind(app.log), a),
    warn: (...a: unknown[]) => printfToPino(app.log.warn.bind(app.log), a)
  }
}).catch((err) => app.log.warn({ err }, 'interrupted-ingest reconciliation on boot failed'));

// Full-text + metadata search (issue #10). Workspace-scoped; behind `authenticate`.
await app.register(searchRouter, {
  prefix: '/api/v1/search',
  repository: searchRepository,
  // Per-asset retention window on archived hits (issue #1034). Bound to the
  // SAME live instance global the assets router and the purge loop read
  // (`archiveRetentionMs`, hot-swapped by PATCH /api/v1/retention/config), so
  // the canonical search endpoint reports the identical window its deprecated
  // alias `GET /api/v1/assets/search` does.
  retentionMs: () => archiveRetentionMs
});

// Webhook registrations (issue #13). Workspace-scoped; behind `authenticate`.
await app.register(webhooksRouter, { prefix: '/api/v1/webhooks', repository: webhookRepository });

// Collections (issue #11). Workspace-scoped; behind `authenticate`. Shares the
// asset repository to validate membership and resolve assets on GET /:id.
await app.register(collectionsRouter, {
  prefix: '/api/v1/collections',
  repository: collectionRepository,
  assetRepository,
  // Best-effort audit emission for collection mutations (issue #564).
  audit: auditEmitter
});

// Audit read surface (issue #565). Read-only, queryable view over the
// append-only audit log; behind the same presence gate as the rest of
// /api/v1. Read-authorization is deferred to #525.
await app.register(auditRouter, {
  prefix: '/api/v1/audit',
  repository: auditRepository
});

// Bucket / object-storage management. Workspace-scoped; behind `authenticate`.
// Lets an operator browse and prune the objects stored in the workspace's
// source + packaged buckets. Resolves storage from the request's stack at
// request time and degrades to 501 when no object storage is configured.
await app.register(storageRouter, {
  prefix: '/api/v1/storage',
  stackResolver,
  watchFolder,
  // Late-bound accessor (issue #643): the per-bucket watch-folder toggle reaches
  // an instance rewired after boot from the parameter store, not just the
  // boot-time env-override instance.
  getWatchFolder: () => watchFolder,
  storageBackendRegistry
});

// Named export/delivery destinations (issue #572, ADR-018). A thin VIEW over the
// SAME storage-backend registry (ADR-018 D1: an export destination is a
// registered backend in the output role — no new data model, no new secret
// store). Reuses the identical registry instance so registration records and OSC
// per-service credentials are shared with /storage/backends. Degrades to 501 when
// no registry is wired.
await app.register(exportDestinationsRouter, {
  prefix: '/api/v1/export-destinations',
  storageBackendRegistry
});

// DRM configuration admin surface (issue #1296, ADR-008 §9). GET/PUT the
// stack's NON-SECRET DRM coordinates; credentials stay operator env vars and are
// reported only as `credentials: 'configured' | 'missing'` (ADR-008 §5.2, D5).
//
// Registered UNCONDITIONALLY — the routes exist on every deployment so the
// published contract (openapi.json, and therefore the spec/route parity check,
// issue #480) does not depend on runtime wiring. Behaviour degrades instead:
// `DRM_ENABLED` off is 501 before any I/O (ADR-008 D9), no parameter store is
// 501, no provisioned stack or no stored config is 404. The resolver supplies
// WHICH stack the request addresses (ADR-008 D6: per stack, the same scoping
// StackConfig already has).
await app.register(drmConfigRouter, {
  prefix: '/api/v1/drm',
  ...(paramStore ? { paramStore } : {}),
  stackResolver
});

// Static file serving for the web UI (issue #frontend). Files are served from
// the public/ directory at the /ui/ prefix. The directory is intentionally
// empty until the frontend build populates it; the plugin boots without error
// when no files are present.
await app.register(fastifyStatic, {
  root: join(dirname(fileURLToPath(import.meta.url)), '../public'),
  prefix: '/ui/',
  decorateReply: false
});
app.get('/ui', async (_req, reply) => reply.redirect('/ui/index.html'));

// Bring the scaler online now if a stack was already provisioned in a previous
// run (self-discovered from the parameter store). When no stack exists yet this
// is a no-op and the scaler stays disabled until the first POST /api/v1/provision
// fires onStackChange -> reconcileScaler() (#103).
await reconcileScaler().catch((err) =>
  app.log.warn({ err }, 'encore-scaler: initial reconcile failed')
);

// Cleanly stop the callback poller and close the Valkey connection on shutdown.
app.addHook('onClose', async () => {
  await deactivateScaler();
});

const port = parseInt(process.env['PORT'] || '3000', 10);
await app.listen({ port, host: '0.0.0.0' });

// Spec/route parity check support (issue #480). When OPENAPI_ROUTE_DUMP is set,
// the app has now finished registering every router (onRoute has fired for all
// of them). Write the captured route inventory to that path and exit cleanly,
// BEFORE the background loops below spin up — those need live OSC connectivity
// that the parity check does not. This makes the enumeration reuse the real
// boot path (identical to generate-openapi.sh) rather than a hand-maintained
// route list that could itself drift.
const routeDumpPath = process.env['OPENAPI_ROUTE_DUMP'];
if (routeDumpPath) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(routeDumpPath, JSON.stringify(registeredRoutes, null, 2));
  app.log.info({ routeDumpPath, count: registeredRoutes.length }, 'openapi route dump written; exiting');
  await app.close();
  process.exit(0);
}

// Media ID backfill (issue #1367, ADR-028) — a startup migration that is OFF by
// default behind `MEDIA_ID_BACKFILL_ENABLED` (BACKFILL_FLAG,
// data/media-id-backfill.ts). With the flag unset — every existing deployment —
// `runMediaIdBackfillOnStartup` returns immediately having read and written
// nothing. With it set to `true` it walks each provisioned workspace and assigns
// a Media ID, in creation (ULID) order, to the assets created before minting
// existed, using the SAME registry and counter as live minting.
//
// Placed AFTER app.listen and the route dump, and deliberately NOT awaited: the
// walk is proportional to the asset count, and nothing about serving requests
// depends on it. A create racing the migration is safe by construction — the
// assignment never overwrites an existing Media ID (ADR-028 §6.4) — so there is
// no reason to hold readiness. It is idempotent and resumable, so a restart
// mid-run simply continues where it left off; a failure is logged, never fatal.
void runMediaIdBackfillOnStartup({
  resolver: stackResolver,
  logger: {
    info: (...args: unknown[]) => app.log.info({ args }, 'media-id-backfill'),
    warn: (...args: unknown[]) => app.log.warn({ args }, 'media-id-backfill'),
    error: (...args: unknown[]) => app.log.error({ args }, 'media-id-backfill')
  }
}).catch((err) => app.log.error({ err }, 'media-id-backfill: startup migration failed'));

// Boot-time reachability self-check for the local Encore profiles index (#284).
// The server is now listening and every router (incl. profilesRouter) is
// registered, so the derived profiles URL — encoreScalerProfilesUrl — is fully
// known and serveable. When it points at THIS app's own local
// /api/v1/profiles/index.yml (i.e. publicBaseUrl resolved), fetch it exactly as
// Encore would: an UNAUTHENTICATED GET, no bearer token. A 401/403 (the OSC
// login wall still gating the path) or any unreachable result is logged as a
// HARD ERROR, so a silent fallback to the remote default index — which would
// quietly disable operator-managed profiles — is surfaced loudly. Non-fatal:
// it never throws and the server keeps running. This is the mechanism that
// confirms, at boot, whether OSC's 2026-07-08 promise to make /api/v1/profiles
// publicly accessible for the app actually took effect (this environment cannot
// reach live OSC to confirm it ahead of time).
// ADR-026 D2/D4 (issues #1207, #1209): the probe follows the RESOLVED TIER
// instead of inferring it from `Boolean(publicBaseUrl)`. With the published
// object-store index as the new primary, `publicBaseUrl` being set no longer
// means the resolved URL is this app's own index — so the login-wall/#284
// wording would be plainly wrong for an object-store origin — and on a catalog
// deploy, where `PUBLIC_BASE_URL` is unsettable (ADR-026 C9), the old boolean
// skipped the check entirely and left the new primary unverified. The resolved
// `origin` is therefore passed straight through: the probe keeps its exact
// pre-ADR-026 behaviour and wording for `app-path`, additionally verifies the
// `object-store` primary (fetchable unauthenticated AND serving the profile
// count the publisher wrote — ADR-026 D4 publish verification, fed by the
// `PublishOutcome` fields below), and stays a no-op for the operator-typed /
// third-party tiers. Lifecycle is untouched: still one-shot (no periodic probe
// — #1103's interval scope is rejected by D4), still non-fatal, still the
// scoped TLS relaxation (#337) and the same `ReachabilityOutcome` shape.
void checkProfilesIndexReachable({
  profilesIndexUrl: encoreScalerProfilesUrl,
  origin: resolvedProfilesUrl.origin,
  log: app.log,
  // Only present when the boot publish succeeded — i.e. exactly when the
  // resolved origin can be 'object-store'. `profileCount` is what makes the
  // check a publish VERIFICATION rather than a bare fetchability probe.
  ...(publishedProfilesIndex.ok
    ? {
        expectedProfileCount: publishedProfilesIndex.profileCount,
        bucket: publishedProfilesIndex.bucket,
        endpointKind: publishedProfilesIndex.endpointKind
      }
    : {})
}).catch((err) => app.log.error({ err }, 'profiles-index reachability check errored unexpectedly'));

// Start watch-folder ingest only after the server is listening and every router
// is registered, so a detected object can flow through the full pipeline.
//
// Env-override path (MINIO_URL): the instance was built at boot; start it now.
// The service silently no-ops when not configured/enabled.
watchFolder?.start();

// Start the storage-quota reconciliation sweep (issue #579, ADR-020 Decision 2).
// Off the write hot path: it periodically streams listObjectsV2 over the source
// + packaged buckets, sums object sizes, and overwrites the counter's committed
// total — correcting drift and re-establishing the total after a crash. Only
// started when a cap is configured AND object storage is reachable; otherwise
// there is nothing to enforce or sweep. Runs one immediate sweep on boot then on
// STORAGE_QUOTA_RECONCILE_INTERVAL_MS (default 6h).
//
// EVERY PROVISIONED STACK, ONE DEPLOYMENT-WIDE TOTAL (issue #1098, closing the
// gap recorded as #1090). This used to build its buckets ONCE at boot from
// `resolveCached()` with NO stack name, so it summed only the FIRST listed
// stack's two buckets — but since #1058 the data plane writes bytes to whichever
// stack the request named, and because the sweep OVERWRITES the committed total
// rather than adding to it, usage on stacks 2..N was erased from the counter on
// every sweep: the cap silently UNDER-counted and admitted more than the
// operator configured.
//
// The architect call #1090 was waiting on is settled in #1098 (sweeps are
// per-stack; ADR addendum docs/architecture/ADR-020-addendum-per-stack-sweeps.md).
// For THIS sweep the per-stack rule applies to the ENUMERATION only: the counter
// is a single deployment-wide number (ADR-020 Decision 1 — one deployment is one
// tenant, keyed by DEPLOYMENT_CONTEXT), so makePerStackQuotaSum walks every
// stack listed on each sweep and returns one total, which the reconciler writes
// once. A sweep that could not read some stack throws instead of writing a short
// total, so the cap is never re-armed on a partial number. Single-stack
// deployments sum exactly the same two buckets as before.
if (storageCapBytesFromEnv() !== undefined && storageAvailable) {
  const reconciler = new StorageQuotaReconciler({
    store: quotaStore,
    buckets: [
      makePerStackQuotaSum({
        resolver: stackResolver,
        logger: sweepLogger,
        // Walk only the stacks the resolver will actually CONNECT (#1141 review
        // finding 1). `listStackNames()` has no status filter, so a
        // `provisioning`/`failed` record — which the provision route persists on
        // purpose, and which `resolve()` deliberately refuses to connect —
        // otherwise looked exactly like a ready stack whose object storage had
        // degraded, and aborted the sweep. One un-deprovisioned failed provision
        // would then freeze the deployment-wide total indefinitely. A stack the
        // resolver will not connect receives no data-plane writes, so its bytes
        // are not in the total and skipping it cannot under-count.
        listReadyStackNames: () => stackResolver.listReadyStackNames(),
        // The swept stack's OWN source + packaged buckets, from ITS connections
        // (the per-stack bucket names persisted with the stack config), built on
        // the same MinIO client the request path uses. No object storage on that
        // stack -> no buckets, which contributes nothing instead of failing.
        bucketsForStack: async (stackName) => {
          const conns = await stackResolver.resolve(stackName);
          if (!conns.storageClient) return [];
          return [
            new WorkspaceStorage(conns.storageClient, conns.sourceBucket),
            new WorkspaceStorage(conns.storageClient, conns.packagedBucket)
          ];
        }
      })
    ],
    onError: (err) => {
      // A deployment with no object storage yet (fresh install, no stack
      // provisioned) is the normal state, not a fault: the sweep correctly
      // declines to overwrite the total and says so at info level.
      if (err instanceof PerStackQuotaSumIncomplete && err.reason === 'no-object-storage') {
        app.log.info({ err: err.message }, 'storage-quota reconciliation skipped');
        return;
      }
      // A READY stack that resolved WITHOUT object storage (#1141 review
      // findings 1 and 2): the resolver degraded to its no-storage fallback or
      // substituted another stack, so the sum on hand is short by that stack's
      // bytes and was deliberately not written. Distinct from an unreachable
      // stack and worth an operator's attention at the parameter store, so it
      // carries its own message rather than the generic sweep-failed line.
      // Stacks that are merely not ready (`provisioning`/`failed`) never reach
      // here — they are not walked, so a stalled provision cannot wedge the
      // sweep permanently behind this warning.
      if (err instanceof PerStackQuotaSumIncomplete && err.reason === 'stack-without-object-storage') {
        app.log.warn(
          { err: err.message },
          'storage-quota reconciliation skipped: a provisioned stack resolved without object storage; the committed total keeps its last good value'
        );
        return;
      }
      app.log.warn({ err }, 'storage-quota reconciliation sweep failed');
    }
  });
  reconciler.start();
}

// Parameter-store path (Open Source Cloud, issue #643): if any stack was already
// provisioned in a previous run (self-discovered from the parameter store),
// wire + start one watch-folder per stack against that stack's own object
// storage now (issue #1099). On a fresh OSC deployment no stack exists yet, so
// this is a no-op and the watch-folders come online later from onStackChange the
// moment a stack is provisioned.
// Skipped entirely when the env-override path already owns the watch-folder.
if (!watchFolderFromEnv) {
  await wireWatchFolderFromStack();
}
