// Generate the multi-page static docs site at public/docs/ from the
// committed openapi.json (issue: CI-generated API reference docs).
//
// This is the single source for every page under public/docs/ — nobody
// should hand-edit files there directly. Guides, the introduction, the data
// model, installation, and authentication pages are hand-authored prose
// templates living in this script; the API reference section (one page per
// resource group, ~100 endpoints) is generated straight from openapi.json's
// paths/parameters/schemas, so it can never drift from the real contract.
//
// Usage:
//   tsx scripts/generate-docs.ts [path/to/openapi.json]
//
// Run automatically by .github/workflows/update-openapi.yml right after
// openapi.json itself is regenerated, and committed together with it.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SCRIPT_DIR);
const OUT_DIR = join(ROOT, 'public/docs');
const SPEC_PATH = process.argv[2] ?? join(ROOT, 'openapi.json');

mkdirSync(OUT_DIR, { recursive: true });

type JsonSchema = Record<string, any>;
type Operation = Record<string, any>;

const spec = JSON.parse(readFileSync(SPEC_PATH, 'utf8'));
const paths: Record<string, Record<string, Operation>> = spec.paths;

// Version shown in the docs badge. Read package.json's version directly so the
// badge tracks the real release even if the committed openapi.json's stored
// info.version has drifted (issue #542). Fall back to the spec's info.version,
// then to 1.0.0, so the generator never crashes on an unexpected tree.
const DOCS_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    if (typeof pkg.version === 'string') return pkg.version;
  } catch {
    // fall through to spec-derived version
  }
  return (spec.info?.version as string | undefined) ?? '1.0.0';
})();

function esc(s: unknown): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Spec-authored prose (operation / parameter / response descriptions written on
// the Fastify route schemas) uses backtick code spans, the convention already
// used throughout those schemas. Escape first, then promote `...` to <code> so
// field names and query params read as code rather than as literal backticks.
function escInline(s: unknown): string {
  return esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
}

// Block-level rendering for a multi-paragraph operation `description` from the
// spec: blank lines separate paragraphs, and a run of lines starting `1.`, `2.`
// … becomes an ordered list (used by the confirm-then-delete flow, issue #925).
function renderProse(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block.split('\n');
      if (lines.every((l) => /^\d+\.\s/.test(l.trim()))) {
        const items = lines
          .map((l) => `<li>${escInline(l.trim().replace(/^\d+\.\s*/, ''))}</li>`)
          .join('');
        return `<ol class="prose-steps">${items}</ol>`;
      }
      return `<p>${escInline(block.replace(/\n/g, ' ').trim())}</p>`;
    })
    .join('');
}

// ===========================================================================
// 1. API reference data — grouping, descriptions, extraction from the spec
// ===========================================================================

const GROUP_RULES: [string, string[]][] = [
  ['health', ['/health', '/healthz']],
  ['provisioning', ['/api/v1/provision']],
  ['optional-services', ['/api/v1/optional-services']],
  ['profiles', ['/api/v1/profiles']],
  ['assets', ['/api/v1/assets']],
  ['jobs', ['/api/v1/jobs']],
  ['pipelines', ['/api/v1/pipelines']],
  ['encore', ['/api/v1/encore']],
  ['scaler', ['/api/v1/scaler']],
  ['retention', ['/api/v1/retention']],
  ['logs', ['/api/v1/logs']],
  ['search', ['/api/v1/search']],
  ['webhooks', ['/api/v1/webhooks']],
  ['collections', ['/api/v1/collections']],
  ['storage', ['/api/v1/storage']],
  ['drm', ['/api/v1/drm']],
  ['admin', ['/api/v1/admin']],
  ['internal', ['/api/v1/internal']],
  ['ui', ['/ui']]
];

const GROUP_META: Record<string, [string, string]> = {
  health: ['Health', 'Liveness probes.'],
  provisioning: [
    'Provisioning',
    "Provision and tear down a workspace's full OSC media stack (object storage, metadata store, queue)."
  ],
  'optional-services': ['Optional services', 'Discover and provision add-on OSC services for a workspace.'],
  profiles: [
    'Profiles',
    'Transcoding profiles served to the transcoder via the public, unauthenticated index.yml endpoint.'
  ],
  assets: [
    'Assets',
    'Asset lifecycle, ingest, upload, transcode, package, thumbnails, tracks, tags, delivery.'
  ],
  jobs: ['Jobs', 'Background job status for asynchronous asset operations.'],
  pipelines: ['Pipelines', 'Multi-step pipeline execution records.'],
  encore: ['Transcoder jobs', 'Direct transcoding job submission and status, bypassing the asset pipeline.'],
  scaler: ['Auto-scaler', 'Runtime configuration and status of the transcoder instance auto-scaler.'],
  retention: ['Retention', 'Soft-delete / retention window configuration.'],
  logs: ['Logs', 'Structured application log query.'],
  search: ['Search', 'Full-text and metadata search across assets.'],
  webhooks: ['Webhooks', 'HTTP event notification registrations.'],
  collections: ['Collections', 'Named groups for organising assets.'],
  storage: ['Storage', 'Object storage bucket and watch-folder management.'],
  drm: [
    'DRM',
    "Per-stack content-encryption configuration: the key server coordinates packaging and delivery use, and a dry-run that checks them without touching an asset. Credential values live in the environment and are never returned — only their presence is reported."
  ],
  admin: ['Admin', 'Watch-folder poller control.'],
  internal: [
    'Internal callbacks',
    'Called by the transcoder and packager services — not for direct client use.'
  ],
  ui: ['Ops UI', 'Built-in browser dashboard.']
};

// Hand-written per-endpoint one-line ledes, grounded in each operation's own
// request/response schema (verified against openapi.json). Most operations have
// no `description` in the spec, so this is all they get. Where a route schema
// DOES author an operation-level `description` (see src/routes/*.ts), that text
// is rendered underneath the lede as the long-form contract — so document an
// endpoint's real behaviour on its route schema, not here.
const DESCRIPTIONS: Record<string, string> = {
  'GET /health':
    'Liveness probe that also reports service identity, the build identity of the running image (`build`), resolver health, and per-method ingest availability.',
  'GET /healthz': 'Minimal liveness probe.',
  'POST /api/v1/provision/':
    'Provision a full OSC media stack (object storage, metadata store, queue) for a new workspace. Asynchronous — returns an operation to poll.',
  'GET /api/v1/provision/': 'List provisioned stacks.',
  'GET /api/v1/provision/{name}': 'Get a provisioned stack by name.',
  'DELETE /api/v1/provision/{name}': 'Deprovision (tear down) a stack and its backing OSC service instances.',
  'GET /api/v1/provision/operations': 'List provisioning operations.',
  'GET /api/v1/provision/operations/{id}': "Get a single provisioning operation's status.",
  'GET /api/v1/optional-services/':
    "List optional add-on services and each one's provisioning state for the workspace.",
  'GET /api/v1/optional-services/{key}': "Get a single optional service's provisioning state.",
  'DELETE /api/v1/optional-services/{key}': 'Deprovision an optional service.',
  'POST /api/v1/optional-services/{key}/provision': 'Provision an optional service on demand.',
  'GET /api/v1/profiles/': 'List transcoding profiles (names for the picker, plus full items).',
  'POST /api/v1/profiles/': 'Create a transcoding profile from raw transcoder-format YAML.',
  'GET /api/v1/profiles/index.yml':
    'Public, unauthenticated profile index consumed by transcoder instances at transcode time.',
  'POST /api/v1/profiles/bootstrap':
    'Seed the profile store from the default transcoder test-profiles index. Pass `?force=true` to re-seed over existing profiles.',
  'GET /api/v1/profiles/{name}': 'Get a single profile.',
  'PUT /api/v1/profiles/{name}': "Replace a profile's YAML.",
  'DELETE /api/v1/profiles/{name}': 'Delete a profile.',
  'GET /api/v1/profiles/{name}/yaml': "Get a profile's raw YAML body.",
  'POST /api/v1/assets/': 'Create an asset record.',
  'GET /api/v1/assets/': 'List workspace assets.',
  'POST /api/v1/assets/ingest-url': 'Ingest a video from a public URL into a new asset.',
  'GET /api/v1/assets/search':
    'Deprecated legacy free-text-only search alias. Use the canonical Search endpoint instead.',
  'GET /api/v1/assets/by-tams-address': "Look up an asset by its TAMS flow/timerange address.",
  'GET /api/v1/assets/{id}': 'Get a single asset.',
  'PATCH /api/v1/assets/{id}': 'Update asset fields.',
  'DELETE /api/v1/assets/{id}': 'Delete an asset.',
  'GET /api/v1/assets/{id}/versions': "List an asset's version history.",
  'GET /api/v1/assets/{id}/delivery':
    'Get playback URLs for an asset (HLS/DASH manifests and/or presigned source download).',
  'GET /api/v1/assets/{id}/stream/{*}': 'Proxy-stream a packaged HLS/DASH manifest or media segment.',
  'GET /api/v1/assets/{id}/files': 'List the source and derived media files stored for an asset.',
  'POST /api/v1/assets/{id}/extract-metadata':
    "Extract technical metadata (codec, resolution, duration, bitrate) from the asset's source file.",
  'POST /api/v1/assets/{id}/transcode': 'Submit an ABR transcoding job for the asset.',
  'POST /api/v1/assets/{id}/package': "Submit an HLS/DASH packaging job for the asset's transcoded renditions.",
  'POST /api/v1/assets/{id}/execute':
    'Run a multi-step pipeline execution (e.g. transcode + package) against the asset.',
  'GET /api/v1/assets/{id}/executions': 'List pipeline executions for an asset.',
  'GET /api/v1/assets/{id}/executions/{execId}': 'Get a single pipeline execution.',
  'GET /api/v1/assets/{id}/pipelines': 'List pipeline definitions available to run against the asset.',
  'POST /api/v1/assets/{id}/comments': 'Add a review comment to an asset.',
  'GET /api/v1/assets/{id}/comments': 'List review comments on an asset.',
  'POST /api/v1/assets/{id}/thumbnails': 'Extract poster frame thumbnails at one or more timecodes.',
  'GET /api/v1/assets/{id}/thumbnails': 'List extracted thumbnails.',
  'POST /api/v1/assets/{id}/export': 'Re-wrap the asset into a different container format without re-encoding.',
  'POST /api/v1/assets/{id}/clip': 'Clip a time segment of the asset into a new child asset.',
  'GET /api/v1/assets/{id}/thumbnails/{index}': 'Get a single extracted thumbnail.',
  'PUT /api/v1/assets/{id}/metadata': "Replace an asset's free-form metadata.",
  'GET /api/v1/assets/{id}/tracks': "List an asset's audio and subtitle tracks.",
  'POST /api/v1/assets/{id}/audio-tracks': 'Add an audio track to an asset.',
  'DELETE /api/v1/assets/{id}/audio-tracks/{trackId}': 'Remove an audio track.',
  'POST /api/v1/assets/{id}/subtitle-tracks': 'Add a subtitle track to an asset.',
  'DELETE /api/v1/assets/{id}/subtitle-tracks/{trackId}': 'Remove a subtitle track.',
  'POST /api/v1/assets/{id}/tags': 'Add a tag to an asset.',
  'DELETE /api/v1/assets/{id}/tags/{tag}': 'Remove a tag from an asset.',
  'GET /api/v1/assets/{id}/review-state':
    "Get an asset's editorial review state and the transitions that are legal from it.",
  'POST /api/v1/assets/{id}/review-state':
    "Transition an asset's editorial review state (draft / in-review / approved / rejected).",
  'POST /api/v1/assets/{id}/restore': "Restore a soft-deleted asset within its retention window.",
  'GET /api/v1/jobs/':
    'List background jobs, newest first. `limit` and `offset` cut each page out ' +
    'of that one creation-time order, so page 2 is strictly older than page 1 ' +
    'and walking the pages of an unchanging list visits every job exactly once. ' +
    '`total` is a count of matching jobs, counted up to 10,000 — a deployment ' +
    'holding more jobs than that reports `10000`, not the true number.',
  'DELETE /api/v1/jobs/{id}': 'Cancel or delete a job.',
  'GET /api/v1/jobs/{id}': 'Get a job.',
  'GET /api/v1/pipelines/': 'List pipeline executions across all assets.',
  'DELETE /api/v1/pipelines/{executionId}': 'Delete a pipeline execution record.',
  'GET /api/v1/pipelines/{executionId}': 'Get a pipeline execution.',
  'POST /api/v1/encore/encoreJobs':
    'Submit a transcoding job directly to the transcoder, bypassing the asset pipeline.',
  'GET /api/v1/encore/encoreJobs/{id}': "Get a transcoder job's status directly from the transcoder.",
  'POST /api/v1/internal/packagerCallback/success':
    'Packager success callback. Invoked by the packager service, not for direct client use.',
  'POST /api/v1/internal/packagerCallback/failure':
    'Packager failure callback. Invoked by the packager service, not for direct client use.',
  'POST /api/v1/internal/encore-callback':
    'Transcoder job progress/completion callback. Invoked by the transcoder, not for direct client use.',
  'PUT /api/v1/assets/{id}/upload': 'Direct upload of source media for an asset.',
  'POST /api/v1/assets/{id}/upload-url': "Get a presigned single-part upload URL for an asset's source media.",
  'POST /api/v1/assets/{id}/multipart/initiate': 'Initiate a multipart upload for large source media.',
  'GET /api/v1/assets/{id}/multipart/{uploadId}/part-url': 'Get a presigned URL for one multipart upload part.',
  'POST /api/v1/assets/{id}/multipart/{uploadId}/complete': 'Complete a multipart upload.',
  'DELETE /api/v1/assets/{id}/multipart/{uploadId}': 'Abort a multipart upload.',
  'POST /api/v1/assets/{id}/upload-complete': 'Finalize a completed direct or presigned upload.',
  'GET /api/v1/admin/watch-folder/status': 'Watch-folder poller status.',
  'POST /api/v1/admin/watch-folder/start': 'Start the watch-folder ingest poller.',
  'POST /api/v1/admin/watch-folder/stop': 'Stop the watch-folder ingest poller.',
  'GET /api/v1/scaler/status':
    'Current transcoder instance pool status. `maxInstances` and `idleTimeoutMs` are the values in force in the serving process — a runtime `PATCH` if one has been sent since startup, otherwise the boot-time environment values.',
  'PATCH /api/v1/scaler/config':
    'Update auto-scaler configuration at runtime. `maxInstances` and `idleTimeoutMs` take effect on the next scaler tick with no restart; `minInstances` is persisted and echoed back but not applied to the already-running scaler — the persisted value is applied at the next boot, ahead of `ENCORE_MIN_INSTANCES`. The values are written to the parameter store before they are applied, so a `200` means saved and applied — `501` when no parameter store is configured and `503` when the write fails, with nothing applied in either case. The stored record is reloaded at boot, so a restart serves the persisted values; `ENCORE_MAX_INSTANCES` / `ENCORE_IDLE_TIMEOUT_MS` apply to a deployment never configured through the API, or to a boot where the store could not be read (warn-logged with the reason). There is no reset endpoint: send the environment values back explicitly.',
  'GET /api/v1/scaler/config':
    'Get the auto-scaler configuration in force in the serving process: the most recent runtime `PATCH` if one has been accepted since startup, otherwise the boot values — the persisted snapshot when the parameter store holds a readable one, else `ENCORE_MAX_INSTANCES` / `ENCORE_IDLE_TIMEOUT_MS`. It reads the live copy, never the parameter store; `sources` says per field whether a value is the deployment\'s environment value or an operator value (set by `PATCH` on this process, or restored at boot).',
  'GET /api/v1/retention/config': 'Get the soft-delete retention window configuration.',
  'PATCH /api/v1/retention/config': 'Update the soft-delete retention window configuration.',
  'GET /api/v1/logs/': 'Query structured application logs.',
  'GET /api/v1/search/':
    'Full-text and metadata search across assets (canonical). Combines exact filters (`tags`, `mimeType`, `metadata.<key>`, `tamsFlowId`, `tamsTimerange`) with free-text `q`, all ANDed, paginated.',
  'POST /api/v1/webhooks/': 'Register a webhook.',
  'GET /api/v1/webhooks/': 'List webhooks.',
  'DELETE /api/v1/webhooks/{id}': 'Delete a webhook.',
  'POST /api/v1/collections/': 'Create a collection.',
  'GET /api/v1/collections/': 'List collections.',
  'GET /api/v1/collections/{id}': 'Get a collection.',
  'DELETE /api/v1/collections/{id}':
    'Delete a collection. Empty ones delete outright; a non-empty one is refused with 409 until you confirm its member count.',
  'PUT /api/v1/collections/{id}/assets/{assetId}': 'Add an asset to a collection.',
  'DELETE /api/v1/collections/{id}/assets/{assetId}': 'Remove an asset from a collection.',
  'GET /api/v1/storage/buckets': 'List object storage buckets.',
  'POST /api/v1/storage/buckets': 'Create a bucket.',
  'GET /api/v1/storage/buckets/{bucket}/watch-folder': 'Get watch-folder status for a bucket.',
  'POST /api/v1/storage/buckets/{bucket}/watch-folder/toggle': 'Toggle watch-folder ingest for a bucket.',
  'GET /api/v1/storage/buckets/{bucket}/objects': 'List objects in a bucket.',
  'DELETE /api/v1/storage/buckets/{bucket}/objects/{*}': 'Delete an object from a bucket.',
  'GET /api/v1/drm/config':
    "Read this stack's non-secret DRM configuration. Credential presence is reported as `configured` / `missing`; a credential value is never returned.",
  'PUT /api/v1/drm/config':
    "Set this stack's non-secret DRM configuration. Fields are checked against an allow-list, so a credential-shaped field or a non-`https` key server URL is rejected.",
  'POST /api/v1/drm/config/test':
    'Dry-run a key request against the stored DRM coordinates using a throwaway content id that belongs to no asset — reports whether the provider answered and which encryption system ids it supports, without returning key material.',
  'GET /ui': 'Built-in ops dashboard for managing assets, jobs, profiles, and buckets.'
};

