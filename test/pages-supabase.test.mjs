import test from 'node:test';
import assert from 'node:assert/strict';
import {supabaseAPI} from '../server/pages-supabase.mjs';
import {onRequest} from '../functions/api/[[path]].js';
const app = 'https://viabileasy.pages.dev';
const env = {BACKEND:'supabase',APP_URL:app,SUPABASE_URL:'https://project.supabase.co',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'};
const identity = {id:'test-user',email:'person@example.test',email_confirmed_at:'2026-10-30T00:00:00Z',identities:[{provider:'email'}]};
const tokens = {access_token:'synthetic.jwt.access',refresh_token:'synthetic-refresh',expires_in:3600};
const cookie = '__Host-ve_access=synthetic.jwt.access; __Host-ve_refresh=synthetic-refresh';
const response = (data, status=200) => new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
const request = (path,method='GET',data,extra={}) => new Request(app+path,{method,headers:{Cookie:cookie,
  ...(method==='GET'?{}:{Origin:app,'X-Viabileasy-Request':'1','Content-Type':'application/json'}),...extra},
  ...(data ? {body:JSON.stringify(data)} : {})});

test('Provider calls use Workers-compatible redirects and reject redirected responses',async()=>{
  for (const status of [200, 302, 307]) {
    let calls = 0;
    const result = await supabaseAPI(request('/api/ready'), env, async (url, options) => {
      calls++;
      // Workers rejects redirect:error before making a network request.
      if (options.redirect === 'error') throw new TypeError('Unsupported redirect mode');
      assert.equal(options.redirect, 'manual');
      return response({status:'ready'}, status);
    });
    assert.equal(calls, 1);
    assert.equal(result.status, status === 200 ? 200 : 503);
  }
});

test('Supabase mode fails closed for missing or unsafe config, preview origins and CSRF',async()=>{
  for(const overrides of [{SUPABASE_URL:''},{APP_URL:''},{SUPABASE_PUBLISHABLE_KEY:''},
    {SUPABASE_URL:'https://attacker.test'},{SUPABASE_URL:'https://project.supabase.co/path'},
    {APP_URL:'http://viabileasy.pages.dev'}]){
    const res=await supabaseAPI(request('/api/auth/session'),{...env,...overrides},()=>assert.fail('Must not fetch'));
    assert.equal(res.status,503);
  }
  const preview=await supabaseAPI(new Request('https://preview.viabileasy.pages.dev/api/auth/session',{headers:{Cookie:cookie}}),env,()=>assert.fail('Must not fetch'));
  assert.equal(preview.status,403);
  for(const extra of [{Origin:'https://evil.test'},{'X-Viabileasy-Request':''}]){
    const denied=await supabaseAPI(request('/api/profile','PUT',{name:'Test'},extra),env,()=>assert.fail('Must not fetch'));
    assert.equal(denied.status,403);
  }
});

test('PKCE challenge corresponds to an HttpOnly verifier; redirect targets Supabase Google Auth',async()=>{
  const start=await supabaseAPI(request('/api/auth/google'),{...env,GOOGLE_LOGIN_ENABLED:'true'},()=>assert.fail('Browser redirect only'));
  assert.equal(start.status,303);
  const set=start.headers.getSetCookie()[0];
  assert.match(set,/HttpOnly; Secure; SameSite=Lax/);
  const verifier=set.match(/__Host-ve_pkce=([^;]+)/)[1];
  const target=new URL(start.headers.get('Location'));
  assert.equal(target.origin,env.SUPABASE_URL);
  assert.equal(target.searchParams.get('provider'),'google');
  assert.equal(target.searchParams.get('redirect_to'),app+'/api/auth/google/callback');
  const challenge=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))).toString('base64url');
  assert.equal(target.searchParams.get('code_challenge'),challenge);
  const callback=await supabaseAPI(request('/api/auth/google/callback?code=one-time-code','GET',null,{Cookie:`__Host-ve_pkce=${verifier}`}),{...env,GOOGLE_LOGIN_ENABLED:'true'},async(url,options)=>{
    if(url.includes('/token?')){
      assert.deepEqual(JSON.parse(options.body),{auth_code:'one-time-code',code_verifier:verifier});
      return response(tokens);
    }
    if(url.endsWith('/user'))return response(identity);
    assert.equal(url,env.SUPABASE_URL+'/rest/v1/rpc/viabil_api');
    assert.equal(options.headers.Authorization,'Bearer '+tokens.access_token);
    return response({user:{id:identity.id,accountStatus:'pending'}});
  });
  assert.equal(callback.status,303);
  assert.equal(callback.headers.get('Location'),app+'/?auth_error=approval_pending');
  assert.equal(callback.headers.getSetCookie().length,3);
  assert.doesNotMatch(await callback.text(),/synthetic/);
});

test('Callback without matching browser verifier cannot exchange or establish a session',async()=>{
  const res=await supabaseAPI(request('/api/auth/google/callback?code=stolen'),{...env,GOOGLE_LOGIN_ENABLED:'true'},()=>assert.fail('Must not exchange'));
  assert.equal(res.headers.get('Location'),app+'/?auth_error=google_failed');
  assert.ok(res.headers.getSetCookie().every(value=>value.includes('Max-Age=0')));
});

test('Session exposes only application data and refreshes expired tokens on the server',async()=>{
  const visited=[];
  const res=await supabaseAPI(request('/api/auth/session'),env,async(url,options)=>{
    visited.push(url);
    if(url.endsWith('/user'))return options.headers.Authorization===`Bearer ${tokens.access_token}`&&visited.length>2?response(identity):response({},401);
    if(url.includes('refresh_token')){
      assert.equal(JSON.parse(options.body).refresh_token,'synthetic-refresh');return response(tokens);
    }
    return response({user:{id:identity.id,accountStatus:'approved'}});
  });
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),{user:{id:identity.id,accountStatus:'approved'},googleEnabled:false,googleOnly:false,passwordEnabled:true,registrationMode:'admin',passwordRecovery:false});
  assert.equal(res.headers.getSetCookie().length,2);
  assert.match(res.headers.get('Cache-Control'),/no-store/);
});

