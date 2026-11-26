const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const U=require('../dist/urban-rules.js');
const ctx={URL,proj4:require('../dist/vendor/geometry/proj4.js'),ClipperLib:require('../dist/vendor/geometry/clipper.js'),UrbanRules:U,BuildingCapacity:require('../dist/building-capacity.js'),module:{exports:{}}};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('dist/parcel-geometry.js','utf8')+'\nthis.G=ParcelGeometry;',ctx);
vm.runInContext(fs.readFileSync('dist/setback-rules.js','utf8')+'\nthis.R=SetbackRules;',ctx);
const app=fs.readFileSync('dist/app.js','utf8');ctx.getLotGeometry=lot=>lot.geometry;
vm.runInContext(app.slice(app.indexOf('function calc('),app.indexOf('function miniMap('))+'\nthis.calculate=calc;',ctx);
const near=(a,b,e=.02)=>assert.ok(Math.abs(a-b)<=e,a+' != '+b);
const urban={mode:'catalog',zone:'ZH1',coastal:'outside',regime:'ordinary',roadClass:'local',macrozone:'MAD1'};
const lot=(context={},premises)=>({area:360,width:12,depth:30,coastal:false,geometry:ctx.G.rectangle(12,30),urbanContext:{...urban,...context},premises});
const config={floors:6,to:50,efficiency:76,unitArea:70,use:'H3',price:8200,cost:2700,landPrice:100000,indirect:22,profit:18};
const noteB={...config,floors:4,to:55,unitArea:60,regime:'noteB'};