// Curated example bodies for documented error responses, keyed
// `METHOD PATH STATUS`. Needed where one status carries several variants that a
// generated example cannot distinguish — a schema-derived sample would pick the
// first `reason` enum value and show a variant the endpoint never emits.
//
// Each body below is transcribed from the handler that sends it, not invented:
// the two collection 409 variants come from the collections router's error
// handler (src/routes/collections.ts — CollectionDeleteProtectedError and
// CollectionInUseError branches), with `message` matching the text those error
// classes build in src/data/collection-repo.ts.
const ERROR_EXAMPLES: Record<string, [string, unknown][]> = {
  'DELETE /api/v1/collections/{id} 409': [
    [
      'reason: member_of_collection — retry with ?confirmMemberCount=7',
      {
        error: 'delete_blocked',
        message: 'collection 01J8ZK9F4Q is in use (7 member asset(s))',
        reason: 'member_of_collection',
        blockedBy: { jobIds: [], collectionIds: ['01J8ZK9F4Q'] },
        memberCount: 7
      }
    ],
    [
      'reason: member_of_collection — stale confirmation, re-confirm with 8',
      {
        error: 'delete_blocked',
        message: 'collection 01J8ZK9F4Q has 8 member asset(s), not the confirmed 7',
        reason: 'member_of_collection',
        blockedBy: { jobIds: [], collectionIds: ['01J8ZK9F4Q'] },
        memberCount: 8
      }
    ],
    [
      'reason: delete_protected — clear the lock first (no memberCount)',
      {
        error: 'delete_blocked',
        message: 'collection 01J8ZK9F4Q is protected from deletion by an explicit lock',
        reason: 'delete_protected',
        blockedBy: { jobIds: [], collectionIds: [] }
      }
    ]
  ]
};

function groupFor(path: string): string {
  for (const [key, prefixes] of GROUP_RULES) {
    for (const prefix of prefixes) {
      if (path === prefix || path.startsWith(prefix + '/') || path.startsWith(prefix)) {
        return key;
      }
    }
  }
  return 'other';
}

const METHOD_ORDER: Record<string, number> = { GET: 0, POST: 1, PUT: 2, PATCH: 3, DELETE: 4 };
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function slug(method: string, path: string): string {
  let s = `${method.toLowerCase()}-${path}`;
  s = s.replace(/[{}*/]/g, '-');
  s = s.replace(/-+/g, '-').replace(/^-|-$/g, '');
  return s;
}

type Endpoint = [string, string, Operation]; // method, path, operation

const groups = new Map<string, Endpoint[]>();
for (const [key] of GROUP_RULES) groups.set(key, []);
groups.set('other', []);

for (const [path, methods] of Object.entries(paths)) {
  const key = groupFor(path);
  for (const [method, op] of Object.entries(methods)) {
    if (HTTP_METHODS.includes(method.toLowerCase())) {
      groups.get(key)!.push([method.toUpperCase(), path, op]);
    }
  }
}
for (const eps of groups.values()) {
  eps.sort((a, b) => {
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return (METHOD_ORDER[a[0]] ?? 9) - (METHOD_ORDER[b[0]] ?? 9);
  });
}

// An operation whose path matches no GROUP_RULES prefix lands in `other`, and
// `other` is not in `groupOrder` — so it is silently dropped from the site even
// though it IS in openapi.json. Shout about it on stderr: a missing group rule
// is a docs bug, not a spec bug. Deliberately NOT a hard failure — some known
// groups are still unrouted here, and the docs build must stay runnable while
// they are addressed one at a time.
const ungrouped = groups.get('other') ?? [];
if (ungrouped.length > 0) {
  console.warn(
    `\n!! WARNING: ${ungrouped.length} operation(s) in openapi.json match no GROUP_RULES prefix,\n` +
      `!! so they are NOT rendered on any page of the generated docs site:`
  );
  for (const [method, path] of ungrouped) console.warn(`!!   ${method} ${path}`);
  console.warn(
    `!! Fix by adding a GROUP_RULES prefix + GROUP_META entry for each (scripts/generate-docs.ts).\n`
  );
}

// True when a JSON Schema accepts no value at all (`{ "not": {} }` — what a
// never/undefined-typed field compiles to). Such a field exists in the contract
// only to be REJECTED, so it must not appear in a request example.
function rejectsEveryValue(schema: JsonSchema | undefined): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const not = (schema as JsonSchema)['not'];
  return typeof not === 'object' && not !== null && Object.keys(not).length === 0;
}

function exampleForSchema(schema: JsonSchema | undefined, depth = 0): any {
  if (depth > 4 || !schema || typeof schema !== 'object') return null;
  if ('example' in schema) return schema.example;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  const t = schema.type;
  if (t === 'object' || schema.properties) {
    const props = schema.properties ?? {};
    const required = new Set<string>(schema.required ?? []);
    const keys = [...Object.keys(props).filter((k) => required.has(k)), ...Object.keys(props).filter((k) => !required.has(k))];
    const out: Record<string, any> = {};
    for (const k of keys.slice(0, 12)) {
      // A property whose schema is `{ "not": {} }` accepts NO value — it is a
      // field the API rejects (e.g. a removed field kept in the contract so
      // supplying it is an error rather than silently ignored, issue #1022).
      // Showing it in a request example would invite callers to send something
      // that is guaranteed to 400, so it is omitted from the example; its
      // `description` still appears in the field notes below the example.
      if (rejectsEveryValue(props[k])) continue;
      out[k] = exampleForSchema(props[k], depth + 1);
    }
    return out;
  }
  if (t === 'array') {
    const item = exampleForSchema(schema.items, depth + 1);
    return item !== null ? [item] : [];
  }
  if (t === 'string') {
    if (schema.format === 'uri') return 'https://example.com/video.mp4';
    if (schema.format === 'date-time') return '2026-09-03T12:00:00.000Z';
    return 'string';
  }
  if (t === 'integer' || t === 'number') return 0;
  if (t === 'boolean') return true;
  if (t === undefined && 'additionalProperties' in schema) return {};
  return null;
}

function firstSuccessResponse(op: Operation): [string | null, any] {
  const responses = op.responses ?? {};
  for (const code of ['200', '201', '202', '204']) {
    if (responses[code]) return [code, responses[code]];
  }
  for (const [code, resp] of Object.entries(responses)) {
    if (code.startsWith('2')) return [code, resp];
  }
  return [null, null];
}

// Error (4xx/5xx) responses whose route schema carries a real description.
// fastify-swagger emits the placeholder "Default Response" for every response
// nobody described, so only intentionally documented failures are rendered —
// which is what lets a reader implement an error-handling flow (e.g. the
// confirm-then-delete 409 on collections, issue #925) from the reference alone.
function documentedErrorResponses(op: Operation): [string, any][] {
  return Object.entries(op.responses ?? {})
    .filter(([code, resp]: [string, any]) => {
      if (!/^[45]/.test(code)) return false;
      const d = resp?.description;
      return typeof d === 'string' && d.trim() && d !== 'Default Response';
    })
    .sort(([a], [b]) => a.localeCompare(b));
}

function renderParamsTable(params: any[] | undefined): string {
  if (!params || !params.length) return '';
  // The Description column is rendered only when at least one parameter carries
  // a spec-authored description, so endpoints whose route schemas say nothing
  // keep the original four-column table.
  const anyDesc = params.some((p) => typeof p.description === 'string' && p.description.trim());
  const rows = params
    .map((p) => {
      const name = esc(p.name ?? '');
      const loc = esc(p.in ?? '');
      const required = p.required ? 'required' : 'optional';
      const schema = p.schema ?? {};
      const enumVals = schema.enum;
      const typeStr = esc(schema.type ?? 'string') + (enumVals ? ` (${enumVals.join(', ')})` : '');
      const descCell = anyDesc ? `<td>${escInline(p.description ?? '')}</td>` : '';
      return `<tr><td><code>${name}</code></td><td><span class="tag-${loc}">${loc}</span></td><td>${typeStr}</td><td>${required}</td>${descCell}</tr>`;
    })
    .join('');
  const descHead = anyDesc ? '<th>Description</th>' : '';
  return `<table class="params"><thead><tr><th>Name</th><th>In</th><th>Type</th><th>Required</th>${descHead}</tr></thead><tbody>${rows}</tbody></table>`;
}

function renderJsonBlock(label: string, obj: any): string {
  if (obj === null || obj === undefined) return '';
  const txt = JSON.stringify(obj, null, 2);
  return `<div class="code-block"><div class="code-label">${esc(label)}</div><pre><code>${esc(txt)}</code></pre></div>`;
}

function renderCurlBlock(label: string, txt: string): string {
  return `<div class="code-block"><div class="code-label">${esc(label)}</div><pre><code>${esc(txt)}</code></pre></div>`;
}

function renderPropertyNotes(schema: JsonSchema | undefined): string {
  if (!schema || !schema.properties) return '';
  const notes = Object.entries(schema.properties as Record<string, any>).filter(([, v]) => v?.description);
  if (!notes.length) return '';
  const items = notes
    .map(([k, v]) => `<li><code>${esc(k)}</code> — ${escInline(v.description)}</li>`)
    .join('');
  return `<div class="field-notes"><strong>Field notes</strong><ul>${items}</ul></div>`;
}

function fileForGroup(key: string): string {
  return `ref-${key}.html`;
}

const groupOrder = GROUP_RULES.map(([k]) => k).filter((k) => (groups.get(k) ?? []).length > 0);

// ===========================================================================
// 2. Guides — task-oriented pages (hand-authored, grounded in the endpoints
//    above; kept in this script so a single generator owns the whole site).
// ===========================================================================

function refEx(method: string, path: string, extra = ''): string {
  return `<code>${method} ${esc(path)}</code>${extra ? ' — ' + extra : ''}`;
}

const GUIDES: { slug: string; title: string; blurb: string }[] = [
  {
    slug: 'guide-ingest',
    title: 'Ingesting media',
    blurb:
      'Get source video into open-videocore: from a URL, direct upload, presigned/multipart upload, or an object storage watch-folder.'
  },
  {
    slug: 'guide-transcode-package',
    title: 'Transcoding & packaging',
    blurb: 'Turn source media into an ABR ladder and package it as HLS/DASH — as separate steps, or chained in one pipeline.'
  },
  {
    slug: 'guide-metadata-search',
    title: 'Metadata, tags & search',
    blurb: 'Attach descriptive and technical metadata, tag assets, and find them again with full-text and filtered search.'
  },
  {
    slug: 'guide-thumbnails-clips-export',
    title: 'Thumbnails, clips & export',
    blurb: 'Extract poster frames, cut a sub-segment into a new asset, and re-wrap into a different container.'
  },
  {
    slug: 'guide-delivery',
    title: 'Delivery & playback',
    blurb: 'Get a playable URL for an asset — proxied HLS/DASH manifests or a presigned source download.'
  },
  {
    slug: 'guide-organizing',
    title: 'Organizing: collections & webhooks',
    blurb: 'Group related assets into collections, and get HTTP notifications when asset and job state changes.'
  },
  {
    slug: 'guide-operating',
    title: 'Operating a workspace',
    blurb: 'Provision a workspace\'s backing stack, tune the transcoder auto-scaler, manage storage buckets, and configure retention.'
  }
];