test('Transient auth failure does not clear valid cookies or disclose provider diagnostics',async()=>{
  const res=await supabaseAPI(request('/api/auth/session'),env,async()=>response({error:'private-provider-diagnostic'},500));
  assert.equal(res.status,503);assert.equal(res.headers.getSetCookie().length,0);
  assert.doesNotMatch(await res.text(),/private-provider/);
});

test('Anonymous session works; protected routes require a verified account without depending on Google',async()=>{
  const anon=await supabaseAPI(request('/api/auth/session','GET',null,{Cookie:''}),env,()=>assert.fail('No session'));
  assert.equal((await anon.json()).user,null);
  const denied=await supabaseAPI(request('/api/studies','GET',null,{Cookie:''}),env,()=>assert.fail('Must not call database'));
  assert.equal(denied.status,401);
  const password=await supabaseAPI(request('/api/studies'),env,async()=>response({identities:[{provider:'email'}]}));
  assert.equal(password.status,403);
});

test('Study requests use the verified user JWT and URL identifier, never caller-supplied owner or ID',async()=>{
  const res=await supabaseAPI(request('/api/studies/actual-lot','PUT',{id:'forged-lot',user_id:'another-user',lot:{id:'actual-lot'}}),env,async(url,options)=>{
    if(url.endsWith('/user'))return response(identity);
    const body=JSON.parse(options.body);
    assert.equal(body.operation,'save-study');assert.equal(body.payload.id,'actual-lot');
    assert.equal(options.headers.Authorization,'Bearer '+tokens.access_token);
    return response({error:'Sem créditos',status:409,code:'NO_CREDITS'});
  });
  assert.equal(res.status,409);assert.equal((await res.json()).code,'NO_CREDITS');
});

test('PDF download remains private and binary, with attachment disposition',async()=>{
  const bytes=Buffer.from('%PDF-1.4\n\x00\xff\n%%EOF','latin1');
  const res=await supabaseAPI(request('/api/documents/doc-123/file'),env,async(url)=>{
    if(url.endsWith('/user'))return response(identity);
    return response({pdf:bytes.toString('base64'),filename:'certidão.pdf'});
  });
  assert.equal(res.status,200);assert.equal(res.headers.get('Content-Type'),'application/pdf');
  assert.match(res.headers.get('Content-Disposition'),/attachment/);
  assert.match(res.headers.get('Content-Security-Policy'),/sandbox/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),bytes);
});

test('Request limits apply without Content-Length; invalid JSON is rejected',async()=>{
  for(const [body,status]of [[JSON.stringify({name:'x'.repeat(800001)}),413],['[]',400],['bad json',400]]){
    const req=new Request(app+'/api/profile',{method:'PUT',body,headers:{Origin:app,Cookie:cookie,'X-Viabileasy-Request':'1','Content-Type':'application/json'}});
    const res=await supabaseAPI(req,env,async(url)=>{assert.ok(url.endsWith('/user'));return response(identity);});
    assert.equal(res.status,status);
  }
});

test('Readiness calls only the dedicated anonymous readiness function',async()=>{
  const res=await supabaseAPI(request('/api/ready','GET',null,{Cookie:''}),env,async(url,options)=>{
    assert.equal(url,env.SUPABASE_URL+'/rest/v1/rpc/viabil_ready');
    assert.equal(options.headers.Authorization,undefined);assert.equal(options.body,'{}');
    return response({status:'ready'});
  });
  assert.deepEqual(await res.json(),{status:'ready'});
});

test('Logout revokes the Supabase session and clears local cookies; login validates fields',async()=>{
  const res=await supabaseAPI(request('/api/auth/logout','POST',{}),env,async(url)=>{
    if(url.endsWith('/user'))return response(identity);
    assert.match(url,/\/logout\?scope=local$/);return new Response(null,{status:204});
  });
  assert.equal(res.status,200);assert.ok(res.headers.getSetCookie().every(value=>value.includes('Max-Age=0')));
  const password=await supabaseAPI(request('/api/auth/login','POST',{}),env,()=>assert.fail('No password login'));
  assert.equal(password.status,400);
});

test('Pages selects Supabase mode even when a legacy Render origin exists',async()=>{
  const res=await onRequest({request:request('/api/health'),env:{...env,API_ORIGIN:'https://old.onrender.com'}});
  assert.equal((await res.json()).backend,'cloudflare-supabase');
});

test('Email/password login establishes HttpOnly cookies and never returns credentials or provider tokens',async()=>{
  for(const remember of [false,true]){
    const res=await supabaseAPI(request('/api/auth/login','POST',{email:' Person@Example.Test ',password:'synthetic-password-only',remember}),env,async(url,options)=>{
      if(url.includes('grant_type=password')){
        assert.deepEqual(JSON.parse(options.body),{email:'person@example.test',password:'synthetic-password-only'});
        return response(tokens);
      }
      if(url.endsWith('/user'))return response(identity);
      assert.equal(JSON.parse(options.body).operation,'session');
      return response({user:{id:identity.id,accountStatus:'approved'}});
    });
    assert.equal(res.status,200);
    const values=res.headers.getSetCookie();
    assert.equal(values.length,3);
    assert.ok(values.every(value=>/HttpOnly; Secure; SameSite=Lax/.test(value)));
    assert.ok(values.every(value=>remember ? value.includes('Max-Age=2592000') : !value.includes('Max-Age=')));
    assert.doesNotMatch(await res.text(),/synthetic|refresh_token|access_token|password/);
  }
});

