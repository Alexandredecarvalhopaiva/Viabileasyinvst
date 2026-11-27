/** Pages runtime: password login + HttpOnly sessions, Supabase RPC with the user's JWT.
 * No database password, service-role key, mail provider or Python service is used.
 * Keep this file free of imports: the deploy concatenates it with functions/api/[[path]].js.
 */
class APIError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const MIGRATION = '202611260001', USERS_MIGRATION = '202611270001';
const migrationRequired = (migration = MIGRATION) => new APIError(503,
  `Este recurso depende da atualização do banco de dados (migração ${migration}). Avise o administrador.`, 'MIGRATION_REQUIRED');
// Operations added by supabase/migrations/202611260001_operacao.sql and 202611270001_usuarios.sql. An older
// viabil_api answers them with its generic "Recurso não encontrado." branch, translated into MIGRATION_REQUIRED.
const NEW_OPERATIONS = new Map([
  ...['studies-summary', 'share-create', 'shares', 'share-delete', 'account-export', 'account-delete', 'photo-get',
    'audit', 'document-reserve', 'document-complete'].map(operation => [operation, MIGRATION]),
  ...['admin-users', 'admin-user-create', 'admin-user-update', 'admin-user-reset-password', 'admin-user-remove',
    'admin-user-restore', 'admin-changes', 'password-changed'].map(operation => [operation, USERS_MIGRATION]),
]);
// Session errors that must end the Supabase session instead of opening the application.
const BLOCKED_SESSION = new Set(['ACCOUNT_REMOVED', 'TEMP_PASSWORD_EXPIRED']);
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const ADMIN_USER_ROUTE = new RegExp(`^/api/admin/users/(${UUID})(?:/(reset-password|remove|restore))?$`);
// Own password (POST /api/auth/password): 10 to 72 characters (bcrypt limit), with letters and digits.
function checkPassword(password) {
  if (typeof password !== 'string' || password.length < 10 || encoder.encode(password).length > 72
      || !/\p{L}/u.test(password) || !/\d/.test(password)) {
    throw new APIError(400, 'A senha precisa ter de 10 a 72 caracteres, com letras e números.', 'WEAK_PASSWORD');
  }
}
const encoder = new TextEncoder();
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {status, headers: {'Content-Type': 'application/json; charset=utf-8', ...headers}});
const base64url = bytes => {
  let text = ''; for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const hex = buffer => [...new Uint8Array(buffer)].map(value => value.toString(16).padStart(2, '0')).join('');
const sha256 = async data => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? encoder.encode(data) : data));
const cookies = request => Object.fromEntries((request.headers.get('Cookie') || '').split(';').map(part => {
  const split = part.indexOf('='); return split < 0 ? ['', ''] : [part.slice(0, split).trim(), part.slice(split + 1).trim()];
}));
const cookie = (name, value, seconds) => `__Host-ve_${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax${seconds == null ? '' : `; Max-Age=${seconds}`}`;
const clearSession = () => [cookie('access', '', 0), cookie('refresh', '', 0), cookie('remember', '', 0)];
function sessionCookies(tokens, remember = true) {
  if (typeof tokens.access_token !== 'string' || typeof tokens.refresh_token !== 'string'
      || !/^[A-Za-z0-9_.-]{1,3800}$/.test(tokens.access_token) || !/^[A-Za-z0-9_-]{1,3800}$/.test(tokens.refresh_token)) {
    throw new APIError(502, 'Não foi possível iniciar sua sessão. Tente novamente.');
  }
  return [cookie('access', tokens.access_token, remember ? 30 * 86400 : null), cookie('refresh', tokens.refresh_token, remember ? 30 * 86400 : null)];
}
function configuration(env) {
  try {
    const supabase = new URL(env.SUPABASE_URL), app = new URL(env.APP_URL);
    if (supabase.protocol !== 'https:' || !/^[a-z0-9-]+\.supabase\.co$/.test(supabase.hostname)
        || supabase.origin !== supabase.href.replace(/\/$/, '') || app.protocol !== 'https:'
        || app.origin !== app.href.replace(/\/$/, '') || !env.SUPABASE_PUBLISHABLE_KEY) throw Error();
    return {supabase: supabase.origin, app: app.origin, key: env.SUPABASE_PUBLISHABLE_KEY, storage: env.STORAGE_ENABLED === 'true'};
  } catch { throw new APIError(503, 'O acesso ainda está sendo configurado. Tente novamente em instantes.'); }
}
async function boundedJSON(request, maximum) {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) throw new APIError(415, 'Envie os dados em JSON.');
  const reader = request.body?.getReader();
  let size = 0; const chunks = [];
  if (reader) while (true) {
    const {done, value} = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > maximum) { await reader.cancel(); throw new APIError(413, 'O arquivo ou os dados excedem o limite permitido.'); }
    chunks.push(value);
  }
  try {
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    return value;
  } catch { throw new APIError(400, 'Os dados enviados são inválidos.'); }
}

