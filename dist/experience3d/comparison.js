/** Mesmo método do app (UrbanRules.finance): residual estático com RET, ITBI, indiretos e administração. */
export const COMPARISON_METHOD = 'residual-target-margin-v2';

/** CUB/m² Sinduscon-JP, dezembro/2025 (R$/m²), os mesmos valores de dist/urban-rules.js. */
export const CUB_PB = Object.freeze({
  month: '2025-12',
  source: 'https://sindusconjp.com.br/wp-content/uploads/2026/01/2025-12-Tabela-CUB-m2-variacao-percentualPublicado.pdf',
  values: Object.freeze({ 'R8-N': 1859.77, 'R16-N': 1639.59, 'CSL-8-N': 1629.86, 'CSL-16-N': 2192.33 }),
});
/** Fundação, elevadores, projetos e BDI ficam fora do CUB: o multiplicador é premissa de produto, como no app. */
export const CUB_MULTIPLIER = 1.4;
/** Mediana do preço pedido em anúncios de João Pessoa (nov/2026). Não é preço de venda fechado. */
export const DEMO_SALE_PRICE_PER_M2 = 8450;
export const costFromCub = (standard, multiplier = CUB_MULTIPLIER) => {
  const value = CUB_PB.values[standard];
  return value == null ? null : Math.round(value * multiplier * 100) / 100;
};
const product = cub => Object.freeze({ salePricePerM2: DEMO_SALE_PRICE_PER_M2, cub, constructionCostPerM2: costFromCub(cub) });

/** Simulação ilustrativa: padrões do app aplicados a um terreno de exemplo, sem vínculo com um lote real. */
export const demoFinancialAssumptions = Object.freeze({
  method: COMPARISON_METHOD,
  parcelId: 'viabileasy-illustrative-lot-01',
  landPrice: 1800000,
  indirectRate: .10,
  adminRate: .12,
  retRate: .04,
  itbiRate: .03,
  targetMargin: .18,
  cubMonth: CUB_PB.month,
  cubMultiplier: CUB_MULTIPLIER,
  priceLabel: 'Preço pedido em anúncios · mediana de João Pessoa, nov/2026',
  scenarios: Object.freeze({
    house: product('R8-N'),
    residential: product('R8-N'),
    commercial: product('CSL-8-N'),
    flats: product('CSL-16-N'),
    mixed: product('R16-N'),
  }),
});

const potential = {
  house: 'Moradia ou revenda',
  residential: 'Venda de apartamentos',
  commercial: 'Venda de salas comerciais',
  flats: 'Venda de flats',
  mixed: 'Venda de compactos e lojas',
};
const money = value => Math.round((value + Number.EPSILON) * 100) / 100;
const finite = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const positive = value => finite(value) && value > 0;

export function formatMoney(value, compact = true) {
  if (!Number.isFinite(value)) return 'A definir';
  if (!compact || Math.abs(value) < 1000000) {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: compact ? 0 : 2 }).format(value);
  }
  return `${value < 0 ? '−' : ''}R$ ${new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 }).format(Math.abs(value) / 1000000)} mi`;
}

export function formatPercent(value) {
  return Number.isFinite(value) ? `${new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 }).format(value)}%` : 'A definir';
}

/**
 * Compare complete alternatives for one parcel using a declared residual method.
 * A missing input keeps the comparison inspectable, but suppresses a winner.
 * Profitability is unlevered profit / total assumed cost, not an annual return.
 */