test('Invalid credentials and provider failures create no session and disclose no provider details',async()=>{
  for(const [status,error_code,expected]of [[400,'invalid_credentials',401],[429,'over_request_rate_limit',429],[500,'private_error',503],[400,'email_not_confirmed',403]]){
    const res=await supabaseAPI(request('/api/auth/login','POST',{email:'person@example.test',password:'synthetic-password-only'}),env,async(url)=>{
      assert.match(url,/grant_type=password/);
      return response({error_code,msg:'private diagnostic'},status);
    });
    assert.equal(res.status,expected);
    assert.equal(res.headers.getSetCookie().length,0);
    assert.doesNotMatch(await res.text(),/private diagnostic|synthetic-password/);
  }
});

test('Pending users can authenticate but application approval still gates tool access',async()=>{
  const res=await supabaseAPI(request('/api/auth/login','POST',{email:'person@example.test',password:'synthetic-password-only'}),env,async(url)=>{
    if(url.includes('grant_type=password'))return response(tokens);
    if(url.endsWith('/user'))return response(identity);
    return response({user:{id:identity.id,accountStatus:'pending'}});
  });
  assert.equal(res.status,200);
  assert.equal((await res.json()).user.accountStatus,'pending');
});

test('Google and self-service mail endpoints are disabled by default',async()=>{
  for(const [path,method]of [['/api/auth/google','GET'],['/api/auth/register','POST'],['/api/auth/forgot-password','POST']]){
    const res=await supabaseAPI(request(path,method,method==='POST'?{}:undefined),env,()=>assert.fail('Must not call a provider'));
    assert.equal(res.status,404);
  }
});

test('Refreshing a browser-only password session does not turn it into a persistent session',async()=>{
  let attempts=0;
  const res=await supabaseAPI(request('/api/auth/session','GET',null,{Cookie:cookie+'; __Host-ve_remember=0'}),env,async(url)=>{
    if(url.endsWith('/user'))return ++attempts===1?response({},401):response(identity);
    if(url.includes('grant_type=refresh_token'))return response(tokens);
    return response({user:{id:identity.id,accountStatus:'approved'}});
  });
  assert.equal(res.status,200);
  assert.ok(res.headers.getSetCookie().every(value=>!value.includes('Max-Age=')));
});

// ---------------------------------------------------------------- 2026-11 operations
const fs = await import('node:fs/promises');
const vm = await import('node:vm');
const {createHash} = await import('node:crypto');
// Fake Supabase: Auth always valid; viabil_api operations answered by `ops`; other endpoints by `other`.
const supabase = (ops = {}, other = () => assert.fail('Unexpected provider call')) => {
  const calls = [];
  const fetcher = async (url, options) => {
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    calls.push({url, options, body});
    if (url.endsWith('/auth/v1/user') && (options.method || 'GET') === 'GET') return response(identity);
    if (url.endsWith('/rest/v1/rpc/viabil_api')) {
      const handler = ops[body.operation];
      if (!handler) return response({error: 'Recurso não encontrado.', status: 404});
      return response(await handler(body.payload, options));
    }
    return other(url, options, body);
  };
  return {fetcher, calls, operations: () => calls.filter(c => c.url.endsWith('/viabil_api')).map(c => c.body.operation)};
};
const summary = (id, updatedAt, extra = {}) => ({id, name: 'Lote ' + id, area: 360, updatedAt, lastOpenedAt: null, scenario: {use: 'H1'}, kpis: null, ...extra});

test('Study list returns paginated summaries from the new RPC; full=1 keeps the legacy payload', async () => {
  const fake = supabase({
    'studies-summary': payload => {
      assert.equal(payload.limit, 2);
      if (!payload.cursor) return {studies: [summary('a', 300), summary('b', 200)], hasMore: true, total: 3};
      assert.deepEqual(payload.cursor, {a: 200, u: 200, i: 'b'});
      return {studies: [summary('c', 100)], hasMore: false, total: 3};
    },
    studies: () => ({studies: [{lot: {id: 'a', name: 'A', area: 1, geometry: {vertices: []}}, scenario: {use: 'H1'}, updatedAt: 1}]}),
  });
  const first = await supabaseAPI(request('/api/studies?limit=2'), env, fake.fetcher);
  const page = await first.json();
  assert.equal(first.status, 200);
  assert.deepEqual(page.studies.map(s => s.id), ['a', 'b']);
  assert.equal(page.hasMore, true); assert.equal(page.total, 3); assert.equal(page.format, 'summary');
  const second = await (await supabaseAPI(request('/api/studies?limit=2&cursor=' + page.nextCursor), env, fake.fetcher)).json();
  assert.deepEqual(second.studies.map(s => s.id), ['c']); assert.equal(second.nextCursor, null);
  const full = await (await supabaseAPI(request('/api/studies?full=1'), env, fake.fetcher)).json();
  assert.ok(full.studies[0].lot.geometry, 'full=1 returns the complete payload');
  for (const bad of ['?limit=abc', '?cursor=%25%25', '?cursor=' + Buffer.from('[1,2]').toString('base64url')]) {
    assert.equal((await supabaseAPI(request('/api/studies' + bad), env, fake.fetcher)).status, 400);
  }
});

