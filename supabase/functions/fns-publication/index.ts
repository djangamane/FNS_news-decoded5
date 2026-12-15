import { createHandler, createStore } from './publication.mjs';

const store = createStore({
  url: Deno.env.get('SUPABASE_URL'),
  readKey: Deno.env.get('SUPABASE_ANON_KEY'),
  writeKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
});
Deno.serve(createHandler({
  store,
  // Preview deployment is read-only until explicitly enabled after cutover review.
  ingestKey: Deno.env.get('FNS_INGEST_ENABLED') === 'true'
    ? Deno.env.get('BLOG_INGEST_API_KEY') : undefined,
  allowedOrigins: (Deno.env.get('FNS_ALLOWED_ORIGINS') ||
    'https://fnsnews.talk2keisha.com').split(',').map(x => x.trim()).filter(Boolean),
}));
