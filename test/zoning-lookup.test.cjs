const test = require('node:test');
const assert = require('node:assert/strict');
const Z = require('../dist/zoning-lookup.js');

const point = {lat: -7.154466, lng: -34.827204};
// Forma real da resposta do GeoServer Filipeia (consulta única, WFS 1.0.0, EPSG:4326), com valores simulados.
const fc = (...features) => ({type: 'FeatureCollection', features});
const zone = (sigla, id = 96) => ({type: 'Feature', id: `zoneamento2024.${id}`, geometry: null, properties: {sigla, nome: 'Zona Habitacional  1'}});
const macro = (sigla, id = 28) => ({type: 'Feature', id: `zoneamento_pmjp_macrozoneamento_CAM.${id}`, geometry: null, properties: {sigla, nome: 'Macrozona'}});
const faixa = (n) => ({type: 'Feature', id: `faixas.${n}`, geometry: null, properties: {Faixas: `${n}�`}});
const street = (name, hierarchy, dLat, id = 1) => ({type: 'Feature', id: `LOGRADOUROS_ATIVOS.${id}`, properties: {LOGRADOURO: name, Hierarquia: hierarchy},
  geometry: {type: 'MultiLineString', coordinates: [[[point.lng - 0.001, point.lat + dLat], [point.lng + 0.001, point.lat + dLat]]]}});
const hierarchy = (value) => ({type: 'Feature', id: 'Hierarquia.5', geometry: null, properties: {Hierarquia: value, OBS: null}});
const zeis = (nome) => ({type: 'Feature', id: 'ZEIS.3', geometry: null, properties: {nome}});
const at = '2026-11-26T12:00:00.000Z';

test('mapeamento de códigos oficiais para o app', () => {
  assert.deepEqual(Z.mapZone('ZH1'), {official: 'ZH1', zone: 'ZH1'});
  assert.deepEqual(Z.mapZone(' zh-5 '), {official: 'ZH5', zone: 'ZH5'});
  assert.deepEqual(Z.mapZone('ZCS4'), {official: 'ZCS4', zone: 'other'});
  assert.equal(Z.mapZone(''), null);
  assert.equal(Z.mapMacrozone('MAD1'), 'MAD1');
  assert.equal(Z.mapMacrozone('MAP'), 'MPA', 'a camada usa MAP; o app usa MPA');
  assert.equal(Z.mapMacrozone('MBD'), 'MBD');
  assert.equal(Z.mapMacrozone('ZAP'), null, 'macrozoneamento antigo não é aceito');
  assert.deepEqual(['Vias Locais', 'VIAS COLETORAS', 'Vias Arteriais', 'Vias Expressas', 'Diretrizes Vi�rias', '', null].map(Z.mapRoadClass),
    ['local', 'coletora', 'arterial', 'expressa', 'guideline', null, null]);
  assert.equal(Z.faixaNumber('3ª'), 3);
  assert.equal(Z.faixaNumber('9�'), 9);
  assert.equal(Z.codeLabel('ZH1'), 'ZH-1');
});

test('projeção SIRGAS 2000 / UTM 25S confere com valor de referência', () => {
  const [e, n] = Z.toUtm25S(-7.115, -34.824);
  assert.ok(Math.abs(e - 298553.84) < 0.05 && Math.abs(n - 9213140.99) < 0.05, `${e} ${n}`);
});

test('URL envia só a coordenada e consulta as seis camadas numa requisição', () => {
  const url = new URL(Z.buildQueryUrl(point.lat, point.lng));
  assert.equal(url.origin, 'https://filipeia.joaopessoa.pb.gov.br');
  assert.equal(url.searchParams.get('request'), 'GetFeature');
  assert.equal(url.searchParams.get('typeName').split(',').length, 6);
  assert.equal(url.searchParams.get('CQL_FILTER').split(';').length, 6);
  assert.match(url.searchParams.get('CQL_FILTER'), /DWITHIN\(the_geom,POINT\(\d+\.?\d* \d+\.?\d*\),40,meters\)/);
});

test('interpretação completa: "ZH-1 · via local · MAD-1 · fora da faixa de orla"', () => {
  const r = Z.interpret(fc(zone('ZH1'), macro('MAD1'), street('RUA DOUTOR EPHIGENIO BARBOSA DA SILVA', 'Vias Locais', 0.00005)), point, {consultedAt: at});
  assert.equal(r.zone, 'ZH1');
  assert.equal(r.macrozone, 'MAD1');
  assert.equal(r.roadClass, 'local');
  assert.equal(r.coastal, 'outside');
  assert.equal(r.confidence, 'oficial');
  assert.equal(Z.summary(r), 'ZH-1 · via local · MAD-1 · fora da faixa de orla');
  assert.equal(r.sources.length, 6);
  assert.ok(r.sources.every(s => s.consultedAt === at && s.url.includes('filipeia') && s.layer.startsWith('digeoc:')));
  assert.equal(r.streets[0].name, 'Rua Doutor Ephigenio Barbosa da Silva');
  assert.ok(Math.abs(r.streets[0].distance - 5.6) < 0.5);
});