test('Study summaries degrade to Worker-side pagination before the migration is applied', async () => {
  const full = [3, 2, 1].map(n => ({lot: {id: 'lot' + n, name: 'Lote ' + n, area: 100 * n, geometry: {vertices: [[0, 0]]},
    meta: n === 3 ? {result: {residual: 10, vgv: 99, units: 4, injected: 'x'}} : undefined}, scenario: {use: 'H3', price: 1},
    draft: {big: 'x'.repeat(1000)}, updatedAt: n * 1000, lastOpenedAt: null}));
  const fake = supabase({studies: () => ({studies: full})});
  const first = await (await supabaseAPI(request('/api/studies?limit=2'), env, fake.fetcher)).json();
  assert.deepEqual(fake.operations(), ['studies-summary', 'studies']);
  assert.deepEqual(first.studies[0], {id: 'lot3', name: 'Lote 3', area: 300, updatedAt: 3000, lastOpenedAt: null,
    scenario: {use: 'H3'}, kpis: {residual: 10, vgv: 99, units: 4}});
  assert.doesNotMatch(JSON.stringify(first), /draft|geometry|injected/);
  const second = await (await supabaseAPI(request('/api/studies?limit=2&cursor=' + first.nextCursor), env, fake.fetcher)).json();
  assert.deepEqual(second.studies.map(s => s.id), ['lot1']); assert.equal(second.hasMore, false);
});

test('Saving keeps a validated lot.meta snapshot and rejects malformed values before the database', async () => {
  let saved;
  const fake = supabase({'save-study': payload => { saved = payload; return {study: payload, usage: {}, charged: false}; }});
  const meta = {engineVersion: '2026.11', rulesVersion: 'jp-2023', savedAt: 1795700000000, extra: 'drop',
    result: {residual: -1.5, residualPV: 2, vgv: 3e6, units: 12, computable: 900, ca: 2.5, height: 21, other: 1}};
  const res = await supabaseAPI(request('/api/studies/lot-1', 'PUT', {lot: {id: 'lot-1', meta}, scenario: {}}), env, fake.fetcher);
  assert.equal(res.status, 200);
  assert.deepEqual(saved.lot.meta, {engineVersion: '2026.11', rulesVersion: 'jp-2023', savedAt: 1795700000000,
    result: {residual: -1.5, residualPV: 2, vgv: 3e6, units: 12, computable: 900, ca: 2.5, height: 21}});
  await supabaseAPI(request('/api/studies/lot-1', 'PUT', {lot: {id: 'lot-1', meta: null}, scenario: {}}), env, fake.fetcher);
  assert.equal('meta' in saved.lot, false);
  for (const bad of [{result: {vgv: '1000'}}, {engineVersion: 7}, {savedAt: 'yesterday'}, [], {thesis: 'x'.repeat(301)},
    {result: {units: 1e16}}, {engineVersion: 'x'.repeat(4000)}]) {
    const denied = await supabaseAPI(request('/api/studies/lot-1', 'PUT', {lot: {id: 'lot-1', meta: bad}, scenario: {}}), env,
      supabase({'save-study': () => assert.fail('Must be rejected by the Worker')}).fetcher);
    assert.equal(denied.status, 400);
  }
});

test('Share links: random 32-byte token, owner listing and revocation use the user JWT', async () => {
  let token;
  const shareId = '0b7a8f9e-1111-4222-8333-944445555666';
  const fake = supabase({
    'share-create': payload => { token = payload.token; assert.equal(payload.id, 'lot-1'); return {share: {id: shareId, status: 'active', views: 0}}; },
    shares: payload => { assert.equal(payload.id, 'lot-1'); return {shares: [{id: 'x', status: 'active'}]}; },
    'share-delete': payload => { assert.deepEqual(payload, {id: 'lot-1', shareId}); return {ok: true}; },
  });
  const created = await supabaseAPI(request('/api/studies/lot-1/share', 'POST', {}), env, fake.fetcher);
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.equal(body.token, token); assert.equal(body.url, `${app}/share.html#t=${token}`);
  assert.equal(body.share.status, 'active');
  assert.deepEqual((await (await supabaseAPI(request('/api/studies/lot-1/shares'), env, fake.fetcher)).json()).shares, [{id: 'x', status: 'active'}]);
  const revoked = await supabaseAPI(request('/api/studies/lot-1/share/' + shareId.toUpperCase(), 'DELETE'), env, fake.fetcher);
  assert.equal(revoked.status, 200);
  assert.ok(fake.calls.filter(c => c.url.endsWith('/viabil_api')).every(c => c.options.headers.Authorization === 'Bearer ' + tokens.access_token));
  const forged = await supabaseAPI(request('/api/studies/lot-1/share', 'POST', {}, {Origin: 'https://evil.test'}), env, () => assert.fail('CSRF'));
  assert.equal(forged.status, 403);
  const old = await supabaseAPI(request('/api/studies/lot-1/share', 'POST', {}), env, supabase({}).fetcher);
  assert.equal(old.status, 503); assert.equal((await old.json()).code, 'MIGRATION_REQUIRED');
});

test('Public share route needs no session, calls only viabil_share anonymously and degrades without the migration', async () => {
  const token = 'A'.repeat(43);
  const res = await supabaseAPI(request('/api/share/' + token, 'GET', null, {Cookie: ''}), env, async (url, options) => {
    assert.equal(url, env.SUPABASE_URL + '/rest/v1/rpc/viabil_share');
    assert.equal(options.headers.Authorization, undefined);
    assert.deepEqual(JSON.parse(options.body), {token});
    return response({report: {lot: {name: 'Lote'}}, views: 3, expiresAt: 1});
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).views, 3);
  assert.match(res.headers.get('X-Robots-Tag'), /noindex/);
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(res.headers.get('Cache-Control'), /no-store/);
  for (const bad of ['short', 'A'.repeat(44), 'A'.repeat(42) + '%2F']) {
    assert.equal((await supabaseAPI(request('/api/share/' + bad, 'GET', null, {Cookie: ''}), env, () => assert.fail('No lookup'))).status, 404);
  }
  const expired = await supabaseAPI(request('/api/share/' + token, 'GET', null, {Cookie: ''}), env,
    async () => response({error: 'Este link expirou, foi revogado ou não existe.', status: 404}));
  assert.equal(expired.status, 404);
  const missing = await supabaseAPI(request('/api/share/' + token, 'GET', null, {Cookie: ''}), env,
    async () => response({code: 'PGRST202', message: 'Could not find the function'}, 404));
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error, /migração 202611260001/);
});

