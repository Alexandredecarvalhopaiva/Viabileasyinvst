/* Cálculo do estudo: produtos, massa por pavimento, programa, vagas, IA e resultado financeiro.
   Puro (sem DOM): usado pela interface e pelos testes. Depende de ParcelGeometry, SetbackRules,
   BuildingCapacity, UrbanRules e getLotGeometry (parcel-form.js). */
const products=[
 {id:'house',cub:null,name:'Casa',category:'Residencial unifamiliar',use:'H1',floors:2,to:50,efficiency:85,unitArea:250,noun:'casa',color:'#10B981',description:'Uma residência, com área útil ajustável e espaço livre no lote.'},
 {id:'apartments',cub:'R8-N',name:'Médio padrão',category:'Residencial · 2 a 4 por andar',use:'H3',floors:6,to:50,efficiency:76,unitArea:70,noun:'apartamentos',color:'#0e6b63',premises:{parkingPerUnit:1},his:false,description:'Apartamentos de 70 m² com 1 vaga, o produto mais líquido da cidade.'},
 {id:'premium',cub:'R8-A',name:'Alto padrão',category:'Residencial · 1 a 2 por andar',use:'H3',floors:8,to:50,efficiency:80,unitArea:180,noun:'apartamentos',color:'#0b1220',premises:{parkingPerUnit:2},his:false,description:'Unidades de 180 m² com 2 vagas livres e lazer completo.'},
 {id:'studios',cub:'R16-N',name:'Compactos',category:'Residencial · 6 a 10 por andar',use:'H3',floors:8,to:50,efficiency:72,unitArea:32,noun:'studios',color:'#475467',premises:{parkingPerUnit:0.5},his:false,description:'Studios de 32 m² para investidor, com meia vaga por unidade.'},
 {id:'mcmv',cub:'PIS',name:'Minha Casa Minha Vida',category:'Habitação de interesse social',use:'H3',floors:5,to:50,efficiency:80,unitArea:45,noun:'apartamentos',color:'#b54708',premises:{parkingPerUnit:1},his:true,description:'Unidades de 45 m²; elevador só acima de 5 pavimentos (HIS). Confira o teto da faixa.'},
 {id:'offices',cub:'CSL-8-N',name:'Salas comerciais',category:'Comercial',use:'Comercial',floors:6,to:45,efficiency:72,unitArea:40,noun:'salas',color:'#2f3a4c',description:'Salas de 40 m² com vagas pelo mínimo legal.'},
 {id:'flats',cub:'CSL-16-N',name:'Flats',category:'Hotelaria',use:'Flats',floors:8,to:40,efficiency:68,unitArea:30,noun:'flats',color:'#8a5a00',description:'Unidades de hotelaria; não usam a nota B. Receita depende de operadora.'}
];
function calc(lot=state.lot,config=state){
  const product=(typeof products==='undefined'?[]:products).find(p=>p.id===(config.id||lot.premises?.product)&&p.use===config.use),his=config.his??product?.his??false;
  config={...config,premises:{...product?.premises,...config.premises}};
  const floors=config.floors,premises=UrbanRules.premises(lot,config),levelHeights=UrbanRules.floorHeights(floors,config.use);
  const geometry=getLotGeometry(lot),setbackRule=SetbackRules.resolve(lot,config,geometry);
  const limits=UrbanRules.limits(lot,config,setbackRule.status==='conditional'),{baseCa,maxCa,capCa}=limits;
  const legalFootprint=lot.area*limits.appliedTo/100,stacked=UrbanRules.stacked(config.use);
  const floorPlates=setbackRule.levels.map(level=>{const envelope=ParcelGeometry.inset(geometry,{edgeOffsets:level.edgeOffsets});const ring=envelope.paths[0]||[],width=UrbanRules.caliper(ring),narrow=stacked&&envelope.largest>.01&&width<UrbanRules.MIN_SLAB-1e-6;const z0=levelHeights.slice(0,level.floor-1).reduce((a,b)=>a+b,0);return {floor:level.floor,z0,z1:z0+levelHeights[level.floor-1],envelope,width,narrow,balcony:stacked&&level.floor>1&&!narrow?UrbanRules.BALCONY*UrbanRules.extent(ring,geometry.vertices[geometry.front],geometry.vertices[(geometry.front+1)%geometry.vertices.length]):0,area:narrow?0:Math.max(0,Math.min(legalFootprint,envelope.largest))}});
  for(const plate of floorPlates)if(plate.area<=.01)plate.balcony=0;
  const capacity=floorPlates.reduce((sum,plate)=>sum+plate.area+plate.balcony,0),cap=Math.min(lot.area*capCa,config.use==='H1'?config.unitArea/(config.efficiency/100):Infinity),factor=capacity>0?Math.min(1,cap/capacity):0;
  for(const plate of floorPlates){plate.area*=factor;plate.balcony*=factor}
  const envelope=floorPlates[0].envelope,footprint=floorPlates[0].area;
  const gross=floorPlates.reduce((sum,plate)=>sum+plate.area,0),balconyArea=floorPlates.reduce((sum,plate)=>sum+plate.balcony,0),computable=gross+balconyArea;
  const program=config.use==='H1'?null:UrbanRules.program(lot,config,floorPlates,premises),sellable=program?program.privateArea:gross*config.efficiency/100;
  const units=program?program.units:Math.floor((sellable+1e-7)/config.unitArea),saleArea=units*config.unitArea;
  const retail=config.use==='Misto'?footprint*.45:0;
  const residentialUnits=config.use==='Misto'?Math.max(0,Math.min(units,Math.floor((sellable-retail)/config.unitArea))):units;
  const netSale=config.use==='Misto'?residentialUnits*config.unitArea+retail:saleArea;
  const totalBuilt=computable,effectiveFloors=floorPlates.reduce((top,plate)=>plate.area>.01?plate.floor:top,0),elevatorRequired=UrbanRules.elevatorRequired(effectiveFloors,config.use,his);
  const cub=product?.cub&&premises.costMode!=='manual'?UrbanRules.costFromCub(product.cub):null,costPerM2=cub??config.cost,costSource=cub?`CUB ${product.cub} dez/2025 × 1,4`:'Informado pelo usuário';
  const vgv=netSale*config.price,money=UrbanRules.finance({vgv,builtArea:totalBuilt,cost:costPerM2,landPrice:config.landPrice,profit:config.profit,p:premises,elevator:elevatorRequired});
  const oodcArea=Math.max(0,computable-lot.area*baseCa),use=UrbanRules.usePermission(lot,config.use,computable,units),coastal=UrbanRules.coastal(lot);
  const parking=config.use==='H1'?{legal:1,target:1}:{legal:program.legalParking,target:program.targetParking};
  const result={costPerM2,costSource,limits,premises,baseCa,maxCa,capCa,computable,balconyArea,program,parking,elevatorRequired,effectiveFloors,narrowFloors:floorPlates.filter(plate=>plate.narrow).map(plate=>plate.floor),oodcArea,permission:use,coastalRule:coastal,...money,buildingCapacity:BuildingCapacity.resolve(lot,config,floorPlates),setbackRule,envelope,floorPlates,topSetbackArea:floorPlates.at(-1).envelope.area,setbackArea:envelope.area,contiguousArea:envelope.largest,setbackMethod:envelope.method,setbackReason:envelope.reason,footprint,gross,sellable:netSale,units:residentialUnits,retail,totalBuilt,vgv,his,height:Math.round(UrbanRules.totalHeight(floors,config.use)*100)/100,ca:computable/lot.area};
  result.pendencies=UrbanRules.pendencies(lot,config,result);
  return result;
}
if(typeof module!=='undefined')module.exports={products,calc};
