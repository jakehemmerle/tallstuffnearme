# Development with Nix

The repository flake pins Bun, Node, PostgreSQL 17 clients, Prisma's build engine,
and the JavaScript dependency closure. Run commands from the repository root:

```sh
nix develop
tsnm setup
export TALLSTUFF_ENV=dev
export TSNM_ENV_FILE=/run/tallshitnearme/app.env
tsnm db-status
tsnm dev
```

The VM profile already sets `TSNM_ENV_FILE` on `tallshitnearme-dev`. Database
commands load this trusted shell environment file when `DATABASE_URL` is unset
or empty. An explicit `DATABASE_URL` takes precedence. On another machine, supply
`DATABASE_URL` for a local `tallshit_dev` database through your secret manager.
Do not put passwords in shell arguments or commit `.env` files. Next serves the
development UI on port 3000 and the API on port 3001. For a remote browser, set
`TSNM_DEV_HOST` to the development VM's private hostname before `tsnm dev`.

`tsnm help` lists database inspection, migration, FAA seed, GeoJSON export,
benchmark and log commands. `tsnm seed PATH` imports missing FAA records from
state-specific `.dat` files in PATH. It accepts only local `tallshit_dev` or
`tallshit_test` databases and does not overwrite existing records. Production
migration restores the live database; it never seeds from the old bundled archive.

## Tests and package checks

Use a separate local database named `tallshit_test` with `TALLSTUFF_ENV=test`.
Set its `DATABASE_URL` privately, then run:

```sh
tsnm migrate
tsnm seed-fixtures
tsnm seed-fixtures
tsnm test
nix build .#default
```

The fixture operation is repeatable. Backend and CLI tests require the database.
The package builds the Next static export and API without network access during
its sandboxed build phase. Runtime settings and database credentials are supplied
when it starts. It serves the UI and API from one origin on port 3001.

For browser verification against that running package:

```sh
cd web
PLAYWRIGHT_REAL_API=1 PLAYWRIGHT_BASE_URL=http://127.0.0.1:3001 \
  bunx --no-install playwright test e2e/acceptance.spec.ts
```

`/ping` checks the process. `/readyz` returns success only when it can query an
existing FAA record. `HOST=127.0.0.1` restricts the API listener to loopback;
NixOS staging and production use this behind their Cloudflare Tunnels.

## Benchmarks

Both benchmarks replay the production usage measured from 30 days of request
logs and analytics (December 2026). The most requested real paths are
`GET /_next/static/*`, `GET /`, `POST /objects`, `POST /analytics` and
`GET /robots.txt`; most other requests are vulnerability scanners. 64% of
visitors use a phone. Searches always send `minHeight: 100` and `limit: 500`
with a center, spanning 0.05°, 0.13°, 0.6°, 3.9° and 16° of longitude at the
10th, 25th, 50th, 75th and 90th percentiles; 39% return the full 500 objects.

`tsnm benchmark [--iterations=N] [--base-url=URL] [--save] [--json]` measures
each of those paths, the scanner fallbacks, and `POST /objects` for the
initial map views and the production span percentiles. It reports latency,
bytes on the wire with a browser's `Accept-Encoding`, decoded bytes, and what a
repeat visit transfers under the response's caching headers. Static assets
are those a first visit loads, found from the document and the chunks it
references. Without `--base-url` it serves the app in-process on
`DATABASE_URL` and `./public`, and separates database time; with it, it
measures a running deployment including network and proxy time.

To hill-climb, prepare a disposable local target, record a baseline, then
rerun after each change:

```sh
nix develop
eval "$(scripts/benchmark-env.sh)"   # throwaway PostgreSQL with the bundled FAA data
tsnm benchmark --save                 # writes .bench/baseline-local.json
tsnm benchmark                        # deltas; exits 1 if any answer changed
scripts/benchmark-env.sh stop
```

The script links `web/out` to `./public`; rebuild with `tsnm build` after
frontend changes. Headline metrics are all lower-is-better. Each search result
set is fingerprinted by its object IDs and each path's status is recorded, so a
run whose answers differ from the baseline fails; resave the baseline only for
an intended behavior change. Timing changes under 10% or 0.5 ms are reported as noise (≈).

`bun scripts/benchmark-journeys.ts [--base-url=URL] [--runs=N] [--json]`, run
from `web/`, drives Chromium through the common journeys: a first and a repeat
visit on a phone, a first visit on a desktop, and locate-then-zoom-out from
Denver. Each step is timed until its last `/objects` result is rendered and the
basemap is idle, and reports on-wire bytes for the document, app assets,
`/objects`, the Carto basemap and other origins. Set
`PLAYWRIGHT_BROWSER_CHANNEL=chrome` to use an installed Chrome.
`--journey=NAME` runs only journeys whose `name (device)` label contains NAME,
e.g. `--journey="first-visit (mobile)"`. `--network=4g` emulates a phone on 4G
(150 ms per request, 9 Mbit/s down, 1.5 Mbit/s up); without it a local target
hides transfer time. Chromium's emulation adds latency per request and does not
model connection setup, so it cannot show the effect of preconnect hints.

Both send a `tsnm-benchmark-bot` User-Agent so production analytics count them
as likely bots; the journey benchmark also blocks `POST /analytics`.

## Existing database migration

The initial Prisma migration describes the existing production schema. For an
empty database, `tsnm migrate` creates it. After restoring an existing database,
compare its schema with `prisma/migrations/0_init/migration.sql`, then mark that
baseline as applied with `bunx --no-install --bun prisma migrate resolve --applied 0_init`.
Do not apply its CREATE statements over an existing schema. Future schema changes
must be committed migrations. `bun run db:reset` is restricted to a local
development or test database and destroys that database's contents.

## Agents and infrastructure

The project skill has one source at `.agents/skills/tallshitnearme/SKILL.md`.
Agent-specific discovery entries link there. Infrastructure, persistent disk
UUIDs, immutable application pins, secret recovery and backup commands are
documented in `~/nix-config/docs/tallshitnearme.md`.

Issues live in the workspace Beads instance (`~/ws/.beads`, label
`project:tallstuffnearme`); this repository has no Beads database of its own.
Migrated `tsnm-*` issues keep their old id as the external ref.
