import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler,createStore} from '../supabase/functions/fns-publication/publication.mjs';
import {fetchPublicationFeed} from '../src/services/publicationFeed.mjs';
const key='fixture-key-not-a-credential';
const payload={date:'2026-11-24',newsletter:'Issue title\nSubstantive fixture content',articles:'https://example.org/article'};
const row={source_id:payload.date,title:'Issue title',newsletter:payload.newsletter,related_articles:payload.articles,published_at:'2026-11-24T00:00:00Z'};
function setup(overrides={}) {
  const rows=new Map();let writes=0;
  const store={list:async(n,o)=>[...rows.values()].sort((a,b)=>b.source_id.localeCompare(a.source_id)).slice(o,o+n),
    insertIfAbsent:async r=>{writes++;if(rows.has(r.source_id))return [];rows.set(r.source_id,r);return [r];},
    get:async id=>rows.get(id),...overrides};
  return {rows,get writes(){return writes;},handle:createHandler({store,ingestKey:key,
    allowedOrigins:['https://fnsnews.talk2keisha.com'],now:()=>new Date('2026-11-25T12:00:00Z')})};
}
const post=(body=payload,headers={})=>new Request('https://example.org/functions/v1/fns-publication/ingest',{
  method:'POST',headers:{'content-type':'application/json','x-api-key':key,...headers},body:typeof body==='string'?body:JSON.stringify(body)});