const GUIDE_BODIES: Record<string, string> = {
  'guide-ingest': `
<p>Every asset starts as a record, then gets its source media attached to it one of four ways. Pick the one that matches where your video already lives.</p>

<h2 id="create">1. Create the asset record</h2>
<p>An asset always starts as a record you create explicitly, or one created for you by the ingest-from-URL shortcut below.</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets \\\n  -H "Content-Type: application/json" \\\n  -d \'{"title": "Keynote recording", "description": "Opening keynote, main stage"}\'')}
<p>See ${refEx('POST', '/api/v1/assets/', 'full field list')} in the <a href="ref-assets.html#post-api-v1-assets">Assets reference</a>.</p>

<h2 id="url">2. Ingest from a public URL</h2>
<p>If the source file is already reachable over HTTP(S), skip the manual create step — this creates the asset and starts the download in one call:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/ingest-url \\\n  -H "Content-Type: application/json" \\\n  -d \'{"sourceUrl": "https://example.com/video.mp4", "title": "Keynote recording"}\'')}
<p>This returns a <a href="data-model.html#job">Job</a> of type <code>ingest-url</code>. Poll ${refEx('GET', '/api/v1/jobs/{id}')} until <code>status</code> is <code>done</code>; the job's <code>assetId</code> is the asset to work with next.</p>

<h2 id="direct-upload">3. Direct upload (small files)</h2>
<p>For files you already have locally and that are small enough to send in one request:</p>
${renderCurlBlock('Request', 'curl -X PUT https://<your-instance>/api/v1/assets/<id>/upload \\\n  -H "Content-Type: video/mp4" \\\n  --data-binary @video.mp4')}

<h2 id="presigned">4. Presigned upload (browser / large single-part)</h2>
<p>To upload directly to object storage from a browser or client without proxying bytes through the API, get a presigned URL first, upload to it, then tell the API the upload finished:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/upload-url\n# -> { "url": "https://...", ... } — PUT your file bytes to that URL, then:\ncurl -X POST https://<your-instance>/api/v1/assets/<id>/upload-complete')}

<h2 id="multipart">5. Multipart upload (large files)</h2>
<p>For files too large for a single PUT, initiate a multipart upload, request a presigned URL per part, upload each part directly to storage, then complete:</p>
<ol>
  <li>${refEx('POST', '/api/v1/assets/{id}/multipart/initiate')}</li>
  <li>${refEx('GET', '/api/v1/assets/{id}/multipart/{uploadId}/part-url', 'once per part')}</li>
  <li>${refEx('POST', '/api/v1/assets/{id}/multipart/{uploadId}/complete')}</li>
  <li>If something goes wrong: ${refEx('DELETE', '/api/v1/assets/{id}/multipart/{uploadId}', 'abort')}</li>
</ol>

<h2 id="watch-folder">6. Watch-folder ingest</h2>
<p>Point open-videocore at an object storage bucket and it will pick up new files dropped straight into that bucket (via <code>mc</code>, <code>rclone</code>, or another system) automatically, without any per-file API call:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/storage/buckets/<bucket>/watch-folder/toggle \\\n  -H "Content-Type: application/json" \\\n  -d \'{"enabled": true}\'')}

<div class="callout warn"><strong>Watch-folder ingest is off until you opt in.</strong> Unlike the other four ingest paths above, it does nothing until <code>WATCH_FOLDER_ENABLED=true</code> is set on the API process and the process is restarted. There is no per-request way to turn it on, so a deployment you do not control the environment of may not offer it at all — use URL pull, direct upload, presigned, or multipart ingest there.</div>

<h3 id="watch-folder-prereqs">Prerequisites</h3>
<p>One thing is always required, and there are two ways the watcher gets a bucket to watch:</p>
<ol>
  <li><strong>Required:</strong> the opt-in flag <code>WATCH_FOLDER_ENABLED=true</code>. The service is disabled by default, whatever the storage configuration, and the flag is read at boot — set it and restart.</li>
  <li><strong>Then one of two storage paths.</strong> Either a global object-storage endpoint via the <code>MINIO_URL</code> environment variable (with <code>MINIO_ACCESS_KEY</code> / <code>MINIO_SECRET_KEY</code>), which gives one watcher on one deployment-wide source bucket; or, with no such variable, the provisioned-stack path, where one watcher is wired per provisioned stack from that stack's own storage connection and source bucket (so a stack provisioned after boot is picked up with no restart). You do not have to configure the second path: it follows from provisioning.</li>
</ol>
<p>Optionally, tune the polling fallback cadence with <code>WATCH_FOLDER_POLL_INTERVAL_SECONDS</code> (default <code>30</code>); it is used when the storage backend does not expose bucket-change notifications.</p>

<h3 id="watch-folder-verify">Verify it is active</h3>
<p>Confirm the watch-folder is configured and running before you rely on it:</p>
${renderCurlBlock('Request', 'curl https://<your-instance>/api/v1/admin/watch-folder/status')}
<p>A response of <code>{"enabled": true, "running": true, ...}</code> means the service is configured and watching. <code>"enabled": false</code> means no watcher is wired on this deployment — either <code>WATCH_FOLDER_ENABLED</code> is not set, or it is set but neither storage path above has produced a bucket (no global endpoint and no provisioned stack). This status endpoint is the authoritative check: ${refEx('GET', '/health')} also reports <code>ingest.watchFolder</code>, but its <code>missing-storage-endpoint</code> reason only tells you there is no <em>global</em> endpoint and does not account for the provisioned-stack path, so treat that reason as "check the status endpoint", not "unavailable". See the <a href="ref-admin.html">Admin reference</a> for the poller's start/stop controls and the <a href="ref-storage.html">Storage reference</a> for per-bucket listing and toggling.</p>

<div class="callout">Every path above ends at the same place: an <a href="data-model.html#asset">Asset</a> with <code>status</code> moving from <code>uploading</code> to <code>processing</code> to <code>ready</code> (or <code>failed</code>). Watch that field, or an <a href="guide-organizing.html#webhooks">asset.ready / asset.failed webhook</a>, rather than polling the job directly once the source file has landed.</div>
`,
  'guide-transcode-package': `
<p>Once an asset has source media, generating a streamable ABR ladder is a two-stage pipeline: transcode, then package. You can run either stage alone, or chain both in one call.</p>

<h2 id="profiles">1. Pick a transcoding profile</h2>
<p>Profiles describe the output rendition ladder (resolutions, bitrates, codecs) and are stored per workspace. A fresh workspace has none until you seed the defaults:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/profiles/bootstrap')}
<p>List what's available with ${refEx('GET', '/api/v1/profiles/')}, or add your own with ${refEx('POST', '/api/v1/profiles/', 'raw YAML body')}. See the full shape in the <a href="ref-profiles.html">Profiles reference</a>.</p>

<h2 id="transcode">2. Submit a transcode job</h2>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/transcode \\\n  -H "Content-Type: application/json" \\\n  -d \'{"profile": "<profile-name>"}\'')}
<p>This returns a <a href="data-model.html#job">Job</a> of type <code>transcode</code>. Poll ${refEx('GET', '/api/v1/jobs/{id}')} for <code>status</code>, <code>progress</code>, and — once done — <code>renditionAssetIds</code>, the child assets holding each rendition.</p>
<div class="callout">The first transcode submitted to an idle workspace pays a cold-start cost while the auto-scaler spins up a transcoder instance (roughly 60–120s). See <a href="guide-operating.html#scaler">Operating a workspace &rarr; auto-scaler</a> to trade that off against standing cost with a warm floor.</div>

<h2 id="package">3. Package into HLS/DASH</h2>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/package')}
<p>The packager is provisioned lazily on a workspace's first packaging job and reused afterwards — the very first call on a fresh workspace pays a similar cold-start cost to the transcoder's. Once done, manifest URLs are attached to the asset; fetch them with the <a href="guide-delivery.html">Delivery guide</a>.</p>

<h2 id="pipeline">4. Or: run both as one pipeline</h2>
<p>To avoid manually sequencing the two calls above and polling each job in turn, run them as a single pipeline execution:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/execute \\\n  -H "Content-Type: application/json" \\\n  -d \'{"pipeline": "transcode-and-package", "profile": "<profile-name>"}\'')}
<p>Poll ${refEx('GET', '/api/v1/assets/{id}/executions/{execId}')} for a single <code>status</code> covering every step. See <a href="ref-pipelines.html">Pipelines reference</a> for the execution shape, and ${refEx('GET', '/api/v1/assets/{id}/pipelines')} to list which pipeline names are available to run.</p>
`,
  'guide-metadata-search': `
<p>Assets carry two kinds of metadata — technical (read off the file itself) and free-form (whatever your application wants to attach) — plus tags, and both feed the same search endpoint.</p>

<h2 id="technical">1. Extract technical metadata</h2>
<p>Codec, resolution, duration, and bitrate are not known until you ask for them:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/extract-metadata')}
<p>Results land on the asset's <code>technicalMetadata</code> field (see the <a href="data-model.html#asset">Asset</a> entity).</p>

<h2 id="freeform">2. Attach free-form metadata</h2>
${renderCurlBlock('Request', 'curl -X PUT https://<your-instance>/api/v1/assets/<id>/metadata \\\n  -H "Content-Type: application/json" \\\n  -d \'{"key-value": "pairs specific to your application"}\'')}
<p>This is a full replace, not a merge — see ${refEx('PUT', '/api/v1/assets/{id}/metadata')} in the <a href="ref-assets.html">Assets reference</a>.</p>

<h2 id="tags">3. Tag assets</h2>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/tags \\\n  -H "Content-Type: application/json" \\\n  -d \'{"tag": "keynote"}\'')}
<p>Remove one with ${refEx('DELETE', '/api/v1/assets/{id}/tags/{tag}')}.</p>

<h2 id="search">4. Search</h2>
<p>One endpoint covers both free text and exact filters, ANDed together and paginated:</p>
${renderCurlBlock('Request', 'curl "https://<your-instance>/api/v1/search?q=keynote&tags=stage-a&page=1&pageSize=20"')}
<p>Exact-filter fields: <code>tags</code>, <code>mimeType</code>, <code>metadata.&lt;key&gt;</code>, <code>tamsFlowId</code>, <code>tamsTimerange</code>. Free text (<code>q</code>) matches over name and description, ignoring case and accents — <code>cafe</code> finds <code>Café</code> — except that <code>å</code>, <code>ä</code> and <code>ö</code> are treated as letters of their own, so <code>a</code> never finds <code>&aring;</code>/<code>&auml;</code> and <code>o</code> never finds <code>&ouml;</code>. <code>mimeType</code> matches the container format extracted from the media and accepts either a container token (<code>mp4</code>) or a common media MIME type (<code>video/mp4</code>), which is resolved onto the container family it names. Full shape in the <a href="ref-search.html">Search reference</a>.</p>
<div class="callout warn"><code>GET /api/v1/assets/search</code> is a deprecated, free-text-only alias kept for backward compatibility — new integrations should use <code>/api/v1/search</code> above. The alias also matches accents literally (<code>cafe</code> will not find <code>Café</code> there), which is another reason to migrate.</div>

<h2 id="tracks">5. Audio and subtitle tracks</h2>
<p>List an asset's tracks with ${refEx('GET', '/api/v1/assets/{id}/tracks')}; add or remove one with ${refEx('POST', '/api/v1/assets/{id}/audio-tracks')} / ${refEx('POST', '/api/v1/assets/{id}/subtitle-tracks')} and their <code>DELETE</code> counterparts. See the <a href="ref-assets.html">Assets reference</a> for the full set.</p>
`,
  'guide-thumbnails-clips-export': `
<h2 id="thumbnails">Poster frame thumbnails</h2>
<p>Extract one or more poster frames at arbitrary timecodes:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/thumbnails \\\n  -H "Content-Type: application/json" \\\n  -d \'{"timecodes": ["00:00:05", "00:01:30"]}\'')}
<p>List them with ${refEx('GET', '/api/v1/assets/{id}/thumbnails')}, or fetch one by index with ${refEx('GET', '/api/v1/assets/{id}/thumbnails/{index}')}.</p>

<h2 id="clip">Clip a segment</h2>
<p>Cut a time range out of an asset into a new, independent child asset — the source is untouched:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/clip \\\n  -H "Content-Type: application/json" \\\n  -d \'{"startTime": "00:02:00", "endTime": "00:02:30"}\'')}

<h2 id="export">Export / re-wrap</h2>
<p>Change container format (e.g. MP4 → MOV) without re-encoding the essence:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/assets/<id>/export \\\n  -H "Content-Type: application/json" \\\n  -d \'{"format": "mov"}\'')}
<p>Both clip and export return a job — poll it the same way as a transcode job. Full request/response shapes in the <a href="ref-assets.html">Assets reference</a>.</p>
`,
  'guide-delivery': `
<p>Once an asset is packaged (or if you just need the source back), one endpoint resolves the right URL for playback.</p>

<h2 id="delivery">Get playback URLs</h2>
${renderCurlBlock('Request', 'curl https://<your-instance>/api/v1/assets/<id>/delivery')}
<p>Depending on the asset's state, this returns HLS/DASH manifest URLs (proxy-streamed through the API), a presigned source download, or both. See <a href="../../docs/architecture/ADR-003-delivery-and-stream-url-contract.md">ADR-003</a> in the repository for the full contract this endpoint follows.</p>

<h2 id="stream">Streaming manifests and segments</h2>
<p>Manifest URLs returned above point back at:</p>
${renderCurlBlock('Path', 'GET /api/v1/assets/{id}/stream/*')}
<p>This proxy-streams the packaged HLS/DASH manifest and its media segments, so player requests never need direct access to the underlying object storage bucket or its credentials.</p>
`,
  'guide-organizing': `
<h2 id="collections">Collections</h2>
<p>A collection is a named, flat group of assets — useful for shows, campaigns, or any grouping that doesn't belong on the asset record itself.</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/collections \\\n  -H "Content-Type: application/json" \\\n  -d \'{"name": "Q3 keynotes"}\'')}
<p>Add and remove assets with ${refEx('PUT', '/api/v1/collections/{id}/assets/{assetId}')} / ${refEx('DELETE', '/api/v1/collections/{id}/assets/{assetId}')}. Full shape in the <a href="ref-collections.html">Collections reference</a>.</p>

<h2 id="deleting-collections">Deleting a collection</h2>
<p>Deleting a collection never deletes its member assets — membership lives on the collection, so the delete just unlinks them.</p>
<p>An empty collection deletes outright. A non-empty one is refused, so you can't tear down a grouping you haven't looked at:</p>
${renderCurlBlock('Request', 'curl -i -X DELETE https://<your-instance>/api/v1/collections/<id>')}
${renderJsonBlock('Response 409', { error: 'delete_blocked', message: 'collection 01J8ZK9F4Q is in use (7 member asset(s))', reason: 'member_of_collection', blockedBy: { jobIds: [], collectionIds: ['01J8ZK9F4Q'] }, memberCount: 7 })}
<p>Branch on <code>reason</code>, never on the status code alone. <code>member_of_collection</code> means the collection still holds <code>memberCount</code> assets. Show the user what they're about to unlink, then echo that number back to confirm:</p>
${renderCurlBlock('Request', 'curl -i -X DELETE "https://<your-instance>/api/v1/collections/<id>?confirmMemberCount=7"')}
<p>That answers <code>204</code>. The count must match the collection's <em>current</em> membership: if someone added or removed an asset in between, you get the same <code>409 member_of_collection</code> back carrying the new authoritative <code>memberCount</code> — re-confirm with that value and retry. The delete is never silent, so you can't destroy a set that changed under you. <code>?force=true</code> is the blind alternative; it skips the count check entirely.</p>
<p>A <code>409</code> with <code>reason: "delete_protected"</code> is a different condition and needs a different fix. It means the collection carries an explicit delete lock. There is no <code>memberCount</code>, both <code>blockedBy</code> arrays are empty, and neither <code>?confirmMemberCount=</code> nor <code>?force=true</code> gets past it:</p>
${renderJsonBlock('Response 409', { error: 'delete_blocked', message: 'collection 01J8ZK9F4Q is protected from deletion by an explicit lock', reason: 'delete_protected', blockedBy: { jobIds: [], collectionIds: [] } })}
<p>Clear the lock with <code>DELETE /api/v1/collections/{id}/lock</code> first, then delete as normal. Treating <code>delete_protected</code> as a retryable confirmation prompt is the usual integration bug here — no number of retries will ever succeed.</p>
<p>Every parameter and the full 409 shape are in the <a href="ref-collections.html#delete-api-v1-collections-id">Collections reference</a>.</p>

<h2 id="webhooks">Webhooks</h2>
<p>Register an HTTP endpoint to be notified as assets and jobs change state, instead of polling:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/webhooks \\\n  -H "Content-Type: application/json" \\\n  -d \'{"url": "https://your-app.example.com/hooks/videocore", "events": ["asset.ready", "transcode.complete", "package.complete"]}\'')}
<p>Available events: <code>asset.ready</code>, <code>asset.failed</code>, <code>transcode.complete</code>, <code>transcode.failed</code>, <code>package.complete</code>, <code>package.failed</code>. Pass a <code>secret</code> to have deliveries signed. Full shape in the <a href="ref-webhooks.html">Webhooks reference</a>.</p>
`,
  'guide-operating': `
<p>Day-to-day asset operations don't need any of this — it's for the person standing up and tuning a workspace. For first-time setup, see <a href="installation.html">Installation</a>.</p>

<h2 id="provision">Provision a workspace stack</h2>
<p>One call stands up a workspace's object storage, metadata store, and queue. The transcoder and packager are <em>not</em> included — both are provisioned lazily, the first time they're actually needed.</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/provision \\\n  -H "Content-Type: application/json" \\\n  -d \'{"name": "mystack"}\'')}
<p>This is asynchronous — poll ${refEx('GET', '/api/v1/provision/operations/{id}')} for <code>status</code>. Tear a stack down with ${refEx('DELETE', '/api/v1/provision/{name}')}. Full shape in the <a href="ref-provisioning.html">Provisioning reference</a>.</p>

<h2 id="scaler">Tune the transcoder auto-scaler</h2>
<p>The auto-scaler keeps a per-workspace pool of transcoder instances and scales it on demand. By default it scales to zero when idle, trading standing cost for cold-start latency on the first job of a burst.</p>
${renderCurlBlock('Request', 'curl -X PATCH https://<your-instance>/api/v1/scaler/config \\\n  -H "Content-Type: application/json" \\\n  -d \'{"maxInstances": 3, "idleTimeoutMs": 300000}\'')}
<p>This changes <code>maxInstances</code> and <code>idleTimeoutMs</code> from the next scaler tick, with no restart.</p>
<div class="callout"><strong>Runtime config is saved and reloaded at boot.</strong> The values are written to the parameter store first and applied to the serving process second, so a <code>200</code> means both: you get a <code>501</code> if no parameter store is configured and a <code>503</code> if the write fails, and in both cases nothing is applied. Precedence is three layers: the most recent accepted <code>PATCH</code> wins, otherwise the snapshot loaded from the parameter store at boot, otherwise the environment value. So a restart or redeploy keeps a persisted change — for the config endpoint and for the scaler loops — and falls back to <code>ENCORE_MAX_INSTANCES</code> and <code>ENCORE_IDLE_TIMEOUT_MS</code> only when nothing is stored or the store could not be read at boot (warn-logged with the reason). The applied value of a live <code>PATCH</code> still only reaches the replica that answered the request. There is no reset endpoint — send the environment values back explicitly, which overwrites the stored snapshot. For a change that must take effect everywhere after a restart, set the environment variable and redeploy.</div>
<p>The warm floor is the exception: set <code>ENCORE_MIN_INSTANCES</code> to 1 or more (and restart) for production and latency-sensitive workloads, so the first job of a burst never pays the cold start. A <code>minInstances</code> sent to the config endpoint is validated, persisted and echoed back, but the <em>already-running</em> scaler keeps enforcing the floor it read at boot; the persisted floor is applied at the next boot, ahead of the variable, so changing the enforced floor through the API takes one restart. See ${refEx('GET', '/api/v1/scaler/status')} for the pool's live state and the <a href="ref-scaler.html">Auto-scaler reference</a> for every field.</p>
<div class="callout"><strong>Two things can hold a pool below the queue on purpose.</strong> <em>The hold-off after a failed spawn.</em> When an instance-create times out at the gateway (<code>504</code>), the platform is usually still building the instance — so the spawn keeps watching the name it already asked for and adopts that instance once OSC <strong>confirms it exists</strong> (<code>ENCORE_SPAWN_ADOPT_PROBE_TIMEOUT_MS</code>, default 90s, is the ceiling on that watch: an instance merely being reported is not enough to take over, a confirmed absence ends the watch early, and a watch that ends with nothing confirmed either way fails the spawn and leaves any instance under that name to the orphan reaper), and scale-up for that workspace is then held off, starting at two minutes (<code>ENCORE_SPAWN_GATEWAY_BACKOFF_MS</code>, default <code>120000</code>; set <code>0</code> to disable), instead of starting a second create against a platform that just reported it was slow. Each <em>consecutive</em> failure doubles that wait, up to <code>ENCORE_SPAWN_BACKOFF_MAX_MS</code> (default 30 minutes), and the first successful spawn resets it to the base. A gateway timeout causes the hold-off, and so does a transport failure with no status at all (<code>fetch failed</code>); other failures do not. <em>The spawn cap.</em> At most <code>ENCORE_MAX_CONCURRENT_SPAWNS</code> spawns (default <code>1</code>) are creating instances at any moment across <strong>all</strong> workspaces this deployment serves, because each spawn puts two ingresses through the cluster's admission webhook; a workspace that arrives second retries on its next tick. ${refEx('GET', '/api/v1/scaler/status')} reports <code>spawnFailure.httpCode</code> and <code>spawnFailure.consecutiveFailures</code>, so a <code>504</code> with a climbing count identifies the pause as this back-off rather than a pool that has stopped growing for an unknown reason; the scaler log names whichever gate held the spawn (<code>spawn cap reached</code>, <code>spawn hold-off active</code>, <code>adoption pending</code>).</div>

<h2 id="optional-services">Optional services</h2>
<p>Add-on capabilities beyond the core stack are provisioned per workspace, on demand:</p>
${renderCurlBlock('Request', 'curl -X POST https://<your-instance>/api/v1/optional-services/<key>/provision')}
<p>List what's available and each one's state with ${refEx('GET', '/api/v1/optional-services/')}. Full shape in the <a href="ref-optional-services.html">Optional services reference</a>.</p>

<h2 id="storage">Storage buckets</h2>
<p>Browse and manage the object storage buckets backing a workspace with ${refEx('GET', '/api/v1/storage/buckets')}, list what's inside one with ${refEx('GET', '/api/v1/storage/buckets/{bucket}/objects')}, and toggle watch-folder ingest per bucket — see the <a href="guide-ingest.html#watch-folder">Ingesting media</a> guide and the <a href="ref-storage.html">Storage reference</a>.</p>

<h2 id="retention">Retention</h2>
<p>Deleted assets are soft-deleted and recoverable within a configurable window:</p>
${renderCurlBlock('Request', 'curl https://<your-instance>/api/v1/retention/config')}
<p>Restore an asset within that window with ${refEx('POST', '/api/v1/assets/{id}/restore')}. Full shape in the <a href="ref-retention.html">Retention reference</a>.</p>
<p>To destroy one archived asset now, without widening the window for everything else, call ${refEx('DELETE', '/api/v1/assets/{id}/purge')}. It is irreversible: the asset's stored objects are removed, its document is replaced by a tombstone, and reads of its id return <code>410 Gone</code> from then on — there is no restore afterwards.</p>
`
};

// ===========================================================================
// 3. Shared shell (CSS/JS/nav)
// ===========================================================================