test('via mais próxima define a classe; outras vias viram nota de esquina', () => {
  const r = Z.interpret(fc(zone('ZH2'), macro('MAD2'), street('AVENIDA A', 'Vias Arteriais', 0.0002, 1), street('RUA B', 'Vias Locais', -0.00008, 2)), point);
  assert.equal(r.roadClass, 'local');
  assert.match(r.notes.join(' '), /esquina.*Avenida A · via arterial/);
});

test('faixa de orla, zona fora do catálogo e ZEIS', () => {
  const r = Z.interpret(fc(zone('ZCS3'), macro('MAD1'), faixa(9), street('RUA C', 'VIAS COLETORAS', 0.0001), zeis('COMUNIDADE X')), point);
  assert.equal(r.zone, 'other');
  assert.equal(r.officialZone, 'ZCS3');
  assert.equal(r.coastal, 'inside');
  assert.equal(r.coastalStrip, 9);
  assert.equal(r.special, 'zeis');
  assert.equal(Z.summary(r), 'ZCS-3 · via coletora · MAD-1 · dentro da faixa de orla');
  const ctx = Z.toUrbanContext({...r, consultedAt: at}, {catalogId: 'CAT', ordinary: true});
  assert.equal(ctx.regime, 'special', 'ZEIS nunca vira regime ordinário');
  assert.equal(ctx.zone, 'other');
});

test('parcial sem logradouro; diretriz viária gera alerta e não vira classe', () => {
  const r = Z.interpret(fc(zone('ZH4'), macro('MBD'), hierarchy('Diretrizes Viárias'), street('DIRETRIZ', 'Diretrizes Viárias', 0)), point);
  assert.equal(r.roadClass, null);
  assert.equal(r.confidence, 'parcial');
  assert.equal(r.special, 'road-guideline');
  assert.match(r.notes.join(' '), /diretriz viária/);
});

test('respostas vazias ou inválidas ficam indisponíveis', () => {
  assert.equal(Z.interpret(fc(), point).confidence, 'indisponível');
  assert.equal(Z.interpret({}, point).confidence, 'indisponível');
  assert.equal(Z.interpret(fc(), point).coastal, '');
  assert.equal(Z.summary(Z.interpret(fc(), point)), '');
});

test('toUrbanContext mantém o formato de setback-ui e só usa ordinary com confirmação', () => {
  const r = Z.interpret(fc(zone('ZH1'), macro('MAD1'), street('RUA D', 'Vias Locais', 0.00005)), point, {consultedAt: at});
  const ctx = Z.toUrbanContext(r, {catalogId: 'JP-LC169-2024-RECUOS-v1', front: 2});
  assert.deepEqual({mode: ctx.mode, zone: ctx.zone, coastal: ctx.coastal, regime: ctx.regime, roadClass: ctx.roadClass, macrozone: ctx.macrozone, catalogId: ctx.catalogId, streetEdges: ctx.streetEdges, roads: ctx.roads},
    {mode: 'catalog', zone: 'ZH1', coastal: 'outside', regime: '', roadClass: 'local', macrozone: 'MAD1', catalogId: 'JP-LC169-2024-RECUOS-v1', streetEdges: [2], roads: {}});
  assert.equal(Z.toUrbanContext(r, {catalogId: 'x', ordinary: true}).regime, 'ordinary');
  assert.match(ctx.reference, /2026-11-26/);
});

test('detect: cache, fallback do proxy para o acesso direto e falha de rede', async () => {
  Z.clearCache();
  Z.configure({proxy: '/api/gis/point', direct: true});
  const calls = [];
  const ok = fc(zone('ZH1'), macro('MAD1'), street('RUA E', 'Vias Locais', 0.00005));
  const fetcher = async (url) => { calls.push(String(url)); return url.startsWith('/api') ? {ok: true, json: async () => ({})} : {ok: true, json: async () => ok}; };
  const r1 = await Z.detect(point, {fetch: fetcher});
  assert.equal(r1.confidence, 'oficial');
  assert.equal(calls.length, 2, 'proxy sem FeatureCollection cai para o GeoServer');
  assert.match(calls[0], /^\/api\/gis\/point\?lat=-7\.154466&lng=-34\.827204$/);
  await Z.detect(point, {fetch: fetcher});
  assert.equal(calls.length, 2, 'segunda consulta vem do cache');
  const failing = await Z.detect({lat: -7.12, lng: -34.85}, {fetch: async () => { throw new TypeError('Failed to fetch'); }});
  assert.equal(failing.confidence, 'indisponível');
  assert.equal((await Z.detect({lat: 10, lng: 10}, {fetch: fetcher})).confidence, 'indisponível');
});

test('detect respeita o tempo limite', async () => {
  Z.clearCache();
  Z.configure({proxy: null, direct: true});
  const hanging = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'}))));
  const started = Date.now();
  const r = await Z.detect({lat: -7.13, lng: -34.86}, {fetch: hanging, timeout: 50});
  assert.equal(r.confidence, 'indisponível');
  assert.match(r.notes[0], /não respondeu/);
  assert.ok(Date.now() - started < 2000);
  assert.equal(Z.TIMEOUT_MS, 8000);
  Z.configure({proxy: '/api/gis/point'});
});
