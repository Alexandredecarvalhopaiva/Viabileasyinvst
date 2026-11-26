/* Report block: each urban number with its origin, plus the mandatory general x note B comparison. */
function urbanRegimes(){
 const general=calc(state.lot,{...state,regime:'general'}),floors=Math.min(UrbanRules.NOTE_B_FLOORS,state.floors),noteConfig={...state,floors,to:floors<=3?50:55,regime:'noteB'};
 const rule=UrbanRules.noteB(state.lot,noteConfig),tested=rule.eligible&&SetbackRules.resolve(state.lot,noteConfig,getLotGeometry()).status==='conditional';
 return {general,note:tested?calc(state.lot,noteConfig):null,floors,reasons:rule.eligible?['exige enquadramento de recuos resolvido, fora da orla e sem regime especial']:rule.reasons};
}
function urbanSource(key){const s=UrbanRules.sources[key];return `<a href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener noreferrer">${esc(s.text)}</a>`}
function urbanReport(){
 const c=calc(),g=c.program,l=c.limits,r=urbanRegimes();
 const rows=[
  ['IA básico',`1,0 · ${number(state.lot.area)} m²`,'baseCa'],
  ['IA máximo',c.maxCa==null?'Pendente · limitado ao básico':`${number(c.maxCa,1)} (${esc(l.macrozone)} informada)`,'maxCa'],
  ['Área acima do IA básico',`${number(c.oodcArea)} m² · ${c.oodcArea>.01?'outorga pendente':'sem outorga'}`,'baseCa'],
  ['TO máxima',l.to==null?'Pendente':`${l.to}%`,l.note?'noteB':'occupancy'],
  ['TAP mínima',l.tap==null?'Pendente':`${l.tap}%`,l.note?'noteB':'occupancy'],
  ['Vagas',c.parking.legal==null?'Pendente':`${c.parking.legal} legais · ${c.parking.target} no produto${g?` · ${g.parkingCapacity} cabem no térreo estimado`:''}`,'parking'],
  ['Elevador e gerador',c.elevatorRequired?`Obrigatórios (${c.effectiveFloors} pavimentos)`:'Não exigidos neste cenário','elevator'],
  ['Uso',`${esc(c.permission.label)}: ${esc(c.permission.text)}`,'use'],
  ['Altura na orla',esc(c.coastalRule.text),'coastal']];
 const line=(label,fn)=>`<tr><td>${label}</td><td>${fn(r.general)}</td><td>${r.note?fn(r.note):'—'}</td></tr>`;
 const assumptions=[];
 if(g)assumptions.push(`núcleo de ${number(g.core,1)} m² por pavimento`,`vaga de ${g.stallArea} m² no térreo`,state.use==='H3'&&c.premises.parkingPolicy==='product'?'1 vaga por unidade':'vagas no mínimo legal');
 if(UrbanRules.stacked(state.use))assumptions.push('lâmina mínima de 5,00 m','balanço de 0,50 m na fachada frontal');
 const comparison=state.use!=='H3'?'':`<h4>Quadro geral × nota B</h4><table class="compare-table" aria-label="Comparação entre quadro geral e nota B"><thead><tr><th>Item</th><th>Quadro geral · ${BuildingCapacity.count(state.floors)}</th><th>Nota B · ${BuildingCapacity.count(r.floors)}</th></tr></thead><tbody>${line('Unidades',x=>x.units)}${line('Área construída',x=>number(x.totalBuilt)+' m²')}${line('Vagas legais / produto',x=>`${x.parking.legal} / ${x.parking.target}`)}${line('Elevador',x=>x.elevatorRequired?'Obrigatório':'Não exigido')}${line('Residual estático',x=>compact(x.residual))}${line('Residual a valor presente',x=>compact(x.residualPV))}</tbody></table>${r.note?'<p>A nota B depende de confirmação da via e do enquadramento H3.</p>':`<p>Nota B não calculada: ${esc(r.reasons.join('; '))}.</p>`}`;
 return `<div class="report-block urban-report"><h3>Parâmetros urbanísticos e origem</h3><table class="compare-table" aria-label="Parâmetros urbanísticos"><thead><tr><th>Parâmetro</th><th>Valor</th><th>Fonte</th></tr></thead><tbody>${rows.map(([a,b,k])=>`<tr><td>${a}</td><td>${b}</td><td>${urbanSource(k)}</td></tr>`).join('')}</tbody></table>${assumptions.length?`<p>Premissas do produto, sem origem legal: ${esc(assumptions.join('; '))}.</p>`:''}<p>Área computável conservadora: garagem e circulação vertical, excluídas pelo art. 55 da LUOS, não foram descontadas.</p>${c.narrowFloors.length?`<p>Pavimentos com lâmina abaixo de 5,00 m, sem unidades: ${esc(c.narrowFloors.join(', '))}.</p>`:''}${g?.limitedByParking?`<p>As vagas limitaram o produto a ${c.units} unidades; a geometria comportaria ${g.geometricUnits}.</p>`:''}${comparison}</div>`;
}