const STATIC_PAGES: [string, string][] = [
  ['introduction.html', 'Introduction'],
  ['data-model.html', 'Data model'],
  ['installation.html', 'Installation'],
  ['authentication.html', 'Authentication & errors']
];

const CSS = `
:root{
  --bg:#ffffff; --bg-side:#f6f7f9; --bg-code:#1e2530; --text:#1c2128; --text-dim:#5b6572;
  --border:#e3e6ea; --accent:#1e3a8a; --accent-soft:#eef1fb;
  --get:#2563eb; --post:#16a34a; --put:#d97706; --patch:#7c3aed; --delete:#dc2626;
  --code-text:#d6e0ff;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;
  color:var(--text); background:var(--bg); font-size:15px; line-height:1.6;
}
a{color:var(--accent); text-decoration:none}
a:hover{text-decoration:underline}
code, pre{font-family:"SF Mono",Menlo,Consolas,monospace; font-size:13px}
code{background:var(--accent-soft); padding:1px 5px; border-radius:4px; color:#1e3a8a}
.layout{display:flex; min-height:100vh}
.sidebar{
  width:290px; flex:0 0 290px; background:var(--bg-side); border-right:1px solid var(--border);
  height:100vh; position:sticky; top:0; overflow-y:auto; padding:0 0 40px;
}
.brand{padding:22px 20px 14px; border-bottom:1px solid var(--border); display:block}
.brand .logo{font-size:19px; font-weight:700; letter-spacing:-0.01em; color:var(--text)}
.brand .logo span{color:var(--accent)}
.brand .version{font-size:12px; color:var(--text-dim); margin-top:2px}
.search-box{padding:12px 16px}
.search-box input{width:100%; padding:8px 10px; border:1px solid var(--border); border-radius:6px; font-size:13px; background:#fff}
.nav-top{padding:10px 8px 4px}
.nav-top-link{display:block; padding:7px 12px; border-radius:6px; font-size:13.5px; color:var(--text); font-weight:600}
.nav-top-link:hover{background:var(--accent-soft); text-decoration:none}
.nav-top-link.active{background:var(--accent); color:#fff}
.nav-section-label{padding:16px 16px 4px; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.06em; color:var(--text-dim); border-top:1px solid var(--border); margin-top:8px}
.nav-guides{padding:2px 8px 6px}
.nav-guide-link{display:block; padding:6px 12px; border-radius:6px; font-size:13px; color:var(--text)}
.nav-guide-link:hover{background:var(--accent-soft); text-decoration:none}
.nav-guide-link.active{background:var(--accent-soft); font-weight:700; color:var(--accent)}
.nav-group{}
.nav-group-title{width:100%; display:flex; justify-content:space-between; align-items:center; text-align:left; background:none; border:none; padding:8px 16px; font-size:12.5px; font-weight:700; color:var(--text)}
.nav-group-title:hover{background:var(--accent-soft); text-decoration:none}
.nav-group-title.active{color:var(--accent)}
.group-title-right{display:flex; align-items:center; gap:6px}
.nav-group-title .count{font-weight:500; background:var(--border); color:var(--text-dim); border-radius:10px; font-size:11px; padding:0 7px}
.chevron{background:none;border:none;color:var(--text-dim);cursor:pointer;font-size:11px;padding:2px 4px}
.nav-group-items{display:flex; flex-direction:column; padding:0 8px 6px}
.nav-group-items.collapsed{display:none}
.nav-endpoint{display:flex; align-items:center; gap:8px; padding:4px 8px; border-radius:5px; font-size:12px; color:var(--text); white-space:nowrap; overflow:hidden}
.nav-endpoint:hover{background:var(--accent-soft); text-decoration:none}
.nav-endpoint.hl{background:var(--accent-soft); font-weight:600}
.nav-path{overflow:hidden; text-overflow:ellipsis; font-family:"SF Mono",Menlo,Consolas,monospace; font-size:11px; color:var(--text-dim)}
.badge{display:inline-block; font-size:10px; font-weight:700; padding:2px 6px; border-radius:4px; color:#fff; min-width:42px; text-align:center; letter-spacing:.02em; flex:0 0 auto}
.badge-GET{background:var(--get)} .badge-POST{background:var(--post)} .badge-PUT{background:var(--put)} .badge-PATCH{background:var(--patch)} .badge-DELETE{background:var(--delete)}
.main{flex:1; min-width:0; padding:48px 56px 120px; max-width:860px}
.main h1{font-size:30px; margin:0 0 6px}
.main h2{font-size:21px; margin-top:38px; padding-bottom:8px; border-bottom:1px solid var(--border); scroll-margin-top:20px}
.main h3{font-size:16px}
.lede{color:var(--text-dim); font-size:16.5px; margin-top:0}
.hero-links{margin:18px 0 40px; display:flex; gap:10px; flex-wrap:wrap}
.hero-links a{border:1px solid var(--border); padding:7px 14px; border-radius:7px; font-size:13.5px; font-weight:600; color:var(--text)}
.hero-links a:hover{background:var(--accent-soft); text-decoration:none; border-color:var(--accent)}
.crumb{font-size:12.5px; color:var(--text-dim); margin-bottom:6px}
.crumb a{color:var(--text-dim)}
.group-blurb{color:var(--text-dim); margin-top:-6px}
.card-grid{display:grid; grid-template-columns:repeat(auto-fill, minmax(230px,1fr)); gap:14px; margin:20px 0}
.card{border:1px solid var(--border); border-radius:10px; padding:16px 18px; display:block; color:var(--text)}
.card:hover{border-color:var(--accent); background:var(--accent-soft); text-decoration:none}
.card .card-title{font-weight:700; font-size:14.5px; display:flex; align-items:center; justify-content:space-between}
.card .card-count{font-size:11px; color:var(--text-dim); background:var(--border); border-radius:10px; padding:0 7px}
.card .card-desc{color:var(--text-dim); font-size:13px; margin-top:6px}
.steps{counter-reset:step; list-style:none; padding:0; margin:0}
.steps > li{counter-increment:step; position:relative; padding:0 0 28px 40px; border-left:2px solid var(--border); margin-left:14px}
.steps > li:last-child{border-color:transparent; padding-bottom:0}
.steps > li::before{content:counter(step); position:absolute; left:-15px; top:0; width:28px; height:28px; background:var(--accent); color:#fff; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:13px; font-weight:700}
.steps h3{margin:0 0 6px}
.steps p{margin:6px 0}
.code-block{margin:12px 0; border-radius:8px; overflow:hidden; border:1px solid #2a3242}
.code-label{background:#161b24; color:#8b96a8; font-size:11px; padding:6px 12px; font-family:"SF Mono",Menlo,Consolas,monospace; letter-spacing:.02em; text-transform:uppercase}
.code-block pre{margin:0; background:var(--bg-code); color:var(--code-text); padding:14px; overflow-x:auto}
.code-block code{background:none; color:inherit; padding:0}
table.params, table.env, table.model{width:100%; border-collapse:collapse; margin:10px 0 18px; font-size:13.5px}
table.params th, table.params td, table.env th, table.env td, table.model th, table.model td{text-align:left; padding:7px 10px; border-bottom:1px solid var(--border); vertical-align:top}
table.params th, table.env th, table.model th{color:var(--text-dim); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.03em}
.tag-path{color:#7c3aed; font-weight:600} .tag-query{color:#2563eb; font-weight:600} .tag-header{color:#d97706; font-weight:600}
.endpoint{border:1px solid var(--border); border-radius:10px; padding:20px 22px; margin-bottom:22px; scroll-margin-top:24px}
.endpoint h3{margin:0 0 8px; font-size:16px; display:flex; align-items:center; gap:10px; flex-wrap:wrap; border:none; padding:0}
.endpoint h3 .path{background:none; padding:0; color:var(--text); font-size:14.5px}
.endpoint-desc{color:var(--text-dim); margin:0 0 4px}
.endpoint h4{font-size:12.5px; text-transform:uppercase; letter-spacing:.04em; color:var(--text-dim); margin:18px 0 6px; border:none}
.endpoint-detail{margin:8px 0 4px; font-size:14px}
.endpoint-detail p{margin:0 0 8px}
.prose-steps{margin:0 0 8px; padding-left:20px; font-size:14px}
.prose-steps li{margin-bottom:4px}
.field-notes{background:var(--bg-side); border-radius:8px; padding:10px 14px; margin:8px 0 4px; font-size:13px}
.field-notes ul{margin:6px 0 0; padding-left:18px}
.field-notes li{margin-bottom:4px}
.callout{background:var(--accent-soft); border-left:3px solid var(--accent); padding:12px 16px; border-radius:0 8px 8px 0; margin:14px 0; font-size:14px}
.callout.warn{background:#fff7ed; border-left-color:#d97706}
.entity-card{border:1px solid var(--border); border-radius:10px; padding:18px 20px; margin-bottom:24px; scroll-margin-top:24px}
.entity-card h3{margin-top:0}
.rel-diagram{font-family:"SF Mono",Menlo,Consolas,monospace; font-size:12.5px; background:var(--bg-side); border:1px solid var(--border); border-radius:10px; padding:18px; overflow-x:auto; white-space:pre; line-height:1.5; margin:16px 0 28px}
footer.doc-footer{border-top:1px solid var(--border); margin-top:60px; padding-top:20px; color:var(--text-dim); font-size:13px}
.pager{display:flex; justify-content:space-between; margin-top:50px; padding-top:20px; border-top:1px solid var(--border)}
.pager a{border:1px solid var(--border); border-radius:8px; padding:10px 16px; font-size:13.5px; font-weight:600; color:var(--text)}
.pager a:hover{border-color:var(--accent); background:var(--accent-soft); text-decoration:none}
.pager .dir{display:block; font-size:11px; color:var(--text-dim); font-weight:500; text-transform:uppercase; letter-spacing:.04em}
@media (max-width: 900px){ .sidebar{position:static; width:100%; height:auto; flex:none} .layout{flex-direction:column} .main{padding:32px 20px} }
`;

// Landing page (index.html) only — a marketing shell, not the docs sidebar
// layout. Loaded as an addition to CSS via renderHead's `extraStyle` param.
const LANDING_CSS = `
body.lp{background:var(--bg)}
.lp-nav{max-width:1120px; margin:0 auto; display:flex; align-items:center; justify-content:space-between; padding:26px 24px}
.lp-nav .logo{font-size:19px; font-weight:800; letter-spacing:-0.01em; color:var(--text)}
.lp-nav .logo span{color:var(--accent)}
.lp-nav-links{display:flex; gap:26px; align-items:center}
.lp-nav-links a{font-size:14px; font-weight:600; color:var(--text)}
.lp-nav-links a:hover{color:var(--accent)}
.lp-nav-cta{background:var(--accent); color:#fff !important; padding:9px 18px; border-radius:8px; font-weight:700}
.lp-nav-cta:hover{text-decoration:none; filter:brightness(1.1)}

.lp-hero{
  background:
    radial-gradient(1200px 700px at 85% -10%, #24409e 0%, transparent 60%),
    radial-gradient(900px 550px at -5% 110%, #16a34a22 0%, transparent 55%),
    #0b1220;
  color:#fff; padding:80px 24px 110px;
}
.lp-hero-inner{max-width:880px; margin:0 auto; text-align:center}
.lp-eyebrow{display:inline-block; font-size:12.5px; font-weight:700; letter-spacing:.05em; text-transform:uppercase; color:#a9b6ff; background:rgba(255,255,255,.08); border:1px solid rgba(255,255,255,.16); padding:7px 16px; border-radius:999px; margin-bottom:26px}
.lp-hero h1{font-size:52px; line-height:1.1; font-weight:800; letter-spacing:-0.02em; margin:0 0 22px; color:#fff}
.lp-hero p.lp-sub{font-size:19px; line-height:1.6; color:#aab4d4; max-width:680px; margin:0 auto 40px}
.lp-cta-row{display:flex; gap:14px; justify-content:center; flex-wrap:wrap; margin-bottom:20px}
.lp-cta-primary{background:#fff; color:#0b1220 !important; font-weight:800; font-size:16px; padding:15px 32px; border-radius:10px; box-shadow:0 10px 30px rgba(0,0,0,.35)}
.lp-cta-secondary{background:rgba(255,255,255,.08); border:1px solid rgba(255,255,255,.24); color:#fff !important; font-weight:700; font-size:16px; padding:14px 28px; border-radius:10px}
.lp-cta-primary:hover, .lp-cta-secondary:hover{text-decoration:none; filter:brightness(1.06)}
.lp-hero-foot{font-size:13.5px; color:#8a96c0}
.lp-hero-foot a{color:#c2ccf5; font-weight:600}

.lp-section{max-width:1100px; margin:0 auto; padding:84px 24px}
.lp-section h2{font-size:32px; text-align:center; letter-spacing:-0.01em; margin:0 0 14px}
.lp-section > p.lp-lede{text-align:center; color:var(--text-dim); font-size:17px; max-width:680px; margin:0 auto 50px; line-height:1.6}
.lp-section.lp-alt{background:var(--bg-side)}

.lp-grid-3{display:grid; grid-template-columns:repeat(3,1fr); gap:26px}
@media (max-width:860px){ .lp-grid-3{grid-template-columns:1fr} }
.lp-card{border:1px solid var(--border); border-radius:14px; padding:28px; background:var(--bg)}
.lp-card h3{font-size:17.5px; margin:0 0 10px}
.lp-card p{color:var(--text-dim); font-size:14.5px; line-height:1.6; margin:0}

.lp-examples{display:grid; grid-template-columns:repeat(3,1fr); gap:22px}
@media (max-width:900px){ .lp-examples{grid-template-columns:1fr} }
.lp-example{border:1px solid var(--border); border-radius:14px; padding:24px; background:var(--bg)}
.lp-example h3{margin:0 0 10px; font-size:16.5px}
.lp-example .lp-prompt{font-family:"SF Mono",Menlo,Consolas,monospace; font-size:12px; background:var(--bg-code); color:var(--code-text); border-radius:8px; padding:12px 14px; margin:0 0 14px; line-height:1.5}
.lp-example a{font-size:13.5px; font-weight:700}
.lp-examples-more{text-align:center; margin-top:36px}

.lp-features{display:grid; grid-template-columns:repeat(4,1fr); gap:22px}
@media (max-width:900px){ .lp-features{grid-template-columns:repeat(2,1fr)} }
.lp-feature .lp-feature-title{font-weight:700; font-size:14.5px; margin-bottom:6px}
.lp-feature .lp-feature-desc{color:var(--text-dim); font-size:13px; line-height:1.5}

.lp-cta-band{background:#0b1220; color:#fff; padding:84px 24px; text-align:center}
.lp-cta-band h2{font-size:30px; margin:0 0 14px; color:#fff}
.lp-cta-band p{color:#aab4d4; margin:0 0 32px; font-size:16px}

.lp-footer{border-top:1px solid var(--border); padding:32px 24px; text-align:center; color:var(--text-dim); font-size:13px}
.lp-footer a{color:var(--text-dim); margin:0 10px}
`;

const JS = `
document.querySelectorAll('.chevron').forEach(function(btn){
  btn.addEventListener('click', function(e){
    e.preventDefault();
    var target = document.getElementById(btn.dataset.toggle);
    target.classList.toggle('collapsed');
  });
});
var searchInput = document.getElementById('nav-search');
if (searchInput) {
  searchInput.addEventListener('input', function(){
    var q = searchInput.value.trim().toLowerCase();
    document.querySelectorAll('.nav-group').forEach(function(group){
      var anyVisible = false;
      group.querySelectorAll('.nav-endpoint').forEach(function(a){
        var match = !q || a.textContent.toLowerCase().indexOf(q) !== -1;
        a.style.display = match ? '' : 'none';
        if (match) anyVisible = true;
      });
      var items = group.querySelector('.nav-group-items');
      if (q) items.classList.remove('collapsed');
      group.style.display = (q && !anyVisible) ? 'none' : '';
    });
  });
}
var navLinks = document.querySelectorAll('.nav-endpoint');
var sections = Array.prototype.slice.call(document.querySelectorAll('.endpoint'));
if (sections.length) {
  window.addEventListener('scroll', function(){
    var y = window.scrollY + 80;
    var current = null;
    sections.forEach(function(s){ if (s.offsetTop <= y) current = s; });
    navLinks.forEach(function(a){ a.classList.remove('hl'); });
    if (current) {
      var link = document.querySelector('.nav-endpoint[href$="#' + current.id + '"]');
      if (link) link.classList.add('hl');
    }
  }, {passive:true});
}
`;

function renderNav(activeFile: string): string {
  const staticItems = STATIC_PAGES.map(
    ([fname, label]) => `<a href="${fname}" class="nav-top-link${fname === activeFile ? ' active' : ''}">${esc(label)}</a>`
  ).join('');

  const guideItems = GUIDES.map((g) => {
    const fname = g.slug + '.html';
    return `<a href="${fname}" class="nav-guide-link${fname === activeFile ? ' active' : ''}">${esc(g.title)}</a>`;
  }).join('');

  const groupBlocks = GROUP_RULES.map(([key]) => {
    const ops = groups.get(key) ?? [];
    if (!ops.length) return '';
    const [title] = GROUP_META[key] ?? [key, ''];
    const fname = fileForGroup(key);
    const isActive = fname === activeFile;
    const navItems = ops
      .map(([method, path]) => {
        const sid = slug(method, path);
        return `<a href="${fname}#${sid}" class="nav-endpoint" data-method="${method}"><span class="badge badge-${method}">${method}</span><span class="nav-path">${esc(path)}</span></a>`;
      })
      .join('');
    return `
<div class="nav-group">
  <a class="nav-group-title${isActive ? ' active' : ''}" href="${fname}">
    <span>${esc(title)}</span>
    <span class="group-title-right"><span class="count">${ops.length}</span><button class="chevron" type="button" data-toggle="group-${key}" aria-label="toggle">&#9662;</button></span>
  </a>
  <div class="nav-group-items${isActive ? '' : ' collapsed'}" id="group-${key}">${navItems}</div>
</div>
`;
  }).join('');

  const agenticFname = 'agentic-examples.html';
  return `
    <div class="nav-top">${staticItems}</div>
    <div class="nav-section-label">Guides</div>
    <div class="nav-guides">${guideItems}</div>
    <div class="nav-section-label">Agentic examples</div>
    <div class="nav-guides"><a href="${agenticFname}" class="nav-guide-link${agenticFname === activeFile ? ' active' : ''}">Agentic examples</a></div>
    <div class="nav-section-label">API reference</div>
    ${groupBlocks}
`;
}

