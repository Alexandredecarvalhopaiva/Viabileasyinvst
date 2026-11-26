/* Enquadramento urbanístico a partir de um ponto, nas camadas públicas do GeoServer Filipeia (PMJP).
   Só leitura: a única informação enviada é a coordenada consultada. O resultado é uma sugestão;
   a interface pede confirmação antes de gravar state.lot.urbanContext. Veja docs/research/gis-filipeia.md. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.ZoningLookup=api})(typeof self!=='undefined'?self:this,function(){
 const GEOSERVER='https://filipeia.joaopessoa.pb.gov.br/geoserver';
 const WFS=GEOSERVER+'/wfs';
 const TIMEOUT_MS=8000;
 const STREET_RADIUS_M=40;
 // Ordem e filtro de cada camada na consulta única (WFS 1.0.0, vários typeName com CQL_FILTER separado por ';').
 const LAYERS=[
  {key:'zone',typeName:'digeoc:zoneamento2024',properties:['sigla','nome'],filter:'intersects',title:'Zoneamento LUOS 2024'},
  {key:'macrozone',typeName:'digeoc:zoneamento_pmjp_macrozoneamento_CAM',properties:['sigla','nome'],filter:'intersects',title:'Macrozoneamento · Plano Diretor'},
  {key:'coastal',typeName:'digeoc:faixas',properties:['Faixas'],filter:'intersects',title:'Faixa de 500 m da orla (9 subfaixas)'},
  {key:'roadGuideline',typeName:'digeoc:Hierarquia',properties:['Hierarquia','OBS'],filter:'intersects',title:'Hierarquia viária e diretrizes viárias'},
  {key:'roadClass',typeName:'digeoc:LOGRADOUROS_ATIVOS',properties:['the_geom','LOGRADOURO','Hierarquia'],filter:'dwithin',title:'Logradouros ativos · hierarquia'},
  {key:'zeis',typeName:'digeoc:ZEIS',properties:['nome'],filter:'intersects',title:'ZEIS'}
 ];
 const BOUNDS={south:-7.3,north:-7,west:-35,east:-34.75};
 const MACROZONES={MAD1:'MAD1',MAD2:'MAD2',MAD3:'MAD3',MBD:'MBD',MAP:'MPA',MPA:'MPA'};
 const CATALOG_ZONES=['ZH1','ZH2','ZH3','ZH4','ZH5'];
 const ROAD_LABELS={local:'via local',coletora:'via coletora',arterial:'via arterial',expressa:'via expressa'};

 function plain(text){return String(text??'').normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/�/g,'?').trim()}
 function inBounds(lat,lng){return Number.isFinite(lat)&&Number.isFinite(lng)&&lat>=BOUNDS.south&&lat<=BOUNDS.north&&lng>=BOUNDS.west&&lng<=BOUNDS.east}

 /* SIRGAS 2000 / UTM 25S (EPSG:31985), sistema nativo das camadas. GRS80; erro < 1 cm na área do município. */
 function toUtm25S(lat,lng){
  const a=6378137,f=1/298.257222101,e2=f*(2-f),ep2=e2/(1-e2),k0=.9996,rad=Math.PI/180;
  const phi=lat*rad,lam=lng*rad,lam0=-33*rad,s=Math.sin(phi),c=Math.cos(phi),t=Math.tan(phi);
  const N=a/Math.sqrt(1-e2*s*s),T=t*t,C=ep2*c*c,A=c*(lam-lam0);
  const M=a*((1-e2/4-3*e2*e2/64-5*e2**3/256)*phi-(3*e2/8+3*e2*e2/32+45*e2**3/1024)*Math.sin(2*phi)+(15*e2*e2/256+45*e2**3/1024)*Math.sin(4*phi)-(35*e2**3/3072)*Math.sin(6*phi));
  const E=k0*N*(A+(1-T+C)*A**3/6+(5-18*T+T*T+72*C-58*ep2)*A**5/120)+5e5;
  const Nn=k0*(M+N*t*(A*A/2+(5-T+9*C+4*C*C)*A**4/24+(61-58*T+T*T+600*C-330*ep2)*A**6/720))+1e7;
  return [Math.round(E*100)/100,Math.round(Nn*100)/100];
 }
 /* Uma requisição GET com as seis camadas; coordenadas de saída em EPSG:4326 (lon, lat). */
 function buildQueryUrl(lat,lng,base=WFS){
  const [x,y]=toUtm25S(lat,lng),point=`POINT(${x} ${y})`;
  const params=new URLSearchParams({service:'WFS',version:'1.0.0',request:'GetFeature',outputFormat:'application/json',srsName:'EPSG:4326',
   typeName:LAYERS.map(l=>l.typeName).join(','),
   propertyName:LAYERS.map(l=>`(${l.properties.join(',')})`).join(''),
   CQL_FILTER:LAYERS.map(l=>l.filter==='dwithin'?`DWITHIN(the_geom,${point},${STREET_RADIUS_M},meters)`:`INTERSECTS(the_geom,${point})`).join(';')});
  return base+'?'+params.toString();
 }

 function layerOf(feature){const id=String(feature?.id||'');const name=id.slice(0,id.lastIndexOf('.'));return LAYERS.find(l=>l.typeName.split(':')[1]===name)||null}
 function codeLabel(code){return String(code||'').replace(/^([A-Z]+)(\d+)$/,'$1-$2')}
 function mapZone(sigla){const code=plain(sigla).toUpperCase().replace(/[\s-]+/g,'');if(!code)return null;return {official:code,zone:CATALOG_ZONES.includes(code)?code:'other'}}
 function mapMacrozone(sigla){const code=plain(sigla).toUpperCase().replace(/[\s-]+/g,'');return MACROZONES[code]||null}
 function mapRoadClass(hierarchy){const h=plain(hierarchy).toLowerCase();if(/diretriz/.test(h))return 'guideline';if(/loca(l|is)/.test(h))return 'local';if(/coletor/.test(h))return 'coletora';if(/arteria(l|is)/.test(h))return 'arterial';if(/express/.test(h))return 'expressa';return null}
 function faixaNumber(value){const m=plain(value).match(/\d+/);return m?Number(m[0]):null}
 function titleCase(text){return plain(text)?String(text).toLowerCase().replace(/(^|[\s(/-])(\p{L})/gu,(m,a,b)=>a+b.toUpperCase()).replace(/\b(De|Da|Do|Das|Dos|E)\b/g,w=>w.toLowerCase()):''}

 /* Distância (m) do ponto a uma linha GeoJSON em lon/lat, por projeção local equiretangular. */
 function distanceToLine(point,geometry){
  if(!geometry)return Infinity;const lines=geometry.type==='LineString'?[geometry.coordinates]:geometry.type==='MultiLineString'?geometry.coordinates:[];
  const ky=111320,kx=111320*Math.cos(point.lat*Math.PI/180),px=point.lng*kx,py=point.lat*ky;let best=Infinity;
  for(const line of lines)for(let i=0;i<line.length-1;i++){const ax=line[i][0]*kx-px,ay=line[i][1]*ky-py,bx=line[i+1][0]*kx-px,by=line[i+1][1]*ky-py,dx=bx-ax,dy=by-ay,len=dx*dx+dy*dy,t=len?Math.max(0,Math.min(1,-(ax*dx+ay*dy)/len)):0;best=Math.min(best,Math.hypot(ax+t*dx,ay+t*dy))}
  if(lines.length&&lines.every(l=>l.length===1))best=Math.min(...lines.map(l=>Math.hypot(l[0][0]*kx-px,l[0][1]*ky-py)));
  return best;
 }
 function nearestStreets(features,point){
  const byName=new Map();
  for(const f of features){const roadClass=mapRoadClass(f.properties?.Hierarquia),distance=distanceToLine(point,f.geometry),name=titleCase(f.properties?.LOGRADOURO)||'Logradouro sem nome';const key=name+'|'+roadClass;if(!byName.has(key)||byName.get(key).distance>distance)byName.set(key,{name,roadClass,distance:Math.round(distance*10)/10})}
  return [...byName.values()].sort((a,b)=>a.distance-b.distance);
 }

 /* Função pura: FeatureCollection (resposta da consulta única) → enquadramento sugerido. */
 function interpret(collection,point,{url=WFS,consultedAt=new Date().toISOString()}={}){
  if(!collection||collection.type!=='FeatureCollection'||!Array.isArray(collection.features))return unavailable('Resposta do servidor de mapas sem dados geográficos.');
  const grouped=Object.fromEntries(LAYERS.map(l=>[l.key,[]]));
  for(const f of collection.features){const layer=layerOf(f);if(layer)grouped[layer.key].push(f)}
  const notes=[],sources=LAYERS.map(l=>({layer:l.typeName,title:l.title,url,consultedAt}));
  const zones=[...new Set(grouped.zone.map(f=>mapZone(f.properties?.sigla)?.official).filter(Boolean))];
  const zoneInfo=zones.length===1?mapZone(zones[0]):null;
  if(zones.length>1)notes.push(`O ponto toca mais de uma zona (${zones.map(codeLabel).join(', ')}). Confirme na certidão.`);
  if(zoneInfo?.zone==='other')notes.push(`Zona oficial ${codeLabel(zoneInfo.official)} fora do catálogo de recuos ZH1–ZH5 do ViabilEasy.`);
  const macros=[...new Set(grouped.macrozone.map(f=>mapMacrozone(f.properties?.sigla)).filter(Boolean))];
  const macrozone=macros.length===1?macros[0]:null;
  if(macros.length>1)notes.push(`O ponto toca mais de uma macrozona (${macros.join(', ')}).`);
  const faixas=grouped.coastal.map(f=>faixaNumber(f.properties?.Faixas)).filter(n=>n!=null).sort((a,b)=>a-b);
  const coastal=faixas.length?'inside':'outside';
  if(faixas.length)notes.push(`Dentro da faixa de 500 m da orla (${faixas.map(n=>n+'ª').join(', ')} subfaixa): gabarito escalonado exige análise específica.`);
  const streets=nearestStreets(grouped.roadClass,point).filter(s=>s.roadClass&&s.roadClass!=='guideline');
  const roadClass=streets[0]?.roadClass||null;
  if(streets[0])notes.push(`Via mais próxima: ${streets[0].name} (${ROAD_LABELS[streets[0].roadClass]}, ${Math.round(streets[0].distance)} m). Confirme se é a via da testada.`);
  const others=streets.slice(1).filter(s=>s.distance<=streets[0].distance+20&&s.name!==streets[0].name);
  if(others.length)notes.push(`Outras vias próximas (possível esquina): ${others.map(s=>`${s.name} · ${ROAD_LABELS[s.roadClass]}`).join('; ')}.`);
  if(!streets.length)notes.push(`Nenhum logradouro cadastrado a até ${STREET_RADIUS_M} m do ponto; informe a classe da via.`);
  const guideline=grouped.roadGuideline.some(f=>mapRoadClass(f.properties?.Hierarquia)==='guideline')||grouped.roadClass.some(f=>mapRoadClass(f.properties?.Hierarquia)==='guideline');
  if(guideline)notes.push('Possível atingimento por diretriz viária (camada Hierarquia). Consulte a SEPLAN antes de projetar.');
  const zeis=grouped.zeis.map(f=>titleCase(f.properties?.nome)).filter(Boolean);
  if(grouped.zeis.length)notes.push(`Ponto em ZEIS${zeis.length?' ('+zeis.join(', ')+')':''}: regime especial.`);
  const zone=zoneInfo?.zone||null,found=[zone,macrozone,roadClass].filter(Boolean).length;
  const confidence=found===3?'oficial':found||faixas.length?'parcial':'indisponível';
  if(!found&&!faixas.length)notes.push('O ponto não foi encontrado nas camadas de zoneamento. Informe o enquadramento manualmente.');
  return {zone,officialZone:zoneInfo?.official||null,macrozone,roadClass,coastal:found||faixas.length?coastal:'',coastalStrip:faixas[0]??null,special:grouped.zeis.length?'zeis':guideline?'road-guideline':null,streets,sources,confidence,notes,point:{lat:point.lat,lng:point.lng},consultedAt};
 }
 function unavailable(reason){return {zone:null,officialZone:null,macrozone:null,roadClass:null,coastal:'',coastalStrip:null,special:null,streets:[],sources:[],confidence:'indisponível',notes:[reason]}}

 /* "ZH-1 · via local · MAD-1 · fora da faixa de orla" */
 function summary(r){if(!r||r.confidence==='indisponível')return '';return [r.officialZone?codeLabel(r.officialZone):'zona não identificada',r.roadClass?ROAD_LABELS[r.roadClass]:'via não identificada',r.macrozone?codeLabel(r.macrozone==='MPA'?'MPA':r.macrozone):'macrozona não identificada',r.coastal==='inside'?'dentro da faixa de orla':r.coastal==='outside'?'fora da faixa de orla':'orla não verificada'].join(' · ')}
 /* Contexto no formato de setback-ui.js. regime 'ordinary' só com confirmação explícita do usuário. */
 function toUrbanContext(r,{catalogId,ordinary=false,front=0}={}){
  const consulted=(r.consultedAt||'').slice(0,10);
  return {mode:'catalog',zone:r.zone||'',coastal:r.coastal||'',regime:r.special==='zeis'?'special':ordinary?'ordinary':'',roadClass:r.roadClass||'',macrozone:r.macrozone||'',catalogId,
   reference:`Detectado no GeoServer Filipeia/PMJP${consulted?' em '+consulted:''}: ${summary(r)}. Confirmado pelo usuário; não substitui certidão.`,url:GEOSERVER,
   streetEdges:[front],roads:{},detection:{source:'filipeia',confidence:r.confidence,officialZone:r.officialZone,coastalStrip:r.coastalStrip,point:r.point,consultedAt:r.consultedAt}};
 }

 const cache=new Map(),pending=new Map();
 const config={proxy:'/api/gis/point',direct:true,timeout:TIMEOUT_MS};
 function cacheKey(lat,lng){return Number(lat).toFixed(6)+','+Number(lng).toFixed(6)}
 async function fetchJson(url,init,fetcher){const response=await fetcher(url,init);if(!response.ok)throw Error('HTTP '+response.status);const data=await response.json();if(data?.type!=='FeatureCollection')throw Error('Resposta sem FeatureCollection');return data}
 async function detect({lat,lng}={},options={}){
  lat=Number(lat);lng=Number(lng);
  if(!inBounds(lat,lng))return unavailable('Ponto fora do município de João Pessoa.');
  const key=cacheKey(lat,lng);if(cache.has(key))return cache.get(key);if(pending.has(key))return pending.get(key);
  const fetcher=options.fetch||(typeof fetch==='function'?fetch.bind(globalThis):null);if(!fetcher)return unavailable('Consulta indisponível neste ambiente.');
  const timeout=options.timeout??config.timeout,controller=typeof AbortController==='function'?new AbortController():null,timer=setTimeout(()=>controller?.abort(),timeout);
  const point={lat,lng},attempts=[];
  if(config.proxy)attempts.push({url:`${config.proxy}?lat=${lat.toFixed(6)}&lng=${lng.toFixed(6)}`,source:WFS,init:{credentials:'same-origin',headers:{Accept:'application/json'}}});
  if(config.direct)attempts.push({url:buildQueryUrl(lat,lng),source:WFS,init:{credentials:'omit',referrerPolicy:'no-referrer',mode:'cors'}});
  const job=(async()=>{const errors=[];try{for(const a of attempts){try{const data=await fetchJson(a.url,{...a.init,signal:controller?.signal},fetcher);const result=interpret(data,point,{url:a.source});cache.set(key,result);return result}catch(e){errors.push(e);if(controller?.signal.aborted)break}}
    return unavailable(controller?.signal.aborted?'O mapa oficial não respondeu em 8 s.':'Não foi possível consultar o mapa oficial da Prefeitura (sem conexão ou bloqueio de acesso).')}
   finally{clearTimeout(timer);pending.delete(key)}})();
  pending.set(key,job);return job;
 }
 function configure(next={}){Object.assign(config,next)}
 function clearCache(){cache.clear()}
 return {detect,configure,clearCache,interpret,buildQueryUrl,toUtm25S,mapZone,mapMacrozone,mapRoadClass,faixaNumber,nearestStreets,distanceToLine,summary,toUrbanContext,codeLabel,layerOf,LAYERS,GEOSERVER,TIMEOUT_MS,ROAD_LABELS};
});