test('Account export is a private JSON attachment; deletion requires EXCLUIR, revokes sessions and removes stored PDFs', async () => {
  const fake = supabase({'account-export': () => ({profile: {email: identity.email}, studies: [], documents: []})});
  const exported = await supabaseAPI(request('/api/account/export'), env, fake.fetcher);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('Content-Disposition'), /attachment/);
  assert.doesNotMatch(await exported.text(), /synthetic|refresh_token|access_token/);
  const unconfirmed = await supabaseAPI(request('/api/account', 'DELETE', {confirm: 'excluir'}), env, supabase({'account-delete': () => assert.fail('Needs confirmation')}).fetcher);
  assert.equal(unconfirmed.status, 400);
  const object = '11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.pdf';
  const removed = [], loggedOut = [];
  const deleting = supabase({'account-delete': payload => { assert.equal(payload.confirm, 'EXCLUIR'); return {ok: true, storagePaths: [object, '../escape']}; }},
    async (url, options, body) => {
      if (url.endsWith('/storage/v1/object/documents')) { assert.equal(options.method, 'DELETE'); removed.push(...body.prefixes); return response([]); }
      if (url.includes('/logout?scope=global')) { loggedOut.push(url); return new Response(null, {status: 204}); }
      return assert.fail('Unexpected ' + url);
    });
  const res = await supabaseAPI(request('/api/account', 'DELETE', {confirm: 'EXCLUIR'}), {...env, STORAGE_ENABLED: 'true'}, deleting.fetcher);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).authUserRemains, true);
  assert.deepEqual(removed, [object]); assert.equal(loggedOut.length, 1);
  assert.ok(res.headers.getSetCookie().every(value => value.includes('Max-Age=0')));
});

test('Session carries a photo URL instead of the data URL; the photo route serves the image with a short private cache', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const dataURL = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  const legacy = supabase({session: () => ({user: {id: identity.id, accountStatus: 'approved', avatar: dataURL}})});
  const session = await (await supabaseAPI(request('/api/auth/session'), env, legacy.fetcher)).json();
  assert.equal(session.user.hasAvatar, true);
  assert.match(session.user.avatar, /^\/api\/profile\/photo\?v=[0-9a-f]{12}$/);
  assert.doesNotMatch(JSON.stringify(session), /base64/);
  for (const fake of [supabase({'photo-get': () => ({image: dataURL})}), legacy]) {
    const photo = await supabaseAPI(request('/api/profile/photo'), env, fake.fetcher);
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get('Content-Type'), 'image/jpeg');
    assert.equal(photo.headers.get('Cache-Control'), 'private, max-age=300');
    assert.match(photo.headers.get('Content-Security-Policy'), /sandbox/);
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()), jpeg);
  }
  const none = await supabaseAPI(request('/api/profile/photo'), env, supabase({'photo-get': () => ({error: 'Foto não encontrada.', status: 404})}).fetcher);
  assert.equal(none.status, 404); assert.match(none.headers.get('Cache-Control'), /no-store/);
  const anonymous = await supabaseAPI(request('/api/profile/photo', 'GET', null, {Cookie: ''}), env, () => assert.fail('No session'));
  assert.equal(anonymous.status, 401);
  const reviewed = await supabaseAPI(request('/api/admin/users/other/review', 'POST', {decision: 'approved'}), env,
    supabase({review: () => ({user: {id: 'other', avatar: dataURL}})}).fetcher);
  assert.deepEqual((await reviewed.json()).user, {id: 'other', avatar: null, hasAvatar: true});
});

test('Login attempts are limited per client IP before reaching Supabase Auth', async () => {
  let attempts = 0;
  const fetcher = async url => { assert.match(url, /grant_type=password/); attempts++; return response({error_code: 'invalid_credentials'}, 400); };
  const login = (ip, extraEnv = {}) => supabaseAPI(request('/api/auth/login', 'POST', {email: 'person@example.test', password: 'wrong-password'},
    {'CF-Connecting-IP': ip}), {...env, ...extraEnv}, fetcher);
  for (let i = 0; i < 10; i++) assert.equal((await login('198.51.100.7')).status, 401);
  const blocked = await login('198.51.100.7');
  assert.equal(blocked.status, 429); assert.equal((await blocked.json()).code, 'LOGIN_RATE_LIMIT');
  assert.equal(attempts, 10);
  assert.equal((await login('198.51.100.8')).status, 401);
  assert.equal((await login('198.51.100.9', {LOGIN_MAX_ATTEMPTS: '1'})).status, 401);
  assert.equal((await login('198.51.100.9', {LOGIN_MAX_ATTEMPTS: '1'})).status, 429);
});

test('Readiness reports 503 when the database probe fails', async () => {
  const res = await supabaseAPI(request('/api/ready', 'GET', null, {Cookie: ''}), env, async () => response({status: 'unavailable'}));
  assert.equal(res.status, 503);
});

test('Admin audit route uses the dispatcher and degrades without the migration', async () => {
  const ok = await supabaseAPI(request('/api/admin/audit'), env, supabase({audit: () => ({entries: [{action: 'admin.overview'}]})}).fetcher);
  assert.deepEqual((await ok.json()).entries, [{action: 'admin.overview'}]);
  const old = await supabaseAPI(request('/api/admin/audit'), env, supabase({}).fetcher);
  assert.equal((await old.json()).code, 'MIGRATION_REQUIRED');
});

