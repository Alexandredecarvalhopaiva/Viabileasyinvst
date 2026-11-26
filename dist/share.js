/* Relatório público somente leitura de um link compartilhado (#t=<token>).
   O token fica no fragmento: não vai para logs de servidor nem para o Referer. Nada da conta do titular é exibido. */
(() => {
  const root = document.getElementById('share-root');
  const PRODUCTS = {H1: 'Residencial unifamiliar', H3: 'Residencial multifamiliar', Comercial: 'Comercial', Flats: 'Flats', Misto: 'Uso misto'};
  const money = value => Number.isFinite(value) ? value.toLocaleString('pt-BR', {style: 'currency', currency: 'BRL', maximumFractionDigits: 0}) : '—';
  const number = (value, digits = 0) => Number.isFinite(value) ? value.toLocaleString('pt-BR', {maximumFractionDigits: digits}) : '—';
  const date = value => Number.isFinite(value) ? new Date(value).toLocaleDateString('pt-BR', {timeZone: 'America/Fortaleza'}) : '';
  const text = value => typeof value === 'string' ? value.trim().slice(0, 300) : '';

  function el(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    for (const child of children.flat()) if (child != null && child !== '') node.append(child instanceof Node ? child : String(child));
    return node;
  }
  const top = () => el('div', {class: 'top'}, el('a', {class: 'wordmark', href: '/'}, 'Viabil', el('span', {}, 'Easy')), el('span', {class: 'badge'}, 'Somente leitura'));
  const footer = expiresAt => el('footer', {},
    el('p', {}, 'Ressalva técnica: estudo preliminar de potencial construtivo, gerado por simulação a partir de dados informados pelo usuário e de parâmetros urbanísticos de referência. Não substitui consulta prévia, certidões, levantamento topográfico, projeto aprovado nem análise jurídica e financeira por profissional habilitado. Valores estimados e sujeitos a revisão.'),
    expiresAt ? el('p', {}, `Link válido até ${date(expiresAt)}. Esta é uma cópia congelada no momento do compartilhamento.`) : null);

  function state(title, detail) {
    document.title = title + ' · ViabilEasy';
    root.replaceChildren(top(), el('section', {class: 'card state'}, el('p', {class: 'label'}, 'Link compartilhado'), el('h1', {tabindex: '-1'}, title), el('p', {class: 'meta'}, detail)), footer());
    root.querySelector('h1').focus();
  }

  function render(data) {
    const report = data.report || {}, lot = report.lot || {}, scenario = report.scenario || {};
    const meta = lot.meta && typeof lot.meta === 'object' ? lot.meta : {};
    const result = meta.result && typeof meta.result === 'object' ? meta.result : {};
    const broker = lot.premises?.broker && typeof lot.premises.broker === 'object' ? lot.premises.broker : {};
    const name = text(lot.name) || 'Terreno sem nome';
    const product = PRODUCTS[scenario.use] || text(scenario.use);
    const thesis = text(meta.thesis) || (Number.isFinite(result.units) && result.units > 0
      ? `Comporta ${number(result.units)} unidades${product ? ' · ' + product.toLowerCase() : ''}` : 'Estudo de potencial construtivo');
    document.title = name + ' · Estudo de potencial · ViabilEasy';

    const head = el('section', {class: 'card'},
      el('p', {class: 'label'}, `Estudo de potencial${report.studyUpdatedAt ? ' · ' + date(report.studyUpdatedAt) : ''}`),
      el('h1', {tabindex: '-1'}, thesis),
      el('p', {class: 'meta'}, [name, 'João Pessoa/PB', Number.isFinite(lot.area) ? number(lot.area, 2) + ' m²' : ''].filter(Boolean).join(' · ')));
    if (text(broker.name)) {
      head.append(el('div', {class: 'broker'}, el('b', {}, text(broker.name)),
        text(broker.creci) ? el('span', {}, text(broker.creci)) : null,
        text(broker.contact) ? el('span', {class: 'num'}, text(broker.contact)) : null));
    }
    const sections = [head];

    const kpis = [
      ['Valor residual do terreno', result.residual, money, true],
      ['Residual a valor presente', result.residualPV, money],
      ['VGV estimado', result.vgv, money],
      ['Unidades', result.units, value => number(value)],
      ['Área computável', result.computable, value => number(value, 0) + ' m²'],
      ['Coeficiente de aproveitamento', result.ca, value => number(value, 2)],
      ['Altura estimada', result.height, value => number(value, 1) + ' m'],
    ].filter(([, value]) => Number.isFinite(value));
    if (kpis.length) {
      sections.push(el('section', {class: 'card'}, el('p', {class: 'label'}, 'Quanto vale'),
        el('dl', {class: 'kpis'}, kpis.map(([label, value, format, main]) => el('div', {class: 'kpi' + (main ? ' main' : '')}, el('dt', {}, label), el('dd', {}, format(value)))))));
    } else {
      sections.push(el('section', {class: 'card'}, el('p', {class: 'label'}, 'Quanto vale'),
        el('p', {class: 'notice'}, 'Este estudo foi compartilhado antes do cálculo ser salvo. Peça ao corretor um novo link para ver os valores.')));
    }

    const facts = [
      ['Produto', product],
      ['Pavimentos', Number.isFinite(scenario.floors) ? number(scenario.floors) : ''],
      ['Área privativa média', Number.isFinite(scenario.unitArea) ? number(scenario.unitArea) + ' m²' : ''],
      ['Preço de venda', Number.isFinite(scenario.price) ? money(scenario.price) + '/m²' : ''],
      ['Frente × fundo', Number.isFinite(lot.width) && Number.isFinite(lot.depth) ? `${number(lot.width, 1)} × ${number(lot.depth, 1)} m` : ''],
    ].filter(([, value]) => value);
    if (facts.length) sections.push(el('section', {class: 'card'}, el('p', {class: 'label'}, 'Premissas do cenário'),
      el('dl', {class: 'facts'}, facts.map(([label, value]) => el('div', {}, el('dt', {}, label), el('dd', {}, value))))));

    root.replaceChildren(top(), ...sections, footer(data.expiresAt));
    root.querySelector('h1').focus();
  }

  async function load() {
    const token = new URLSearchParams(location.hash.slice(1)).get('t') || '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return state('Link incompleto.', 'Confira se você copiou o endereço inteiro, incluindo a parte depois de “#t=”.');
    try {
      const response = await fetch('/api/share/' + token, {credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer'});
      const data = await response.json().catch(() => ({}));
      if (response.status === 404) return state('Este link não está mais disponível.', 'Ele expirou, foi revogado ou não existe. Peça um novo link a quem compartilhou o estudo.');
      if (!response.ok || !data.report) return state('Não foi possível abrir o estudo agora.', data.error || 'Tente novamente em instantes.');
      render(data);
    } catch { state('Não foi possível conectar.', 'Confira sua conexão e tente novamente.'); }
  }
  window.addEventListener('hashchange', load);
  load();
})();
