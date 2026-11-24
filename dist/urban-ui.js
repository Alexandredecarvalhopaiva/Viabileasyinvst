/* Report block: each urban number with its origin, plus the mandatory general x note B comparison. */
function urbanRegimes(){
 const general=calc(state.lot,{...state,regime:'general'}),floors=Math.min(UrbanRules.NOTE_B_FLOORS,state.floors),noteConfig={...state,floors,to:floors<=3?50:55,regime:'noteB'};
 const rule=UrbanRules.noteB(state.lot,noteConfig),tested=rule.eligible&&SetbackRules.resolve(state.lot,noteConfig,getLotGeometry()).status==='conditional';
 return {general,note:tested?calc(state.lot,noteConfig):null,floors,reasons:rule.eligible?['exige enquadramento de recuos resolvido, fora da orla e sem regime especial']:rule.reasons};
}
function urbanSource(key){const s=UrbanRules.sources[key];return `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.text)}</a>`}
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