test('With STORAGE_ENABLED the legacy upload stores bytes in the private bucket and downloads use short signed URLs', async () => {
  const pdf = Buffer.from('%PDF-1.4\n' + 'x'.repeat(40) + '\n%%EOF', 'latin1');
  const docId = '22222222-2222-4222-8222-222222222222', object = `11111111-1111-4111-8111-111111111111/${docId}.pdf`;
  const digest = createHash('sha256').update(pdf).digest('hex');
  let uploaded;
  const fake = supabase({
    'document-reserve': payload => {
      assert.equal(payload.pdf, undefined); assert.equal(payload.size, pdf.length); assert.equal(payload.sha256, digest);
      return {document: {id: docId}, path: object, releasedPaths: []};
    },
    'document-complete': payload => { assert.deepEqual(payload, {id: docId, sha256: digest, size: String(pdf.length)}); return {document: {id: docId, storage: 'storage'}}; },
    file: () => ({storagePath: object, filename: 'certidão.pdf'}),
  }, async (url, options) => {
    if (url.endsWith('/storage/v1/object/documents/' + object)) {
      assert.equal(options.method, 'POST'); assert.equal(options.headers['Content-Type'], 'application/pdf');
      assert.equal(options.headers.Authorization, 'Bearer ' + tokens.access_token);
      uploaded = Buffer.from(options.body); return response({Key: 'documents/' + object});
    }
    if (url.endsWith('/storage/v1/object/sign/documents/' + object)) {
      assert.deepEqual(JSON.parse(options.body), {expiresIn: 60});
      return response({signedURL: `/object/sign/documents/${object}?token=signed`});
    }
    return assert.fail('Unexpected ' + url);
  });
  const storageEnv = {...env, STORAGE_ENABLED: 'true'};
  const created = await supabaseAPI(request('/api/documents', 'POST', {scope: 'library', title: 'Lei', pdf: pdf.toString('base64')}), storageEnv, fake.fetcher);
  assert.equal(created.status, 201);
  assert.deepEqual(uploaded, pdf);
  const download = await supabaseAPI(request(`/api/documents/${docId}/file`), storageEnv, fake.fetcher);
  assert.equal(download.status, 303);
  const target = new URL(download.headers.get('Location'));
  assert.equal(target.origin, env.SUPABASE_URL); assert.equal(target.searchParams.get('token'), 'signed');
  assert.equal(target.searchParams.get('download'), 'certidão.pdf');
  const notPdf = await supabaseAPI(request('/api/documents', 'POST', {scope: 'library', pdf: Buffer.from('hello world, not a pdf').toString('base64')}), storageEnv,
    supabase({'document-reserve': () => assert.fail('Validated first')}).fetcher);
  assert.equal(notPdf.status, 400);
  const disabled = await supabaseAPI(request('/api/documents/upload', 'POST', {}), env, () => assert.fail('Disabled'));
  assert.equal(disabled.status, 404);
});

test('Signed direct upload reserves, signs and verifies the stored object before registering it', async () => {
  const pdf = Buffer.from('%PDF-1.7\n' + 'y'.repeat(64) + '\n%%EOF\n', 'latin1');
  const docId = '33333333-3333-4333-8333-333333333333', object = `${identity.id}/${docId}.pdf`;
  const digest = createHash('sha256').update(pdf).digest('hex');
  const fake = supabase({
    'document-reserve': payload => { assert.equal(payload.pdf, undefined); return {document: {id: docId}, path: object, releasedPaths: []}; },
    'document-complete': payload => { assert.equal(payload.sha256, digest); return {document: {id: docId, status: 'registered'}}; },
  }, async url => {
    if (url.endsWith('/object/upload/sign/documents/' + object)) return response({url: `/object/upload/sign/documents/${object}?token=up`});
    if (url.endsWith('/object/authenticated/documents/' + object)) return new Response(pdf);
    return assert.fail('Unexpected ' + url);
  });
  const storageEnv = {...env, STORAGE_ENABLED: 'true'};
  const reserved = await supabaseAPI(request('/api/documents/upload', 'POST', {scope: 'library', pdf: 'ignored', size: pdf.length, sha256: digest}), storageEnv, fake.fetcher);
  assert.equal(reserved.status, 201);
  const body = await reserved.json();
  assert.equal(body.upload.method, 'PUT');
  assert.equal(body.upload.url, `${env.SUPABASE_URL}/storage/v1/object/upload/sign/documents/${object}?token=up`);
  const done = await supabaseAPI(request(body.upload.complete, 'POST', {}), storageEnv, fake.fetcher);
  assert.equal(done.status, 200);
  assert.equal((await done.json()).document.status, 'registered');
});

