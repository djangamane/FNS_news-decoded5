// fns-publication single-file bundle: publication.mjs (tested module) + entrypoint.
// Portable Web APIs only: Node tests exercise the same handler deployed to Deno.
const MAX_BYTES = 512 * 1024;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const fields = ['source_id', 'title', 'newsletter', 'related_articles', 'published_at'];
class InputError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function validDay(s) {
  return typeof s === 'string' && DATE.test(s) &&
    Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
}
function validateRow(row) {
  if (!row || !validDay(row.source_id) || typeof row.title !== 'string' ||
      typeof row.newsletter !== 'string' || !row.newsletter.trim() ||
      typeof row.published_at !== 'string' || !Number.isFinite(Date.parse(row.published_at)) ||
      new Date(row.published_at).toISOString().slice(0, 10) !== row.source_id ||
      (row.related_articles != null && typeof row.related_articles !== 'string')) {
    throw new Error('Invalid database response');
  }
  return row;
}
const entry = row => ({id: row.source_id, title: row.title, newsletter: row.newsletter,
  relatedArticles: row.related_articles ?? undefined, publishedAt: new Date(row.published_at).toISOString()});
const same = (a, b) => fields.every(k => k === 'published_at'
  ? Date.parse(a[k]) === Date.parse(b[k]) : (a[k] ?? null) === (b[k] ?? null));

async function bodyJSON(request) {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
    throw new InputError(415, 'application/json required');
  if (Number(request.headers.get('content-length')) > MAX_BYTES)
    throw new InputError(413, 'Payload too large');
  const reader = request.body?.getReader();
  if (!reader) throw new InputError(400, 'JSON body required');
  const chunks = []; let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); throw new InputError(413, 'Payload too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { throw new InputError(400, 'Invalid JSON'); }
}
async function keyMatches(given, expected) {
  if (!given || !expected) return false;
  const digest = text => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  const aa = new Uint8Array(a), bb = new Uint8Array(b); let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa[i] ^ bb[i];
  return diff === 0;
}
function integer(value, fallback, max) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max)
    throw new InputError(400, 'Invalid pagination');
  return Number(value);
}
/** @param {{store: {list: Function, insertIfAbsent: Function, get: Function}, ingestKey?: string, allowedOrigins?: string[], now?: () => Date}} options */
export function createHandler({store, ingestKey, allowedOrigins = [], now = () => new Date()}) {
  return async request => {
    const origin = request.headers.get('origin');
    const headers = {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'vary': 'Origin', 'x-content-type-options': 'nosniff'};
    const reply = (status, body) => new Response(JSON.stringify(body), {status, headers});
    if (origin && !allowedOrigins.includes(origin)) return reply(403, {success:false,error:'Origin not allowed'});
    if (origin) headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
    headers['access-control-allow-headers'] = 'content-type, x-api-key, apikey, authorization';
    const path = new URL(request.url).pathname.replace(/^\/functions\/v1/, '').replace(/\/$/, '');
    const feed = path === '/fns-publication' || path === '/fns-publication/feed';
    const ingest = path === '/fns-publication/ingest';
    if (!feed && !ingest) return reply(404,{success:false,error:'Not found'});
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers});
    try {
      if (feed && request.method === 'GET') {
        const query = new URL(request.url).searchParams;
        const limit = integer(query.get('limit'),50,500);
        const offset = integer(query.get('offset'),0,1000000);
        if (limit < 1) throw new InputError(400,'limit must be positive');
        const rows = await store.list(limit + 1, offset);
        if (!Array.isArray(rows) || rows.length > limit + 1) throw new Error('Invalid database response');
        rows.forEach(validateRow);
        if (new Set(rows.map(r=>r.source_id)).size !== rows.length) throw new Error('Duplicate database rows');
        const entries = rows.slice(0,limit).map(entry);
        const staleDays = entries.length ? Math.floor((now().getTime()-Date.parse(entries[0].publishedAt))/86400000) : null;
        return reply(200,{success:true,count:entries.length,source:'database',staleDays,entries,
          pagination:{limit,offset,hasMore:rows.length>limit,nextOffset:rows.length>limit?offset+limit:null}});
      }
      if (ingest && request.method === 'POST') {
        if (!ingestKey) throw new InputError(503,'Ingest is not configured');
        if (!await keyMatches(request.headers.get('x-api-key'),ingestKey)) throw new InputError(401,'Invalid API key');
        const data = await bodyJSON(request);
        if (!data || !validDay(data.date) || typeof data.newsletter !== 'string' || !data.newsletter.trim() ||
            (data.articles != null && typeof data.articles !== 'string')) throw new InputError(400,'Invalid date, newsletter or articles');
        if (data.date > now().toISOString().slice(0,10)) throw new InputError(400,'Future issue date');
        const row = {source_id:data.date,title:data.newsletter.split(/\r?\n/).map(s=>s.trim()).find(Boolean).slice(0,200),
          newsletter:data.newsletter,related_articles:data.articles ?? null,published_at:data.date+'T00:00:00.000Z'};
        // Atomic INSERT ON CONFLICT DO NOTHING, then verify. Never rewrite an existing issue.
        const inserted = await store.insertIfAbsent(row);
        if (!Array.isArray(inserted) || inserted.length>1) throw new Error('Invalid insert response');
        const saved = inserted.length ? inserted[0] : await store.get(row.source_id);
        validateRow(saved);
        if (!same(saved,row)) throw new InputError(409,'Existing issue differs; explicit correction review required');
        return reply(inserted.length?201:200,{success:true,entry:entry(saved),unchanged:!inserted.length});
      }
      return reply(405,{success:false,error:'Method not allowed'});
    } catch (error) {
      return reply(error instanceof InputError?error.status:502,{success:false,
        error:error instanceof InputError?error.message:'Database operation failed; publication not confirmed'});
    }
  };
}

export function createStore({url, readKey, writeKey, fetchImpl = fetch}) {
  async function call(query, write = false, body) {
    const key = write ? writeKey : readKey;
    if (!url || !key || !url.startsWith('https://')) throw new Error('Database configuration missing');
    const headers = {'apikey':key,'Authorization':`Bearer ${key}`,'Accept':'application/json'};
    if (write) Object.assign(headers,{'Content-Type':'application/json',
      'Prefer':'resolution=ignore-duplicates,return=representation'});
    const response = await fetchImpl(`${url.replace(/\/$/,'')}/rest/v1/newsletter_drafts?${query}`,{
      method:write?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error('Database request failed');
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Invalid database response');
    return rows;
  }
  const select = fields.join(',');
  return {
    list:(limit,offset)=>call(new URLSearchParams({select,order:'published_at.desc,source_id.desc',limit:String(limit),offset:String(offset)})),
    insertIfAbsent:row=>call(new URLSearchParams({on_conflict:'source_id',select}),true,row),
    get:async id=>{
      const rows = await call(new URLSearchParams({select,source_id:`eq.${id}`,limit:'2'}));
      if (rows.length!==1) throw new Error('Stored issue not found'); return rows[0];
    },
  };
}

// ---- entrypoint (from index.ts) ----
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