// Canonical public URL of the published docs site (see .github/workflows/publish-docs.yml).
// Used for canonical links, Open Graph/Twitter tags, JSON-LD, sitemap.xml, and llms.txt.
const SITE_URL = 'https://videocore.pages.osaas.io';
const SITE_NAME = 'open-videocore documentation';
const OG_IMAGE_URL = `${SITE_URL}/og-image.png`;
const SITE_DESCRIPTION =
  'Headless, API-first media asset management middleware for ingesting, transcoding, packaging, searching, and delivering video — running entirely on Open Source Cloud.';

function canonicalUrl(fname: string): string {
  return fname === 'index.html' ? `${SITE_URL}/` : `${SITE_URL}/${fname}`;
}

// Collected while pages are generated, then flushed to sitemap.xml / llms.txt /
// llms-full.txt once every page has been written (see the bottom of this file).
const pageIndex: { fname: string; title: string; description: string; section: string; bodyHtml: string }[] = [];

// Shared <head> for every page — landing page included. `activeFile` drives
// the canonical URL, OG type, and JSON-LD breadcrumb; `index.html` (the
// product landing page) is the site root and gets no breadcrumb trail,
// `docs.html` (the docs hub) is the root of the "Docs" trail everything
// else hangs off.
function renderHead(title: string, description: string, activeFile: string, extraStyle = ''): string {
  const url = canonicalUrl(activeFile);
  const isHome = activeFile === 'index.html';
  const isDocsHub = activeFile === 'docs.html';
  const fullTitle = isHome ? title : `${title} · open-videocore docs`;
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: title,
    description,
    url,
    isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: `${SITE_URL}/` },
    breadcrumb: isHome
      ? undefined
      : {
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Docs', item: canonicalUrl('docs.html') },
            ...(isDocsHub ? [] : [{ '@type': 'ListItem', position: 2, name: title, item: url }])
          ]
        }
  };
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${url}">
<link rel="icon" href="data:,">
<meta property="og:type" content="${isHome ? 'website' : 'article'}">
<meta property="og:site_name" content="${esc(SITE_NAME)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${OG_IMAGE_URL}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="open-videocore — API-first media asset management on Open Source Cloud">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${OG_IMAGE_URL}">
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
<style>${CSS}${extraStyle}</style>
<script defer src="https://umami-eyevinn.users.osaas.io/script.js" data-website-id="41cc05c2-445c-4fd2-a89c-4ec1b183089f"></script>`;
}

function pageShell(
  title: string,
  description: string,
  activeFile: string,
  bodyHtml: string,
  prev?: [string, string],
  next?: [string, string]
): string {
  const nav = renderNav(activeFile);
  let pager = '';
  if (prev || next) {
    const prevHtml = prev
      ? `<a href="${prev[0]}"><span class="dir">&larr; Previous</span>${esc(prev[1])}</a>`
      : '<span></span>';
    const nextHtml = next
      ? `<a href="${next[0]}" style="text-align:right"><span class="dir">Next &rarr;</span>${esc(next[1])}</a>`
      : '<span></span>';
    pager = `<div class="pager">${prevHtml}${nextHtml}</div>`;
  }
  return `<!doctype html>
<html lang="en">
<head>
${renderHead(title, description, activeFile)}
</head>
<body>
<div class="layout">
  <nav class="sidebar">
    <a class="brand" href="index.html">
      <div class="logo">open<span>videocore</span></div>
      <div class="version">Documentation &middot; v${esc(DOCS_VERSION)}</div>
    </a>
    <div class="search-box"><input type="search" id="nav-search" placeholder="Filter endpoints&hellip;" autocomplete="off"></div>
    ${nav}
  </nav>
  <main class="main">
    ${bodyHtml}
    ${pager}
    <footer class="doc-footer">The API reference is generated from <code>openapi.json</code>, committed in the open-videocore repository. Interactive, always-current reference docs are also served at <code>/api-docs</code> on any running instance.</footer>
  </main>
</div>
<script>${JS}</script>
</body>
</html>
`;
}

function write(
  fname: string,
  title: string,
  description: string,
  body: string,
  prev?: [string, string],
  next?: [string, string],
  section = 'Reference'
) {
  writeFileSync(join(OUT_DIR, fname), pageShell(title, description, fname, body, prev, next));
  pageIndex.push({ fname, title, description, section, bodyHtml: body });
}

// ===========================================================================
// 4. Reference group pages
// ===========================================================================

function renderGroupPage(key: string): string {
  const ops = groups.get(key) ?? [];
  const [title, blurb] = GROUP_META[key] ?? [key, ''];
  const items = ops
    .map(([method, path, op]) => {
      const sid = slug(method, path);
      // Lede: the hand-written one if there is one, otherwise the route
      // schema's own `summary` — which is better than the blank line endpoints
      // missing from DESCRIPTIONS used to render.
      const desc =
        DESCRIPTIONS[`${method} ${path}`] ?? (typeof op.summary === 'string' ? op.summary : '');
      const paramsHtml = renderParamsTable(op.parameters);

      let reqHtml = '';
      if (op.requestBody) {
        for (const [ctype, cval] of Object.entries(op.requestBody.content ?? {})) {
          const schema = (cval as any).schema;
          reqHtml += renderJsonBlock(`Request body (${ctype})`, exampleForSchema(schema));
          reqHtml += renderPropertyNotes(schema);
        }
      }

      let respHtml = '';
      const [code, resp] = firstSuccessResponse(op);
      if (resp) {
        // Same rule as the error responses below: "Default Response" is the
        // fastify-swagger placeholder, so only a real route-schema description
        // is worth printing.
        const sd = resp.description;
        if (typeof sd === 'string' && sd.trim() && sd !== 'Default Response') {
          respHtml += renderProse(sd);
        }
        const content = resp.content ?? {};
        if (Object.keys(content).length) {
          for (const [ctype, cval] of Object.entries(content)) {
            const schema = (cval as any).schema;
            respHtml += renderJsonBlock(`Response ${code} (${ctype})`, exampleForSchema(schema));
            respHtml += renderPropertyNotes(schema);
          }
        } else {
          respHtml += `<div class="code-block"><div class="code-label">Response ${code}</div><pre><code>(no body)</code></pre></div>`;
        }
      }

      // Documented failures. Rendered as prose + field notes rather than a
      // synthesized example, because a generated example would pick the first
      // enum value for a discriminator like `reason` and could show a variant
      // the endpoint never emits. Curated examples come from ERROR_EXAMPLES.
      let errHtml = '';
      for (const [ecode, eresp] of documentedErrorResponses(op)) {
        errHtml += `<h4>Response ${esc(ecode)}</h4>${renderProse(String(eresp.description))}`;
        for (const cval of Object.values(eresp.content ?? {})) {
          errHtml += renderPropertyNotes((cval as any).schema);
        }
        for (const [label, body] of ERROR_EXAMPLES[`${method} ${path} ${ecode}`] ?? []) {
          errHtml += renderJsonBlock(label, body);
        }
      }

      const longDesc = typeof op.description === 'string' ? op.description.trim() : '';

      return `
<article class="endpoint" id="${sid}">
  <h3><span class="badge badge-${method}">${method}</span> <code class="path">${esc(path)}</code></h3>
  <p class="endpoint-desc">${esc(desc)}</p>
  ${longDesc ? `<div class="endpoint-detail">${renderProse(longDesc)}</div>` : ''}
  ${paramsHtml ? `<h4>Parameters</h4>${paramsHtml}` : ''}
  ${reqHtml ? `<h4>Request</h4>${reqHtml}` : ''}
  ${respHtml ? `<h4>Response</h4>${respHtml}` : ''}
  ${errHtml}
</article>
`;
    })
    .join('');

  return `
    <div class="crumb"><a href="api-reference.html">API reference</a> / ${esc(title)}</div>
    <h1>${esc(title)}</h1>
    <p class="lede">${esc(blurb)}</p>
    ${items}
    `;
}

groupOrder.forEach((key, idx) => {
  const prev: [string, string] =
    idx > 0 ? [fileForGroup(groupOrder[idx - 1]), GROUP_META[groupOrder[idx - 1]][0]] : ['api-reference.html', 'API reference'];
  const next: [string, string] | undefined =
    idx < groupOrder.length - 1 ? [fileForGroup(groupOrder[idx + 1]), GROUP_META[groupOrder[idx + 1]][0]] : undefined;
  write(fileForGroup(key), GROUP_META[key][0], GROUP_META[key][1], renderGroupPage(key), prev, next, 'API reference');
});

const totalEndpoints = groupOrder.reduce((sum, k) => sum + (groups.get(k)?.length ?? 0), 0);

const refCards = groupOrder
  .map(
    (k) =>
      `<a class="card" href="${fileForGroup(k)}"><div class="card-title">${esc(GROUP_META[k][0])}<span class="card-count">${
        groups.get(k)!.length
      }</span></div><div class="card-desc">${esc(GROUP_META[k][1])}</div></a>`
  )
  .join('');

const apiReferenceDescription = `Every open-videocore REST API endpoint (${totalEndpoints} across ${groupOrder.length} resource groups), generated straight from the committed openapi.json.`;

write(
  'api-reference.html',
  'API reference',
  apiReferenceDescription,
  `