test('Worker bundle: server module has no imports and concatenates with the Pages function', async () => {
  const server = await fs.readFile(new URL('../server/pages-supabase.mjs', import.meta.url), 'utf8');
  const pages = await fs.readFile(new URL('../functions/api/[[path]].js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /^\s*import\s/m);
  assert.deepEqual(pages.match(/^\s*import\s.*$/gm), ["import {supabaseAPI} from '../../server/pages-supabase.mjs';"]);
  const bundle = (server + '\n' + pages.replace(/^\s*import\s.*$/m, '')).replace(/^export\s+(async\s+)?function/gm, '$1function');
  assert.doesNotThrow(() => new vm.Script(bundle + '\n;({onRequest, supabaseAPI, proxyAPI});'));
});

test('GIS point proxy is public, validates the João Pessoa bounding box and only calls the fixed GeoServer URL', async () => {
  for (const query of ['lat=-8&lng=-34.9', 'lat=-7.1&lng=-36', 'lat=abc&lng=-34.9', 'lng=-34.9', 'lat=-7.1&lng=-34.9e0']) {
    const res = await supabaseAPI(request('/api/gis/point?' + query, 'GET', null, {Cookie: ''}), env, () => assert.fail('No upstream call'));
    assert.equal(res.status, 400, query);
  }
  const seen = [];
  const collection = {type: 'FeatureCollection', features: [{id: 'zoneamento2024.1', properties: {sigla: 'ZA3'}}]};
  const ok = await supabaseAPI(request('/api/gis/point?lat=-7.115&lng=-34.86&url=https://evil.test', 'GET', null, {Cookie: ''}), env, async (target, options) => {
    seen.push(target);
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal);
    return new Response(JSON.stringify(collection), {headers: {'Content-Type': 'application/json'}});
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), collection);
  assert.equal(ok.headers.get('Cache-Control'), 'public, max-age=86400');
  assert.equal(seen.length, 1);
  const target = new URL(seen[0]);
  assert.equal(target.origin + target.pathname, 'https://filipeia.joaopessoa.pb.gov.br/geoserver/wfs');
  assert.match(target.searchParams.get('CQL_FILTER'), /^INTERSECTS\(the_geom,POINT\(\d+\.?\d* \d+\.?\d*\)\)/);
  assert.match(target.searchParams.get('typeName'), /digeoc:zoneamento2024/);
  assert.doesNotMatch(seen[0], /evil/);
  for (const upstream of [async () => new Response('<html>', {status: 200}), async () => new Response(null, {status: 302, headers: {Location: 'https://evil.test'}}),
    async () => { throw new Error('timeout'); }, async () => new Response('{}', {status: 200})]) {
    const failed = await supabaseAPI(request('/api/gis/point?lat=-7.115&lng=-34.86', 'GET', null, {Cookie: ''}), env, upstream);
    assert.equal(failed.status, 503);
    assert.match(failed.headers.get('Cache-Control'), /no-store/);
  }
});

// ---------------------------------------------------------------- 2026-11 user management
const userId = '0b5c9a1e-2f3d-4c5b-8a7e-1d2c3b4a5f60';
test('Admin user routes map to the RPC operations with whitelisted payloads and the user JWT', async () => {
  const seen = [];
  const fake = supabase(Object.fromEntries(['admin-users', 'admin-user-create', 'admin-user-update', 'admin-user-reset-password',
    'admin-user-remove', 'admin-user-restore', 'admin-changes'].map(op => [op, (payload, options) => {
    seen.push([op, payload]); assert.equal(options.headers.Authorization, 'Bearer ' + tokens.access_token);
    return op === 'admin-user-create' ? {user: {id: userId}, temporaryPassword: 'Tmp9xYz8wVu7tSr6', expiresAt: 1} : {ok: op};
  }])));
  const calls = [
    [request('/api/admin/users?q=ana&role=corretor&status=&extra=1'), 200],
    [request('/api/admin/users', 'POST', {name: 'Ana', email: 'ana@example.test', role: 'corretor', accountStatus: 'approved', password: 'x'}), 201],
    [request(`/api/admin/users/${userId.toUpperCase()}`, 'PATCH', {name: 'Ana B', role: 'consulta', mfaRequired: true, email: 'other@example.test', id: 'forged'}), 200],
    [request(`/api/admin/users/${userId}/reset-password`, 'POST', {}), 200],
    [request(`/api/admin/users/${userId}/remove`, 'POST', {}), 200],
    [request(`/api/admin/users/${userId}/restore`, 'POST', {}), 200],
    [request('/api/admin/changes?limit=20'), 200],
  ];
  for (const [req, status] of calls) {
    const res = await supabaseAPI(req, env, fake.fetcher);
    assert.equal(res.status, status);
    assert.match(res.headers.get('Cache-Control'), /no-store/);
  }
  assert.deepEqual(seen, [
    ['admin-users', {q: 'ana', role: 'corretor'}],
    ['admin-user-create', {name: 'Ana', email: 'ana@example.test', role: 'corretor'}],
    ['admin-user-update', {name: 'Ana B', role: 'consulta', mfaRequired: true, id: userId}],
    ['admin-user-reset-password', {id: userId}],
    ['admin-user-remove', {id: userId}],
    ['admin-user-restore', {id: userId}],
    ['admin-changes', {limit: '20'}],
  ]);
  for (const [path, method] of [['/api/admin/users/not-a-uuid/remove', 'POST'], [`/api/admin/users/${userId}/remove`, 'PATCH'], [`/api/admin/users/${userId}`, 'POST']]) {
    const res = await supabaseAPI(request(path, method, {}), env, fake.fetcher);
    assert.equal(res.status, 404, path + ' ' + method);
  }
  const csrf = await supabaseAPI(request('/api/admin/users', 'POST', {}, {Origin: 'https://evil.test'}), env, () => assert.fail('Must not fetch'));
  assert.equal(csrf.status, 403);
});

test('Admin user routes pass database errors through and answer MIGRATION_REQUIRED on an older database', async () => {
  const denied = await supabaseAPI(request('/api/admin/users'), env, supabase({'admin-users': () => ({error: 'Este recurso exige acesso de superadministrador.', status: 403, code: 'ADMIN_REQUIRED'})}).fetcher);
  assert.equal(denied.status, 403); assert.equal((await denied.json()).code, 'ADMIN_REQUIRED');
  const duplicate = await supabaseAPI(request('/api/admin/users', 'POST', {name: 'Ana', email: 'a@example.test', role: 'corretor'}), env,
    supabase({'admin-user-create': () => ({error: 'Já existe uma conta com este e-mail.', status: 409, code: 'EMAIL_TAKEN'})}).fetcher);
  assert.equal(duplicate.status, 409); assert.equal((await duplicate.json()).code, 'EMAIL_TAKEN');
  for (const [path, method] of [['/api/admin/users', 'GET'], ['/api/admin/changes', 'GET'], [`/api/admin/users/${userId}/remove`, 'POST']]) {
    const res = await supabaseAPI(request(path, method, method === 'GET' ? undefined : {}), env, supabase({}).fetcher);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'MIGRATION_REQUIRED'); assert.match(body.error, /202611270001/);
  }
});

