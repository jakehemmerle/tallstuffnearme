// HTTP benchmark of the production request mix, built for hill climbing.
//
// It covers the five most requested real paths over 30 days of production
// logs (Nov–Dec 2026) plus the scanner probes that made up most remaining
// traffic:
//
//   GET /_next/static/*   2,001 requests  every asset a first visit loads
//   GET /                 1,409           the SPA document
//   POST /objects           904           map searches, production span mix
//   POST /analytics         325           client events
//   GET /robots.txt         288           crawlers
//   GET /wp-login.php …   most of the rest  vulnerability scanners
//
// Per path it reports latency, response bytes on the wire with browser
// Accept-Encoding, decoded bytes, and the bytes a repeat visit transfers given
// the response's caching headers. POST /objects also fingerprints each
// scenario's result set so an optimization cannot silently change answers.
//
//   tsnm benchmark [--iterations=N] [--base-url=URL] [--save] [--json]
//
// Without --base-url the app runs in-process on DATABASE_URL and serves the
// static export from ./public, and database time is split out. --save writes
// the run to .bench/baseline-<target>.json; later runs print deltas against it and exit
// non-zero when any result fingerprint or status code differs.
import { createHash } from 'crypto';
import { mkdir, readFile, writeFile } from 'fs/promises';
import path from 'path';
import { performance } from 'perf_hooks';
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'zlib';
import type { Server } from 'http';

const argValue = (name: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1];
const ITERATIONS = parseInt(argValue('iterations') ?? '20', 10);
const REMOTE_BASE_URL = argValue('base-url')?.replace(/\/$/, '');
const SAVE = process.argv.includes('--save');
const JSON_OUTPUT = process.argv.includes('--json');
const WARMUP = 3;
// One baseline per target: local data and a deployment's data answer differently.
const BASELINE_PATH = path.join(
  import.meta.dir, '..', '.bench',
  `baseline-${REMOTE_BASE_URL ? new URL(REMOTE_BASE_URL).host : 'local'}.json`,
);
// Production analytics classify this User-Agent as a likely bot.
const USER_AGENT = 'tsnm-benchmark-bot';
// What Chrome and Safari send.
const ACCEPT_ENCODING = 'gzip, deflate, br, zstd';
// Repeat visits within this age reuse the cached response without a request.
const REPEAT_VISIT_AGE_SECONDS = 24 * 60 * 60;

// --- /objects scenarios ---
// The client always sends minHeight 100, limit 500 and the map center. Search
// widths are longitude spans from 30 days of production analytics; phones (64%
// of visitors) set the aspect ratio. A view of `lonSpan` degrees on a phone
// covers lonSpan × (height / width) × cos(latitude) degrees of latitude.
const PHONE_ASPECT = 664 / 390;
const DENVER = { latitude: 39.74, longitude: -104.99 };
const PITTSBURGH = { latitude: 40.44, longitude: -79.99 };
// The map's initial view before a location is chosen (DEFAULT_CENTER, zoom 5).
const US_CENTER = { latitude: 39.8, longitude: -98.6 };

interface ObjectsScenario {
  name: string;
  center: { latitude: number; longitude: number };
  lonSpan: number;
  aspect?: number;
  limit?: number;
}

const objectsScenarios: ObjectsScenario[] = [
  { name: 'initial-view-phone',  center: US_CENTER,  lonSpan: 8.57 },
  { name: 'initial-view-desktop', center: US_CENTER, lonSpan: 28.12, aspect: 720 / 1280 },
  { name: 'locate-denver',       center: DENVER,     lonSpan: 0.01 },
  { name: 'denver-p10',          center: DENVER,     lonSpan: 0.049 },
  { name: 'denver-p25',          center: DENVER,     lonSpan: 0.131 },
  { name: 'denver-p50',          center: DENVER,     lonSpan: 0.612 },
  { name: 'denver-p75',          center: DENVER,     lonSpan: 3.939 },
  { name: 'denver-p90',          center: DENVER,     lonSpan: 16.06 },
  { name: 'pittsburgh-p50',      center: PITTSBURGH, lonSpan: 0.612 },
  // API maximum: the largest response the endpoint can produce.
  { name: 'denver-p90-limit2000', center: DENVER,    lonSpan: 16.06, limit: 2000 },
];

