/* Occupancy, use, parking and cost rules for João Pessoa. Every value carries its origin:
 * 'lei' (read in the official text), 'secundaria' (not read in the enacted text) or 'premissa' (product assumption).
 * Nothing here infers zoning or licenses a building. See docs/research/validacao-relatorio-2026-11.md */
const UrbanRules=(()=>{
 const LUOS='https://sapl.joaopessoa.pb.leg.br/norma/19967',LC169='https://planodiretor.joaopessoa.pb.gov.br/wp-content/uploads/2025/01/LC169-2024_AlteraLUOS.pdf',LC155='https://sapl.joaopessoa.pb.leg.br/norma/19371';
 const sources={
  baseCa:{kind:'lei',text:'LC 166/2024 (LUOS), art. 53, parágrafo 1º',url:LUOS},
  maxCa:{kind:'secundaria',text:'Plano Diretor, art. 50: valores da minuta de 06/2022; texto sancionado da LC 164/2024 não conferido',url:'https://sapl.joaopessoa.pb.leg.br/norma/19766'},
  occupancy:{kind:'lei',text:'LC 169/2024, Anexo IV',url:LC169+'#page=4'},
  noteB:{kind:'lei',text:'LC 169/2024, Anexo IV, nota B',url:LC169+'#page=5'},
  use:{kind:'lei',text:'LC 169/2024, Anexo III',url:LC169+'#page=3'},
  parking:{kind:'lei',text:'LC 169/2024, Anexo V; LUOS, arts. 88 e 89, parágrafo 4º',url:LC169+'#page=5'},
  elevator:{kind:'lei',text:'LC 155/2023 (Código de Obras, arts. 162 e 218-A)',url:LC155},
  balcony:{kind:'lei',text:'Código de Obras, art. 222; LUOS, art. 74, parágrafo 1º',url:LUOS},
  coastal:{kind:'lei',text:'LC 169/2024, Anexo IV, nota F; LUOS, arts. 61 e 62',url:LUOS},
  architecture:{kind:'premissa',text:'Premissas de arquitetura de 26/11/2026 (núcleo, circulação, eficiência, lâmina, vaga, reserva do térreo, pé-direito): mercado, não lei',url:null},
  cub:{kind:'secundaria',text:'Sinduscon-JP, CUB/m² de dezembro/2025 (NBR 12721); leitura por extração de texto do PDF, conferir na tabela',url:'https://sindusconjp.com.br/wp-content/uploads/2026/01/2025-12-Tabela-CUB-m2-variacao-percentualPublicado.pdf'}
 };
 // TO and TAP in percent. Setbacks stay in SetbackRules.
 const occupancy={ZH1:{to:50,tap:10},ZH2:{to:55,tap:5},ZH3:{to:50,tap:5},ZH4:{to:50,tap:15},ZH5:{to:50,tap:15}};
 const BASE_CA=1;
 // MBD: 1,0 was reported, the 2022 draft says 0,5. Unresolved, so no maximum is offered.
 const macrozones={MAD1:{name:'MAD-1',max:6},MAD2:{name:'MAD-2',max:4},MAD3:{name:'MAD-3',max:2},MPA:{name:'MPA',max:1},MBD:{name:'MBD',max:null}};
 const roadClasses={local:'Via local',coletora:'Via coletora',arterial:'Via arterial',expressa:'Via expressa'};
 const NOTE_B_FLOORS=4,BALCONY=.5,EXEMPT_ZONES=['ZCS1','ZCS2','ZCS3','ZCS4'];
 /* Architecture assumptions (market practice, not law). See "Premissas de arquitetura (26/11/2026)" in the report. */
 const MIN_SLAB=8,STALL_AREA=25,GROUND_RESERVE=.2,CIRCULATION_PER_UNIT=2,CIRCULATION_FROM_UNITS=4,TOP_HEIGHT=4;
 /* CUB/m² Sinduscon-JP, dezembro/2025, R$/m². Read by PDF text extraction: confirm against the published table. */
 const CUB_PB={month:'2025-12',source:'https://sindusconjp.com.br/wp-content/uploads/2026/01/2025-12-Tabela-CUB-m2-variacao-percentualPublicado.pdf',
  values:{'R8-N':1859.77,'R16-N':1639.59,'R8-A':2433.35,'PP-4-N':1973.64,'PIS':1080.73,'CSL-8-N':1629.86,'CSL-16-N':2192.33}};
 // Foundation, elevators, projects and BDI are outside the CUB: the multiplier is a product assumption.
 function costFromCub(standard,multiplier=1.4){const v=CUB_PB.values[standard];return v==null?null:v*multiplier}
 /* Product presets. parkingPerUnit replaces the 1 space per unit product rule; efficiency is private/plate in %. */
 const TYPOLOGIES=[
  {id:'alto',name:'Alto padrão',use:'H3',unitArea:180,efficiency:80,unitsPerFloorHint:[1,2],parkingPerUnit:2,cub:'R8-A',his:false,priceNote:'Preço de bairro nobre; confira lançamentos comparáveis.'},
  {id:'medio',name:'Médio padrão',use:'H3',unitArea:70,efficiency:76,unitsPerFloorHint:[2,4],parkingPerUnit:1,cub:'R8-N',his:false,priceNote:'Mediana de anúncios do bairro é preço pedido, não fechado.'},
  {id:'compacto',name:'Compacto / studio',use:'H3',unitArea:32,efficiency:72,unitsPerFloorHint:[6,10],parkingPerUnit:.5,cub:'R16-N',his:false,priceNote:'Preço por m² maior; liquidez depende de localização e investidor.'},
  {id:'mcmv',name:'MCMV / HIS',use:'H3',unitArea:45,efficiency:80,unitsPerFloorHint:[4,8],parkingPerUnit:1,cub:'PIS',his:true,priceNote:'Teto de preço da faixa do programa; até 1 vaga por unidade.'},
  {id:'salas',name:'Salas comerciais',use:'Comercial',unitArea:40,efficiency:72,unitsPerFloorHint:null,parkingPerUnit:null,cub:'CSL-8-N',his:false,priceNote:'Mercado de salas sensível a vacância; confira aluguel e venda.'},
  {id:'flats',name:'Flats',use:'Flats',unitArea:30,efficiency:68,unitsPerFloorHint:null,parkingPerUnit:null,cub:'CSL-16-N',his:false,priceNote:'Hotelaria: receita depende de operadora e ocupação.'}
 ];
 // Product assumptions and editable finance inputs. Saved with the lot.
 const defaults={regime:'general',parkingPolicy:'product',elevatorCost:0,projectCost:0,indirectVgv:10,admin:12,ret:4,itbi:3,tma:13.75,preMonths:6,buildMonths:24,duringBuild:40};
 const number=(v,d,min=0,max=1e12)=>Number.isFinite(v)?Math.min(max,Math.max(min,v)):d;
 function premises(lot={},config={}){
  const input={...lot.premises,...config.premises},out={...defaults};
  for(const k of Object.keys(defaults))if(typeof defaults[k]==='number')out[k]=number(input[k],defaults[k],0,['indirectVgv','admin','ret','itbi','duringBuild'].includes(k)?100:k==='tma'?200:k.endsWith('Months')?240:1e12);
  out.buildMonths=Math.max(1,Math.round(out.buildMonths));out.preMonths=Math.round(out.preMonths);
  out.parkingPolicy=input.parkingPolicy==='legal'?'legal':'product';
  out.costMode=input.costMode==='manual'?'manual':'cub';
  // Product rule from the typology; null keeps the 1 space per H3 unit rule.
  out.parkingPerUnit=input.parkingPerUnit==null||input.parkingPerUnit===''?null:number(Number(input.parkingPerUnit),null,0,10);
  out.regime=(config.regime||input.regime)==='noteB'?'noteB':'general';
  return out;
 }
 /* Note B is a faculty of the H3 use on local and collector streets, up to 4 floors (plus a roof terrace, not modelled). */
 function noteB(lot,config){
  const c=lot.urbanContext||{},reasons=[];
  if(config.use!=='H3')reasons.push('vale só para o uso H3 (multifamiliar)');
  if(!['local','coletora'].includes(c.roadClass))reasons.push(c.roadClass?'exige via local ou coletora':'informe a classe da via');
  if(config.floors>NOTE_B_FLOORS)reasons.push('limitada a 4 pavimentos');
  if((c.mode||'catalog')!=='catalog'||!occupancy[c.zone])reasons.push('exige zona do catálogo (ZH1 a ZH5)');
  const three=config.floors<=3;
  return {eligible:!reasons.length,reasons,to:three?50:55,tap:5,front:5,side:1.5,back:three?2:3};
 }
 function activeNoteB(lot,config){const rule=noteB(lot,config);return premises(lot,config).regime==='noteB'&&rule.eligible?rule:null}
 function limits(lot,config,resolved){
  const c=lot.urbanContext||{},note=resolved?activeNoteB(lot,config):null,base=resolved?occupancy[c.zone]:null;
  const to=note?note.to:base?(config.use==='H1'?Math.max(60,base.to):base.to):null;
  const zone=macrozones[c.macrozone],maxCa=zone&&zone.max!=null?zone.max:null;
  return {note,to,tap:note?note.tap:base?base.tap:null,toSource:note?sources.noteB:sources.occupancy,baseCa:BASE_CA,maxCa,
   // Without a confirmed maximum only the free potential is simulated.
   capCa:maxCa??BASE_CA,macrozone:zone?zone.name:null,appliedTo:to==null?config.to:Math.min(config.to,to)};
 }
 function caliper(points){
  if(!points?.length)return 0;
  let best=Infinity;
  for(let i=0;i<points.length;i++){
   const a=points[i],b=points[(i+1)%points.length],len=Math.hypot(b[0]-a[0],b[1]-a[1]);if(len<1e-6)continue;
   let lo=Infinity,hi=-Infinity;for(const p of points){const d=((b[0]-a[0])*(p[1]-a[1])-(b[1]-a[1])*(p[0]-a[0]))/len;lo=Math.min(lo,d);hi=Math.max(hi,d)}
   best=Math.min(best,hi-lo);
  }
  return Number.isFinite(best)?best:0;
 }
 function extent(points,a,b){
  if(!points?.length)return 0;
  const len=Math.hypot(b[0]-a[0],b[1]-a[1])||1,values=points.map(p=>((p[0]-a[0])*(b[0]-a[0])+(p[1]-a[1])*(b[1]-a[1]))/len);
  return Math.max(...values)-Math.min(...values);
 }
 const stacked=use=>use==='H3'||use==='Flats'||use==='Misto';
 // Core (stairs, elevators, shafts) grows with the effective floors. Premise.
 const coreArea=floors=>floors<=4?22:floors<=12?42:60;
 // Horizontal corridor: 2 m² per unit when the floor has 4 or more units (units estimated as floor(plate/unitArea)). Premise.
 const circulationArea=(area,unitArea)=>{const n=unitArea>0?Math.floor((area+1e-7)/unitArea):0;return n>=CIRCULATION_FROM_UNITS?n*CIRCULATION_PER_UNIT:0};
 // LC 155/2023: above 4 floors; social housing (HIS) above 5.
 const elevatorRequired=(floors,use,his=false)=>use!=='H1'&&floors>(his?5:4);
 // 25 m² per space on the ground floor including manoeuvre. Premise; the lot argument is kept for compatibility.
 const stallArea=()=>STALL_AREA;
 /* Floor-to-floor height of each floor (m). Premise. The roof crown above the last slab is list.topHeight. */
 function floorHeights(floors,use){
  const n=Math.max(0,Math.floor(floors||0)),typical=use==='Comercial'?3.6:2.95,ground=use==='Misto'?4.8:4;
  const list=Array.from({length:n},(_,i)=>i===0?ground:typical);list.topHeight=n?TOP_HEIGHT:0;return list;
 }
 const totalHeight=(floors,use)=>{const h=floorHeights(floors,use);return h.reduce((a,b)=>a+b,0)+h.topHeight};
 /* Legal minimum number of car spaces, rounded up (LUOS art. 89 §4). `area` is the built area of the use. */
 function legalParking(lot,use,units,unitArea,area){
  const c=lot.urbanContext||{},local=c.roadClass==='local';
  if(EXEMPT_ZONES.includes(c.zone))return 0;
  if(use==='H1')return units;
  if(use==='H3')return Math.ceil(units/(unitArea<=30?4:2));
  if(use==='Flats')return Math.ceil(units/4);
  if(use==='Comercial'){
   if(area<=250)return 0;
   // The stricter column is used while the street class is unknown.
   const each=area<=500?(local?100:70):(local?70:50);
   return Math.ceil(area/each);
  }
  return null;
 }
 function requiredParking(lot,config,p,units,area){
  const legal=legalParking(lot,config.use,units,config.unitArea,area);
  if(p.parkingPolicy!=='product'||config.use==='Comercial')return {legal,target:legal};
  if(p.parkingPerUnit!=null)return {legal,target:Math.max(legal||0,Math.ceil(units*p.parkingPerUnit-1e-9))};
  return {legal,target:config.use==='H3'?Math.max(legal,units):legal};
 }
 /* Units per floor (a unit never crosses slabs). Garage occupies the ground floor outside the front setback. */
 function program(lot,config,plates,p){
  const modeled=plates.filter(x=>x.area>.01),effectiveFloors=modeled.length?modeled.at(-1).floor:0,core=coreArea(effectiveFloors);
  const each=stallArea(lot),fit=a=>Math.floor((a+1e-7)/config.unitArea),eff=Number.isFinite(config.efficiency)&&config.efficiency>0?Math.min(1,config.efficiency/100):1;
  // Private area: the smaller of (plate - core - corridor) and plate x typology efficiency; balcony is added.
  for(const plate of plates){
   plate.circulation=plate.area>.01?circulationArea(plate.area,config.unitArea):0;
   plate.private=plate.area>.01?Math.max(0,Math.min(plate.area-core-plate.circulation,plate.area*eff))+(plate.balcony||0):0;
  }
  // 20% of the ground plate is reserved (gatehouse, meters, waste, leisure): no units, no spaces.
  const groundReserve=plates[0]?.area>.01?plates[0].area*GROUND_RESERVE:0;
  if(plates[0])plates[0].private=Math.max(0,plates[0].private-groundReserve);
  const ground=plates[0]?.private||0,upper=plates.slice(1).reduce((n,x)=>n+fit(x.private),0);
  const gross=plates.reduce((n,x)=>n+x.area,0),directSpaces=Math.floor((lot.width||0)/2.5);
  if(config.use==='Comercial'){
   const need=requiredParking(lot,config,p,0,gross),used=Math.min(ground,need.target*each);
   const units=upper+fit(ground-used);
   return finish(units,units,false,need,used);
  }
  const maximum=upper+fit(ground);
  for(let units=maximum;units>=0;units--){
   const need=requiredParking(lot,config,p,units,gross),area=need.target*each,onGround=Math.max(0,units-upper);
   if(area+onGround*config.unitArea<=ground+1e-7)return finish(units,maximum,units<maximum,need,area);
  }
  return finish(0,maximum,maximum>0,requiredParking(lot,config,p,0,gross),0);
  function finish(units,geometricUnits,limited,need,garage){
   const capacity=Math.floor((ground+1e-7)/each);
   return {units,geometricUnits,limitedByParking:limited,legalParking:need.legal,targetParking:need.target,parkingCapacity:capacity,parkingShort:Math.max(0,(need.target||0)-capacity),
    garageArea:garage,stallArea:each,directSpaces,core,effectiveFloors,groundReserve,efficiency:eff*100,privateArea:plates.reduce((n,x)=>n+(x.private||0),0)};
  }
 }
 /* Table III (use x road class). Anything depending on agencies is never presented as permitted. */
 function usePermission(lot,use,area,units){
  const road=(lot.urbanContext||{}).roadClass,zone=(lot.urbanContext||{}).zone;
  if(!road||!occupancy[zone])return {status:'pending',label:'Uso pendente',text:'Informe zona e classe da via para consultar o Anexo III.'};
  const ok=text=>({status:'conditional',label:'Admitido na tabela',text}),agency=text=>({status:'agency',label:'Depende de aprovação',text}),no=text=>({status:'blocked',label:'Vedado na tabela',text});
  if(use==='H1')return ok('Uso habitacional admitido na zona e na via informadas.');
  if(use==='H3'){
   if(road==='coletora'&&units>100||road==='arterial'&&units>200)return agency('Quantidade de unidades exige aprovação da SEMOB.');
   return ok('Uso habitacional admitido; confirme se o porte é empreendimento de impacto.');
  }
  if(use==='Flats'){
   if(road==='local'&&units>100)return no('Hotelaria com mais de 100 quartos não é admitida em via local.');
   if(road==='expressa'&&area<=2000)return ok('Hotelaria até 2.000 m² na via expressa.');
   if(road!=='local')return agency('Uso não habitacional: aprovação da SEMOB conforme porte e via.');
   return ok('Flat é hotelaria (HT): até 100 quartos em via local, sem direito à nota B.');
  }
  if(use==='Comercial'){
   if(road==='local')return area>1000?agency('Comércio ou serviço geral acima de 1.000 m² exige SEMOB; o especial não é admitido.'):ok('Comércio ou serviço geral até 1.000 m²; o especial depende da SEMAM.');
   if(road==='expressa'&&area<=2000)return ok('Não habitacional até 2.000 m² na via expressa.');
   return agency('Uso não habitacional exige aprovação da SEMOB.');
  }
  return {status:'pending',label:'Uso pendente',text:'Uso misto: confirme a classificação no Anexo III.'};
 }
 function coastal(lot){
  const c=lot.urbanContext||{};
  if(lot.coastal||c.coastal==='inside')return {status:'special',text:'Altura em revisão especial: lote na faixa de 500 m da orla. O art. 62 da LUOS foi declarado inconstitucional pelo TJPB e não há regra substituta confirmada. A MP 82/2025, que o revogava, foi arquivada em 12/08/2026.'};
  if(c.coastal==='outside')return {status:'informed',text:'Fora da faixa de 500 m da orla conforme informado; não conferido no mapa oficial.'};
  return {status:'special',text:'Altura em revisão especial: a distância até a orla não foi verificada. Na faixa de 500 m não há regra de altura confirmada.'};
 }
 /* Static and discounted land residual. Schedule: land at month 0, approvals, linear works, sales during works + balance at delivery. */
 function finance(input){
  const {vgv,builtArea,cost,landPrice,profit,p,elevator}=input;
  const works=builtArea*cost,equipment=elevator?p.elevatorCost:0,direct=works+equipment+p.projectCost,admin=(works+equipment)*p.admin/100;
  const indirect=vgv*p.indirectVgv/100+admin,tax=vgv*p.ret/100,nonLand=direct+indirect+tax,targetProfit=vgv*profit/100;
  const land=value=>value>0?value/(1+p.itbi/100):value;
  const residual=land(vgv-nonLand-targetProfit);
  const rate=Math.pow(1+p.tma/100,1/12)-1,at=m=>Math.pow(1+rate,-m),end=p.preMonths+p.buildMonths;
  let spread=0;for(let m=p.preMonths+1;m<=end;m++)spread+=at(m);spread/=p.buildMonths;
  const revenue=vgv*(p.duringBuild/100*spread+(1-p.duringBuild/100)*at(end));
  const pvTax=revenue*p.ret/100,pvIndirect=revenue*p.indirectVgv/100;
  const pvCost=(works+equipment+admin)*spread+p.projectCost*at(p.preMonths/2);
  const residualPV=land(revenue-pvTax-pvIndirect-pvCost-targetProfit*at(end));
  const landCost=landPrice*(1+p.itbi/100),margin=vgv>0?(vgv-nonLand-landCost)/vgv*100:0;
  return {direct,works,equipment,admin,indirect,tax,nonLand,targetProfit,residual,residualPV,landCost,margin,months:end};
 }
 function pendencies(lot,config,c){
  const list=[],excess=c.oodcArea;
  if(excess>.01)list.push(`Outorga onerosa: ${Math.round(excess)} m² acima do IA básico 1,0. Regulamentação da OODC não confirmada; custo não incluído.`);
  if(c.maxCa==null)list.push('IA máximo: informe a macrozona. Sem ela, o estudo fica limitado ao IA básico 1,0.');
  else list.push('IA máximo da macrozona: confirmar no texto sancionado da LC 164/2024 e no mapa da LC 171/2025; o uso do máximo também exige infraestrutura.');
  if(c.coastalRule.status==='special')list.push(c.coastalRule.text);else list.push('Faixa da orla: situação informada pelo usuário, sem conferência no mapa oficial.');
  list.push(`Uso (${c.permission.label.toLowerCase()}): ${c.permission.text}`);
  if(c.elevatorRequired&&!(c.premises.elevatorCost>0))list.push('Elevador e gerador obrigatórios acima de 4 pavimentos (LC 155/2023): custo não informado e não incluído.');
  if(c.program?.parkingShort)list.push(`Vagas: faltam ${c.program.parkingShort} no térreo modelado; requer subsolo ou outra solução não estudada.`);
  if(c.program)list.push('Vagas: capacidade estimada por área, sem projeto de manobra ou acesso. O recuo frontal não foi usado para vagas (uso tolerado apenas para comércio, serviço e indústria).');
  if((lot.urbanContext?.streetEdges||[]).length>1)list.push('Lote de esquina: classificação das divisas não frontais a confirmar na SEPLAN.');
  list.push('Preço de venda: valor informado; medianas de anúncios são preço pedido, não preço fechado.');
  if(!(c.premises.projectCost>0))list.push('Projetos e registro da incorporação: custo não informado e não incluído.');
  list.push('RET: confirmar a transição da reforma tributária para o cronograma do empreendimento.');
  list.push('Diretriz viária, topografia, restrições ambientais e patrimoniais: não verificadas.');
  return list;
 }
 return {sources,occupancy,macrozones,roadClasses,defaults,BASE_CA,MIN_SLAB,STALL_AREA,GROUND_RESERVE,TOP_HEIGHT,CUB_PB,TYPOLOGIES,NOTE_B_FLOORS,BALCONY,premises,noteB,activeNoteB,limits,caliper,extent,stacked,coreArea,circulationArea,elevatorRequired,stallArea,floorHeights,totalHeight,costFromCub,legalParking,program,usePermission,coastal,finance,pendencies};
})();
if(typeof module!=='undefined')module.exports=UrbanRules;