export function buildComparison(scenarios, assumptions = demoFinancialAssumptions) {
  if (!Array.isArray(scenarios) || !scenarios.length || scenarios.length > 20) {
    throw new TypeError('A comparação precisa de 1 a 20 cenários.');
  }
  const input = assumptions && typeof assumptions === 'object' ? assumptions : {};
  const commonIssues = [];
  if (typeof input.parcelId !== 'string' || !input.parcelId.trim()) commonIssues.push('Terreno de referência não informado.');
  if (!finite(input.landPrice)) commonIssues.push('Valor do terreno não informado ou inválido.');
  if (!finite(input.indirectRate, 0, 1)) commonIssues.push('Indiretos sobre VGV não informados ou inválidos.');
  if (!finite(input.adminRate, 0, 1)) commonIssues.push('Administração da obra não informada ou inválida.');
  if (!finite(input.retRate, 0, 1)) commonIssues.push('RET não informado ou inválido.');
  if (!finite(input.itbiRate, 0, 1)) commonIssues.push('ITBI não informado ou inválido.');
  if (!finite(input.targetMargin, 0, .99)) commonIssues.push('Margem alvo não informada ou inválida.');
  const seen = new Set();
  const rows = scenarios.map(scenario => {
    const issues = [...commonIssues];
    const id = typeof scenario?.id === 'string' ? scenario.id : '';
    if (!/^[a-z][a-z0-9-]*$/.test(id) || seen.has(id)) throw new TypeError('Cada cenário precisa de um identificador único.');
    seen.add(id);
    if (scenario.parcelId != null && scenario.parcelId !== input.parcelId) issues.push('O cenário pertence a outro terreno.');
    const builtArea = scenario.metrics?.builtArea;
    const efficiency = scenario.efficiency;
    const prices = input.scenarios?.[id] || {};
    if (!positive(builtArea)) issues.push('Área construída não informada ou inválida.');
    if (!finite(efficiency, 0, 1) || efficiency === 0) issues.push('Eficiência vendável não informada ou inválida.');
    if (!positive(prices.salePricePerM2)) issues.push('Preço de venda não informado ou inválido.');
    if (!positive(prices.constructionCostPerM2)) issues.push('Custo de construção não informado ou inválido.');
    const row = {
      id, name: scenario.name || id, shortName: scenario.shortName || scenario.name || id,
      builtArea: positive(builtArea) ? builtArea : null,
      units: positive(scenario.units) ? scenario.units : null,
      floors: positive(scenario.floors) ? scenario.floors : null,
      coefficient: finite(scenario.metrics?.coefficient) ? scenario.metrics.coefficient : null,
      occupancy: finite(scenario.metrics?.occupancy, 0, 100) ? scenario.metrics.occupancy : null,
      investmentPotential: potential[id] || 'Venda das unidades',
      inputs: { salePricePerM2: prices.salePricePerM2, constructionCostPerM2: prices.constructionCostPerM2, cub: prices.cub ?? null, efficiency },
      valid: issues.length === 0, issues,
      sellableArea: null, revenue: null, constructionCost: null, adminCost: null, indirectCost: null, taxCost: null,
      costWithoutLand: null, targetProfit: null, landCost: null, totalCost: null, profit: null, residual: null, profitability: null, margin: null,
      viability: { label: 'Premissas a definir', tone: 'neutral' },
      legalValidation: false,
    };
    if (!row.valid) return row;
    // Mesma sequência de UrbanRules.finance no app (sem cronograma: residual estático).
    const sellableArea = builtArea * efficiency;
    const revenue = sellableArea * prices.salePricePerM2;
    const constructionCost = builtArea * prices.constructionCostPerM2;
    const adminCost = constructionCost * input.adminRate;
    const indirectCost = revenue * input.indirectRate + adminCost;
    const taxCost = revenue * input.retRate;
    const costWithoutLand = constructionCost + indirectCost + taxCost;
    const targetProfit = revenue * input.targetMargin;
    const beforeItbi = revenue - costWithoutLand - targetProfit;
    // O ITBI incide sobre o preço do terreno: o residual é o preço que, somado ao ITBI, cabe na conta.
    const residual = beforeItbi > 0 ? beforeItbi / (1 + input.itbiRate) : beforeItbi;
    const landCost = input.landPrice * (1 + input.itbiRate);
    const totalCost = costWithoutLand + landCost;
    const profit = revenue - totalCost;
    if (![sellableArea, revenue, constructionCost, adminCost, indirectCost, taxCost, costWithoutLand, targetProfit, landCost, totalCost, profit, residual].every(value => finite(Math.abs(value)))) {
      row.valid = false;
      row.issues.push('Premissas excedem os limites numéricos da simulação.');
      return row;
    }
    Object.assign(row, {
      sellableArea: money(sellableArea), revenue: money(revenue), constructionCost: money(constructionCost),
      adminCost: money(adminCost), indirectCost: money(indirectCost), taxCost: money(taxCost),
      costWithoutLand: money(costWithoutLand), targetProfit: money(targetProfit), landCost: money(landCost),
      totalCost: money(totalCost), profit: money(profit), residual: money(residual),
      profitability: profit / totalCost * 100, margin: profit / revenue * 100,
      viability: profit < 0
        ? { label: 'Saldo negativo', tone: 'caution' }
        : residual + .005 >= input.landPrice
          ? { label: 'Atinge a margem alvo', tone: 'positive' }
          : { label: 'Abaixo da margem alvo', tone: 'neutral' },
    });
    return row;
  });
  const methodValid = input.method === COMPARISON_METHOD;
  const complete = methodValid && commonIssues.length === 0 && rows.length > 1 && rows.every(row => row.valid);
  const sorted = complete ? [...rows].sort((a, b) => b.residual - a.residual) : [];
  // A tie or failure to cover the assumed land price does not produce a recommendation.
  const winner = sorted.length > 1 && sorted[0].residual >= input.landPrice
    && sorted[0].residual - sorted[1].residual > .01 ? sorted[0] : null;
  return {
    rows, winnerId: winner?.id || null, winner,
    illustrative: true, legalValidation: false,
    methodology: {
      id: methodValid ? COMPARISON_METHOD : null,
      label: 'Maior valor residual do terreno, preservando a margem alvo',
      complete,
      parcelId: typeof input.parcelId === 'string' ? input.parcelId : null,
      landPrice: finite(input.landPrice) ? input.landPrice : null,
      indirectRate: finite(input.indirectRate, 0, 1) ? input.indirectRate : null,
      adminRate: finite(input.adminRate, 0, 1) ? input.adminRate : null,
      retRate: finite(input.retRate, 0, 1) ? input.retRate : null,
      itbiRate: finite(input.itbiRate, 0, 1) ? input.itbiRate : null,
      cubMonth: typeof input.cubMonth === 'string' ? input.cubMonth : null,
      cubMultiplier: finite(input.cubMultiplier) ? input.cubMultiplier : null,
      priceLabel: typeof input.priceLabel === 'string' ? input.priceLabel : null,
      targetMargin: finite(input.targetMargin, 0, .99) ? input.targetMargin : null,
      issues: [...commonIssues, ...(!methodValid ? ['Método de comparação não informado ou não reconhecido.'] : [])],
    },
  };
}