test('PASSWORD_CHANGE_REQUIRED from the database blocks data routes with 403', async () => {
  const blocked = () => ({error: 'Crie sua senha para continuar.', status: 403, code: 'PASSWORD_CHANGE_REQUIRED'});
  const fake = supabase({'studies-summary': blocked, studies: blocked, documents: blocked, overview: blocked});
  for (const path of ['/api/studies', '/api/documents', '/api/admin/overview']) {
    const res = await supabaseAPI(request(path), env, fake.fetcher);
    assert.equal(res.status, 403, path); assert.equal((await res.json()).code, 'PASSWORD_CHANGE_REQUIRED');
  }
});

test('POST /api/auth/password validates, changes the Auth password with the user JWT and clears the flag', async () => {
  const order = [];
  const fake = supabase({
    session: () => { order.push('session'); return {user: {id: identity.id, mustChangePassword: true}}; },
    'password-changed': () => { order.push('password-changed'); return {ok: true, user: {id: identity.id, mustChangePassword: false}}; },
  }, (url, options, body) => {
    assert.equal(url, env.SUPABASE_URL + '/auth/v1/user'); assert.equal(options.method, 'PUT');
    assert.equal(options.headers.Authorization, 'Bearer ' + tokens.access_token);
    assert.deepEqual(body, {password: 'NovaSenha2026'}); order.push('put');
    return response({id: identity.id});
  });
  const res = await supabaseAPI(request('/api/auth/password', 'POST', {password: 'NovaSenha2026'}), env, fake.fetcher);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true); assert.equal(body.user.mustChangePassword, false);
  assert.deepEqual(order, ['session', 'put', 'password-changed']);
  assert.doesNotMatch(JSON.stringify(body), /NovaSenha2026/);
  for (const password of ['curta1', 'semnumerosaqui', '1234567890123', 'a1'.repeat(40), 12345678901]) {
    const weak = await supabaseAPI(request('/api/auth/password', 'POST', {password}), env, supabase({}, () => assert.fail('No Auth call')).fetcher);
    assert.equal(weak.status, 400); assert.equal((await weak.json()).code, 'WEAK_PASSWORD');
  }
  const anonymous = await supabaseAPI(request('/api/auth/password', 'POST', {password: 'NovaSenha2026'}, {Cookie: ''}), env, () => assert.fail('No session'));
  assert.equal(anonymous.status, 401);
});

test('Password change maps Supabase Auth errors and refuses an older database before touching Auth', async () => {
  for (const [code, status, expected] of [['same_password', 422, 'SAME_PASSWORD'], ['weak_password', 422, 'WEAK_PASSWORD'], ['reauthentication_needed', 400, 'REAUTHENTICATION_REQUIRED']]) {
    const fake = supabase({session: () => ({user: {id: identity.id, mustChangePassword: true}}), 'password-changed': () => assert.fail('Not changed')},
      () => response({code: status, error_code: code, msg: 'provider-detail'}, status));
    const res = await supabaseAPI(request('/api/auth/password', 'POST', {password: 'NovaSenha2026'}), env, fake.fetcher);
    const body = await res.json();
    assert.equal(body.code, expected); assert.doesNotMatch(JSON.stringify(body), /provider-detail/);
  }
  const old = supabase({session: () => ({user: {id: identity.id, accountStatus: 'approved'}})}, () => assert.fail('Must not change the password'));
  const res = await supabaseAPI(request('/api/auth/password', 'POST', {password: 'NovaSenha2026'}), env, old.fetcher);
  assert.equal(res.status, 503); assert.equal((await res.json()).code, 'MIGRATION_REQUIRED');
});

test('Removed accounts and expired temporary passwords end the session at login and session check', async () => {
  for (const code of ['ACCOUNT_REMOVED', 'TEMP_PASSWORD_EXPIRED']) {
    const message = code === 'ACCOUNT_REMOVED' ? 'Seu acesso foi removido. Fale com o administrador.' : 'Sua senha temporária venceu. Peça uma nova ao administrador.';
    let loggedOut = 0;
    const other = url => { if (url.includes('grant_type=password')) return response(tokens); assert.match(url, /\/logout\?scope=local$/); loggedOut++; return new Response(null, {status: 204}); };
    const login = await supabaseAPI(request('/api/auth/login', 'POST', {email: 'person@example.test', password: 'Tmp9xYz8wVu7tSr6'}), env,
      supabase({session: () => ({error: message, status: 403, code})}, other).fetcher);
    assert.equal(login.status, 403);
    assert.deepEqual(await login.json(), {error: message, code});
    assert.ok(login.headers.getSetCookie().every(value => value.includes('Max-Age=0')));
    const session = await supabaseAPI(request('/api/auth/session'), env, supabase({session: () => ({error: message, status: 403, code})}, other).fetcher);
    assert.equal(session.status, 200);
    const body = await session.json();
    assert.equal(body.user, null); assert.deepEqual(body.authError, {code, message});
    assert.ok(session.headers.getSetCookie().every(value => value.includes('Max-Age=0')));
    assert.equal(loggedOut, 2);
  }
  const banned = await supabaseAPI(request('/api/auth/login', 'POST', {email: 'person@example.test', password: 'whatever-1'}), env,
    async () => response({error_code: 'user_banned', msg: 'User is banned'}, 400));
  assert.equal(banned.status, 403); assert.equal((await banned.json()).code, 'ACCOUNT_REMOVED');
});
