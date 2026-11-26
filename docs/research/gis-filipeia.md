# GeoServer Filipeia (PMJP): enquadramento urbanístico por ponto

Consulta feita em **26/11/2026**, só leitura pública e anônima. Nas consultas por ponto, só a coordenada foi enviada.

- Serviço: `https://filipeia.joaopessoa.pb.gov.br/geoserver` (GeoServer atrás de CDN Imperva/openresty)
- WFS GetCapabilities: `…/geoserver/ows?service=WFS&version=2.0.0&request=GetCapabilities`. Retornou 99 feature types, incluindo exemplos padrão do GeoServer (`tiger:*`, `sf:*`, `topp:*`).
- WMS GetCapabilities: `…/geoserver/wms?service=WMS&version=1.3.0&request=GetCapabilities`. Retornou 107 camadas. As camadas de zoneamento também existem no WFS. O WMS tem ainda `zoneamento2023`, `DecetoZone` e grupos de exibição.
- Sistema nativo de todas as camadas abaixo: **EPSG:31985** (SIRGAS 2000 / UTM 25S). A saída é pedida com `srsName=EPSG:4326`. No WFS 1.0.0, a ordem dos eixos é lon, lat.
- Os metadados (`Abstract`) estão vazios. A data e a lei de origem de cada camada não aparecem no serviço. A correspondência com a legislação, descrita abaixo, foi inferida pelos códigos.

## Camadas usadas pelo ViabilEasy (`dist/zoning-lookup.js`)

| Chave | Camada (typeName) | Campos | Filtro | Valores observados | Mapeamento no app |
|---|---|---|---|---|---|
| zona | `digeoc:zoneamento2024` (184 polígonos) | `sigla`, `nome`, `tipo` | `INTERSECTS` ponto | ZH1–ZH5, ZCS1–ZCS7, ZEPA1–3, ZBD, ZI1/ZI2, ZDTRL, ZDTRS | `ZH1..ZH5` → `zone` igual. Demais siglas → `zone:'other'` e `officialZone` com a sigla (fora do catálogo de recuos) |
| macrozona | `digeoc:zoneamento_pmjp_macrozoneamento_CAM` (31) | `sigla`, `nome` | `INTERSECTS` | MAD1, MAD2, MAD3, MBD, **MAP**, vazio | MAD1/2/3 e MBD → iguais. **MAP → `MPA`**. Vazio → `null` |
| orla | `digeoc:faixas` (9) | `Faixas` = "1ª"…"9ª" | `INTERSECTS` | 9 subfaixas paralelas à costa, ≈ 50 m cada (≈ 450–500 m no total, medido em −7,115 e −7,09) | Qualquer subfaixa → `coastal:'inside'` (e `coastalStrip`). Nenhuma → `'outside'` |
| via | `digeoc:LOGRADOUROS_ATIVOS` (23.980 linhas) | `LOGRADOURO`, `Hierarquia`, `the_geom` | `DWITHIN` 40 m | Vias Locais, VIAS COLETORAS, Vias Arteriais, Vias Expressas, Diretrizes Viárias, vazio | locais → `local`, coletoras → `coletora`, arteriais → `arterial`, expressas → `expressa`. Diretriz não vira classe. A classe adotada é a da linha mais próxima; vias a até +20 m entram em nota como possível esquina |
| diretriz | `digeoc:Hierarquia` (5 polígonos) | `Hierarquia`, `OBS` | `INTERSECTS` | Eixos Troncais, Vias Coletoras/Arteriais/Expressas (caixas viárias), Diretrizes Viárias ("Atingimento por Diretriz Viária em Elaboração") | Diretriz → `special:'road-guideline'` e alerta |
| ZEIS | `digeoc:ZEIS` | `nome`, `lei`, `processo` | `INTERSECTS` | — | `special:'zeis'` → `regime:'special'`. Nunca resulta em `ordinary` |

A consulta é **uma única requisição GET**: WFS 1.0.0 com vários `typeName`, `propertyName=(…)(…)` e `CQL_FILTER` separado por `;`. O ponto vai em UTM 25S, convertido no cliente, porque `SRID=4326;POINT` conflita com o separador `;`. Tempo medido: cerca de 2 s. Resposta: menos de 1 KB.

Exemplo verificado: o ponto −7,154466, −34,827204 retorna "ZH-1 · via local · MAD-1 · fora da faixa de orla" (via mais próxima: R. Dr. Ephigenio Barbosa da Silva, a 8 m).

Outros testes:
- Tambaú (−7,115, −34,824): ZH-3 · via coletora · MAD-1 · 3ª subfaixa da orla.
- Mangabeira (−7,17, −34,838): ZH-2 · via local · MAD-2.
- Centro (−7,1195, −34,882): ZCS-1 · MAD-1, sem logradouro a até 40 m.

### Codificação

Os campos `nome` e `Hierarquia` de algumas camadas chegam em Latin-1 dentro de JSON declarado como UTF-8. O navegador decodifica `Diretrizes Viárias` como `Diretrizes Vi�rias`. Por isso o mapeamento usa a `sigla` e trechos ASCII, sem depender de acentos.

## Camadas avaliadas e não usadas