// Best-effort, per-isolate login throttle keyed by the client IP that Cloudflare reports.
// Supabase Auth keeps its own server-side limits; this only absorbs bursts before they reach it.
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
function loginAllowed(ip, maximum, now = Date.now()) {
  if (!ip) return true;
  const key = ip.slice(0, 64), entry = loginAttempts.get(key);
  if (!entry || entry.reset <= now) {
    if (loginAttempts.size >= 5000) {
      for (const [stale, value] of loginAttempts) { if (value.reset <= now || loginAttempts.size >= 5000) loginAttempts.delete(stale); if (loginAttempts.size < 4000) break; }
    }
    loginAttempts.set(key, {count: 1, reset: now + LOGIN_WINDOW_MS});
    return true;
  }
  entry.count += 1;
  return entry.count <= maximum;
}

// lot.meta = {engineVersion, rulesVersion, savedAt, thesis?, result:{...}}; mirrors viabil_private.clean_meta.
const RESULT_KEYS = ['residual', 'residualPV', 'vgv', 'units', 'computable', 'ca', 'height'];
function cleanMeta(meta) {
  if (meta == null) return undefined;
  const invalid = () => { throw new APIError(400, 'Resumo do resultado inválido.'); };
  if (typeof meta !== 'object' || Array.isArray(meta) || JSON.stringify(meta).length > 4000) invalid();
  const cleaned = {};
  for (const key of ['engineVersion', 'rulesVersion']) {
    if (meta[key] == null) continue;
    if (typeof meta[key] !== 'string' || !meta[key].length || meta[key].length > 40) invalid();
    cleaned[key] = meta[key];
  }
  if (meta.savedAt != null) {
    const value = meta.savedAt;
    if (!((typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e14)
        || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[0-9:.+Z-]{1,30}$/.test(value)))) invalid();
    cleaned.savedAt = value;
  }
  if (meta.thesis != null) {
    if (typeof meta.thesis !== 'string' || meta.thesis.length > 300) invalid();
    cleaned.thesis = meta.thesis;
  }
  if (meta.result != null) {
    if (typeof meta.result !== 'object' || Array.isArray(meta.result)) invalid();
    cleaned.result = {};
    for (const key of RESULT_KEYS) {
      if (!(key in meta.result)) continue;
      const value = meta.result[key];
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e15)) invalid();
      cleaned.result[key] = value;
    }
  }
  return cleaned;
}
const kpisOf = result => {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  return Object.fromEntries(RESULT_KEYS.filter(key => key in result && (result[key] === null || Number.isFinite(result[key]))).map(key => [key, result[key]]));
};
const summarize = study => ({
  id: study?.lot?.id ?? study?.id, name: study?.lot?.name ?? '', area: study?.lot?.area ?? null,
  updatedAt: study?.updatedAt ?? null, lastOpenedAt: study?.lastOpenedAt ?? null,
  scenario: {use: study?.scenario?.use ?? null}, kpis: kpisOf(study?.lot?.meta?.result),
});
const encodeCursor = item => base64url(encoder.encode(JSON.stringify([Math.max(item.updatedAt || 0, item.lastOpenedAt || 0), item.updatedAt || 0, item.id])));
function decodeCursor(value) {
  if (!value) return null;
  try {
    if (value.length > 300 || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error();
    const [a, u, i] = JSON.parse(atob(value.replace(/-/g, '+').replace(/_/g, '/')));
    if (![a, u].every(n => Number.isSafeInteger(n) && n >= 0) || typeof i !== 'string' || !/^[\w-]{1,80}$/.test(i)) throw Error();
    return {a, u, i};
  } catch { throw new APIError(400, 'Página inválida. Recarregue a lista de estudos.'); }
}
const after = (item, cursor) => {
  const activity = Math.max(item.updatedAt || 0, item.lastOpenedAt || 0), updated = item.updatedAt || 0;
  return activity < cursor.a || (activity === cursor.a && (updated < cursor.u || (updated === cursor.u && item.id > cursor.i)));
};
// Session payloads never carry the base64 photo; the image is served by GET /api/profile/photo.
async function slimUser(user, own = true) {
  if (!user || typeof user !== 'object' || !('avatar' in user || 'hasAvatar' in user)) return user;
  const data = typeof user.avatar === 'string' && user.avatar.startsWith('data:');
  const hasAvatar = user.hasAvatar ?? Boolean(user.avatar);
  if (!own) return {...user, avatar: null, hasAvatar};
  return {...user, hasAvatar, avatar: data ? `/api/profile/photo?v=${(await sha256(user.avatar)).slice(0, 12)}` : (user.avatar ?? null)};
}
const decodeBase64 = text => { const binary = atob(text.replace(/\s/g, '')); return Uint8Array.from(binary, character => character.charCodeAt(0)); };
const pdfShape = bytes => bytes.length >= 12 && new TextDecoder('latin1').decode(bytes.subarray(0, 5)) === '%PDF-'
  && new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 2048))).includes('%%EOF');
const storagePath = path => typeof path === 'string' && /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/.test(path);