function objectsBody(s: ObjectsScenario) {
  const { latitude, longitude } = s.center;
  const latSpan = s.lonSpan * (s.aspect ?? PHONE_ASPECT) * Math.cos(latitude * Math.PI / 180);
  return {
    bounds: {
      sw: { latitude: latitude - latSpan / 2, longitude: longitude - s.lonSpan / 2 },
      ne: { latitude: latitude + latSpan / 2, longitude: longitude + s.lonSpan / 2 },
    },
    center: s.center,
    minHeight: 100,
    limit: s.limit ?? 500,
  };
}

// A client event as the web app sends it.
const ANALYTICS_BODY = {
  eventName: 'page_view',
  visitorId: 'benchmark-visitor',
  sessionId: 'benchmark-session',
  occurredAt: '2026-12-08T00:00:00.000Z',
  page: '/',
  referrer: '',
  payload: { url: 'https://tallshitnearme.com/', viewport: { width: 390, height: 664 } },
};

// Scanner probes: unknown GETs fall through to the SPA document, and POSTs to
// the same paths are rejected.
const SCANNER_GET = '/wp-admin/index.php';
const SCANNER_POST = '/wp-login.php';

// --- Measurement ---
interface Fetched {
  ms: number;
  status: number;
  wireBytes: number;
  bytes: Buffer;
  headers: Headers;
}

// Wire bytes are the body as transferred, before content decoding.
async function request(url: string, init: RequestInit = {}): Promise<Fetched> {
  const start = performance.now();
  const res = await fetch(url, {
    ...init,
    headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': ACCEPT_ENCODING, ...init.headers },
    decompress: false,
  });
  const wire = Buffer.from(await res.arrayBuffer());
  const ms = performance.now() - start;
  const encoding = res.headers.get('content-encoding');
  const decoders: Record<string, (b: Buffer) => Buffer> = {
    gzip: gunzipSync, br: brotliDecompressSync, deflate: inflateSync, zstd: zstdDecompressSync,
  };
  const bytes = encoding && decoders[encoding] ? decoders[encoding](wire) : wire;
  return { ms, status: res.status, wireBytes: wire.length, bytes, headers: res.headers };
}

interface RepeatVisit { bytes: number; requests: number; }

// What a repeat visit transfers for a response: nothing while it is fresh in
// the browser cache, otherwise a request, conditional when validators exist.
async function repeatVisit(url: string, first: Fetched, init: RequestInit = {}): Promise<RepeatVisit> {
  const cacheControl = first.headers.get('cache-control') ?? '';
  const maxAge = Number(/max-age=(\d+)/.exec(cacheControl)?.[1] ?? 0);
  if (/immutable/.test(cacheControl) || maxAge >= REPEAT_VISIT_AGE_SECONDS) return { bytes: 0, requests: 0 };
  if (/no-store/.test(cacheControl) || init.method === 'POST') return { bytes: first.wireBytes, requests: 1 };
  const conditional: Record<string, string> = {};
  const etag = first.headers.get('etag');
  const lastModified = first.headers.get('last-modified');
  if (etag) conditional['If-None-Match'] = etag;
  if (lastModified) conditional['If-Modified-Since'] = lastModified;
  const revalidated = await request(url, { ...init, headers: { ...init.headers, ...conditional } });
  return { bytes: revalidated.wireBytes, requests: 1 };
}

interface Stats { p50: number; p95: number; mean: number; }

function stats(values: number[]): Stats {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => {
    const idx = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(idx);
    return sorted[lo] + (sorted[Math.ceil(idx)] - sorted[lo]) * (idx - lo);
  };
  return { p50: at(50), p95: at(95), mean: sorted.reduce((s, v) => s + v, 0) / sorted.length };
}

interface PathResult {
  name: string;
  status: number;
  ms: Stats;
  dbMs?: Stats;
  wireBytes: number;
  bytes: number;
  repeat: RepeatVisit;
  encoding: string;
  cacheControl: string;
  features?: number;
  fingerprint?: string;
}

