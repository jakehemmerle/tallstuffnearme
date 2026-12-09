// End-to-end benchmark of the most common production user journeys.
//
// Journeys and their parameters come from production request logs and
// analytics: 64% of visitors use a phone, almost every session is
// "open / → map loads → locate or pan → POST /objects", and the median search
// spans 0.6° of longitude while a quarter span 4° or more and hit the
// 500-object limit.
//
// Usage (from web/):
//   bun scripts/benchmark-journeys.ts [--base-url=URL] [--runs=N] [--json]
//     [--journey=NAME] [--network=4g]
//
// --journey runs only the journeys whose "name (device)" label contains NAME.
// --network=4g emulates a phone on 4G for every request, the basemap's too:
// 150 ms round trip, 9 Mbit/s down, 1.5 Mbit/s up. Without it requests to the
// local app take microseconds, hiding transfer time.
//
// Timing is wall-clock from navigation or user action. Transfer is the encoded
// on-wire size (headers + body) Chromium reports for each finished request,
// grouped by origin and resource class. Requests send a User-Agent marked as a
// benchmark bot so production analytics classify them as isLikelyBot, and
// POST /analytics is blocked so no client events are recorded.
import { chromium, devices, type Browser, type Page, type Request, type Response } from "@playwright/test";

const args = new Map(
  process.argv.slice(2).map((arg) => {
    const [key, value = "true"] = arg.replace(/^--/, "").split("=");
    return [key, value] as const;
  })
);
const BASE_URL = (args.get("base-url") ?? "http://127.0.0.1:3001").replace(/\/$/, "");
const RUNS = Number.parseInt(args.get("runs") ?? "3", 10);
const JSON_OUTPUT = args.has("json");
const JOURNEY_FILTER = args.get("journey");
// Chromium's emulated conditions; latency is added to each request.
const NETWORKS = {
  "4g": { latency: 150, downloadThroughput: (9_000_000 / 8), uploadThroughput: (1_500_000 / 8) },
} as const;
const NETWORK = args.has("network") ? NETWORKS[args.get("network") as keyof typeof NETWORKS] : undefined;
if (args.has("network") && !NETWORK) throw new Error(`unknown --network; one of ${Object.keys(NETWORKS).join(", ")}`);
const BENCH_UA_SUFFIX = " tsnm-benchmark-bot";

// The most-searched metro in the last 30 days.
const DENVER = { latitude: 39.74, longitude: -104.99, accuracy: 50 };
const ZOOM_OUT_STEPS = 6;

type Category = "document" | "app" | "objects" | "basemap" | "other";

interface Transfer {
  requests: number;
  bytes: Record<Category, number>;
}

interface StepResult {
  ms: number;
  objects: number;
  // POST /objects calls the step made, and the longitude span of the last one.
  searches: number;
  spanDeg: number;
  transfer: Transfer;
}

interface Journey {
  name: string;
  device: "mobile" | "desktop";
  run: (page: Page, meter: Meter) => Promise<Record<string, StepResult>>;
}

function categorize(request: Request): Category {
  const url = new URL(request.url());
  if (url.origin !== new URL(BASE_URL).origin) {
    return /carto|maplibre|basemap/i.test(url.hostname) ? "basemap" : "other";
  }
  if (url.pathname === "/objects") return "objects";
  if (request.resourceType() === "document") return "document";
  return "app";
}

// Accumulates on-wire bytes of finished requests since the last reset.
class Meter {
  private current!: Transfer;
  private pending = new Set<Promise<void>>();

  constructor(page: Page) {
    this.reset();
    page.on("requestfinished", (request) => {
      const measured = request
        .sizes()
        .then((sizes) => {
          const category = categorize(request);
          this.current.requests += 1;
          this.current.bytes[category] +=
            sizes.requestHeadersSize + sizes.requestBodySize + sizes.responseHeadersSize + sizes.responseBodySize;
        })
        .catch(() => undefined)
        .finally(() => this.pending.delete(measured));
      this.pending.add(measured);
    });
  }

  reset() {
    this.current = { requests: 0, bytes: { document: 0, app: 0, objects: 0, basemap: 0, other: 0 } };
  }

  async take(): Promise<Transfer> {
    await Promise.all(this.pending);
    const taken = this.current;
    this.reset();
    return taken;
  }
}

// Times an action from start until its last POST /objects result is rendered
// in the count badge and the basemap has fetched tiles for the new viewport.
async function timedStep(page: Page, meter: Meter, action: () => Promise<unknown>): Promise<StepResult> {
  meter.reset();
  const responses: Response[] = [];
  const collect = (r: Response) => {
    if (r.url().endsWith("/objects") && r.request().method() === "POST" && r.ok()) responses.push(r);
  };
  page.on("response", collect);
  const started = performance.now();
  try {
    await action();
    const deadline = performance.now() + 60_000;
    while (responses.length === 0 && performance.now() < deadline) await page.waitForTimeout(50);
    if (responses.length === 0) throw new Error("no POST /objects response within 60 s");
    // Covers the 300 ms fetch debounce after the last map move.
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
    const last = responses.at(-1)!;
    const { bounds } = last.request().postDataJSON() as { bounds: { sw: { longitude: number }; ne: { longitude: number } } };
    const body = (await last.json()) as { features?: unknown[] };
    const objects = body.features?.length ?? 0;
    await page
      .getByTestId("object-count")
      .filter({ hasText: new RegExp(`^${objects} objects$`) })
      .waitFor({ timeout: 15_000 });
    const ms = performance.now() - started;
    return {
      ms,
      objects,
      searches: responses.length,
      spanDeg: Math.abs(bounds.ne.longitude - bounds.sw.longitude),
      transfer: await meter.take(),
    };
  } finally {
    page.off("response", collect);
  }
}