// Read-only proxy for the municipal GeoServer (docs/research/gis-filipeia.md). The URL is fixed here;
// the client only supplies a coordinate inside João Pessoa. Layers mirror dist/zoning-lookup.js.
const GIS_WFS = 'https://filipeia.joaopessoa.pb.gov.br/geoserver/wfs';
const GIS_LAYERS = [
  ['digeoc:zoneamento2024', 'sigla,nome', 'intersects'],
  ['digeoc:zoneamento_pmjp_macrozoneamento_CAM', 'sigla,nome', 'intersects'],
  ['digeoc:faixas', 'Faixas', 'intersects'],
  ['digeoc:Hierarquia', 'Hierarquia,OBS', 'intersects'],
  ['digeoc:LOGRADOUROS_ATIVOS', 'the_geom,LOGRADOURO,Hierarquia', 'dwithin'],
  ['digeoc:ZEIS', 'nome', 'intersects'],
];
/* SIRGAS 2000 / UTM 25S (EPSG:31985), native system of the layers. */
function utm25S(lat, lng) {
  const a = 6378137, f = 1 / 298.257222101, e2 = f * (2 - f), ep2 = e2 / (1 - e2), k0 = .9996, rad = Math.PI / 180;
  const phi = lat * rad, lam = lng * rad, lam0 = -33 * rad, s = Math.sin(phi), c = Math.cos(phi), t = Math.tan(phi);
  const N = a / Math.sqrt(1 - e2 * s * s), T = t * t, C = ep2 * c * c, A = c * (lam - lam0);
  const M = a * ((1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 ** 3 / 256) * phi - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * phi)
    + (15 * e2 * e2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * phi) - (35 * e2 ** 3 / 3072) * Math.sin(6 * phi));
  const E = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5 / 120) + 5e5;
  const Nn = k0 * (M + N * t * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6 / 720)) + 1e7;
  return [Math.round(E * 100) / 100, Math.round(Nn * 100) / 100];
}
function gisQuery(lat, lng) {
  const [x, y] = utm25S(lat, lng), point = `POINT(${x} ${y})`;
  return GIS_WFS + '?' + new URLSearchParams({service: 'WFS', version: '1.0.0', request: 'GetFeature', outputFormat: 'application/json',
    srsName: 'EPSG:4326', typeName: GIS_LAYERS.map(l => l[0]).join(','), propertyName: GIS_LAYERS.map(l => `(${l[1]})`).join(''),
    CQL_FILTER: GIS_LAYERS.map(l => l[2] === 'dwithin' ? `DWITHIN(the_geom,${point},40,meters)` : `INTERSECTS(the_geom,${point})`).join(';')}).toString();
}
async function gisPoint(url, fetcher) {
  const latText = url.searchParams.get('lat') || '', lngText = url.searchParams.get('lng') || '';
  const numeric = /^-?\d{1,3}(?:\.\d{1,12})?$/;
  const lat = Number(latText), lng = Number(lngText);
  if (!numeric.test(latText) || !numeric.test(lngText) || !(lat >= -7.3 && lat <= -7 && lng >= -35 && lng <= -34.75)) {
    throw new APIError(400, 'Informe uma coordenada dentro de João Pessoa.');
  }
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const key = new Request(`https://gis-cache.viabileasy.invalid/point?lat=${lat.toFixed(6)}&lng=${lng.toFixed(6)}`);
  const cached = cache ? await cache.match(key).catch(() => null) : null;
  if (cached) return new Response(cached.body, cached);
  let text = '';
  try {
    const upstream = await fetcher(gisQuery(lat, lng), {redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: {Accept: 'application/json', 'User-Agent': 'ViabilEasy-GIS/1.0'}});
    text = upstream.status === 200 ? await upstream.text() : '';
    const data = JSON.parse(text);
    if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features)) throw Error();
  } catch { throw new APIError(503, 'Mapa oficial da Prefeitura indisponível agora.'); }
  const result = new Response(text, {headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400'}});
  if (cache) await cache.put(key, result.clone()).catch(() => null);
  return result;
}

export async function supabaseAPI(request, env, fetcher = fetch) {
  const outgoing = [];
  let response, cacheControl = 'private, no-store';
  try {
    const config = configuration(env), url = new URL(request.url), path = url.pathname, method = request.method;
    const jar = cookies(request);
    // Prevent preview hosts and forged Origin headers from accessing the production session.
    if (url.origin !== config.app) throw new APIError(403, 'Abra o endereço principal do site para acessar sua conta.');
    if (!['GET', 'HEAD'].includes(method) && (request.headers.get('Origin') !== config.app
        || request.headers.get('X-Viabileasy-Request') !== '1')) throw new APIError(403, 'Requisição não autorizada. Recarregue a página.');
    const provider = async (endpoint, {token, body, method = 'GET', raw, contentType} = {}) => {
      const result = await fetcher(config.supabase + endpoint, {
        // Workers supports manual/follow only. Never forward credentials to redirects.
        method, redirect: 'manual', signal: AbortSignal.timeout(15000),
        headers: {apikey: config.key, ...(token ? {Authorization: `Bearer ${token}`} : {}),
          ...(body ? {'Content-Type': 'application/json'} : {}), ...(raw ? {'Content-Type': contentType} : {})},
        ...(body ? {body: JSON.stringify(body)} : raw ? {body: raw} : {}),
      });
      if (result.status >= 300 && result.status < 400) {
        throw new APIError(503, 'O acesso está temporariamente indisponível.');
      }
      if (contentType === 'binary') return {ok: result.ok, status: result.status, bytes: result.ok ? new Uint8Array(await result.arrayBuffer()) : null};
      const data = await result.json().catch(() => null);
      return {ok: result.ok, status: result.status, data};
    };
    const callFunction = async (name, body, token) => {
      const result = await provider('/rest/v1/rpc/' + name, {method: 'POST', token, body});
      // PostgREST: PGRST202 = function not found in the schema cache (migration not applied yet).
      if (result.status === 404 && result.data?.code === 'PGRST202') throw migrationRequired();
      if (!result.ok || !result.data) throw new APIError(result.status === 401 ? 401 : 503, 'Não foi possível acessar os dados. Tente novamente.');
      if (result.data.error) throw new APIError(result.data.status || 400, result.data.error, result.data.code);
      return result.data;
    };
    const rpc = async (operation, payload, token) => {
      if (operation === 'ready') return callFunction('viabil_ready', {}, null);
      try { return await callFunction('viabil_api', {operation, payload}, token); }
      catch (error) {
        if (NEW_OPERATIONS.has(operation) && error instanceof APIError && error.status === 404
            && !error.code && error.message === 'Recurso não encontrado.') throw migrationRequired(NEW_OPERATIONS.get(operation));
        throw error;
      }
    };
    // Removed account or expired temporary password: revoke the Supabase session that was just opened.
    const endBlockedSession = async error => {
      if (!(error instanceof APIError && BLOCKED_SESSION.has(error.code))) return false;
      if (access) await provider('/auth/v1/logout?scope=local', {method: 'POST', token: access}).catch(() => null);
      outgoing.push(...clearSession());
      return true;
    };
    const storage = (endpoint, options = {}) => provider('/storage/v1' + endpoint, {token: access, ...options});
    const removeObjects = async paths => {
      const valid = (paths || []).filter(storagePath);
      if (!valid.length || !config.storage) return;
      // Best effort: an orphaned object is private and can be removed later from the dashboard.
      await storage('/object/documents', {method: 'DELETE', body: {prefixes: valid}}).catch(() => null);
    };
    let access = jar['__Host-ve_access'];
    const authenticate = async (required = true, allowRefresh = true) => {
      let result = access ? await provider('/auth/v1/user', {token: access}) : null;
      if (result && !result.ok && ![401, 403].includes(result.status)) throw new APIError(503, 'O acesso está temporariamente indisponível.');
      if (!result?.ok && allowRefresh && jar['__Host-ve_refresh']) {
        const refreshed = await provider('/auth/v1/token?grant_type=refresh_token', {method: 'POST', body: {refresh_token: jar['__Host-ve_refresh']}});
        if (refreshed.ok) {
          access = refreshed.data.access_token; outgoing.push(...sessionCookies(refreshed.data, jar['__Host-ve_remember'] !== '0'));
          result = await provider('/auth/v1/user', {token: access});
        } else if (![400, 401, 403].includes(refreshed.status)) throw new APIError(503, 'O acesso está temporariamente indisponível.');
      }
      if (result && !result.ok && ![401, 403].includes(result.status)) throw new APIError(503, 'O acesso está temporariamente indisponível.');
      if (!result?.ok) {
        outgoing.push(...clearSession());
        if (required) throw new APIError(401, 'Sua sessão terminou. Entre novamente para continuar.');
        return null;
      }
      if (!result.data.email || !result.data.email_confirmed_at) throw new APIError(403, 'Solicite ao administrador a validação da sua conta.', 'ACCOUNT_UNVERIFIED');
      return result.data;
    };
    const redirect = target => new Response(null, {status: 303, headers: {Location: target}});
    const studyRoute = path.match(/^\/api\/studies\/([\w-]{1,80})(?:\/(share|shares)(?:\/([0-9a-fA-F-]{36}))?)?$/);
    if (path === '/api/health' && method === 'GET') {
      response = json({status: 'ok', backend: 'cloudflare-supabase', version: '0.18.0'});
    } else if (path === '/api/gis/point' && method === 'GET') {
      response = await gisPoint(url, fetcher);
      cacheControl = 'public, max-age=86400';
    } else if (path === '/api/ready' && method === 'GET') {
      const ready = await rpc('ready', {}, null);
      response = json(ready, ready.status === 'ready' ? 200 : 503);
    } else if (path === '/api/auth/login' && method === 'POST') {
      const ip = request.headers.get('CF-Connecting-IP') || '';
      const maximum = Number.parseInt(env.LOGIN_MAX_ATTEMPTS, 10) > 0 ? Number.parseInt(env.LOGIN_MAX_ATTEMPTS, 10) : 10;
      if (!loginAllowed(ip, maximum)) throw new APIError(429, 'Muitas tentativas. Aguarde alguns minutos antes de entrar novamente.', 'LOGIN_RATE_LIMIT');
      const data = await boundedJSON(request, 8000);
      const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
          || typeof data.password !== 'string' || !data.password.length || data.password.length > 128) {
        throw new APIError(400, 'Informe seu e-mail e sua senha.');
      }
      const login = await provider('/auth/v1/token?grant_type=password', {method: 'POST', body: {email, password: data.password}});
      if (!login.ok) {
        if (login.status === 429) throw new APIError(429, 'Muitas tentativas. Aguarde alguns minutos antes de entrar novamente.');
        if (login.data?.error_code === 'email_not_confirmed') throw new APIError(403, 'Solicite ao administrador a validação da sua conta.', 'ACCOUNT_UNVERIFIED');
        // Accounts removed by the super administrator are banned in Supabase Auth.
        if (login.data?.error_code === 'user_banned') throw new APIError(403, 'Seu acesso foi removido. Fale com o administrador.', 'ACCOUNT_REMOVED');
        if (login.status >= 500 || login.data?.error_code === 'email_provider_disabled') throw new APIError(503, 'O acesso por e-mail está temporariamente indisponível.');
        throw new APIError(401, 'E-mail ou senha incorretos.');
      }
      if (ip) loginAttempts.delete(ip.slice(0, 64));
      access = login.data.access_token;
      await authenticate(true, false);
      let result;
      try { result = await rpc('session', {}, access); }
      catch (error) { await endBlockedSession(error); throw error; }
      const remember = data.remember === true;
      outgoing.push(...sessionCookies(login.data, remember), cookie('remember', remember ? '1' : '0', remember ? 30 * 86400 : null));
      response = json({...result, user: await slimUser(result.user)});
    } else if (path.startsWith('/api/auth/google') && env.GOOGLE_LOGIN_ENABLED !== 'true') {
      throw new APIError(404, 'Entre com seu e-mail e senha.');
    } else if (path === '/api/auth/google' && method === 'GET') {
      const verifier = random();
      const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
      outgoing.push(cookie('pkce', verifier, 600));
      const target = new URL(config.supabase + '/auth/v1/authorize');
      target.search = new URLSearchParams({provider: 'google', redirect_to: config.app + '/api/auth/google/callback',
        code_challenge: challenge, code_challenge_method: 's256', scopes: 'email profile'});
      response = redirect(target.href);
    } else if (path === '/api/auth/google/callback' && method === 'GET') {
      outgoing.push(cookie('pkce', '', 0));
      try {
        const verifier = jar['__Host-ve_pkce'], code = url.searchParams.get('code');
        if (url.searchParams.has('error') || !code || code.length > 2048 || !/^[A-Za-z0-9_-]{43}$/.test(verifier || '')) throw Error();
        const exchange = await provider('/auth/v1/token?grant_type=pkce', {method: 'POST', body: {auth_code: code, code_verifier: verifier}});
        if (!exchange.ok) throw Error();
        access = exchange.data.access_token;
        await authenticate(true, false);
        const session = await rpc('session', {}, access);
        outgoing.push(...sessionCookies(exchange.data));
        const status = session.user?.accountStatus;
        response = redirect(config.app + (status === 'approved' ? '/' : '/?auth_error=approval_' + (status === 'rejected' ? 'rejected' : 'pending')));
      } catch {
        outgoing.push(...clearSession()); response = redirect(config.app + '/?auth_error=google_failed');
      }
    } else if (path === '/api/auth/session' && method === 'GET') {
      const identity = await authenticate(false);
      let result = {user: null};
      if (identity) {
        try { result = await rpc('session', {}, access); }
        catch (error) {
          if (!await endBlockedSession(error)) throw error;
          // The browser shows the reason on the login screen; the cookies are already cleared.
          result = {user: null, authError: {code: error.code, message: error.message}};
        }
      }
      response = json({...result, user: await slimUser(result.user), googleEnabled: env.GOOGLE_LOGIN_ENABLED === 'true', googleOnly: false,
        passwordEnabled: true, registrationMode: 'admin', passwordRecovery: false});
    } else if (path === '/api/auth/password' && method === 'POST') {
      // Own password: Supabase Auth changes it with the user's JWT, then the RPC clears must_change_password.
      await authenticate();
      const data = await boundedJSON(request, 4000);
      checkPassword(data.password);
      const session = await rpc('session', {}, access);
      // An older database has no mustChangePassword flag and no password-changed operation.
      if (!session.user || !('mustChangePassword' in session.user)) throw migrationRequired(USERS_MIGRATION);
      const changed = await provider('/auth/v1/user', {method: 'PUT', token: access, body: {password: data.password}});
      if (!changed.ok) {
        const code = changed.data?.error_code;
        if (code === 'same_password') throw new APIError(400, 'Escolha uma senha diferente da atual.', 'SAME_PASSWORD');
        if (code === 'weak_password') throw new APIError(400, 'Esta senha é muito fraca. Escolha outra mais longa e menos previsível.', 'WEAK_PASSWORD');
        if (code === 'reauthentication_needed' || code === 'reauthentication_not_valid') {
          throw new APIError(403, 'Por segurança, entre novamente antes de trocar a senha.', 'REAUTHENTICATION_REQUIRED');
        }
        if (changed.status === 429) throw new APIError(429, 'Muitas tentativas. Aguarde alguns minutos.');
        if ([401, 403].includes(changed.status)) { outgoing.push(...clearSession()); throw new APIError(401, 'Sua sessão terminou. Entre novamente para continuar.'); }
        throw new APIError(503, 'Não foi possível trocar a senha agora. Tente novamente.');
      }
      const result = await rpc('password-changed', {}, access);
      response = json({ok: true, user: await slimUser(result.user)});
    } else if ((path === '/api/admin/users' && ['GET', 'POST'].includes(method)) || (path === '/api/admin/changes' && method === 'GET')
        || (ADMIN_USER_ROUTE.test(path) && (method === 'PATCH' ? !path.match(ADMIN_USER_ROUTE)[2] : method === 'POST' && path.match(ADMIN_USER_ROUTE)[2]))) {
      // User management (docs/usuarios-permissoes.md). The database checks the approved super_admin on every call.
      await authenticate();
      const match = path.match(ADMIN_USER_ROUTE);
      const pick = (source, keys) => Object.fromEntries(keys.filter(key => key in source).map(key => [key, source[key]]));
      const query = keys => Object.fromEntries(keys.map(key => [key, url.searchParams.get(key)])
        .filter(([, value]) => value !== null && value !== '').map(([key, value]) => [key, value.slice(0, 200)]));
      if (path === '/api/admin/changes') response = json(await rpc('admin-changes', query(['limit']), access));
      else if (path === '/api/admin/users' && method === 'GET') response = json(await rpc('admin-users', query(['q', 'role', 'status']), access));
      else if (path === '/api/admin/users') {
        const data = await boundedJSON(request, 4000);
        response = json(await rpc('admin-user-create', pick(data, ['name', 'email', 'role']), access), 201);
      } else if (method === 'PATCH') {
        const data = await boundedJSON(request, 4000);
        response = json(await rpc('admin-user-update', {...pick(data, ['name', 'role', 'mfaRequired']), id: match[1].toLowerCase()}, access));
      } else {
        await boundedJSON(request, 2000);
        const operation = {'reset-password': 'admin-user-reset-password', remove: 'admin-user-remove', restore: 'admin-user-restore'}[match[2]];
        response = json(await rpc(operation, {id: match[1].toLowerCase()}, access));
      }
    } else if (path === '/api/auth/logout' && method === 'POST') {
      await authenticate(false);
      if (access) {
        const result = await provider('/auth/v1/logout?scope=local', {method: 'POST', token: access});
        if (!result.ok && ![401, 403].includes(result.status)) throw new APIError(503, 'Não foi possível sair agora. Tente novamente.');
      }
      outgoing.push(...clearSession(), cookie('pkce', '', 0)); response = json({ok: true});
    } else if (/^\/api\/auth\//.test(path)) {
      throw new APIError(404, 'Para criar ou recuperar sua conta, fale com o administrador.', 'CONTACT_ADMIN');
    } else if (/^\/api\/share\/[^/]+$/.test(path) && method === 'GET') {
      // Public, read-only: the token is the only credential and only its hash is stored.
      const token = path.slice('/api/share/'.length);
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new APIError(404, 'Este link expirou, foi revogado ou não existe.');
      response = json(await callFunction('viabil_share', {token}, null), 200, {'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer'});
    } else if (path === '/api/studies' && method === 'GET') {
      await authenticate();
      if (url.searchParams.get('full') === '1') response = json(await rpc('studies', {}, access));
      else {
        const limitText = url.searchParams.get('limit') || '50';
        if (!/^\d{1,3}$/.test(limitText)) throw new APIError(400, 'Limite inválido.');
        const limit = Math.min(Math.max(Number(limitText), 1), 100), cursor = decodeCursor(url.searchParams.get('cursor'));
        let page;
        try { page = await rpc('studies-summary', {limit, ...(cursor ? {cursor} : {})}, access); }
        catch (error) {
          if (error.code !== 'MIGRATION_REQUIRED') throw error;
          // Older database: summarize in the Worker so the browser still receives a small payload.
          const all = (await rpc('studies', {}, access)).studies.map(summarize).filter(item => !cursor || after(item, cursor));
          page = {studies: all.slice(0, limit), hasMore: all.length > limit};
        }
        const last = page.studies.at(-1);
        response = json({studies: page.studies, hasMore: Boolean(page.hasMore), nextCursor: page.hasMore && last ? encodeCursor(last) : null,
          ...(Number.isInteger(page.total) ? {total: page.total} : {}), format: 'summary'});
      }
    } else if (studyRoute && (studyRoute[2] === 'share' && (method === 'POST' && !studyRoute[3] || method === 'DELETE' && studyRoute[3])
        || studyRoute[2] === 'shares' && !studyRoute[3] && method === 'GET')) {
      await authenticate();
      const id = studyRoute[1];
      if (method === 'POST') {
        const token = random();
        const result = await rpc('share-create', {id, token}, access);
        response = json({share: result.share, token, url: `${config.app}/share.html#t=${token}`}, 201);
      } else if (method === 'GET') response = json(await rpc('shares', {id}, access));
      else response = json(await rpc('share-delete', {id, shareId: studyRoute[3].toLowerCase()}, access));
    } else if (path === '/api/account/export' && method === 'GET') {
      await authenticate();
      const result = await rpc('account-export', {}, access);
      response = json(result, 200, {'Content-Disposition': 'attachment; filename="viabileasy-meus-dados.json"'});
    } else if (path === '/api/account' && method === 'DELETE') {
      await authenticate();
      const data = await boundedJSON(request, 2000);
      if (data.confirm !== 'EXCLUIR') throw new APIError(400, 'Digite EXCLUIR para confirmar a exclusão.', 'CONFIRMATION_REQUIRED');
      const result = await rpc('account-delete', {confirm: 'EXCLUIR'}, access);
      await removeObjects(result.storagePaths);
      // Revoke every refresh token of this Auth user; the Auth record itself is removed by an admin.
      await provider('/auth/v1/logout?scope=global', {method: 'POST', token: access}).catch(() => null);
      outgoing.push(...clearSession(), cookie('pkce', '', 0));
      response = json({ok: true, authUserRemains: true,
        message: 'Seus dados foram excluídos. O administrador concluirá a remoção do seu acesso.'});
    } else if (path === '/api/profile/photo' && method === 'GET') {
      await authenticate();
      let image;
      try { image = (await rpc('photo-get', {}, access)).image; }
      catch (error) {
        if (error.code !== 'MIGRATION_REQUIRED') throw error;
        image = (await rpc('session', {}, access)).user?.avatar;
      }
      const match = typeof image === 'string' && image.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/);
      if (!match) throw new APIError(404, 'Foto não encontrada.');
      response = new Response(decodeBase64(match[2]), {headers: {'Content-Type': match[1], 'Content-Security-Policy': "default-src 'none'; sandbox"}});
      cacheControl = 'private, max-age=300';
    } else if (path === '/api/documents/upload' && method === 'POST') {
      // Direct browser upload (files above the Worker body limit): reserve, then PUT to a signed URL.
      if (!config.storage) throw new APIError(404, 'O envio direto de arquivos não está habilitado.');
      await authenticate();
      const data = await boundedJSON(request, 20000);
      delete data.pdf;
      const reserved = await rpc('document-reserve', data, access);
      await removeObjects(reserved.releasedPaths);
      const signed = await storage(`/object/upload/sign/documents/${reserved.path}`, {method: 'POST', body: {}});
      if (!signed.ok || typeof signed.data?.url !== 'string') {
        await rpc('delete-document', {id: reserved.document.id}, access).catch(() => null);
        throw new APIError(503, 'Não foi possível preparar o envio do arquivo. Tente novamente.');
      }
      response = json({document: reserved.document, upload: {method: 'PUT', url: config.supabase + '/storage/v1' + signed.data.url,
        headers: {'Content-Type': 'application/pdf', 'x-upsert': 'false'}, complete: `/api/documents/${reserved.document.id}/complete`}}, 201);
    } else if (/^\/api\/documents\/[0-9a-fA-F-]{36}\/complete$/.test(path) && method === 'POST') {
      if (!config.storage) throw new APIError(404, 'O envio direto de arquivos não está habilitado.');
      const identity = await authenticate();
      const id = path.split('/')[3].toLowerCase(), object = `${identity.id}/${id}.pdf`;
      const stored = await storage(`/object/authenticated/documents/${object}`, {contentType: 'binary'});
      if (!stored.ok || !stored.bytes) throw new APIError(409, 'O arquivo ainda não foi recebido. Envie novamente.');
      if (stored.bytes.length > 10 * 1024 * 1024 || !pdfShape(stored.bytes)) {
        await removeObjects([object]); await rpc('delete-document', {id}, access).catch(() => null);
        throw new APIError(400, 'O arquivo não possui a estrutura esperada de um PDF.');
      }
      try { response = json(await rpc('document-complete', {id, sha256: await sha256(stored.bytes), size: String(stored.bytes.length)}, access)); }
      catch (error) {
        if (error.status === 409) { await removeObjects([object]); await rpc('delete-document', {id}, access).catch(() => null); }
        throw error;
      }
    } else {
      const routes = [
        ['GET', /^\/api\/usage$/, 'usage'],
        ['GET', /^\/api\/studies\/([\w-]{1,80})$/, 'study'],
        ['PUT', /^\/api\/studies\/([\w-]{1,80})$/, 'save-study'],
        ['POST', /^\/api\/studies\/([\w-]{1,80})\/open$/, 'open-study'],
        ['DELETE', /^\/api\/studies\/([\w-]{1,80})$/, 'delete-study'],
        ['PUT', /^\/api\/profile$/, 'profile'], ['PUT', /^\/api\/profile\/photo$/, 'photo'],
        ['GET', /^\/api\/documents$/, 'documents'], ['POST', /^\/api\/documents$/, 'add-document'],
        ['GET', /^\/api\/documents\/([\w-]{1,80})\/file$/, 'file'], ['DELETE', /^\/api\/documents\/([\w-]{1,80})$/, 'delete-document'],
        ['GET', /^\/api\/admin\/overview$/, 'overview'], ['GET', /^\/api\/admin\/audit$/, 'audit'],
        ['POST', /^\/api\/admin\/users\/([\w-]{1,80})\/review$/, 'review'],
        ['POST', /^\/api\/admin\/users\/([\w-]{1,80})\/credits$/, 'credits'],
      ];
      const route = routes.find(([verb, pattern]) => verb === method && pattern.test(path));
      if (!route) throw new APIError(404, 'Recurso não encontrado.');
      const identity = await authenticate();
      const operation = route[2];
      const data = ['POST', 'PUT'].includes(method) ? await boundedJSON(request, operation === 'add-document' ? 15 * 1024 * 1024 : 800000) : {};
      if (operation === 'save-study' && data.lot && typeof data.lot === 'object' && 'meta' in data.lot) {
        const meta = cleanMeta(data.lot.meta);
        if (meta === undefined) delete data.lot.meta; else data.lot.meta = meta;
      }
      const payload = {...data, id: path.match(route[1])[1],
        ...(operation === 'documents' ? {page: url.searchParams.get('page') || '0', lotId: url.searchParams.get('lotId') || ''} : {})};
      if (operation === 'add-document' && config.storage) {
        // Same browser contract as before, but the bytes go to the private bucket instead of a bytea column.
        if (typeof data.pdf !== 'string' || data.pdf.length > 13981016 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.pdf)) throw new APIError(400, 'PDF inválido.');
        const bytes = decodeBase64(data.pdf);
        if (bytes.length > 10 * 1024 * 1024) throw new APIError(413, 'Use um PDF de até 10 MB.');
        if (!pdfShape(bytes)) throw new APIError(400, 'O arquivo não possui a estrutura esperada de um PDF.');
        const digest = await sha256(bytes);
        delete payload.pdf;
        const reserved = await rpc('document-reserve', {...payload, size: bytes.length, sha256: digest}, access);
        await removeObjects(reserved.releasedPaths);
        const uploaded = await storage(`/object/documents/${reserved.path}`, {method: 'POST', raw: bytes, contentType: 'application/pdf'});
        if (!uploaded.ok) {
          await rpc('delete-document', {id: reserved.document.id}, access).catch(() => null);
          throw new APIError(503, 'Não foi possível armazenar o arquivo. Tente novamente.');
        }
        response = json(await rpc('document-complete', {id: reserved.document.id, sha256: digest, size: String(bytes.length)}, access), 201);
      } else {
        const result = await rpc(operation, payload, access);
        if (operation === 'file' && result.storagePath) {
          if (!storagePath(result.storagePath)) throw new APIError(404, 'Documento não encontrado ou sem acesso.');
          const signed = await storage(`/object/sign/documents/${result.storagePath}`, {method: 'POST', body: {expiresIn: 60}});
          if (!signed.ok || typeof signed.data?.signedURL !== 'string') throw new APIError(503, 'Não foi possível liberar o download agora. Tente novamente.');
          const target = new URL(config.supabase + '/storage/v1' + signed.data.signedURL);
          target.searchParams.set('download', result.filename || 'documento.pdf');
          response = redirect(target.href);
        } else if (operation === 'file') {
          response = new Response(decodeBase64(result.pdf), {headers: {
            'Content-Type': 'application/pdf', 'Content-Security-Policy': "default-src 'none'; sandbox",
            'Content-Disposition': `attachment; filename="documento.pdf"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
          }});
        } else {
          if (operation === 'delete-document') await removeObjects([result.storagePath]);
          if (operation === 'delete-study') await removeObjects(result.storagePaths);
          if (result.user && ['profile', 'photo', 'review'].includes(operation)) result.user = await slimUser(result.user, result.user.id === identity.id);
          response = json(result, operation === 'add-document' ? 201 : 200);
        }
      }
    }
  } catch (error) {
    response = json({error: error instanceof APIError ? error.message : 'Não foi possível concluir agora. Tente novamente.',
      ...(error instanceof APIError && error.code ? {code: error.code} : {})}, error instanceof APIError ? error.status : 503);
  }
  for (const value of outgoing) response.headers.append('Set-Cookie', value);
  response.headers.set('Cache-Control', cacheControl);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  if (!response.headers.has('Referrer-Policy')) response.headers.set('Referrer-Policy', 'same-origin');
  response.headers.set('Strict-Transport-Security', 'max-age=31536000');
  return response;
}