// Times one request repeatedly; sizes and caching come from the last response.
async function measure(name: string, url: string, init: RequestInit = {}): Promise<PathResult> {
  for (let i = 0; i < WARMUP; i++) await request(url, init);
  const times: number[] = [];
  const dbTimes: number[] = [];
  let last!: Fetched;
  for (let i = 0; i < ITERATIONS; i++) {
    dbTimeAccumulator = 0;
    last = await request(url, init);
    times.push(last.ms);
    dbTimes.push(dbTimeAccumulator);
  }
  return {
    name,
    status: last.status,
    ms: stats(times),
    dbMs: REMOTE_BASE_URL || dbTimes.every(t => t === 0) ? undefined : stats(dbTimes),
    wireBytes: last.wireBytes,
    bytes: last.bytes.length,
    repeat: await repeatVisit(url, last, init),
    encoding: last.headers.get('content-encoding') ?? 'identity',
    cacheControl: last.headers.get('cache-control') ?? '',
  };
}

// Every /_next/static asset a first visit loads: those the document references
// and, transitively, the chunks its scripts reference.
async function discoverAssets(): Promise<string[]> {
  const found = new Set<string>();
  const queue = [`${baseUrl}/`];
  const assetRef = /(?:\/_next\/|["'(]static\/)(?:static\/)?[\w~.\-/]+?\.(?:js|css|woff2)/g;
  while (queue.length) {
    const text = (await request(queue.shift()!)).bytes.toString('utf8');
    for (const match of text.matchAll(assetRef)) {
      const pathname = '/_next/static/' + match[0].replace(/^["'(]?\/?(_next\/)?(static\/)?/, '');
      if (found.has(pathname)) continue;
      found.add(pathname);
      if (/\.(js|css)$/.test(pathname)) queue.push(baseUrl + pathname);
    }
  }
  return [...found].sort();
}

interface AssetsResult {
  count: number;
  missing: string[];
  wireBytes: number;
  bytes: number;
  repeat: RepeatVisit;
  sequentialMs: number;
  cacheControl: string;
}

async function measureAssets(): Promise<AssetsResult> {
  const assets = await discoverAssets();
  const result: AssetsResult = {
    count: 0, missing: [], wireBytes: 0, bytes: 0, repeat: { bytes: 0, requests: 0 }, sequentialMs: 0, cacheControl: '',
  };
  for (const asset of assets) {
    const url = baseUrl + asset;
    const fetched = await request(url);
    if (fetched.status !== 200) {
      result.missing.push(asset);
      continue;
    }
    result.count += 1;
    result.wireBytes += fetched.wireBytes;
    result.bytes += fetched.bytes.length;
    result.sequentialMs += fetched.ms;
    const repeat = await repeatVisit(url, fetched);
    result.repeat.bytes += repeat.bytes;
    result.repeat.requests += repeat.requests;
    result.cacheControl = fetched.headers.get('cache-control') ?? '';
  }
  return result;
}

async function measureObjects(s: ObjectsScenario): Promise<PathResult> {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(objectsBody(s)),
  };
  const result = await measure(s.name, `${baseUrl}/objects`, init);
  const last = await request(`${baseUrl}/objects`, init);
  const body = JSON.parse(last.bytes.toString('utf8')) as {
    features?: Array<{ properties?: { OASNumber?: unknown; AGL?: unknown } }>;
  };
  const features = (body.features ?? []).map(f => ({ id: String(f.properties?.OASNumber), agl: Number(f.properties?.AGL) }));
  // The API returns the tallest `limit` objects (ORDER BY AGL DESC LIMIT n)
  // without a tiebreak, so a full page may hold any of the objects tied at its
  // lowest height. The fingerprint covers what every correct answer shares:
  // the objects strictly taller than that height, the height and the count.
  const full = features.length === (s.limit ?? 500);
  const floor = full ? Math.min(...features.map(f => f.agl)) : -Infinity;
  const fixedIds = features.filter(f => f.agl > floor).map(f => f.id).sort();
  const canonical = `${features.length}|${full ? floor : ''}|${fixedIds.join(',')}`;
  return {
    ...result,
    features: features.length,
    fingerprint: createHash('sha256').update(canonical).digest('hex').slice(0, 12),
  };
}

// --- Target ---
// Local mode serves the app in-process and wraps the Prisma query to time the
// database separately.
let baseUrl: string;
let server: Server | undefined;
let dbTimeAccumulator = 0;
let disconnect = async () => {};

async function startTarget(): Promise<void> {
  if (REMOTE_BASE_URL) {
    baseUrl = REMOTE_BASE_URL;
    return;
  }
  const [{ default: app }, { default: prisma }] = await Promise.all([import('./app'), import('./prisma')]);
  const delegate = prisma.fAAObject;
  const originalFindMany = delegate.findMany.bind(delegate);
  // findMany is generic over its arguments; the wrapper only forwards them.
  delegate.findMany = (async (...args: Parameters<typeof originalFindMany>) => {
    const start = performance.now();
    const result = await originalFindMany(...args);
    dbTimeAccumulator += performance.now() - start;
    return result;
  }) as unknown as typeof delegate.findMany;
  disconnect = () => prisma.$disconnect();
  const listening = Promise.withResolvers<void>();
  const listener = app.listen(0, '127.0.0.1', () => {
    const addr = listener.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    listening.resolve();
  });
  server = listener;
  await listening.promise;
}

async function stopTarget(): Promise<void> {
  if (server) {
    const closed = Promise.withResolvers<void>();
    server.close((err) => (err ? closed.reject(err) : closed.resolve()));
    await closed.promise;
  }
  await disconnect();
}

// --- Report ---
interface Run {
  target: string;
  iterations: number;
  headline: Record<string, number>;
  assets: AssetsResult;
  paths: PathResult[];
  objects: PathResult[];
}

// Lower is better for every headline metric.
function headline(assets: AssetsResult, paths: PathResult[], objects: PathResult[]): Record<string, number> {
  const doc = paths.find(p => p.name === 'GET /')!;
  const mean = (values: number[]) => values.reduce((s, v) => s + v, 0) / values.length;
  const initial = objects.find(o => o.name === 'initial-view-phone')!;
  return {
    'first visit KiB (document + assets + initial search)':
      (doc.wireBytes + assets.wireBytes + initial.wireBytes) / 1024,
    'first visit requests': 2 + assets.count,
    'repeat visit KiB (document + assets + initial search)':
      (doc.repeat.bytes + assets.repeat.bytes + initial.repeat.bytes) / 1024,
    'repeat visit requests (incl. revalidations)': doc.repeat.requests + assets.repeat.requests + initial.repeat.requests,
    'search mix p50 ms (mean over scenarios)': mean(objects.map(o => o.ms.p50)),
    'search mix p95 ms (mean over scenarios)': mean(objects.map(o => o.ms.p95)),
    'search mix KiB (mean over scenarios)': mean(objects.map(o => o.wireBytes)) / 1024,
    'GET / p50 ms': doc.ms.p50,
  };
}

const kib = (b: number) => (b / 1024).toFixed(1);

function delta(current: number, previous: number | undefined, timing: boolean): string {
  if (previous === undefined) return '';
  if (previous === 0) return current === 0 ? '  =' : '  new';
  const pct = ((current - previous) / previous) * 100;
  // Identical local runs move timings by up to ~10%, and by tenths of a
  // millisecond on sub-millisecond paths.
  const noise = timing ? Math.abs(pct) < 10 || Math.abs(current - previous) < 0.5 : Math.abs(pct) < 0.5;
  if (noise) return '  ≈';
  return `  ${pct < 0 ? '▼' : '▲'}${Math.abs(pct).toFixed(1)}%`;
}

function printRun(run: Run, baseline: Run | undefined) {
  const prior = <T extends { name: string }>(list: T[] | undefined, name: string) => list?.find(x => x.name === name);
  console.log(`Benchmark against ${run.target}: ${WARMUP} warmup + ${run.iterations} timed requests per path`);
  console.log(baseline ? `Deltas against ${path.relative(process.cwd(), BASELINE_PATH)} (▼ better)\n` : '\n');

  console.log('Headline (lower is better)');
  for (const [name, value] of Object.entries(run.headline)) {
    console.log(`  ${name.padEnd(56)}${value.toFixed(1).padStart(10)}${delta(value, baseline?.headline[name], name.includes('ms'))}`);
  }

  const a = run.assets;
  console.log(`\nGET /_next/static/*  ${a.count} assets  wire ${kib(a.wireBytes)} KiB  decoded ${kib(a.bytes)} KiB  ` +
    `repeat ${kib(a.repeat.bytes)} KiB in ${a.repeat.requests} requests  sequential ${a.sequentialMs.toFixed(0)} ms  ` +
    `cache-control "${a.cacheControl}"` +
    (a.missing.length ? `\n  ⚠ ${a.missing.length} referenced assets not 200: ${a.missing.slice(0, 5).join(' ')}` : ''));

  const header = (first: string) =>
    first.padEnd(24) + 'Status'.padStart(7) + 'p50 ms'.padStart(9) + 'p95 ms'.padStart(9) + 'DB p50'.padStart(8) +
    'Wire KiB'.padStart(10) + 'Decoded'.padStart(10) + 'Repeat'.padStart(8) + 'Enc'.padStart(10);
  const row = (r: PathResult, before: PathResult | undefined) =>
    r.name.padEnd(24) + String(r.status).padStart(7) + r.ms.p50.toFixed(1).padStart(9) + r.ms.p95.toFixed(1).padStart(9) +
    (r.dbMs ? r.dbMs.p50.toFixed(1) : '').padStart(8) + kib(r.wireBytes).padStart(10) + kib(r.bytes).padStart(10) +
    kib(r.repeat.bytes).padStart(8) + r.encoding.padStart(10) +
    delta(r.ms.p50, before?.ms.p50, true) + delta(r.wireBytes, before?.wireBytes, false);

  console.log('\n' + header('Path'));
  for (const r of run.paths) console.log(row(r, prior(baseline?.paths, r.name)));
  console.log('\n' + header('POST /objects') + 'Objects'.padStart(9) + '  Result');
  for (const r of run.objects) {
    const before = prior(baseline?.objects, r.name);
    const same = !before ? '' : before.fingerprint === r.fingerprint ? '  same' : '  ✗ CHANGED';
    console.log(row(r, before) + String(r.features).padStart(9) + `  ${r.fingerprint}${same}`);
  }
}

// Differences in what the server answers, as opposed to how fast or how big.
function behaviorChanges(run: Run, baseline: Run): string[] {
  const changes: string[] = [];
  for (const r of [...run.paths, ...run.objects]) {
    const before = [...baseline.paths, ...baseline.objects].find(b => b.name === r.name);
    if (!before) continue;
    if (before.status !== r.status) changes.push(`${r.name}: status ${before.status} → ${r.status}`);
    if (before.fingerprint !== r.fingerprint) changes.push(`${r.name}: result set ${before.fingerprint} → ${r.fingerprint}`);
  }
  return changes;
}

async function main() {
  await startTarget();
  let run: Run;
  try {
    const assets = await measureAssets();
    const paths = [
      await measure('GET /', `${baseUrl}/`),
      await measure('POST /analytics', `${baseUrl}/analytics`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ANALYTICS_BODY),
      }),
      await measure('GET /robots.txt', `${baseUrl}/robots.txt`),
      await measure(`GET ${SCANNER_GET}`, baseUrl + SCANNER_GET),
      await measure(`POST ${SCANNER_POST}`, baseUrl + SCANNER_POST, { method: 'POST', body: 'log=admin&pwd=admin' }),
    ];
    const objects = [];
    for (const s of objectsScenarios) objects.push(await measureObjects(s));
    run = {
      target: REMOTE_BASE_URL ?? 'in-process app',
      iterations: ITERATIONS,
      headline: headline(assets, paths, objects),
      assets,
      paths,
      objects,
    };
  } finally {
    await stopTarget();
  }

  const baseline = await readFile(BASELINE_PATH, 'utf8').then(t => JSON.parse(t) as Run).catch(() => undefined);
  if (JSON_OUTPUT) console.log(JSON.stringify(run, null, 2));
  else printRun(run, SAVE ? undefined : baseline);

  if (SAVE) {
    await mkdir(path.dirname(BASELINE_PATH), { recursive: true });
    await writeFile(BASELINE_PATH, JSON.stringify(run, null, 2) + '\n');
    console.error(`\nSaved baseline to ${BASELINE_PATH}`);
    return;
  }
  const changes = baseline ? behaviorChanges(run, baseline) : [];
  if (changes.length) {
    console.error(`\n✗ Behavior differs from the baseline:\n  ${changes.join('\n  ')}`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