// The step itself waits for rendered objects and network idle; the window load
// event can stall behind long-lived basemap requests.
const landing = (page: Page, meter: Meter) =>
  timedStep(page, meter, () => page.goto(BASE_URL + "/", { waitUntil: "commit" }));

const journeys: Journey[] = [
  {
    name: "first-visit",
    device: "mobile",
    run: async (page, meter) => ({ "load /": await landing(page, meter) }),
  },
  {
    name: "first-visit",
    device: "desktop",
    run: async (page, meter) => ({ "load /": await landing(page, meter) }),
  },
  {
    name: "repeat-visit",
    device: "mobile",
    run: async (page, meter) => {
      await landing(page, meter);
      return { "reload /": await timedStep(page, meter, () => page.reload({ waitUntil: "commit" })) };
    },
  },
  {
    name: "locate-and-zoom-out",
    device: "mobile",
    run: async (page, meter) => {
      const load = await landing(page, meter);
      const locate = await timedStep(page, meter, () =>
        page.getByRole("button", { name: "Find my location" }).click()
      );
      // Zooming out step by step, as users browse, until the view spans the
      // several degrees where a quarter of production searches hit the
      // 500-object limit. Each pause outlasts the zoom animation.
      const zoomOut = await timedStep(page, meter, async () => {
        const button = page.getByRole("button", { name: "Zoom out" });
        for (let i = 0; i < ZOOM_OUT_STEPS; i++) {
          await button.click();
          await page.waitForTimeout(700);
        }
      });
      return { "load /": load, "locate (Denver)": locate, [`zoom out ×${ZOOM_OUT_STEPS}`]: zoomOut };
    },
  },
];

async function runJourney(browser: Browser, journey: Journey) {
  const descriptor = journey.device === "mobile" ? devices["iPhone 13"] : devices["Desktop Chrome"];
  const context = await browser.newContext({
    ...descriptor,
    // At a Pixel 5's 2.75× pixel ratio, Chromium's emulated WebGL basemap took
    // 10–20 s to fire the load event that gates the first /objects request,
    // while real phones reach their first search in a median 3.2 s. Phones
    // therefore render at 2×.
    deviceScaleFactor: Math.min(descriptor.deviceScaleFactor, 2),
    userAgent: descriptor.userAgent + BENCH_UA_SUFFIX,
    geolocation: DENVER,
    permissions: ["geolocation"],
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  // Blocked at the network layer: Playwright routing would disable the HTTP
  // cache, making repeat visits refetch every asset.
  await cdp.send("Network.setBlockedURLs", { urls: ["*/analytics"] });
  if (NETWORK) await cdp.send("Network.emulateNetworkConditions", { offline: false, ...NETWORK });
  const meter = new Meter(page);
  try {
    return await journey.run(page, meter);
  } finally {
    await context.close();
  }
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const kb = (bytes: number) => (bytes / 1024).toFixed(0).padStart(8);

async function main() {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const rows: Array<{ journey: string; step: string; runs: StepResult[] }> = [];
  try {
    for (const journey of journeys) {
      const label = `${journey.name} (${journey.device})`;
      if (JOURNEY_FILTER && !label.includes(JOURNEY_FILTER)) continue;
      const runs: Array<Record<string, StepResult>> = [];
      for (let i = 0; i < RUNS; i++) runs.push(await runJourney(browser, journey));
      for (const step of Object.keys(runs[0])) rows.push({ journey: label, step, runs: runs.map((run) => run[step]) });
    }
  } finally {
    await browser.close();
  }

  const summary = rows.map(({ journey, step, runs }) => ({
    journey,
    step,
    medianMs: Math.round(median(runs.map((r) => r.ms))),
    maxMs: Math.round(Math.max(...runs.map((r) => r.ms))),
    objects: median(runs.map((r) => r.objects)),
    searches: median(runs.map((r) => r.searches)),
    spanDeg: median(runs.map((r) => r.spanDeg)),
    requests: median(runs.map((r) => r.transfer.requests)),
    bytes: Object.fromEntries(
      (Object.keys(runs[0].transfer.bytes) as Category[]).map((c) => [c, median(runs.map((r) => r.transfer.bytes[c]))])
    ) as Record<Category, number>,
  }));

  if (JSON_OUTPUT) {
    console.log(JSON.stringify({ baseUrl: BASE_URL, runs: RUNS, results: summary }, null, 2));
    return;
  }

  console.log(`Journey benchmark against ${BASE_URL}, median of ${RUNS} runs (KiB on the wire)\n`);
  console.log(
    "Journey".padEnd(32) + "Step".padEnd(18) + "p50 ms".padStart(8) + "max ms".padStart(8) + "Span°".padStart(8) +
      "Search".padStart(7) + "Objects".padStart(8) + "Reqs".padStart(6) + "Total".padStart(8) + "Doc".padStart(8) +
      "App".padStart(8) + "Objects".padStart(8) + "Basemap".padStart(8) + "Other".padStart(8)
  );
  for (const row of summary) {
    const total = Object.values(row.bytes).reduce((sum, b) => sum + b, 0);
    console.log(
      row.journey.padEnd(32) + row.step.padEnd(18) + String(row.medianMs).padStart(8) + String(row.maxMs).padStart(8) +
        row.spanDeg.toFixed(2).padStart(8) + String(row.searches).padStart(7) + String(row.objects).padStart(8) +
        String(row.requests).padStart(6) + kb(total) + kb(row.bytes.document) + kb(row.bytes.app) +
        kb(row.bytes.objects) + kb(row.bytes.basemap) + kb(row.bytes.other)
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