<div class="crumb"><a href="docs.html">Docs</a> / API reference</div>
<h1>API reference</h1>
<p class="lede">Every endpoint, grouped by resource, generated straight from the committed <code>openapi.json</code> (${totalEndpoints} endpoints across ${groupOrder.length} groups). If you're looking for how to accomplish something rather than a single endpoint's exact shape, start with the <a href="docs.html#guides">guides</a> instead — each one links back to the relevant endpoints here.</p>
<div class="card-grid">${refCards}</div>
`,
  ['agentic-examples.html', 'Agentic examples'],
  undefined,
  'API reference'
);

// ===========================================================================
// 5. Guide pages
// ===========================================================================

GUIDES.forEach((g, idx) => {
  const fname = g.slug + '.html';
  const prev: [string, string] = idx > 0 ? [GUIDES[idx - 1].slug + '.html', GUIDES[idx - 1].title] : ['data-model.html', 'Data model'];
  const next: [string, string] =
    idx < GUIDES.length - 1 ? [GUIDES[idx + 1].slug + '.html', GUIDES[idx + 1].title] : ['agentic-examples.html', 'Agentic examples'];
  const body = `
    <div class="crumb"><a href="docs.html">Docs</a> / Guides / ${esc(g.title)}</div>
    <h1>${esc(g.title)}</h1>
    <p class="lede">${esc(g.blurb)}</p>
    ${GUIDE_BODIES[g.slug]}
    `;
  write(fname, g.title, g.blurb, body, prev, next, 'Guides');
});

// ===========================================================================
// 5b. Agentic examples — example prompts for an AI agent driving OVC
// ===========================================================================
// Grounded in the same endpoints documented in the guides above; each
// example names the real calls an agent would make, not a hypothetical
// convenience layer. This is also why it's worth a section of its own: the
// REST API + committed openapi.json contract is enough for a general-purpose
// coding/assistant agent to drive directly from a plain-language prompt, no
// bespoke SDK or plugin required — point it at your instance and describe
// the outcome.

const AGENTIC_EXAMPLES_DESCRIPTION =
  'Example prompts for driving open-videocore from an AI agent — send a large file for review, build a highlights collection, get notified on completion — with the real API calls each one makes.';

const agenticExamplesBody = `
<p>open-videocore is a plain REST API with a committed <a href="api-reference.html"><code>openapi.json</code></a> — that's enough for a general-purpose AI coding agent (Claude Code, or any assistant you've given API access to) to drive it directly from a natural-language prompt. No bespoke SDK, plugin, or custom tool required: point the agent at the guides or the raw endpoints and describe the outcome you want.</p>
<div class="callout">
  <p style="margin-top:0"><strong>If your agent is already connected to OSC</strong> (for example over the <a href="https://www.osaas.io/mcp" target="_blank" rel="noopener">OSC MCP server</a>), you don't need to tell it your instance URL or hand it a token at all — it can look up your open-videocore My App itself and dispatch the call through OSC's MCP layer, which authenticates it automatically. The agent never sees or handles a bearer token. Just name the instance, or skip that too if you only have one.</p>
  <p style="margin-bottom:0">Otherwise, give it your instance URL (<code>https://&lt;your-instance&gt;</code>) and <a href="authentication.html">bearer token</a> the same way you'd hand any other API credential to an assistant — as an environment variable, a secret store, or pasted into the conversation.</p>
</div>

<h2 id="review-link">Send a large file for review</h2>
<p><strong>Scenario:</strong> you have a large video file on your own machine and need someone else to review it, without emailing a multi-gigabyte attachment or waiting on a slow file-sharing upload.</p>
<div class="code-block"><div class="code-label">Prompt</div><pre><code>I have a 4.2 GB video file at ~/Desktop/keynote-final.mp4 that Jana needs
to review by Friday. Upload it to my open-videocore instance, wait until
it's ready, package it for streaming, and give me a playback link I can
send her.</code></pre></div>
<p>What the agent does, mapped to the real calls:</p>
<ol>
  <li>${refEx('POST', '/api/v1/assets/', 'create the asset record')}</li>
  <li>Because the file is large, a <a href="guide-ingest.html#multipart">multipart upload</a>: ${refEx('POST', '/api/v1/assets/{id}/multipart/initiate')} → ${refEx('GET', '/api/v1/assets/{id}/multipart/{uploadId}/part-url', 'per part')} → ${refEx('POST', '/api/v1/assets/{id}/multipart/{uploadId}/complete')}</li>
  <li>Poll ${refEx('GET', '/api/v1/assets/{id}')} until <code>status</code> leaves <code>uploading</code></li>
  <li>${refEx('POST', '/api/v1/assets/{id}/execute', "run the transcode-and-package pipeline")} (see <a href="guide-transcode-package.html">Transcoding &amp; packaging</a>), then poll the execution</li>
  <li>${refEx('GET', '/api/v1/assets/{id}/delivery')} for the playback URL (see <a href="guide-delivery.html">Delivery &amp; playback</a>)</li>
</ol>
<p>If the agent also has messaging tools connected, the same prompt can end with "...and send Jana a Slack message with the link" — the video handling is exactly the same either way.</p>

<h2 id="highlights-collection">Build a highlights collection from tagged clips</h2>
<p><strong>Scenario:</strong> pull every clip that matches a tag into one collection for an editor, without hand-searching the library.</p>
<div class="code-block"><div class="code-label">Prompt</div><pre><code>Find all assets tagged "goal" from this week's match footage on my
open-videocore instance and put them in a new collection called
"Matchday highlights" for the editing team.</code></pre></div>
<p>What the agent does:</p>
<ol>
  <li>${refEx('GET', '/api/v1/search', 'filter by tags=goal, see Metadata, tags & search')} (<a href="guide-metadata-search.html#search">guide</a>)</li>
  <li>${refEx('POST', '/api/v1/collections/', 'create "Matchday highlights"')}</li>
  <li>${refEx('PUT', '/api/v1/collections/{id}/assets/{assetId}', 'once per matching asset')} (see <a href="guide-organizing.html#collections">Organizing: collections &amp; webhooks</a>)</li>
</ol>

<h2 id="notify-on-ready">Get notified when uploads finish processing</h2>
<p><strong>Scenario:</strong> stop manually checking whether ingested files have finished processing.</p>
<div class="code-block"><div class="code-label">Prompt</div><pre><code>Turn on watch-folder ingest for the "raw-uploads" bucket on my
open-videocore instance, and register a webhook so we get pinged whenever
an asset finishes processing or fails.</code></pre></div>
<p>What the agent does:</p>
<ol>
  <li>${refEx('POST', '/api/v1/storage/buckets/{bucket}/watch-folder/toggle', '{"enabled": true}')} (see <a href="guide-ingest.html#watch-folder">Ingesting media</a>)</li>
  <li>${refEx('POST', '/api/v1/webhooks/', 'events: ["asset.ready", "asset.failed"]')} (see <a href="guide-organizing.html#webhooks">Organizing: collections &amp; webhooks</a>)</li>
</ol>
`;

write(
  'agentic-examples.html',
  'Agentic examples',
  AGENTIC_EXAMPLES_DESCRIPTION,
  `
    <div class="crumb"><a href="docs.html">Docs</a> / Agentic examples</div>
    <h1>Agentic examples</h1>
    <p class="lede">${esc(AGENTIC_EXAMPLES_DESCRIPTION)}</p>
    ${agenticExamplesBody}
    `,
  [GUIDES[GUIDES.length - 1].slug + '.html', GUIDES[GUIDES.length - 1].title],
  ['api-reference.html', 'API reference'],
  'Agentic examples'
);

// ===========================================================================
// 6. Introduction
// ===========================================================================

const introductionBody = `
<div class="crumb"><a href="docs.html">Docs</a> / Introduction</div>
<h1>Introduction</h1>
<p class="lede">What open-videocore is, how it's put together, and the ideas you need before your first API call.</p>

<h2 id="what-it-is">What open-videocore is</h2>
<p>open-videocore is headless, API-first media asset management (MAM) middleware. It doesn't do any media processing itself — it orchestrates OSC services that do (a transcoder, a packager, object storage, a metadata store) behind one small, versioned REST API. You call one API; open-videocore routes the work to the right backing services and tracks the result as an asset.</p>
<p>Each <strong>workspace</strong> — a named stack you provision once — owns its own object storage, metadata store, and queue. Nothing is shared across workspaces at the data layer; the middleware resolves the right backing services for each request from a parameter store, so there are no static connection strings to manage per workspace.</p>

<h2 id="rest-basics">REST basics</h2>
<ul>
  <li><strong>Base URL.</strong> Every endpoint in this documentation is relative to your instance's public URL: <code>https://&lt;your-instance&gt;</code>.</li>
  <li><strong>JSON everywhere.</strong> Request and response bodies are JSON (<code>Content-Type: application/json</code>), except raw media bytes on upload endpoints and YAML on profile endpoints.</li>
  <li><strong>Versioning.</strong> The entire API is namespaced under <code>/api/v1</code>. There is no separate per-resource version.</li>
  <li><strong>Collection roots and the trailing slash.</strong> A collection root like <code>POST /api/v1/assets</code> is served both with and without a trailing slash — both reach the same handler. This documentation uses whichever form the spec emits internally; either works at runtime.</li>
</ul>

<h2 id="identifiers">Identifiers</h2>
<p>Every entity — asset, job, collection, webhook, profile, provisioning operation — has an opaque string <code>id</code> (or, for profiles, a unique <code>name</code>) assigned by the server on creation. IDs are not guessable and should be treated as opaque tokens, not parsed.</p>

<h2 id="timestamps">Timestamps</h2>
<p>Entity timestamps (<code>createdAt</code>, <code>updatedAt</code>, and each asset's <code>statusHistory[].at</code>) are ISO&nbsp;8601 date-time strings in UTC, e.g. <code>2026-09-03T12:00:00.000Z</code>. Job progress timestamps (<code>startedAt</code>, <code>completedAt</code> on a provisioning operation) are Unix epoch milliseconds — check the field's type in the <a href="api-reference.html">reference</a> before assuming one or the other.</p>

<h2 id="async">Synchronous vs. asynchronous work</h2>
<p>Reads and small writes (create a collection, add a tag, update metadata) respond immediately. Anything that touches media or infrastructure — ingest, transcode, package, clip, export, provisioning — is asynchronous: the triggering call returns a <a href="data-model.html#job">Job</a> or <a href="data-model.html#provisioning-operation">Provisioning Operation</a> immediately, and you poll its own <code>GET</code> endpoint for completion. See each capability's guide for the exact job type it returns.</p>

<h2 id="where-next">Where to go next</h2>
<div class="card-grid">
  <a class="card" href="data-model.html"><div class="card-title">Data model</div><div class="card-desc">The core entities — Asset, Job, Pipeline Execution, Profile, Collection — and how they relate.</div></a>
  <a class="card" href="installation.html"><div class="card-title">Installation</div><div class="card-desc">Launch an instance on Open Source Cloud.</div></a>
  <a class="card" href="guide-ingest.html"><div class="card-title">Ingesting media</div><div class="card-desc">Your first API calls once an instance is running.</div></a>
</div>
`;

// ===========================================================================
// 7. Data model
// ===========================================================================

const dataModelBody = `
<div class="crumb"><a href="docs.html">Docs</a> / Data model</div>
<h1>Data model</h1>
<p class="lede">The entities open-videocore manages, the fields on each (pulled directly from the response schemas in <code>openapi.json</code>), and how they relate.</p>

<div class="rel-diagram">Workspace (provisioned Stack)
 └─ owns object storage + metadata store + queue
 │
 ├─ Asset ── created by ingest / upload, the unit everything else hangs off
 │    ├─ Job(s)            (transcode, ingest-url — async work on this asset)
 │    ├─ Pipeline Execution (chains multiple steps, e.g. transcode + package)
 │    ├─ Thumbnails, audio/subtitle tracks, tags, free-form metadata
 │    └─ child Assets       (renditions from transcode, clips, exports)
 │
 ├─ Collection ──── named group of Asset ids
 ├─ Profile ─────── transcoding rendition ladder, referenced by transcode Jobs
 ├─ Webhook ─────── HTTP callback subscribed to Asset/Job lifecycle events
 └─ Optional Service ── add-on OSC service, provisioned per workspace on demand</div>

<div class="entity-card" id="asset">
  <h3>Asset</h3>
  <p>The central entity. Represents one piece of media through its whole lifecycle — from an empty record through upload, processing, and (optionally) packaging.</p>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>id</code></td><td>string</td><td>Opaque identifier.</td></tr>
      <tr><td><code>name</code></td><td>string</td><td>Canonical editorial title. Set on ingest via <code>title</code> (or the legacy <code>name</code> alias); persisted at <code>descriptive.title</code>.</td></tr>
      <tr><td><code>status</code></td><td>enum</td><td><code>uploading</code> · <code>processing</code> · <code>ready</code> · <code>failed</code> · <code>archived</code></td></tr>
      <tr><td><code>reviewState</code></td><td>enum</td><td><code>draft</code> · <code>in-review</code> · <code>approved</code> · <code>rejected</code></td></tr>
      <tr><td><code>parentId</code> / <code>versionOfAssetId</code> / <code>versionGroupId</code></td><td>string</td><td>Links a clip, rendition, or version back to its source asset.</td></tr>
      <tr><td><code>statusHistory</code></td><td>array</td><td>Every status transition, with a timestamp.</td></tr>
      <tr><td><code>technicalMetadata</code></td><td>object</td><td>Codec, resolution, duration, bitrate — populated by <a href="guide-metadata-search.html#technical">extract-metadata</a>.</td></tr>
      <tr><td><code>manifestUrls</code></td><td>object</td><td>Populated once packaging completes.</td></tr>
      <tr><td><code>renditions</code></td><td>array</td><td>References to child assets produced by transcoding.</td></tr>
      <tr><td><code>thumbnails</code>, <code>audioTracks</code>, <code>subtitleTracks</code>, <code>tags</code></td><td>array</td><td>See the <a href="guide-thumbnails-clips-export.html">thumbnails</a> and <a href="guide-metadata-search.html">metadata</a> guides.</td></tr>
      <tr><td><code>metadata</code></td><td>object</td><td>Free-form, application-defined key-value data.</td></tr>
      <tr><td><code>createdAt</code> / <code>updatedAt</code></td><td>string (date-time)</td><td></td></tr>
    </tbody>
  </table>
  <p>Full request/response shapes: <a href="ref-assets.html">Assets reference</a>.</p>
</div>

<div class="entity-card" id="job">
  <h3>Job</h3>
  <p>One unit of asynchronous work against an asset — ingest or transcode. Created by the endpoint that starts the work; polled until it settles.</p>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>id</code></td><td>string</td><td></td></tr>
      <tr><td><code>type</code></td><td>enum</td><td><code>ingest-url</code> · <code>transcode</code></td></tr>
      <tr><td><code>status</code></td><td>enum</td><td><code>pending</code> · <code>queued</code> · <code>running</code> · <code>done</code> · <code>failed</code> · <code>cancelled</code></td></tr>
      <tr><td><code>assetId</code></td><td>string</td><td>The asset this job is working on.</td></tr>
      <tr><td><code>progress</code></td><td>number</td><td></td></tr>
      <tr><td><code>bytesTransferred</code> / <code>totalBytes</code></td><td>number</td><td>Ingest download progress.</td></tr>
      <tr><td><code>renditionAssetIds</code></td><td>array</td><td>Child assets created by a completed transcode job.</td></tr>
      <tr><td><code>interrupted</code> / <code>interruptionReason</code></td><td>boolean / enum</td><td>Set when the job was interrupted by an infrastructure event (e.g. auto-scaler scale-down) rather than a media failure, and is being retried.</td></tr>
      <tr><td><code>createdAt</code> / <code>updatedAt</code></td><td>string (date-time)</td><td></td></tr>
    </tbody>
  </table>
  <p>Full shape: <a href="ref-jobs.html">Jobs reference</a>.</p>
</div>

<div class="entity-card" id="pipeline-execution">
  <h3>Pipeline Execution</h3>
  <p>Tracks a multi-step run (for example, transcode then package) against one asset as a single unit, rather than making the caller sequence and poll individual jobs.</p>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>id</code></td><td>string</td><td></td></tr>
      <tr><td><code>assetId</code> / <code>assetName</code></td><td>string</td><td></td></tr>
      <tr><td><code>pipelineName</code></td><td>string</td><td>Which pipeline definition was run.</td></tr>
      <tr><td><code>status</code></td><td>enum</td><td><code>running</code> · <code>done</code> · <code>failed</code></td></tr>
      <tr><td><code>steps</code></td><td>array</td><td>Per-step status within the execution.</td></tr>
    </tbody>
  </table>
  <p>Full shape: <a href="ref-pipelines.html">Pipelines reference</a>.</p>
</div>

<div class="entity-card" id="profile">
  <h3>Profile</h3>
  <p>A named transcoding rendition ladder, stored as raw YAML and served to the transcoder via the public <code>index.yml</code> endpoint. Seeded from a default set on bootstrap; extendable per workspace.</p>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>name</code></td><td>string</td><td>Primary key.</td></tr>
      <tr><td><code>yaml</code></td><td>string</td><td>Raw transcoder-format profile definition.</td></tr>
      <tr><td><code>runnable</code></td><td>boolean</td><td></td></tr>
    </tbody>
  </table>
  <p>Full shape: <a href="ref-profiles.html">Profiles reference</a>.</p>
</div>

<div class="entity-card" id="collection">
  <h3>Collection</h3>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>id</code> / <code>name</code></td><td>string</td><td></td></tr>
      <tr><td><code>assetIds</code></td><td>array</td><td>Member asset ids.</td></tr>
      <tr><td><code>assets</code></td><td>array</td><td>Expanded member asset summaries (on <code>GET</code>).</td></tr>
    </tbody>
  </table>
  <p>Full shape: <a href="ref-collections.html">Collections reference</a>.</p>
</div>

<div class="entity-card" id="webhook">
  <h3>Webhook</h3>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>id</code></td><td>string</td><td></td></tr>
      <tr><td><code>url</code></td><td>string (uri)</td><td>Delivery target.</td></tr>
      <tr><td><code>events</code></td><td>array</td><td><code>asset.ready</code> · <code>asset.failed</code> · <code>transcode.complete</code> · <code>transcode.failed</code> · <code>package.complete</code> · <code>package.failed</code></td></tr>
      <tr><td><code>secret</code></td><td>string</td><td>Used to sign deliveries, if set.</td></tr>
    </tbody>
  </table>
  <p>Full shape: <a href="ref-webhooks.html">Webhooks reference</a>.</p>
</div>

<div class="entity-card" id="stack">
  <h3>Stack (provisioned workspace)</h3>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>status</code></td><td>enum</td><td><code>provisioning</code> · <code>ready</code> · <code>failed</code> · <code>degraded</code></td></tr>
      <tr><td><code>minioEndpoint</code> / <code>couchdbUrl</code> / <code>redisUrl</code></td><td>string</td><td>Backing service endpoints for this workspace.</td></tr>
      <tr><td><code>sourceBucket</code> / <code>packagedBucket</code></td><td>string</td><td></td></tr>
      <tr><td><code>services</code></td><td>array</td><td>Backing OSC service instances that make up this stack.</td></tr>
    </tbody>
  </table>
  <p>Full shape: <a href="ref-provisioning.html">Provisioning reference</a>.</p>
</div>

<div class="entity-card" id="provisioning-operation">
  <h3>Provisioning Operation</h3>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>id</code></td><td>string</td><td></td></tr>
      <tr><td><code>type</code></td><td>enum</td><td><code>provision</code> · <code>deprovision</code></td></tr>
      <tr><td><code>status</code></td><td>enum</td><td><code>pending</code> · <code>running</code> · <code>done</code> · <code>failed</code></td></tr>
      <tr><td><code>startedAt</code> / <code>completedAt</code></td><td>number</td><td>Unix epoch milliseconds — not ISO date-time, unlike most other timestamps.</td></tr>
    </tbody>
  </table>
  <p>Full shape: <a href="ref-provisioning.html">Provisioning reference</a>.</p>
</div>

<div class="entity-card" id="optional-service">
  <h3>Optional Service</h3>
  <table class="model">
    <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>key</code> / <code>serviceId</code> / <code>displayName</code></td><td>string</td><td></td></tr>
      <tr><td><code>state</code></td><td>enum</td><td><code>not-configured</code> · <code>configured</code> · <code>active</code></td></tr>
      <tr><td><code>instanceName</code> / <code>url</code></td><td>string</td><td>Present once provisioned.</td></tr>
    </tbody>
  </table>
  <p>Full shape: <a href="ref-optional-services.html">Optional services reference</a>.</p>
</div>
`;

// ===========================================================================
// 8. Installation
// ===========================================================================

const installationBody = `
<div class="crumb"><a href="docs.html">Docs</a> / Installation</div>
<h1>Installation</h1>
<p class="lede">Launching an instance of open-videocore on Open Source Cloud (OSC). No servers to provision by hand — an MCP-connected agent runs the calls for you.</p>

<ol class="steps">
  <li>
    <h3>Get an OSC account and access token</h3>
    <p>Create an account at <a href="https://www.osaas.io" target="_blank" rel="noopener">osaas.io</a>, then generate a Personal Access Token at <a href="https://app.osaas.io/settings" target="_blank" rel="noopener">app.osaas.io/settings</a>. You'll use this token to authenticate both the deploy agent and, later, the API itself.</p>
  </li>
  <li>
    <h3>Connect an agent to OSC over MCP</h3>
    <p>OSC exposes an MCP server that provisions and manages every resource open-videocore needs. Connect your agent to it:</p>
    <div class="code-block"><div class="code-label">Claude Code / Claude Desktop</div><pre><code>claude mcp add --transport http osc https://mcp.osaas.io/mcp</code></pre></div>
    <p>For any other MCP-compatible tool, add <code>https://mcp.osaas.io/mcp</code> as a server with your Personal Access Token as the Bearer token. Full setup guides at <a href="https://www.osaas.io/mcp" target="_blank" rel="noopener">osaas.io/mcp</a>.</p>
  </li>
  <li>
    <h3>Set up a parameter store</h3>
    <p>open-videocore tracks the OSC service instances it provisions in a parameter store. Ask your agent:</p>
    <div class="code-block"><div class="code-label">Prompt</div><pre><code>Set up an app-config parameter store called \`ovcconfig\` for my open-videocore deployment.</code></pre></div>
    <p>The agent provisions the store and returns a config API key — keep it, you'll pass it to the deploy step next.</p>
  </li>
  <li>
    <h3>Deploy the instance</h3>
    <p>Ask your agent to create the instance, wired to the parameter store from the previous step:</p>
    <div class="code-block"><div class="code-label">Prompt</div><pre><code>Create a Personal Access Token for the open-videocore instance, then create an
open-videocore instance called \`ovctest\`. Connect it to the parameter store
named \`ovcconfig\` using the API key from the previous step. Use the Personal
Access Token as the OSC access token. Generate strong passwords for
\`MinioRootPassword\` and \`CouchdbAdminPassword\`.</code></pre></div>
    <p>The agent provisions the instance and returns its public URL — that's <code>https://&lt;your-instance&gt;</code> in every example in this documentation.</p>
  </li>
  <li>
    <h3>Provision a workspace stack</h3>
    <p>One call stands up the backing infrastructure for a workspace — object storage, metadata store, and queue. The transcoder and packager are provisioned separately, on demand, the first time they're actually used — see <a href="guide-operating.html">Operating a workspace</a>.</p>
    <div class="code-block"><div class="code-label">Request</div><pre><code>curl -X POST https://&lt;your-instance&gt;/api/v1/provision \\
  -H "Content-Type: application/json" \\
  -d '{"name": "mystack"}'</code></pre></div>
    <p>Provisioning is asynchronous. Poll the returned <code>operationId</code> until <code>status</code> reaches <code>"done"</code>:</p>
    <div class="code-block"><pre><code>curl https://&lt;your-instance&gt;/api/v1/provision/operations/&lt;operationId&gt;</code></pre></div>
    <div class="callout">By default the stack provisions its own object storage and buckets — no storage configuration required. To have the stack use buckets you name instead, pass the optional <code>sourceStorage</code> / <code>packagedStorage</code> blocks <strong>and start the API with <code>HONOUR_CUSTOM_BUCKETS</code> enabled</strong>; the buckets are then created on the stack's own object-storage endpoint and every job is bound to them. With the flag off (the default) those blocks only persist <code>bucket</code>/<code>region</code>/<code>publicBaseUrl</code> as non-secret coordinates used when delivery URLs are emitted, plus — for <code>sourceStorage</code> only — register that role's credentials as per-service secrets; a <code>packagedStorage</code> block's credentials are validated and then discarded by this route. Jobs keep using the stack's own buckets. Only the bucket name can ever be redirected: a supplied <code>endpointUrl</code> is rejected with a <code>400</code>. See <a href="ref-provisioning.html#post-api-v1-provision">provision</a> in the reference. To ingest from a bucket on an external S3 API host, register it with <a href="ref-storage.html#post-api-v1-storage-backends">storage backends</a> (which does take <code>endpointUrl</code>) and pass <code>sourceBackend</code> on <a href="ref-assets.html#post-api-v1-assets-ingest-url">ingest-url</a>.</div>
  </li>
  <li>
    <h3>Bootstrap transcoding profiles</h3>
    <p>Seed the profile store from the default transcoder test profiles:</p>
    <div class="code-block"><pre><code>curl -X POST https://&lt;your-instance&gt;/api/v1/profiles/bootstrap</code></pre></div>
    <p>Your instance is live. The ops dashboard is at <code>https://&lt;your-instance&gt;/ui</code>; interactive, always-current API docs are served at <code>https://&lt;your-instance&gt;/api-docs</code>. Continue to <a href="guide-ingest.html">Ingesting media</a> to get your first asset in.</p>
  </li>
</ol>

<h2 id="env-vars">Environment variables</h2>
<p class="group-blurb">On Open Source Cloud only the settings exposed by the service's deploy form are configurable — the required credentials above plus the optional transcoder-pool knobs (<code>ENCORE_MAX_INSTANCES</code>, <code>ENCORE_MIN_INSTANCES</code>, <code>ENCORE_IDLE_TIMEOUT_MS</code>). The others are injected automatically by the deploy step or fixed by the platform, and can only be set directly when you run open-videocore yourself (self-hosted). The <strong>OSC-configurable</strong> column below marks which is which.</p>
<table class="env">
  <thead><tr><th>Variable</th><th>Required</th><th>OSC-configurable</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>OSC_ACCESS_TOKEN</code></td><td>Yes</td><td>Injected</td><td>Personal Access Token. Injected automatically at deploy time on OSC.</td></tr>
    <tr><td><code>PARAMETER_STORE_API_KEY</code></td><td>Yes</td><td>Yes</td><td>Config API key of the connected parameter store.</td></tr>
    <tr><td><code>PARAMETER_STORE_INSTANCE_NAME</code></td><td>Yes</td><td>Yes</td><td>Name of the parameter store (default <code>ovcconfig</code>). On OSC this is the <code>ParameterStore</code> deploy-form field.</td></tr>
    <tr><td><code>MINIO_ROOT_PASSWORD</code></td><td>Yes</td><td>Yes</td><td>Deployment-level object-store credential material. Each provisioned stack gets its own object-store access key id and secret derived from this value, so a credential issued for one stack cannot read or write another stack&#39;s buckets. Use a high-entropy value (at least 32 characters, which is what reliably reaches the ~112-bit floor the API enforces — generated, not chosen, e.g. <code>openssl rand -base64 32</code>): the per-stack isolation holds only while this value is expensive to guess, and below that strength newly provisioned stacks keep the deployment-wide credential instead (logged as an error at startup and per affected stack; set ALLOW_SHARED_OBJECT_STORE_CREDENTIAL=true to acknowledge that deliberately and downgrade the startup line to a warning). A stack provisioned by an older build also keeps its original deployment-wide credential until it is migrated. Treat it as a root secret; rotating it invalidates the derived credentials of already-provisioned stacks.</td></tr>
    <tr><td><code>COUCHDB_ADMIN_PASSWORD</code></td><td>Yes</td><td>Yes</td><td>Admin password used when provisioning the metadata store.</td></tr>
    <tr><td><code>PORT</code></td><td>No</td><td>No</td><td>HTTP port (default <code>3000</code>). Fixed by the platform on OSC; self-hosted only.</td></tr>
    <tr><td><code>DRM_ENABLED</code></td><td>No</td><td>No</td><td><strong>Off by default.</strong> Set to exactly <code>true</code> to enable DRM protection of packaged output. Unset — or any other value — and no protection state is written to or read from an asset, so the unencrypted path is unchanged. Switching the flag back off hides the feature without discarding protection state already persisted, so it is reversible. A DRM system is identified by its registered common-encryption system id (a UUID), never by a product name.</td></tr>
    <tr><td><code>DRM_KEY_PROVIDER_USERNAME</code></td><td>No</td><td>No</td><td>Username the API authenticates with when it requests content keys from the configured key server, for a workspace whose DRM <code>authMode</code> is <code>basic</code>. Required — together with <code>DRM_KEY_PROVIDER_PASSWORD</code> — only in that mode: with either one missing the key step fails with <code>drm_not_configured</code> rather than calling the key server unauthenticated. The pair is sent as an HTTP <code>Basic</code> <code>Authorization</code> header over TLS (the key server URL must be <code>https:</code>). Read from the environment on every key request, so a rotated credential is picked up without a restart. Like every credential here it stays an environment variable: it is never written to the parameter store, an API response or a log line. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it).</td></tr>
    <tr><td><code>DRM_KEY_PROVIDER_PASSWORD</code></td><td>No</td><td>No</td><td>Password that goes with <code>DRM_KEY_PROVIDER_USERNAME</code>, for DRM <code>authMode: basic</code>. Same handling: required only in that mode, sent only over TLS, re-read per key request, never persisted, returned or logged. <strong>Self-hosted only — not configurable on Open Source Cloud.</strong></td></tr>
    <tr><td><code>DRM_KEY_PROVIDER_TOKEN</code></td><td>No</td><td>No</td><td>Bearer token the API presents to the key server for a workspace whose DRM <code>authMode</code> is <code>bearer</code>. Required only in that mode (absent, the key step fails with <code>drm_not_configured</code> instead of calling the key server unauthenticated). Sent as <code>Authorization: Bearer &lt;token&gt;</code> over TLS, re-read per key request, never persisted, returned or logged. <strong>Self-hosted only — not configurable on Open Source Cloud.</strong></td></tr>
    <tr><td><code>DRM_KEY_PROVIDER_CLIENT_CERT</code></td><td>No</td><td>No</td><td>TLS <strong>client certificate</strong> for a workspace whose DRM <code>authMode</code> is <code>mtls</code>, where the certificate itself is the credential and no <code>Authorization</code> header is sent. Accepts either the PEM text inline (a value containing a <code>-----BEGIN</code> armour line is used as-is) or a <strong>path</strong> to a PEM file, which is read at key-request time; an unreadable path fails with <code>drm_not_configured</code> naming only the variable, never its content. Required — together with <code>DRM_KEY_PROVIDER_CLIENT_KEY</code> — only in that mode. Never persisted, returned or logged. <strong>Self-hosted only — not configurable on Open Source Cloud.</strong></td></tr>
    <tr><td><code>DRM_KEY_PROVIDER_CLIENT_KEY</code></td><td>No</td><td>No</td><td>Private key matching <code>DRM_KEY_PROVIDER_CLIENT_CERT</code>, for DRM <code>authMode: mtls</code>. Same two accepted forms (inline PEM or a path to a PEM file) and the same handling: required only in that mode, read per key request, never persisted, returned or logged. <strong>Self-hosted only — not configurable on Open Source Cloud.</strong></td></tr>
    <tr><td><code>ENCORE_MAX_INSTANCES</code></td><td>No</td><td>Yes</td><td>Max transcoder instances the auto-scaler may run per workspace (default <code>3</code>). Can be changed at runtime with <a href="ref-scaler.html">PATCH /api/v1/scaler/config</a>; that change is persisted and reloaded at boot, so this value applies to a deployment never configured through the API. See <a href="guide-operating.html#scaler">Operating a workspace</a>.</td></tr>
    <tr><td><code>ENCORE_MIN_INSTANCES</code></td><td>No</td><td>Yes</td><td>Warm floor of transcoder instances kept running even when idle (default <code>0</code> — scale to zero). A <code>minInstances</code> sent to the runtime config endpoint is not applied to the already-running scaler, but it is persisted and reloaded at boot with precedence over this variable — so changing the enforced floor through the API takes one restart, and this variable is the floor for a deployment never configured through the API. See <a href="guide-operating.html#scaler">Operating a workspace</a>.</td></tr>
    <tr><td><code>ENCORE_IDLE_TIMEOUT_MS</code></td><td>No</td><td>Yes</td><td>Idle time before a transcoder instance is torn down (default <code>300000</code>). Can be changed at runtime with <a href="ref-scaler.html">PATCH /api/v1/scaler/config</a>; like <code>ENCORE_MAX_INSTANCES</code> that change is persisted and reloaded at boot, so after a restart the persisted value wins and this variable is the value for a deployment never configured through the API.</td></tr>
    <tr><td><code>ENCORE_SPAWN_ADOPT_PROBE_TIMEOUT_MS</code></td><td>No</td><td>No</td><td>How long a scale-up keeps asking for the transcoder instance name it already requested, after every create attempt ended in a gateway timeout (504/408), in milliseconds (default <code>90000</code>). It is a <strong>ceiling, not a fixed wait</strong>. A create that times out at the gateway usually completes behind it, so the spawn watches that same name rather than requesting a new one on the next tick — but it only adopts an instance whose existence OSC <strong>confirms</strong>; an instance merely being reported is not enough to take over. The watch ends one of three ways: a confirmed instance is adopted; an instance the platform enumerates as <em>not</em> there is a proven absence and ends the watch early, before this budget is spent; and a budget that runs out with nothing confirmed either way fails the spawn, leaving any instance seen under that name to the orphan reaper rather than writing it off as absent. An absent, unparseable or negative value falls back to the default; <code>0</code> does <strong>not</strong> disable the probe — only values above zero are honoured, so <code>0</code> leaves the default in force. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it). See <a href="guide-operating.html#scaler">Operating a workspace</a>.</td></tr>
    <tr><td><code>ENCORE_SPAWN_GATEWAY_BACKOFF_MS</code></td><td>No</td><td>No</td><td>How long the next scale-up for a workspace is held off after a failed spawn, in milliseconds (default <code>120000</code>, i.e. 2 minutes) — this is the <strong>first</strong> such failure's wait; each consecutive failure doubles it, up to <code>ENCORE_SPAWN_BACKOFF_MAX_MS</code>, and the first successful spawn resets it. A gateway timeout (504/408) triggers it, and so does a transport failure that carries no status at all (<code>fetch failed</code> — nobody answered); any other spawn failure never delays the retry. An absent, unparseable or negative value falls back to the default; <code>0</code> <strong>disables</strong> the hold-off, so scale-up may retry on the next tick. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it). See <a href="guide-operating.html#scaler">Operating a workspace</a>.</td></tr>
    <tr><td><code>ENCORE_SPAWN_BACKOFF_MAX_MS</code></td><td>No</td><td>No</td><td>Ceiling on that hold-off once repeated failures have lengthened it, in milliseconds (default <code>1800000</code>, i.e. 30 minutes). The wait starts at <code>ENCORE_SPAWN_GATEWAY_BACKOFF_MS</code> and doubles with each consecutive failed spawn, so a platform that keeps refusing the create is asked less and less often; without a ceiling the doubling would park scale-up for hours after a bad afternoon. The first successful spawn clears the record and the next hold-off starts over at the base value. An absent, unparseable or non-positive value falls back to the default, and a value below the base hold-off is ignored in favour of the base — it can never shorten the first wait. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it). See <a href="guide-operating.html#scaler">Operating a workspace</a>.</td></tr>
    <tr><td><code>ENCORE_MAX_CONCURRENT_SPAWNS</code></td><td>No</td><td>No</td><td>How many transcoder spawns this API instance may be creating instances for at once, <strong>across every workspace it serves</strong> (default <code>1</code>). Each spawn creates two service instances, so two ingresses, and each ingress goes through the cluster's admission webhook (observed at 15-19s each when the platform is busy); the per-workspace scale-up gates cannot see each other, so two workspaces with queued work would otherwise start their creates in the same instant. A workspace that cannot get a slot is not queued: it logs which gate held it and retries on its next tick, and the rest of that tick (scale-down, the orphan sweep, dispatch) runs as usual. The slot is released once the creates are done, before the spawn waits for readiness, so a second workspace waits for creates rather than for node provisioning. Raise it only on a cluster you have verified can take the parallel creates. An absent or unparseable value, or anything below <code>1</code>, falls back to the default — there is no "unlimited" setting. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it). See <a href="guide-operating.html#scaler">Operating a workspace</a>.</td></tr>
    <tr><td><code>ENCORE_TRANSCODE_STALL_TIMEOUT_MS</code></td><td>No</td><td>No</td><td>How long a transcode job may report the <strong>same</strong> progress percent before it is declared stalled, in milliseconds (default <code>3600000</code>, i.e. 60 minutes). <strong>This changes what happens to a silently hung transcode.</strong> A source connection dropped mid-encode can freeze the encoder with no error at all — progress stops advancing, the transcoder keeps reporting the job in progress, and the job used to stay <code>running</code> forever with nothing in the packaged bucket and no retry. It is now <strong>failed and bounded-retried</strong> like the fast-erroring version of the same drop: re-dispatched with backoff, and settled terminal only once the retry bound is exhausted. Two guards keep a legitimately slow encode out of that path — a job reporting progress <code>0</code> is never counted as stalled (that is also what the pre-encode analyze step looks like, and it can run a long time on a large source), and the default is derived from the reporting granularity: progress is an <strong>integer</strong> percent, so a healthy job holds one value for at most its total runtime ÷ 100, and a 60-minute bound only misfires on an encode longer than ~100 hours. An absent, unparseable or non-positive value falls back to the default rather than shortening to zero. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it). See <a href="guide-operating.html#scaler">Operating a workspace</a>.</td></tr>
    <tr><td><code>PUBLIC_BASE_URL</code></td><td>No</td><td>No</td><td>Publicly-reachable base URL of this instance, used to build the profile index URL handed to each transcoder. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the OSC deploy form exposes no field for it, and OSC injects no self-URL). Left unset on OSC, transcoders fall back to the remote default profiles index.</td></tr>
    <tr><td><code>SCENE_POLL_BUDGET_SECONDS</code></td><td>No</td><td>No</td><td>How long one scene-detection job may be polled before it is given up on, in <strong>seconds</strong> (default <code>1500</code>, i.e. 25 minutes). An absent, unparseable or non-positive value falls back to the default. The value is then <strong>clamped to 5/6 of <code>SCENE_URL_TTL_SECONDS</code></strong>, the lifetime of the presigned source URL the detector decodes as its input: a budget outliving that URL would not wait longer, it would fail mid-decode with a 403. <strong>So raising this alone does nothing above that ceiling — raise both together.</strong> A clamp is not a startup error; it is warn-logged once per detection run, and detection is dispatched detached from the request that triggered it, so that log line is the only notice. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it).</td></tr>
    <tr><td><code>SCENE_URL_TTL_SECONDS</code></td><td>No</td><td>No</td><td>Lifetime of the presigned source URL handed to the scene detector, in <strong>seconds</strong> (default <code>1800</code>, i.e. 30 minutes). An absent, unparseable or non-positive value falls back to the default. It is also the ceiling <code>SCENE_POLL_BUDGET_SECONDS</code> is clamped against — 5/6 of this value, which is exactly the <code>1500</code> budget default against the <code>1800</code> TTL default — so in practice the two are halves of one setting: a longer detection budget needs this raised first. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it).</td></tr>
    <tr><td><code>WAVEFORM_ENABLED</code></td><td>No</td><td>No</td><td>Opt in to the <strong>waveform step</strong>: on every successful probe, one audio decode pass per probed audio stream produces a peak-per-frame series, stored as one JSON payload per (stream, zoom tier) — <code>f1</code> (one bucket per video frame), <code>f4</code>, <code>f16</code>, <code>f64</code>, <code>f256</code> — under <code>waveform/&lt;assetId&gt;/stream-&lt;index&gt;/f&lt;tier&gt;.json</code> in the core-managed bucket, with a per-stream index at <code>waveform/&lt;assetId&gt;/index.json</code> recording the probed tuple (ffprobe index, codec, channels, sample rate, channel layout), the frame rational, <code>generatedAt</code> and the tiers that exist. Default <strong>off</strong>: only the exact string <code>true</code> enables it, so a typo (<code>TRUE</code>, <code>1</code>, <code>yes</code>) fails safe and no decode job is ever created — the same rule as <code>THUMBNAIL_MULTI_SIZE</code>. Opt in deliberately: each stream costs <strong>one extra <code>eyevinn-ffmpeg-s3</code> job per asset</strong> and a whole-file audio decode, because the service exposes no readable audio-statistics capability. A stream whose job fails is simply absent from the index, and an asset with no audio stream produces nothing and is not an error. Re-probing refreshes the stored tuple and deletes the payloads of streams the new probe no longer reports. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it).</td></tr>
    <tr><td><code>WAVEFORM_POLL_BUDGET_SECONDS</code></td><td>No</td><td>No</td><td>How long one waveform decode job may be polled before it is given up on, in <strong>seconds</strong> (default <code>1500</code>, i.e. 25 minutes). An absent, unparseable or non-positive value falls back to the default. The value is then <strong>clamped to 5/6 of <code>WAVEFORM_URL_TTL_SECONDS</code></strong>, the lifetime of the presigned source URL the job decodes as its input: a budget outliving that URL would not wait longer, it would fail mid-decode with a 403. <strong>So raising this alone does nothing above that ceiling — raise both together.</strong> A clamp is not a startup error; it is warn-logged once per decode, and the step is dispatched detached from the request that triggered it, so that log line is the only notice. No effect while <code>WAVEFORM_ENABLED</code> is off. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it).</td></tr>
    <tr><td><code>WAVEFORM_URL_TTL_SECONDS</code></td><td>No</td><td>No</td><td>Lifetime of the presigned source URL handed to the waveform decode job, in <strong>seconds</strong> (default <code>1800</code>, i.e. 30 minutes). An absent, unparseable or non-positive value falls back to the default. It is also the ceiling <code>WAVEFORM_POLL_BUDGET_SECONDS</code> is clamped against — 5/6 of this value, which is exactly the <code>1500</code> budget default against the <code>1800</code> TTL default — so the two are halves of one setting: a longer decode budget needs this raised first. No effect while <code>WAVEFORM_ENABLED</code> is off. <strong>Self-hosted only — not configurable on Open Source Cloud</strong> (the deploy form exposes no field for it).</td></tr>
  </tbody>
</table>
`;

// ===========================================================================
// 9. Authentication & errors
// ===========================================================================

const authBody = `
<div class="crumb"><a href="docs.html">Docs</a> / Authentication &amp; errors</div>
<h1>Authentication &amp; errors</h1>

<h2 id="authentication">Authentication</h2>
<p>Every request — other than health checks and the internal service callbacks — is authenticated with a bearer token, presented as an <code>Authorization</code> header:</p>
<div class="code-block"><pre><code>Authorization: Bearer &lt;your-osc-access-token&gt;</code></pre></div>
<p>In production on OSC, this is enforced by the platform's login wall in front of the instance. The token is your OSC Personal Access Token — the same one used in <a href="installation.html">Installation</a> to deploy the instance.</p>
<h3 id="x-jwt">The <code>x-jwt</code> header</h3>
<p>The same token is also accepted in an <code>x-jwt</code> header, with the same <code>Bearer</code> prefix:</p>
<div class="code-block"><pre><code>x-jwt: Bearer &lt;your-osc-access-token&gt;</code></pre></div>
<p>This is the header the platform's own ingress authenticates, and the one OSC's client tooling sends when it calls a deployed service endpoint. The ingress does not copy it into <code>Authorization</code>, so a caller that follows that tooling would otherwise clear the wall and then be rejected by the application with <code>401 missing access token</code>. Send either header; <code>Authorization</code> wins when both are present and carry a token. Neither header present (or neither carrying a <code>Bearer &lt;token&gt;</code> value) is still a <code>401</code>.</p>

<h2 id="errors">Errors &amp; conventions</h2>
<ul>
  <li>Standard HTTP status codes: <code>2xx</code> success, <code>4xx</code> client error (bad input, not found), <code>5xx</code> server/upstream error.</li>
  <li>Long-running work (transcode, package, provisioning) is asynchronous: the triggering call returns immediately with a job or operation id, which you poll via the corresponding <code>GET</code> endpoint — see <a href="introduction.html#async">Introduction &rarr; synchronous vs. asynchronous work</a>.</li>
  <li><strong>Trailing slash.</strong> Each collection root (for example <code>POST /api/v1/assets</code>) is served both with and without a trailing slash — both reach the same handler.</li>
  <li>Endpoints under <a href="ref-internal.html">Internal callbacks</a> are called by the transcoder and packager services as callbacks and are not part of the public client contract.</li>
</ul>
`;

const introductionDescription =
  "What open-videocore is, how it's put together, and the core REST conventions — identifiers, timestamps, sync vs. async — behind its API.";
const dataModelDescription =
  'The core entities open-videocore manages — Asset, Job, Pipeline Execution, Profile, Collection, Webhook, Stack, and more — and how they relate.';
const installationDescription =
  'Step-by-step instructions for launching an instance of open-videocore on Open Source Cloud (OSC).';
const authDescription =
  "How to authenticate requests to the open-videocore API with a bearer token, plus its error and status-code conventions.";

write('introduction.html', 'Introduction', introductionDescription, introductionBody, undefined, [
  'data-model.html',
  'Data model'
], 'Docs');
write(
  'data-model.html',
  'Data model',
  dataModelDescription,
  dataModelBody,
  ['introduction.html', 'Introduction'],
  ['installation.html', 'Installation'],
  'Docs'
);
write(
  'installation.html',
  'Installation',
  installationDescription,
  installationBody,
  ['data-model.html', 'Data model'],
  ['authentication.html', 'Authentication & errors'],
  'Docs'
);
write(
  'authentication.html',
  'Authentication & errors',
  authDescription,
  authBody,
  ['installation.html', 'Installation'],
  [GUIDES[0].slug + '.html', GUIDES[0].title],
  'Docs'
);

// ===========================================================================
// 10. Docs hub (docs.html) — where the "Docs" breadcrumb and the sidebar
// brand's "back to docs" path both lead. The product landing page
// (index.html, section 10b below) is the site root instead.
// ===========================================================================

const guideCards = GUIDES.map(
  (g) => `<a class="card" href="${g.slug}.html"><div class="card-title">${esc(g.title)}</div><div class="card-desc">${esc(g.blurb)}</div></a>`
).join('');

const docsHubDescription =
  'Guides, data model, installation, and the full API reference for open-videocore — start here for anything docs-related.';

const docsHubBody = `
<h1>Documentation</h1>
<p class="lede">${esc(docsHubDescription)}</p>

<h2 id="guides">Guides</h2>
<p class="group-blurb">Task-oriented walkthroughs — what you can do, and how. Each one links to the exact endpoints involved.</p>
<div class="card-grid">${guideCards}</div>

<h2 id="agentic-examples">Agentic examples</h2>
<p class="group-blurb">Prompts for driving open-videocore from an AI agent, and the real API calls each one makes.</p>
<div class="card-grid">
  <a class="card" href="agentic-examples.html"><div class="card-title">Agentic examples</div><div class="card-desc">${esc(AGENTIC_EXAMPLES_DESCRIPTION)}</div></a>
</div>

<h2 id="reference">Reference</h2>
<p class="group-blurb">Looking for one endpoint's exact parameters or response shape? The <a href="api-reference.html">API reference</a> covers all ${totalEndpoints} endpoints, generated from the committed <code>openapi.json</code>.</p>
<div class="card-grid">
  <a class="card" href="introduction.html"><div class="card-title">Introduction</div><div class="card-desc">What open-videocore is and how it's put together.</div></a>
  <a class="card" href="data-model.html"><div class="card-title">Data model</div><div class="card-desc">Core entities and how they relate.</div></a>
  <a class="card" href="installation.html"><div class="card-title">Installation</div><div class="card-desc">Launch an instance on OSC.</div></a>
  <a class="card" href="authentication.html"><div class="card-title">Authentication &amp; errors</div><div class="card-desc">Bearer tokens and API conventions.</div></a>
</div>
`;

write('docs.html', 'Documentation', docsHubDescription, docsHubBody, undefined, [GUIDES[0].slug + '.html', GUIDES[0].title], 'Docs');

// ===========================================================================
// 10b. Product landing page (index.html) — the site root. Marketing shell,
// not the docs sidebar layout; agentic-use-case focused per the brief:
// a big CTA into the docs, built around what an AI agent can do with
// open-videocore rather than an endpoint-by-endpoint pitch.
// ===========================================================================

function landingShell(): string {
  return `<!doctype html>
<html lang="en">
<head>
${renderHead('open-videocore — a video pipeline your AI agent can drive', SITE_DESCRIPTION, 'index.html', LANDING_CSS)}
</head>
<body class="lp">
<nav class="lp-nav">
  <a class="logo" href="index.html">open<span>videocore</span></a>
  <div class="lp-nav-links">
    <a href="agentic-examples.html">Agentic examples</a>
    <a href="api-reference.html">API reference</a>
    <a href="https://github.com/Eyevinn/open-videocore" target="_blank" rel="noopener">GitHub</a>
    <a class="lp-nav-cta" href="docs.html">Read the docs</a>
  </div>
</nav>

<header class="lp-hero">
  <div class="lp-hero-inner">
    <span class="lp-eyebrow">Media infrastructure for AI agents</span>
    <h1>Give your AI agent a video pipeline.</h1>
    <p class="lp-sub">open-videocore is a plain REST API — ingest, transcode, package, search, and deliver video — simple enough for a general-purpose coding agent to drive from a single prompt. No SDK. No plugin. Just describe the outcome.</p>
    <div class="lp-cta-row">
      <a class="lp-cta-primary" href="docs.html">Read the docs &rarr;</a>
      <a class="lp-cta-secondary" href="agentic-examples.html">See agentic examples</a>
    </div>
    <p class="lp-hero-foot">Runs entirely on <a href="https://www.osaas.io" target="_blank" rel="noopener">Open Source Cloud</a> — <a href="installation.html">install your own instance</a> in minutes.</p>
  </div>
</header>

<section class="lp-section">
  <h2>Built for agents, not just developers</h2>
  <p class="lp-lede">A REST API with a committed OpenAPI contract is something a coding agent can already read and call — open-videocore is designed so that's enough.</p>
  <div class="lp-grid-3">
    <div class="lp-card">
      <h3>One contract, no SDK</h3>
      <p>The full <a href="api-reference.html">API surface</a> is a committed <code>openapi.json</code>. Point any general-purpose agent at it — Claude Code or otherwise — and it can call every endpoint directly, no client library to install.</p>
    </div>
    <div class="lp-card">
      <h3>Auth the agent never touches</h3>
      <p>Connected over the <a href="https://www.osaas.io/mcp" target="_blank" rel="noopener">OSC MCP server</a>, an agent dispatches calls through OSC's MCP layer, which authenticates them automatically — no instance URL or bearer token to hand it at all.</p>
    </div>
    <div class="lp-card">
      <h3>State an agent can reason about</h3>
      <p>Assets, Jobs, and Pipeline Executions are simple, pollable resources with predictable status fields — an agent can track a long-running transcode without guesswork. See the <a href="data-model.html">data model</a>.</p>
    </div>
  </div>
</section>

<section class="lp-section lp-alt">
  <h2>What you can ask it to do</h2>
  <p class="lp-lede">Three real prompts, and the actual API calls each one makes — see the <a href="agentic-examples.html">full list</a>.</p>
  <div class="lp-examples">
    <div class="lp-example">
      <h3>Send a large file for review</h3>
      <div class="lp-prompt">"Upload ~/Desktop/keynote-final.mp4 to my open-videocore instance, wait until it's ready, package it for streaming, and give me a playback link."</div>
      <a href="agentic-examples.html#review-link">See how &rarr;</a>
    </div>
    <div class="lp-example">
      <h3>Build a highlights collection</h3>
      <div class="lp-prompt">"Find all assets tagged 'goal' from this week's footage and put them in a new collection for the editing team."</div>
      <a href="agentic-examples.html#highlights-collection">See how &rarr;</a>
    </div>
    <div class="lp-example">
      <h3>Get notified when uploads finish</h3>
      <div class="lp-prompt">"Turn on watch-folder ingest for my raw-uploads bucket, and ping us whenever an asset finishes processing or fails."</div>
      <a href="agentic-examples.html#notify-on-ready">See how &rarr;</a>
    </div>
  </div>
  <div class="lp-examples-more"><a class="lp-cta-secondary" href="agentic-examples.html" style="color:var(--text) !important; border-color:var(--border)">Browse all agentic examples &rarr;</a></div>
</section>

<section class="lp-section">
  <h2>Everything the pipeline covers</h2>
  <p class="lp-lede">One workspace, one provisioned stack, one REST API — ${totalEndpoints} endpoints across ${groupOrder.length} resource groups.</p>
  <div class="lp-features">
    <div class="lp-feature"><div class="lp-feature-title">Ingest</div><div class="lp-feature-desc">URL pull, direct upload, presigned/multipart upload, or a watch-folder.</div></div>
    <div class="lp-feature"><div class="lp-feature-title">Transcode</div><div class="lp-feature-desc">ABR ladder generation with an auto-scaling transcoder pool.</div></div>
    <div class="lp-feature"><div class="lp-feature-title">Package</div><div class="lp-feature-desc">HLS/DASH output, provisioned on demand on first use.</div></div>
    <div class="lp-feature"><div class="lp-feature-title">Search</div><div class="lp-feature-desc">Full-text and metadata search, filtered by tags and custom fields.</div></div>
    <div class="lp-feature"><div class="lp-feature-title">Collections</div><div class="lp-feature-desc">Named groups for organising assets across a library.</div></div>
    <div class="lp-feature"><div class="lp-feature-title">Webhooks</div><div class="lp-feature-desc">HTTP notifications on asset and job lifecycle events.</div></div>
    <div class="lp-feature"><div class="lp-feature-title">Delivery</div><div class="lp-feature-desc">Proxied playback URLs or a presigned source download.</div></div>
    <div class="lp-feature"><div class="lp-feature-title">Thumbnails &amp; clips</div><div class="lp-feature-desc">Poster frames at any timecode, and sub-segment clipping.</div></div>
  </div>
</section>

<section class="lp-cta-band">
  <h2>Your agent already knows how to call an API.</h2>
  <p>Point it at open-videocore and describe the outcome you want.</p>
  <div class="lp-cta-row">
    <a class="lp-cta-primary" href="docs.html">Read the docs &rarr;</a>
    <a class="lp-cta-secondary" href="installation.html">Install on OSC</a>
  </div>
</section>

<footer class="lp-footer">
  <a href="docs.html">Docs</a>&middot;
  <a href="agentic-examples.html">Agentic examples</a>&middot;
  <a href="https://github.com/Eyevinn/open-videocore" target="_blank" rel="noopener">GitHub</a>&middot;
  <a href="https://www.eyevinn.se" target="_blank" rel="noopener">Eyevinn Technology</a>
</footer>
<script>${JS}</script>
</body>
</html>
`;
}

writeFileSync(join(OUT_DIR, 'index.html'), landingShell());
pageIndex.push({
  fname: 'index.html',
  title: 'open-videocore',
  description: SITE_DESCRIPTION,
  section: 'Home',
  bodyHtml: '<h1>open-videocore</h1><p>Give your AI agent a video pipeline. See the docs and agentic examples for details.</p>'
});

// ===========================================================================
// 11. SEO / AEO artifacts: sitemap.xml, robots.txt, llms.txt, llms-full.txt
// ===========================================================================
// llms.txt / llms-full.txt follow the emerging llms.txt convention
// (https://llmstxt.org/) for making a site's content easy for an LLM or
// answer-engine crawler to fetch and read directly, without having to
// render HTML or navigate the sidebar — the same convention already used
// on Eyevinn's own osaas-landing-app site.

function decodeEntities(s: string): string {
  return s
    .replace(/&mdash;/g, '—')
    .replace(/&rarr;/g, '→')
    .replace(/&larr;/g, '←')
    .replace(/&middot;/g, '·')
    .replace(/&hellip;/g, '…')
    .replace(/&rsquo;/g, '’')
    .replace(/&nbsp;/g, ' ')
    // The Swedish letters, spelled as entities in the Search guide's accent-folding
    // sentence (issue #1406). Without these the plain-text export leaks the raw
    // `&aring;`/`&auml;`/`&ouml;` into a sentence that is *about* those letters.
    .replace(/&aring;/g, 'å')
    .replace(/&Aring;/g, 'Å')
    .replace(/&auml;/g, 'ä')
    .replace(/&Auml;/g, 'Ä')
    .replace(/&ouml;/g, 'ö')
    .replace(/&Ouml;/g, 'Ö')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// Rough but effective HTML -> plain text for the llms-full.txt export: this
// is rendered from our own generated markup (a known, limited tag set), not
// arbitrary third-party HTML, so a regex stripper is adequate here.
function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<div class="crumb">[\s\S]*?<\/div>/gi, ''); // breadcrumb, redundant in plain text
  s = s.replace(/<\/(h1|h2|h3|h4|p|li|div|article|section|tr)>/gi, '\n');
  // Table cells need a separator or a row collapses into one unreadable run
  // (e.g. "forcequerybooleanoptionalBlind override…" in the parameter tables).
  s = s.replace(/<\/(td|th)>/gi, ' | ');
  s = s.replace(/<li[^>]*>/gi, '- ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  s = s.replace(/\s*\|\s*\n/g, '\n');
  s = s.replace(/[ \t]+\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

// --- sitemap.xml ---
const sitemapEntries = pageIndex
  .map((p) => `  <url><loc>${canonicalUrl(p.fname)}</loc></url>`)
  .join('\n');
writeFileSync(
  join(OUT_DIR, 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemapEntries}\n</urlset>\n`
);

// --- robots.txt ---
writeFileSync(
  join(OUT_DIR, 'robots.txt'),
  `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`
);

// --- llms.txt (index) ---
const llmsSections = ['Guides', 'Agentic examples', 'Docs', 'API reference'];
const llmsBody = llmsSections
  .map((section) => {
    const pages = pageIndex.filter((p) => p.section === section && p.fname !== 'index.html');
    if (!pages.length) return '';
    const items = pages.map((p) => `- [${p.title}](${canonicalUrl(p.fname)}): ${p.description}`).join('\n');
    return `## ${section}\n\n${items}\n`;
  })
  .filter(Boolean)
  .join('\n');
writeFileSync(
  join(OUT_DIR, 'llms.txt'),
  `# open-videocore\n\n> ${SITE_DESCRIPTION}\n\n${llmsBody}\n[Full text of every page](${SITE_URL}/llms-full.txt)\n`
);

// --- llms-full.txt (concatenated plain-text content of every page) ---
const llmsFullBody = pageIndex
  .map((p) => `# ${p.title}\n\nURL: ${canonicalUrl(p.fname)}\n\n${htmlToText(p.bodyHtml)}`)
  .join('\n\n---\n\n');
writeFileSync(join(OUT_DIR, 'llms-full.txt'), `${llmsFullBody}\n`);

// ===========================================================================
// 12. Prune stale output (a resource group or guide that was removed)
// ===========================================================================

const expected = new Set([
  'index.html',
  'docs.html',
  'api-reference.html',
  'agentic-examples.html',
  ...STATIC_PAGES.map(([f]) => f),
  ...GUIDES.map((g) => g.slug + '.html'),
  ...groupOrder.map(fileForGroup)
]);
for (const fname of readdirSync(OUT_DIR)) {
  if (fname.endsWith('.html') && !expected.has(fname)) {
    console.log(`Removing stale generated page: ${fname}`);
    // Intentionally not auto-deleted to avoid surprises from a misconfigured
    // run; surface it instead so a human/CI decides.
    console.warn(`  -> not deleted automatically; remove public/docs/${fname} manually if it's no longer generated.`);
  }
}

console.log(`Docs generated: ${expected.size} pages, ${totalEndpoints} endpoints across ${groupOrder.length} groups.`);
