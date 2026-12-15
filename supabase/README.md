# FNS publication service source

Source recovered into version control on December 14, 2026. This service replaced
Render for newsletter ingest and reads in November. It is deployed in the existing
Keisha project, `clhkwlyrydkzxqeqosno`; this commit does not redeploy it.

- `functions/fns-publication/publication.mjs`: portable handler and PostgREST adapter.
- `functions/fns-publication/index.ts`: Deno entrypoint for a normal CLI deployment.
- `functions/fns-publication/deployed-index-20261125.ts`: exact single-file bundle
  read back from the dashboard deployment on November 25. SHA256:
  `7c03ba7012a941ab3c0e89c8acc779f6cb15a2cb84348bb1c093b63d315807a5`.
  This is historical deployment evidence, not a fresh export of production.

The dashboard editor originally dropped the imported module, so the verified live
deployment used the single-file bundle. The module and entrypoint remain the
maintainable source; preserve the bundle for reproduction and comparison.

Run `node --test tests/publication.test.mjs` from the repository root. Fourteen
tests cover authentication, exact retries, conflicts, concurrent inserts, input
validation, pagination, database errors and the browser reader contract. They use
mocked database responses, not live database writes.

The public feed is
https://clhkwlyrydkzxqeqosno.supabase.co/functions/v1/fns-publication/feed.
Publishing uses the adjacent `/ingest` route. `verify_jwt=false` permits public
reads; POST authenticates its own API key and requires `FNS_INGEST_ENABLED=true`.
Keys stay in Supabase/GitHub settings and are never source files.

Ingest inserts only missing dates. Identical retries succeed unchanged; different
content for an existing date returns HTTP 409 and requires correction review.
The public frontend and MAGA read this feed. Fresh article decoding runs in this
repository's Vercel API; remaining Render dependencies are separate work.
