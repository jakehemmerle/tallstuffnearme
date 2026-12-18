---
name: tallshitnearme
description: Develop, test, inspect and operate this Tallshitnearme checkout and its Nix-managed Incus environments.
---

# Tallshitnearme

Read `docs/development.md` for local commands. The repository flake owns the application, CLI and
development toolchain; `~/ws` owns the dev VM and both web containers.

Use `nix develop` and `tsnm help`. On the development VM, load the root-decrypted
environment from `/run/tallshitnearme/app.env` before running database commands.
Never print it. `tsnm db-status` reports the database identity and row count
without credentials. Development uses `tallshit_dev`; tests use `tallshit_test`.
Seed and reset commands reject remote hosts and non-development database names.

For verification, apply committed migrations to an empty test database, seed
fixtures twice, then run `tsnm test`. The browser acceptance test must run against
the packaged application with `PLAYWRIGHT_REAL_API=1`; mocked requests alone do
not verify the deployed database. `/readyz` requires an existing FAA record.

Inspect the live environment before deployment. Staging and production must use
the same accepted application store path. See `~/ws/docs/incus-web.md` for the web project, deployment metadata,
private volumes and local DuckDB analytics. Use `~/ws/docs/tallshitnearme.md`
for development. Staging and development disable product analytics.
