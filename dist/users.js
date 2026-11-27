/* Usuários e permissões: superadmin-only account management (contract: docs/usuarios-permissoes.md).
   Every action is authorized again on the server; the browser never stores accounts or passwords. */
(() => {
  const ROLES = [
    {id:'super_admin', label:'Superadmin', summary:'Tudo, inclusive esta área, Administração e legislação geral.'},
    {id:'corretor', label:'Corretor', summary:'Cria, salva e compartilha estudos; anexa documentos dos próprios terrenos.'},
    {id:'incorporadora', label:'Incorporadora', summary:'O mesmo que Corretor, para equipes de incorporação.'},
    {id:'arquiteto', label:'Arquiteto', summary:'O mesmo que Corretor, para quem desenvolve o estudo de massa.'},
    {id:'consulta', label:'Consulta', summary:'Abre estudos e simula, sem salvar, anexar documentos ou criar links.'},
  ];
  const LEGACY = {id:'user', label:'Usuário', summary:'Perfil das contas antigas; mesmas permissões de Corretor.'};
  const PERMISSIONS = [
    ['study.save', 'Salvar estudos'], ['study.share', 'Copiar link para o cliente'], ['document.add', 'Anexar documentos do terreno'],
    ['document.library', 'Cadastrar legislação geral'], ['admin.overview', 'Ver a Administração'], ['admin.users', 'Gerenciar usuários e permissões'],
  ];
  const MATRIX = {
    super_admin: PERMISSIONS.map(([id]) => id),
    corretor: ['study.save', 'study.share', 'document.add'], incorporadora: ['study.save', 'study.share', 'document.add'],
    arquiteto: ['study.save', 'study.share', 'document.add'], user: ['study.save', 'study.share', 'document.add'], consulta: [],
  };
  const ACTIONS = {
    'user.create': 'criou a conta de', 'user.update': 'editou os dados de', 'user.role': 'mudou o perfil de',
    'user.reset_password': 'gerou uma nova senha temporária para', 'user.remove': 'removeu o acesso de', 'user.restore': 'reativou o acesso de',
    'user.password_changed': 'criou a própria senha', 'document.download': 'baixou um documento de', 'admin.overview': 'abriu a Administração', 'account.delete': 'excluiu a própria conta',
  };
  const view = {tab: 'users', q: '', role: '', status: '', users: [], changes: [], loaded: false, error: '', adding: false, filtersOpen: false, secret: null, menu: null, busy: false};
  const roleOf = id => ROLES.find(role => role.id === id) || (id === 'user' ? LEGACY : {id, label: id, summary: ''});
  const tz = {timeZone: 'America/Sao_Paulo'};
  const when = ms => ms ? new Intl.DateTimeFormat('pt-BR', {...tz, dateStyle: 'short', timeStyle: 'short'}).format(new Date(ms)).replace(',', '') : '';
  const initials = text => String(text || '?').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';

  async function api(path, method = 'GET', data) {
    let response;
    try {
      response = await fetch(path, {method, credentials: 'same-origin', cache: 'no-store', headers: {'Content-Type': 'application/json', 'X-Viabileasy-Request': '1'}, ...(data ? {body: JSON.stringify(data)} : {})});
    } catch { throw Error('Não foi possível conectar. Confira sua conexão e tente novamente.'); }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(Error(body.error || 'Não foi possível concluir agora. Tente novamente.'), {status: response.status, code: body.code});
    return body;
  }

  function status(user) {
    if (user.accountStatus === 'removed') return {tone: 'off', label: 'Acesso removido', note: user.lastSignInAt ? `Último acesso: ${when(user.lastSignInAt)}` : ''};
    if (user.accountStatus === 'rejected') return {tone: 'off', label: 'Recusado', note: ''};
    if (user.accountStatus === 'pending') return {tone: 'wait', label: 'Aguardando aprovação', note: `Cadastro em ${when(user.createdAt)}`};
    if (user.mustChangePassword) {
      const expired = user.tempPasswordExpiresAt && user.tempPasswordExpiresAt < Date.now();
      return {tone: expired ? 'off' : 'wait', label: 'Ativo', note: expired ? 'A senha temporária venceu. Gere uma nova.' : `Ainda não criou a própria senha. A temporária vale até ${when(user.tempPasswordExpiresAt)}.`};
    }
    return {tone: 'on', label: 'Ativo', note: user.lastSignInAt ? `Último acesso: ${when(user.lastSignInAt)}` : 'Ainda não entrou'};
  }
  const mfa = user => user.mfaRequired ? `Obrigatória · ${user.mfa === 'active' ? 'ativa' : 'pendente'}` : user.mfa === 'active' ? 'Ativa' : 'Desativada';

  function filtered() {
    const q = view.q.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    return view.users.filter(user => (!view.role || user.role === view.role) && (!view.status || user.accountStatus === view.status)
      && (!q || `${user.name} ${user.email}`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').includes(q)))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR'));
  }

  function roleOptions(selected, includeLegacy) {
    return `<option value="" ${selected ? '' : 'selected'} disabled>Escolha um perfil</option>${ROLES.concat(includeLegacy ? [LEGACY] : []).map(role => `<option value="${role.id}" ${selected === role.id ? 'selected' : ''}>${esc(role.label)} — ${esc(role.summary)}</option>`).join('')}`;
  }

  function addForm() {
    if (!view.adding) return '';
    return `<form class="vu-add" id="vu-add-form" novalidate aria-labelledby="vu-add-title"><h2 id="vu-add-title">Adicionar usuário</h2>
      <label class="ve-field" for="vu-name"><span>Nome completo <em>(obrigatório)</em></span><input id="vu-name" name="name" autocomplete="off" maxlength="100" required><small>Como vai aparecer na lista, nos relatórios e no registro de alterações.</small></label>
      <label class="ve-field" for="vu-email"><span>E-mail <em>(obrigatório)</em></span><input id="vu-email" name="email" type="email" autocomplete="off" maxlength="254" required><small>É com ele que a pessoa entra. Não pode ser mudado depois.</small></label>
      <label class="ve-field" for="vu-role"><span>Perfil <em>(obrigatório)</em></span><select id="vu-role" name="role" required>${roleOptions('', false)}</select><small>Define o que a pessoa pode fazer. Veja a aba Perfis e permissões.</small></label>
      <p class="vu-note">Não há campo de senha: o sistema gera uma senha temporária, válida por 48 horas, que aparece uma única vez logo depois de adicionar. No primeiro acesso, a pessoa cria a própria senha.</p>
      <p class="vu-error" role="alert" hidden></p>
      <div class="vu-actions"><button class="btn primary" type="submit">Adicionar usuário</button><button class="link-button" type="button" data-vu="cancel-add">Cancelar</button></div></form>`;
  }

  function secretPanel() {
    if (!view.secret) return '';
    const s = view.secret;
    return `<section class="vu-secret" role="status" aria-labelledby="vu-secret-title"><div><h2 id="vu-secret-title">${s.created ? 'Conta criada' : 'Nova senha temporária'} para ${esc(s.name)}</h2>
      <p>Envie esta senha por um canal seguro. Ela vale até <strong>${when(s.expiresAt)}</strong> e <strong>não será mostrada de novo</strong>. No primeiro acesso, ${esc(s.name.split(' ')[0])} cria a própria senha.</p></div>
      <div class="vu-secret-row"><code id="vu-secret-value">${esc(s.password)}</code><button class="btn" type="button" data-vu="copy-secret">Copiar senha</button></div>
      <p class="vu-secret-login">Endereço de acesso: <span class="ve-num">${esc(location.origin)}</span> · e-mail: <span class="ve-num">${esc(s.email)}</span></p>
      <button class="link-button" type="button" data-vu="close-secret">Já enviei, fechar</button></section>`;
  }

  function rowMenu(user) {
    if (user.isSelf) return `<span class="vu-self-note">Sua conta</span>`;
    const open = view.menu === user.id, removed = user.accountStatus === 'removed';
    return `<div class="vu-menu"><button class="vu-more" type="button" aria-haspopup="menu" aria-expanded="${open}" aria-label="Ações para ${esc(user.name)}" data-vu="menu" data-id="${esc(user.id)}"><span aria-hidden="true">···</span></button>${open ? `<div class="vu-menu-list" role="menu"><button role="menuitem" type="button" data-vu="edit" data-id="${esc(user.id)}">Ver e editar</button>${removed ? '' : `<button role="menuitem" type="button" data-vu="reset" data-id="${esc(user.id)}">Redefinir senha</button>`}<hr>${removed ? `<button role="menuitem" type="button" data-vu="restore" data-id="${esc(user.id)}">Reativar acesso</button>` : `<button role="menuitem" type="button" class="vu-danger" data-vu="remove" data-id="${esc(user.id)}">Remover acesso</button>`}</div>` : ''}</div>`;
  }

  function usersTab() {
    const list = filtered(), activeFilters = [view.role, view.status].filter(Boolean).length;
    const filters = view.filtersOpen ? `<div class="vu-filters" role="group" aria-label="Filtros"><label class="ve-field" for="vu-f-role"><span>Perfil</span><select id="vu-f-role" data-vu-filter="role"><option value="">Todos</option>${ROLES.concat([LEGACY]).map(r => `<option value="${r.id}" ${view.role === r.id ? 'selected' : ''}>${r.label}</option>`).join('')}</select></label><label class="ve-field" for="vu-f-status"><span>Situação</span><select id="vu-f-status" data-vu-filter="status"><option value="">Todas</option>${[['approved', 'Ativos'], ['pending', 'Aguardando aprovação'], ['removed', 'Acesso removido'], ['rejected', 'Recusados']].map(([v, l]) => `<option value="${v}" ${view.status === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>${activeFilters ? '<button class="link-button" type="button" data-vu="clear-filters">Limpar filtros</button>' : ''}</div>` : '';
    const rows = !view.loaded ? `<p class="vu-empty" aria-busy="true">Carregando usuários…</p>` : view.error ? `<p class="vu-empty" role="alert">${esc(view.error)} <button class="link-button" type="button" data-vu="reload">Tentar novamente</button></p>` : !list.length ? `<p class="vu-empty">Nenhuma pessoa encontrada${view.q || activeFilters ? ' com esses critérios' : ''}.</p>` : `<table class="vu-table"><thead><tr><th scope="col">Nome e e-mail</th><th scope="col">Perfil</th><th scope="col">Situação</th><th scope="col">Verificação em duas etapas</th><th scope="col"><span class="sr-only">Ações</span></th></tr></thead><tbody>${list.map(user => {
      const s = status(user);
      return `<tr class="${user.accountStatus === 'removed' ? 'is-removed' : ''}"><td><div class="vu-person"><span class="vu-avatar" aria-hidden="true">${esc(initials(user.name))}</span><span><strong>${esc(user.name)}</strong>${user.isSelf ? ' <span class="vu-you">(você)</span>' : ''}<small>${esc(user.email)}</small></span></div></td><td data-label="Perfil">${esc(roleOf(user.role).label)}</td><td data-label="Situação"><span class="vu-status vu-${s.tone}">${esc(s.label)}</span>${s.note ? `<small>${esc(s.note)}</small>` : ''}</td><td data-label="Duas etapas">${esc(mfa(user))}</td><td class="vu-cell-menu">${rowMenu(user)}</td></tr>`;
    }).join('')}</tbody></table>`;
    return `<div class="vu-toolbar"><label class="vu-search" for="vu-search"><span class="sr-only">Pesquisar usuários</span>${icon('search')}<input id="vu-search" type="search" placeholder="Pesquisar usuários" value="${esc(view.q)}" data-vu-search autocomplete="off"></label><button class="btn" type="button" aria-expanded="${view.filtersOpen}" data-vu="filters">${icon('settings')}Filtros${activeFilters ? ` <span class="vu-badge">${activeFilters}</span>` : ''}</button><button class="btn primary" type="button" data-vu="add">${icon('plus')}Adicionar usuário</button></div>${filters}${secretPanel()}${addForm()}<div class="vu-table-wrap">${rows}</div><p class="vu-caption">Pessoas com acesso, por nome. Datas e horas de Brasília.</p>`;
  }

  function changesTab() {
    if (!view.changes.length) return `<p class="vu-empty">${view.loaded ? 'Nenhuma alteração registrada ainda.' : 'Carregando…'}</p>`;
    return `<ol class="vu-changes">${view.changes.map(c => `<li><span class="vu-avatar" aria-hidden="true">${esc(initials(c.actor?.name))}</span><div><p><strong>${esc(c.actor?.name || 'Sistema')}</strong> ${esc(ACTIONS[c.action] || c.action)}${c.target && c.action !== 'user.password_changed' ? ` <strong>${esc(c.target.name || c.target.email)}</strong>` : ''}${c.detail ? `<span class="vu-detail"> · ${esc(c.detail)}</span>` : ''}</p><small>${when(c.at)}</small></div></li>`).join('')}</ol><p class="vu-caption">Registro somente de inclusão: nenhuma entrada pode ser editada ou apagada. Datas e horas de Brasília.</p>`;
  }

  function matrixTab() {
    const roles = ROLES;
    return `<p class="vu-intro">Cada perfil tem permissões fixas, conferidas pelo servidor em toda ação. Para mudar o que uma pessoa pode fazer, troque o perfil dela em Ver e editar.</p><div class="vu-table-wrap"><table class="vu-table vu-matrix"><thead><tr><th scope="col">Permissão</th>${roles.map(r => `<th scope="col">${esc(r.label)}</th>`).join('')}</tr></thead><tbody>${PERMISSIONS.map(([id, label]) => `<tr><th scope="row">${esc(label)}</th>${roles.map(r => MATRIX[r.id].includes(id) ? `<td class="vu-yes" data-label="${esc(r.label)}"><span aria-hidden="true">${icon('check')}</span><span class="sr-only">Sim</span></td>` : `<td class="vu-no" data-label="${esc(r.label)}"><span aria-hidden="true">—</span><span class="sr-only">Não</span></td>`).join('')}</tr>`).join('')}</tbody></table></div><ul class="vu-role-notes">${roles.map(r => `<li><strong>${esc(r.label)}</strong>: ${esc(r.summary)}</li>`).join('')}</ul>`;
  }

  function page() {
    if (!window.ViabilAuth?.isSuperAdmin()) return heading('ACESSO RESTRITO', 'Usuários e permissões.', 'Esta área é exclusiva do superadministrador.');
    const tabs = [['users', 'Usuários'], ['changes', 'Alterações recentes'], ['matrix', 'Perfis e permissões']];
    return `${heading('ADMINISTRAÇÃO · SUPERADMINISTRADOR', 'Usuários e permissões.', 'Quem pode entrar no viabileasy e o que cada perfil pode fazer.')}<section class="vu" aria-label="Usuários e permissões"><div class="vu-tabs" role="tablist" aria-label="Seções">${tabs.map(([id, label]) => `<button role="tab" id="vu-tab-${id}" aria-selected="${view.tab === id}" aria-controls="vu-panel" tabindex="${view.tab === id ? 0 : -1}" data-vu-tab="${id}">${label}</button>`).join('')}</div><div id="vu-panel" role="tabpanel" aria-labelledby="vu-tab-${view.tab}">${view.tab === 'users' ? usersTab() : view.tab === 'changes' ? changesTab() : matrixTab()}</div></section>`;
  }

  function paint(focusSelector) {
    const node = document.getElementById('vu-root');
    if (!node) return;
    node.innerHTML = page();
    window.icons?.();
    if (focusSelector) node.querySelector(focusSelector)?.focus({preventScroll: false});
  }

  async function load() {
    view.error = '';
    try {
      const [users, changes] = await Promise.all([api('/api/admin/users'), api('/api/admin/changes?limit=60').catch(() => ({changes: []}))]);
      view.users = users.users || []; view.changes = changes.changes || []; view.loaded = true;
    } catch (error) {
      view.loaded = true;
      view.error = error.code === 'MIGRATION_REQUIRED' ? 'Esta área depende da atualização do banco de dados (migração 202611270001).' : error.message;
    }
    paint();
  }

  function editModal(user) {
    const role = roleOf(user.role);
    modal(`Editar ${esc(user.name)}`, `<form id="vu-edit-form" class="vu-edit" data-id="${esc(user.id)}"><div class="vu-person vu-person-lg"><span class="vu-avatar" aria-hidden="true">${esc(initials(user.name))}</span><span><strong>${esc(user.name)}</strong><small>${esc(user.email)} · conta criada em ${when(user.createdAt)}</small></span></div>
      <label class="ve-field" for="vu-edit-name"><span>Nome completo</span><input id="vu-edit-name" name="name" value="${esc(user.name)}" maxlength="100" required></label>
      <label class="ve-field" for="vu-edit-email"><span>E-mail</span><input id="vu-edit-email" value="${esc(user.email)}" disabled><small>O e-mail de acesso não pode ser mudado.</small></label>
      <label class="ve-field" for="vu-edit-role"><span>Perfil</span><select id="vu-edit-role" name="role">${roleOptions(user.role, user.role === 'user')}</select><small>Hoje: ${esc(role.label)}. ${esc(role.summary)}</small></label>
      <label class="vu-check" for="vu-edit-mfa"><input id="vu-edit-mfa" name="mfaRequired" type="checkbox" ${user.mfaRequired ? 'checked' : ''}><span><strong>Exigir verificação em duas etapas</strong><small>Situação atual: ${esc(mfa(user))}.</small></span></label>
      <p class="vu-error" role="alert" hidden></p></form>`,
      `<button class="btn" type="button" data-action="close-modal">Cancelar</button><button class="btn primary" type="submit" form="vu-edit-form">Salvar alterações</button>`, true);
  }

  function confirmModal(user, kind) {
    const text = {
      reset: ['Gerar nova senha temporária?', `A senha atual de <strong>${esc(user.name)}</strong> deixa de funcionar e as sessões abertas são encerradas. A nova senha aparece uma única vez.`, 'Gerar nova senha'],
      remove: ['Remover o acesso?', `<strong>${esc(user.name)}</strong> sai de todas as sessões e não consegue mais entrar. Estudos e documentos dessa conta são mantidos, e o acesso pode ser reativado depois.`, 'Remover acesso'],
      restore: ['Reativar o acesso?', `<strong>${esc(user.name)}</strong> volta a entrar com a senha que já tinha. Se não lembrar, gere uma nova senha temporária.`, 'Reativar acesso'],
    }[kind];
    modal(text[0], `<p>${text[1]}</p><p class="vu-error" role="alert" hidden></p>`, `<button class="btn" type="button" data-action="close-modal">Cancelar</button><button class="btn ${kind === 'remove' ? 'vu-danger-btn' : 'primary'}" type="button" data-vu-confirm="${kind}" data-id="${esc(user.id)}">${text[2]}</button>`);
  }

  function showError(scope, error) {
    const node = scope?.querySelector('.vu-error');
    if (node) { node.hidden = false; node.textContent = error.message; } else notify(error.message);
  }
  const find = id => view.users.find(user => user.id === id);
  function upsert(user) { const i = view.users.findIndex(u => u.id === user.id); if (i < 0) view.users.push(user); else view.users[i] = {...view.users[i], ...user}; }
  async function refreshChanges() { try { view.changes = (await api('/api/admin/changes?limit=60')).changes || [] } catch { /* the list keeps the last copy */ } }

  document.addEventListener('click', async event => {
    if (!event.target.closest?.('#vu-root,.modal')) { if (view.menu) { view.menu = null; paint(); } return; }
    const tab = event.target.closest('[data-vu-tab]');
    if (tab) { view.tab = tab.dataset.vuTab; view.menu = null; paint(`#vu-tab-${view.tab}`); return; }
    const confirm = event.target.closest('[data-vu-confirm]');
    if (confirm) {
      const user = find(confirm.dataset.id), kind = confirm.dataset.vuConfirm, scope = confirm.closest('.modal');
      if (!user || confirm.disabled) return;
      confirm.disabled = true;
      try {
        if (kind === 'reset') { const r = await api(`/api/admin/users/${encodeURIComponent(user.id)}/reset-password`, 'POST', {}); view.secret = {name: user.name, email: user.email, password: r.temporaryPassword, expiresAt: r.expiresAt}; upsert({...user, mustChangePassword: true, tempPasswordExpiresAt: r.expiresAt}); }
        else { const r = await api(`/api/admin/users/${encodeURIComponent(user.id)}/${kind}`, 'POST', {}); upsert(r.user); notify(kind === 'remove' ? `Acesso de ${user.name} removido.` : `Acesso de ${user.name} reativado.`); }
        closeModal(); await refreshChanges(); view.tab = 'users'; paint(kind === 'reset' ? '#vu-secret-title' : null);
        if (kind === 'reset') document.getElementById('vu-secret-title')?.setAttribute('tabindex', '-1'), document.getElementById('vu-secret-title')?.focus();
      } catch (error) { confirm.disabled = false; showError(scope, error); }
      return;
    }
    const control = event.target.closest('[data-vu]');
    if (!control) { if (view.menu && !event.target.closest('.vu-menu')) { view.menu = null; paint(); } return; }
    const action = control.dataset.vu, user = find(control.dataset.id);
    if (action === 'add') { view.adding = true; view.secret = null; paint('#vu-name'); }
    else if (action === 'cancel-add') { view.adding = false; paint('[data-vu="add"]'); }
    else if (action === 'filters') { view.filtersOpen = !view.filtersOpen; paint('[data-vu="filters"]'); }
    else if (action === 'clear-filters') { view.role = view.status = ''; paint('[data-vu="filters"]'); }
    else if (action === 'reload') { view.loaded = false; paint(); load(); }
    else if (action === 'menu') { view.menu = view.menu === control.dataset.id ? null : control.dataset.id; paint(`[data-vu="menu"][data-id="${CSS.escape(control.dataset.id)}"]`); if (view.menu) document.querySelector('.vu-menu-list [role="menuitem"]')?.focus(); }
    else if (action === 'edit' && user) { view.menu = null; paint(); editModal(user); }
    else if ((action === 'reset' || action === 'remove' || action === 'restore') && user) { view.menu = null; paint(); confirmModal(user, action); }
    else if (action === 'copy-secret') { const value = view.secret?.password || ''; try { await navigator.clipboard.writeText(value); notify('Senha copiada.'); } catch { const r = document.createRange(), n = document.getElementById('vu-secret-value'); if (n) { r.selectNodeContents(n); getSelection().removeAllRanges(); getSelection().addRange(r); } notify('Selecione e copie a senha.'); } }
    else if (action === 'close-secret') { view.secret = null; paint('[data-vu="add"]'); }
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && view.menu) { const id = view.menu; view.menu = null; paint(`[data-vu="menu"][data-id="${CSS.escape(id)}"]`); }
    const tab = event.target.closest?.('[data-vu-tab]');
    if (tab && ['ArrowLeft', 'ArrowRight'].includes(event.key)) { const ids = ['users', 'changes', 'matrix'], i = ids.indexOf(view.tab); view.tab = ids[(i + (event.key === 'ArrowRight' ? 1 : 2)) % 3]; paint(`#vu-tab-${view.tab}`); }
  });

  document.addEventListener('input', event => {
    if (event.target.matches?.('[data-vu-search]')) { view.q = event.target.value; const pos = event.target.selectionStart; paint('[data-vu-search]'); const input = document.querySelector('[data-vu-search]'); input?.setSelectionRange(pos, pos); }
  });
  document.addEventListener('change', event => {
    const f = event.target.closest?.('[data-vu-filter]');
    if (f) { view[f.dataset.vuFilter] = f.value; paint(`#${f.id}`); }
  });

  document.addEventListener('submit', async event => {
    if (event.target.id === 'vu-add-form') {
      event.preventDefault();
      const form = event.target, data = Object.fromEntries(new FormData(form)), error = form.querySelector('.vu-error');
      const name = String(data.name || '').trim(), email = String(data.email || '').trim().toLowerCase();
      const problem = name.length < 3 ? ['vu-name', 'Informe o nome completo.'] : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? ['vu-email', 'Informe um e-mail válido.'] : !data.role ? ['vu-role', 'Escolha um perfil.'] : null;
      if (problem) { error.hidden = false; error.textContent = problem[1]; form.querySelector(`#${problem[0]}`).focus(); return; }
      const button = form.querySelector('[type="submit"]'); button.disabled = true;
      try {
        const r = await api('/api/admin/users', 'POST', {name, email, role: data.role});
        upsert(r.user); view.adding = false; view.secret = {created: true, name: r.user.name, email: r.user.email, password: r.temporaryPassword, expiresAt: r.expiresAt};
        await refreshChanges(); paint(); const title = document.getElementById('vu-secret-title'); title?.setAttribute('tabindex', '-1'); title?.focus();
      } catch (e) { button.disabled = false; error.hidden = false; error.textContent = e.status === 409 ? 'Já existe uma conta com este e-mail.' : e.message; }
    }
    if (event.target.id === 'vu-edit-form') {
      event.preventDefault();
      const form = event.target, user = find(form.dataset.id), data = new FormData(form);
      if (!user) return;
      const patch = {name: String(data.get('name') || '').trim(), role: data.get('role'), mfaRequired: data.get('mfaRequired') === 'on'};
      if (patch.name.length < 3) { showError(form, Error('Informe o nome completo.')); return; }
      try { const r = await api(`/api/admin/users/${encodeURIComponent(user.id)}`, 'PATCH', patch); upsert(r.user); closeModal(); await refreshChanges(); paint(); notify('Alterações salvas.'); }
      catch (e) { showError(form, e); }
    }
  });

  window.ViabilUsers = {
    view: () => `<div id="vu-root">${page()}</div>`,
    mount: () => { if (!window.ViabilAuth?.isSuperAdmin()) return; if (!view.loaded) load(); },
    reset: () => { Object.assign(view, {users: [], changes: [], loaded: false, error: '', adding: false, secret: null, menu: null}); },
    roles: ROLES, matrix: MATRIX,
  };
})();