/* Decision first: land value against the asking price, swap equivalents and the core figures. */
function decision(c=calc()){
 const p=c.premises,asking=state.landPrice,delta=c.residual-asking,net=1-(p.ret+p.indirectVgv)/100;
 const financial=c.vgv>0?Math.max(0,c.residual)/c.vgv:0,physical=c.vgv>0&&net>0?Math.max(0,c.residual)/(c.vgv*net):0;
 return {asking,delta,deltaPct:asking>0?delta/asking*100:null,financial,physical,swapUnits:Math.round(physical*c.units*10)/10};
}
const signed=v=>`${v<0?'−':'+'} ${compact(Math.abs(v)).replace(/^−?R\$ /,'R$ ')}`;
function decisionBar(){
 const c=calc(),d=decision(c),tone=d.delta>=0?'ve-delta--up':'ve-delta--down';
 const item=(label,value,unit,note,cls='')=>`<div class="ve-kpi ${cls}"><span class="ve-label">${label}</span><b class="ve-num">${value}${unit?`<small>${unit}</small>`:''}</b><p>${note}</p></div>`;
 return `<section class="ve-decision" aria-label="Indicadores do estudo">${item('Residual do terreno',number(c.residual/1e6,2),'R$ mi',`<span class="${tone}">${signed(d.delta)}</span> vs pedido ${compact(d.asking)}`,'is-key')}${item('VGV',number(c.vgv/1e6,2),'R$ mi',`${number(c.sellable)} m² × ${money(state.price)}`)}${item('Unidades',c.units,'',`${number(state.unitArea)} m² · ${c.effectiveFloors} pav.`)}${item('Computável',number(c.computable),'m²',`IA ${number(c.ca,2)} · básico 1,0`)}${item('Permuta física',number(d.physical*100,1),'%',`≈ ${number(d.swapUnits,1)} unidades · financeira ${number(d.financial*100,1)}%`)}</section>`;
}
function broker(){return state.lot.premises?.broker||{}}
function brokerForm(){
 const b=broker(),f=(id,label,v,ph)=>`<label class="ve-field" for="broker-${id}"><span>${label}</span><input id="broker-${id}" name="${id}" maxlength="80" value="${esc(v||'')}" placeholder="${ph}"></label>`;
 return `<form id="broker-form" class="ve-broker-form"><h3>Sua marca no relatório</h3>${f('name','Nome ou imobiliária',b.name,'Ex.: Costa Imóveis')}${f('creci','CRECI',b.creci,'CRECI-PB 0000')}${f('contact','Contato',b.contact,'Telefone ou e-mail')}<button class="btn" type="submit">Aplicar marca</button></form>`;
}
function reportSummary(){
 const c=calc(),d=decision(c),l=state.lot,b=broker(),p=c.premises;
 const at=f=>UrbanRules.finance({vgv:c.vgv*f,builtArea:c.totalBuilt,cost:state.cost,landPrice:state.landPrice,profit:state.profit,p,elevator:c.elevatorRequired}).residual;
 const scen=[['Conservador','preço −10%',at(.9)],['Base','premissas atuais',c.residual],['Otimista','preço +10%',at(1.1)]];
 const thesis=`Comporta ${c.units} ${activeProduct().noun} de ${number(state.unitArea)} m² em ${BuildingCapacity.count(c.effectiveFloors||state.floors)}${c.elevatorRequired?', com elevador':''}`;
 return `<header class="ve-rep-head"><div><span class="ve-label">Estudo de potencial · ${new Date().toLocaleDateString('pt-BR',{timeZone:'America/Fortaleza'})}</span><h2 class="ve-thesis">${esc(thesis)}</h2><p>${esc(l.name)} · João Pessoa/PB · ${number(l.area)} m²${c.setbackRule.zone?' · '+esc(c.setbackRule.zone):''}</p></div>${b.name?`<div class="ve-rep-broker"><b>${esc(b.name)}</b>${b.creci?`<span>${esc(b.creci)}</span>`:''}${b.contact?`<span class="ve-num">${esc(b.contact)}</span>`:''}</div>`:''}</header><section class="ve-rep-value"><h3>Quanto vale</h3><div class="ve-rep-scen">${scen.map(([n,s,v],i)=>`<div class="ve-kpi ${i===1?'is-key':''}"><span class="ve-label">${n}</span><b class="ve-num">${compact(v)}</b><p>${s}</p></div>`).join('')}</div><p>Preço pedido ${compact(d.asking)}: <span class="${d.delta>=0?'ve-delta--up':'ve-delta--down'}">${signed(d.delta)}${d.deltaPct==null?'':` (${number(d.deltaPct,1)}%)`}</span>. Permuta física equivalente ${number(d.physical*100,1)}% (≈ ${number(d.swapUnits,1)} unidades) ou financeira ${number(d.financial*100,1)}% do VGV.</p></section>`;
}
document.addEventListener('submit',event=>{
 if(event.target.id!=='broker-form')return;
 event.preventDefault();const data=new FormData(event.target),clean=k=>String(data.get(k)||'').trim().slice(0,80);
 state.lot.premises={...state.lot.premises,broker:{name:clean('name'),creci:clean('creci'),contact:clean('contact')}};
 render();notify('Marca aplicada ao relatório. Salve o estudo para guardá-la.');
});