- `digeoc:Macrozoneamento`: classificação antiga (ZAP, ZANP, ZNA, ZPA, SAA, SPP). Não corresponde às macrozonas MAD/MBD/MPA do app.
- `digeoc:Zoneamento`: zoneamento anterior (ZR1–3, ZA1–7, ZGE, ZT, ZEP…).
- `zoneamento_municipal_apoio` e `Zoneamento_Entrega_Consorcio`: versões de trabalho de `zoneamento2024`, com os mesmos campos.
- `Decreto_zoneamento`: alterações pontuais por decreto (`Decreto`, `Zona`). É candidata a alerta futuro.
- `100M_BARREIRA_CABO_BRANCO` e `Area Restricao Adicional - Altiplano Cabo Branco`: restrições locais. São candidatas a alerta de regime especial.
- `Centro HistoricoIPHAEP`, `Centro Historico_IPHAN`, `Tombamento_IPHAN`, `TOMBAMENTO_IPHAEP`, `Area_de_Preservacao_Permanente`, `ZonaProtecaoAeroporto`: regimes especiais. Ficam como próxima etapa; hoje o usuário declara a ausência de regime especial.
- `digeoc:Lotes` (`CODI_LOTE`, `DESC_LOGR`, `NUME_IMOV`, `SITUACAO`, `CODI_CART`): permitiria buscar por inscrição e obter o polígono do lote. Não há camada pública de **matrícula**; a busca por matrícula no app continua demonstrativa.

## CORS e acesso a partir de `https://viabileasy.pages.dev`

- `GetCapabilities` e `GetFeature` respondem `200` **sem** `Access-Control-Allow-Origin`, mesmo quando a requisição tem `Origin: https://viabileasy.pages.dev`.
- O preflight `OPTIONS` responde `403`.
- JSONP (`outputFormat=text/javascript`) está desabilitado e retorna ServiceException.
- `GetFeatureInfo` também não tem CORS.
- No navegador (Chromium, origem `http://127.0.0.1`), a chamada direta foi bloqueada pela política de CORS. O módulo cai no estado "indisponível" e o fluxo segue manual, como hoje.
- As imagens WMS (ortofoto `digeoc:2021_20cm`) funcionam sem CORS, porque são carregadas como `<img>`.

**Conclusão:** em produção, a detecção depende de uma rota proxy same-origin. `ZoningLookup` tenta primeiro `/api/gis/point?lat=…&lng=…` e depois o acesso direto. Se a resposta não for uma FeatureCollection (por exemplo, `{}` ou 404), passa para a próxima tentativa. O tempo limite total é 8 s.

## Proposta de rota `/api/gis/point` no Worker (`server/pages-supabase.mjs`)

Esta rota não foi implementada. Ela é pública, só GET e não é um proxy aberto: o Worker monta a URL fixa e aceita apenas `lat`/`lng` dentro do recorte do município. A resposta fica em cache por 1 dia.

```js
// topo do arquivo
const GIS_WFS = 'https://filipeia.joaopessoa.pb.gov.br/geoserver/wfs';
function utm25S(lat, lng) { /* copiar toUtm25S de dist/zoning-lookup.js */ }
function gisQuery(lat, lng) { /* copiar buildQueryUrl de dist/zoning-lookup.js (ou importar o mesmo arquivo) */ }

// em supabaseAPI, antes das rotas autenticadas:
} else if (path === '/api/gis/point' && method === 'GET') {
  const lat = Number(url.searchParams.get('lat')), lng = Number(url.searchParams.get('lng'));
  if (!(lat >= -7.3 && lat <= -7 && lng >= -35 && lng <= -34.75)) throw new APIError(400, 'Coordenada fora de João Pessoa.');
  const key = new Request(`https://gis.cache/point?lat=${lat.toFixed(6)}&lng=${lng.toFixed(6)}`);
  const cached = await caches.default.match(key);
  if (cached) response = cached;
  else {
    const upstream = await fetcher(gisQuery(lat, lng), {redirect: 'manual', signal: AbortSignal.timeout(7000),
      headers: {Accept: 'application/json', 'User-Agent': 'ViabilEasy-GIS/1.0'}});
    const text = upstream.ok ? await upstream.text() : '';
    if (!text.startsWith('{"type":"FeatureCollection"')) throw new APIError(502, 'Mapa oficial indisponível.');
    response = new Response(text, {headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400'}});
    await caches.default.put(key, response.clone());
  }
```

A verificação `url.origin !== config.app` do início de `supabaseAPI` já impede o uso a partir de hosts de preview. Teste sugerido em `test/pages-supabase.test.mjs`:
- `lat`/`lng` fora do recorte → 400;
- `fetcher` recebe só o host `filipeia.joaopessoa.pb.gov.br`;
- a resposta não FeatureCollection → 502.

## Origens para `connect-src` (se uma CSP for adicionada em `dist/_headers`)

- `'self'`: inclui `/api/gis/point`.
- `https://filipeia.joaopessoa.pb.gov.br`: tentativa direta. Pode ser omitida quando o proxy existir.
- `https://photon.komoot.io`: geocodificação de endereços, já usada em `parcel-map.js`.
- `img-src`: `https://filipeia.joaopessoa.pb.gov.br` (WMS) e `https://tile.openstreetmap.org`.

## Limitações conhecidas

- A consulta usa o **ponto** marcado (ou o centroide do perímetro), não o polígono inteiro. Um lote na divisa de zona ou da faixa de orla pode ter enquadramento misto.
- A classe da via vem do eixo mais próximo, que nem sempre é a testada. O usuário confirma e pode ajustar na análise.
- O resultado é sempre uma sugestão e não substitui a certidão de uso do solo. Só vai para `state.lot.urbanContext` depois de **Confirmar**. `regime:'ordinary'` exige uma marcação explícita do usuário.