test('intake returns legacy entry, repeated identical delivery preserves the row',async()=>{
  const s=setup();assert.equal((await s.handle(post())).status,201);
  const original=s.rows.get(payload.date);const response=await s.handle(post());
  assert.equal(response.status,200);assert.equal((await response.json()).unchanged,true);
  assert.equal(s.rows.size,1);assert.equal(s.rows.get(payload.date),original);
});
test('different content for existing date cannot overwrite it',async()=>{
  const s=setup();s.rows.set(payload.date,row);
  assert.equal((await s.handle(post({...payload,newsletter:'Changed'}))).status,409);
  assert.deepEqual(s.rows.get(payload.date),row);
});
test('concurrent same-date deliveries create one row',async()=>{
  const s=setup();const responses=await Promise.all([s.handle(post()),s.handle(post())]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,201]);assert.equal(s.rows.size,1);
});
test('missing and invalid authentication cannot write',async()=>{
  for(const candidate of ['', 'bad']) {const s=setup();assert.equal((await s.handle(post(payload,{'x-api-key':candidate}))).status,401);assert.equal(s.writes,0);}
  const h=createHandler({store:{}});assert.equal((await h(post())).status,503);
});
test('malformed input, impossible/future date and oversized streaming body cannot write',async()=>{
  for(const body of ['{',null,{...payload,date:'2026-02-30'},{...payload,date:'2026-12-01'},
    {...payload,date:'2026-11-24T03:00:00Z'},{...payload,newsletter:''},{...payload,articles:{}},
    {...payload,newsletter:'x'.repeat(524289)}]) {
    const s=setup();const response=await s.handle(post(body));assert.ok([400,413].includes(response.status));assert.equal(s.writes,0);
  }
});
test('feed schema, pagination and freshness are explicit',async()=>{
  const s=setup();s.rows.set(row.source_id,row);s.rows.set('2026-11-23',{...row,source_id:'2026-11-23',published_at:'2026-11-23T00:00:00Z'});
  const response=await s.handle(new Request('https://example.org/fns-publication/feed?limit=1'));
  const body=await response.json();assert.equal(body.count,1);assert.equal(body.staleDays,1);
  assert.equal(body.entries[0].id,'2026-11-24');assert.equal(body.pagination.nextOffset,1);
  const next=await (await s.handle(new Request('https://example.org/fns-publication/feed?limit=1&offset=1'))).json();
  assert.equal(next.entries[0].id,'2026-11-23');assert.equal(next.pagination.hasMore,false);
});
test('empty feed is explicit and invalid pagination refused',async()=>{
  const s=setup();const body=await (await s.handle(new Request('https://example.org/fns-publication/feed'))).json();
  assert.deepEqual(body.entries,[]);assert.equal(body.staleDays,null);
  for(const query of ['limit=0','limit=501','offset=-1','limit=abc']) assert.equal((await s.handle(new Request('https://example.org/fns-publication/feed?'+query))).status,400);
  assert.equal((await s.handle(new Request('https://example.org/fns-publication/feed?limit=400'))).status,200);
});
test('database errors and malformed success bodies never become an empty feed',async()=>{
  for(const value of [{},[{}],null,[row,row]]) {
    const s=setup({list:async()=>value});assert.equal((await s.handle(new Request('https://example.org/fns-publication/feed'))).status,502);assert.equal(s.writes,0);
  }
  const s=setup({list:async()=>{throw new Error('secret internal detail');}});
  const r=await s.handle(new Request('https://example.org/fns-publication/feed'));assert.equal(r.status,502);assert.ok(!(await r.text()).includes('secret internal'));
});
test('invalid insert response cannot report success or trigger a second write',async()=>{
  for(const value of [{},[{}],null]) {
    let writes=0;const s=setup({insertIfAbsent:async()=>{writes++;return value;}});
    assert.equal((await s.handle(post())).status,502);assert.equal(writes,1);
  }
});
test('routing and CORS use the exact function path and explicit origins',async()=>{
  const s=setup();assert.equal((await s.handle(new Request('https://example.org/wrong/feed'))).status,404);
  assert.equal((await s.handle(post(payload,{origin:'https://evil.example'}))).status,403);assert.equal(s.writes,0);
  const r=await s.handle(new Request('https://example.org/fns-publication/ingest',{method:'OPTIONS',headers:{origin:'https://fnsnews.talk2keisha.com'}}));
  assert.equal(r.status,204);assert.equal(r.headers.get('access-control-allow-origin'),'https://fnsnews.talk2keisha.com');
});
test('REST adapter separates read and write credentials and uses atomic ignore-duplicates',async()=>{
  const calls=[];const store=createStore({url:'https://fixture.supabase.co',readKey:'fixture-read',writeKey:'fixture-write',
    fetchImpl:async(url,options)=>{calls.push({url,options});return Response.json([row]);}});
  await store.list(51,0);await store.insertIfAbsent(row);await store.get(row.source_id);
  assert.equal(calls[0].options.headers.apikey,'fixture-read');assert.equal(calls[1].options.headers.apikey,'fixture-write');
  assert.equal(calls[1].options.headers.Prefer,'resolution=ignore-duplicates,return=representation');
  assert.equal(new URL(calls[1].url).searchParams.get('on_conflict'),'source_id');
  assert.equal(calls[2].options.headers.apikey,'fixture-read');
});
test('REST non-2xx and invalid JSON shape throw',async()=>{
  for(const response of [Response.json({}, {status:503}),Response.json({})]) {
    const store=createStore({url:'https://fixture.supabase.co',readKey:'fixture-read',fetchImpl:async()=>response});
    await assert.rejects(()=>store.list(51,0));
  }
});
test('browser reader accepts the actual handler response contract',async()=>{
  const s=setup();s.rows.set(row.source_id,row);
  const entries=await fetchPublicationFeed('https://example.org/fns-publication/feed',url=>s.handle(new Request(url)));
  assert.equal(entries[0].newsletter,payload.newsletter);
});
test('browser reader refuses failures, malformed, empty and false-success responses',async()=>{
  for(const body of [{}, {success:false,entries:[row]}, {success:true,source:'database',count:0,entries:[],staleDays:null},
    {success:true,source:'database',count:1,entries:[{}],staleDays:0}]) {
    await assert.rejects(()=>fetchPublicationFeed('https://example.org',async()=>Response.json(body)));
  }
  await assert.rejects(()=>fetchPublicationFeed('https://example.org',async()=>new Response('down',{status:503})));
});
