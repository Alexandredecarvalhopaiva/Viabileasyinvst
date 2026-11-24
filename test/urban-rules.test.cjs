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
test('Lâmina abaixo de 5 m não recebe unidades; elevador e gerador acima de 4 pavimentos',()=>{
 const c=ctx.calculate(lot(),config);
 near(c.floorPlates[4].width,5.4);near(c.floorPlates[5].width,4.8);assert.deepEqual([...c.narrowFloors],[6]);
 assert.equal(c.floorPlates[5].area,0);assert.equal(c.effectiveFloors,5);assert.equal(c.elevatorRequired,true);
 assert.ok(c.pendencies.some(t=>/Elevador/.test(t)));
 assert.equal(U.elevatorRequired(4,'H3'),false);assert.equal(U.elevatorRequired(6,'H1'),false);
});
test('Unidades não atravessam pavimentos e as vagas ocupam o térreo',()=>{
 const c=ctx.calculate(lot(),noteB);
 assert.equal(c.program.core,20);assert.equal(c.units,9);assert.equal(c.parking.target,9);assert.equal(c.parking.legal,5);assert.equal(c.program.limitedByParking,true);
 const relaxed=ctx.calculate(lot({},{parkingPolicy:'legal'}),noteB);assert.ok(relaxed.units>=c.units);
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