test('IA básico é 1,0 e o excedente fica pendente de outorga',()=>{
 const c=ctx.calculate(lot(),config);
 assert.equal(c.baseCa,1);assert.equal(c.maxCa,6);near(c.oodcArea,c.computable-360);
 assert.ok(c.pendencies.some(t=>/Outorga onerosa/.test(t)));
});
test('Sem macrozona, ou com MBD divergente, o estudo não ultrapassa o IA básico',()=>{
 for(const macrozone of ['','MBD']){const c=ctx.calculate(lot({macrozone}),config);assert.equal(c.maxCa,null);assert.ok(c.computable<=360+1e-6);assert.equal(c.oodcArea,0)}
});
test('TO e TAP vêm do Anexo IV; H1 admite 60%',()=>{
 assert.deepEqual({...U.occupancy.ZH1},{to:50,tap:10});
 assert.equal(U.limits(lot(),{...config,to:60},true).appliedTo,50);
 assert.equal(U.limits(lot(),{...config,use:'H1',to:60},true).appliedTo,60);
 assert.equal(U.limits(lot(),config,false).tap,null);
});
test('Vagas do Anexo V arredondam para cima',()=>{
 assert.equal(U.legalParking(lot(),'H3',9,70),5);assert.equal(U.legalParking(lot(),'H3',9,30),3);
 assert.equal(U.legalParking(lot(),'Flats',9,30),3);assert.equal(U.legalParking(lot(),'Comercial',0,45,250),0);
 assert.equal(U.legalParking(lot(),'Comercial',0,45,600),9);assert.equal(U.legalParking(lot({roadClass:'arterial'}),'Comercial',0,45,600),12);
 assert.equal(U.legalParking(lot({zone:'ZCS3'}),'H3',9,70),0);
});
test('Nota B: H3, via local ou coletora, até 4 pavimentos, em duas faixas',()=>{
 const four=U.noteB(lot(),noteB),three=U.noteB(lot(),{...noteB,floors:3});
 assert.ok(four.eligible);assert.deepEqual([four.to,four.tap,four.side,four.back],[55,5,1.5,3]);assert.deepEqual([three.to,three.back],[50,2]);
 for(const [l,c]of [[lot({roadClass:'arterial'}),noteB],[lot({roadClass:''}),noteB],[lot(),{...noteB,use:'Flats'}],[lot(),{...noteB,floors:5}]])assert.equal(U.noteB(l,c).eligible,false);
 const c=ctx.calculate(lot(),noteB);assert.equal(c.setbackRule.noteB,true);
 assert.equal(c.setbackRule.levels[3].values.side,1.5);near(c.gross,792);near(c.totalBuilt,805.5);assert.equal(c.elevatorRequired,false);
 assert.equal(ctx.calculate(lot({coastal:'inside'}),noteB).setbackRule.noteB,false);
});
const wide=(premises)=>({area:600,width:20,depth:30,coastal:false,geometry:ctx.G.rectangle(20,30),urbanContext:{...urban},premises});
const P=U.premises({});
test('Lâmina abaixo de 8 m (premissa de mercado) não recebe unidades; elevador e gerador acima de 4 pavimentos',()=>{
 assert.equal(U.MIN_SLAB,8);
 const c=ctx.calculate(lot(),config);
 near(c.floorPlates[3].width,6);near(c.floorPlates[4].width,5.4);near(c.floorPlates[5].width,4.8);assert.deepEqual([...c.narrowFloors],[4,5,6]);
 assert.equal(c.floorPlates[3].area,0);assert.equal(c.effectiveFloors,3);assert.equal(c.elevatorRequired,false);
 const w=ctx.calculate(wide(),config);assert.deepEqual([...w.narrowFloors],[]);assert.equal(w.effectiveFloors,6);assert.equal(w.elevatorRequired,true);
 assert.ok(w.pendencies.some(t=>/Elevador/.test(t)));
 assert.equal(U.elevatorRequired(4,'H3'),false);assert.equal(U.elevatorRequired(6,'H1'),false);
});
test('Elevador em HIS só acima de 5 pavimentos; assinatura antiga continua válida',()=>{
 assert.equal(U.elevatorRequired(5,'H3'),true);assert.equal(U.elevatorRequired(5,'H3',true),false);
 assert.equal(U.elevatorRequired(6,'H3',true),true);assert.equal(U.elevatorRequired(8,'H1',true),false);
});
test('Unidades não atravessam pavimentos, as vagas ocupam o térreo e 20% do térreo fica reservado',()=>{
 const c=ctx.calculate(lot(),noteB);
 assert.equal(c.program.core,22);near(c.program.groundReserve,198*.2);near(c.floorPlates[0].private,198*.76-39.6);
 // 5 unidades exigiriam 125 m² de vagas, acima dos 110,9 m² livres do térreo.
 assert.equal(c.units,4);assert.equal(c.parking.target,4);assert.equal(c.parking.legal,2);assert.equal(c.program.limitedByParking,true);
 assert.equal(c.program.parkingCapacity,4);
 const relaxed=ctx.calculate(lot({},{parkingPolicy:'legal'}),noteB);assert.equal(relaxed.units,6);assert.equal(relaxed.parking.target,3);
});
test('Área privativa é o menor entre laje − núcleo − circulação e laje × eficiência; varanda soma',()=>{
 const plates=()=>[{floor:1,area:200},{floor:2,area:200,balcony:5}];
 const base={use:'H3',unitArea:70},a=plates(),b=plates(),c=plates();
 U.program(wide(),{...base,efficiency:76},a,P);near(a[1].private,200*.76+5);
 U.program(wide(),{...base,efficiency:95},b,P);near(b[1].private,200-22+5);
 U.program(wide(),base,c,P);near(c[1].private,200-22+5);
 const w=ctx.calculate(wide(),config);near(w.floorPlates[1].private,300*.76+w.floorPlates[1].balcony);near(w.floorPlates[1].balcony,.5*17);
});
test('Núcleo cresce com os pavimentos e há circulação de 2 m² por unidade a partir de 4 no andar',()=>{
 assert.deepEqual([1,4,5,12,13,20].map(U.coreArea),[22,22,42,42,60,60]);
 assert.equal(U.circulationArea(300,70),8);assert.equal(U.circulationArea(279,70),0);assert.equal(U.circulationArea(320,32),20);
 const plates=[{floor:1,area:300},{floor:2,area:300}];U.program(wide(),{use:'H3',unitArea:70,efficiency:100},plates,P);
 assert.equal(plates[1].circulation,8);near(plates[1].private,300-22-8);
 const w=ctx.calculate(wide(),config);assert.equal(w.program.core,42);assert.equal(w.floorPlates[1].circulation,8);assert.equal(w.floorPlates[5].circulation,0);
});
test('Vaga de 25 m² com manobra, independente da largura do lote',()=>{
 assert.equal(U.STALL_AREA,25);assert.equal(U.stallArea({width:10}),25);assert.equal(U.stallArea({width:20}),25);
 assert.equal(ctx.calculate(lot(),noteB).program.stallArea,25);
});
test('Pé-direito por pavimento e coroamento informado à parte',()=>{
 const h=U.floorHeights(5,'H3');assert.deepEqual([...h],[4,2.95,2.95,2.95,2.95]);assert.equal(h.topHeight,4);
 near(U.totalHeight(5,'H3'),19.8,1e-9);
 assert.deepEqual([...U.floorHeights(3,'Comercial')],[4,3.6,3.6]);near(U.totalHeight(3,'Comercial'),15.2,1e-9);
 assert.deepEqual([...U.floorHeights(3,'Misto')],[4.8,2.95,2.95]);near(U.totalHeight(3,'Misto'),14.7,1e-9);
 assert.deepEqual([...U.floorHeights(0,'H3')],[]);assert.equal(U.totalHeight(0,'H3'),0);
});
test('Custo pelo CUB-PB de dezembro/2025 com multiplicador de 1,4',()=>{
 assert.equal(U.CUB_PB.values['R8-N'],1859.77);assert.equal(U.CUB_PB.values.PIS,1080.73);assert.match(U.CUB_PB.source,/sindusconjp\.com\.br/);
 near(U.costFromCub('R8-N'),1859.77*1.4,1e-6);near(U.costFromCub('PIS',1),1080.73,1e-9);assert.equal(U.costFromCub('X'),null);
 assert.equal(ctx.calculate(lot(),noteB).works,ctx.calculate(lot(),noteB).totalBuilt*noteB.cost);
});
test('Tipologias: presets com CUB existente e vagas por unidade como regra de produto',()=>{
 assert.deepEqual(U.TYPOLOGIES.map(t=>t.id),['alto','medio','compacto','mcmv','salas','flats']);
 for(const t of U.TYPOLOGIES){assert.ok(U.CUB_PB.values[t.cub]>0,t.id);for(const k of ['name','use','unitArea','efficiency','priceNote'])assert.ok(k in t,t.id+' '+k)}
 const by=Object.fromEntries(U.TYPOLOGIES.map(t=>[t.id,t]));
 assert.deepEqual([by.alto.unitArea,by.alto.efficiency,by.alto.parkingPerUnit,by.alto.cub],[180,80,2,'R8-A']);
 assert.equal(by.mcmv.his,true);assert.equal(by.compacto.parkingPerUnit,.5);assert.equal(by.flats.use,'Flats');assert.equal(by.salas.use,'Comercial');
 assert.equal(P.parkingPerUnit,null);assert.equal(U.premises({premises:{parkingPerUnit:'x'}}).parkingPerUnit,null);
 const two=ctx.calculate(lot({},{parkingPerUnit:2}),noteB);assert.equal(two.units,2);assert.equal(two.parking.target,4);
 const half=ctx.calculate(lot({},{parkingPerUnit:.5}),noteB);assert.equal(half.parking.target,Math.max(half.parking.legal,Math.ceil(half.units/2)));assert.ok(half.units>4);
 assert.equal(ctx.calculate(lot({},{parkingPerUnit:2,parkingPolicy:'legal'}),noteB).units,6);
});
test('Orla desconhecida ou interna nunca vira altura permitida',()=>{
 for(const coastal of ['','inside'])assert.equal(ctx.calculate(lot({coastal}),config).coastalRule.status,'special');
 assert.equal(ctx.calculate({...lot(),coastal:true},config).coastalRule.status,'special');
 assert.equal(ctx.calculate(lot(),config).coastalRule.status,'informed');
});
test('Uso segue o Anexo III e fica pendente sem via',()=>{
 assert.equal(U.usePermission(lot({roadClass:''}),'Flats',500,10).status,'pending');
 assert.equal(U.usePermission(lot(),'Flats',500,10).status,'conditional');assert.equal(U.usePermission(lot(),'Flats',500,101).status,'blocked');
 assert.equal(U.usePermission(lot(),'Comercial',1200,10).status,'agency');assert.equal(U.usePermission(lot({roadClass:'coletora'}),'Comercial',500,10).status,'agency');
});
test('Residual inclui RET, ITBI, indiretos e administração; valor presente é menor com TMA positiva',()=>{
 const p={...U.defaults,tma:0},base={vgv:6e6,builtArea:800,cost:2700,landPrice:1e6,profit:18,p,elevator:false};
 const s=U.finance(base),works=800*2700;
 near(s.nonLand,works*1.12+6e6*.14,1);near(s.residual,(6e6-s.nonLand-6e6*.18)/1.03,1);
 near(s.residualPV,s.residual,1);
 const pv=U.finance({...base,p:{...p,tma:13.75}});assert.ok(pv.residualPV<pv.residual);near(pv.residual,s.residual,1);
 near(U.finance({...base,elevator:true,p:{...p,elevatorCost:1e5}}).direct-s.direct,1e5,1);
});
test('Premissas inválidas voltam ao padrão e o ITBI não majora residual negativo',()=>{
 assert.equal(U.premises({premises:{tma:NaN,buildMonths:0,ret:500,regime:'x'}}).tma,13.75);
 const p=U.premises({premises:{buildMonths:0,ret:500,regime:'x'}});assert.equal(p.buildMonths,1);assert.equal(p.ret,100);assert.equal(p.regime,'general');
 const s=U.finance({vgv:0,builtArea:100,cost:1000,landPrice:0,profit:18,p:U.defaults,elevator:false});near(s.residual,-s.nonLand);assert.ok(Number.isFinite(s.residualPV));
});
