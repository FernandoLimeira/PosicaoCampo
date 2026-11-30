// Equipamentos das frentes do CTT: vêm do Excel do SELECT (Importar SELECT no popup
// "Equipamentos"). Na tabela, uma coluna com o total da frente e o alerta de manutenção; nos
// detalhes da frente, os equipamentos por tipo com a situação clicável e o B.O. da manutenção.
// Carregado ao abrir a página, ao trocar de unidade, ao atualizar e depois de importar/salvar.
const frontEquipmentData = {};
let frontEquipmentRequest = 0;
const EQUIPMENT_GROUP_LABELS = { active: 'Em atividade', waiting: 'Aguardando', maintenance: 'Manutenção', stopped: 'Parado' };

function equipmentFrontKey(front) {
  const text = String(front ?? '').trim();
  return /^\d+$/.test(text) ? String(Number(text)) : text.toLocaleLowerCase('pt-BR');
}

async function loadFrontEquipment(code = units[selectedUnitIndex]?.code) {
  if (!code) return null;
  const request = ++frontEquipmentRequest;
  try {
    const data = await apiRequest(`/api/front-equipment?unit=${encodeURIComponent(code)}`, { cache: 'no-store' });
    frontEquipmentData[code] = data;
  } catch (error) {
    console.warn('Não foi possível consultar os equipamentos das frentes.', error);
    if (!frontEquipmentData[code]) frontEquipmentData[code] = { equipment: [], statuses: [], error: true };
  }
  if (request === frontEquipmentRequest && units[selectedUnitIndex]?.code === code) refreshEquipmentViews();
  return frontEquipmentData[code];
}

function unitEquipment(code) {
  return frontEquipmentData[code]?.equipment || [];
}

function frontEquipment(code, front) {
  const key = equipmentFrontKey(front);
  return unitEquipment(code).filter(item => item.front_key && item.front_key === key);
}

function equipmentTone(group) {
  return ['active', 'waiting', 'maintenance', 'stopped'].includes(group) ? group : 'stopped';
}

// Cartão da frente: só os equipamentos em manutenção. Passar o mouse mostra o problema (B.O.);
// clicar abre o detalhe do equipamento.
function equipmentProblemText(item, code) {
  const bo = item.bo;
  const timeZone = ['RBR', 'PST'].includes(code) ? 'America/Campo_Grande' : 'America/Sao_Paulo';
  const now = Date.now() / 1000;
  return [`${item.fleet} · ${item.kind} · ${item.status}`,
    bo ? `B.O. ${bo.number || 's/ número'}${bo.description ? ` — ${bo.description}` : ''}` : 'Sem B.O. informado',
    bo?.forecast_at ? `Previsão ${formatServerTimestamp(bo.forecast_at, timeZone)}${bo.forecast_at < now ? ' (atrasado)' : ''}` : '',
    'Clique para ver o detalhe'].filter(Boolean).join('\n');
}

function fieldMaintenanceChips(code, front) {
  const items = frontEquipment(code, front).filter(item => item.group === 'maintenance');
  if (!items.length) return '';
  const now = Date.now() / 1000;
  return `<span class="ffc-eq-label">Em manutenção</span>${items.map(item => {
    const late = item.bo?.forecast_at && item.bo.forecast_at < now;
    return `<button type="button" class="ffc-eq${late ? ' is-late' : ''}" data-eq-detail="${escapeHtml(item.fleet)}" title="${escapeHtml(equipmentProblemText(item, code))}" aria-label="${escapeHtml(`Equipamento ${item.fleet} em manutenção: ${item.bo?.description || 'ver detalhe'}`)}">
      <b>${escapeHtml(item.fleet)}</b><span>${escapeHtml(item.bo?.description || item.kind)}</span></button>`;
  }).join('')}`;
}

// Detalhe de um equipamento (clique no equipamento em manutenção do cartão).
let equipmentDetailFleet = '';

function equipmentDetailHtml(code, item) {
  if (!item) return '<p class="eq-empty">Equipamento não encontrado. Atualize a lista.</p>';
  const timeZone = ['RBR', 'PST'].includes(code) ? 'America/Campo_Grande' : 'America/Sao_Paulo';
  const now = Date.now() / 1000;
  const bo = item.bo;
  const late = bo?.forecast_at && bo.forecast_at < now;
  const field = (label, value) => `<div><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`;
  return `<dl class="eq-detail-grid">
      ${field('Frota', `<b>${escapeHtml(item.fleet)}</b>`)}
      ${field('Tipo', escapeHtml(item.kind))}
      ${field('Frente', item.front ? `Frente ${escapeHtml(item.front)}` : 'Reserva')}
      ${field('Situação', equipmentStatusControl(code, item))}
    </dl>
    ${bo || item.group === 'maintenance' ? `<section class="eq-detail-bo${late ? ' is-late' : ''}">
      <header><strong>B.O. ${escapeHtml(bo?.number || 'sem número')}</strong>
        ${late ? `<span class="eq-detail-late">Atrasado ${escapeHtml(equipmentDuration(now - bo.forecast_at))}</span>` : ''}</header>
      <p>${escapeHtml(bo?.description || 'Problema não informado.')}</p>
      <dl class="eq-detail-grid">
        ${field('Abertura', bo?.opened_at ? `${escapeHtml(formatServerTimestamp(bo.opened_at, timeZone))}<small>há ${escapeHtml(equipmentDuration(now - bo.opened_at))}</small>` : '—')}
        ${field('Previsão de liberação', bo?.forecast_at ? escapeHtml(formatServerTimestamp(bo.forecast_at, timeZone)) : '—')}
      </dl>
    </section>` : ''}
    <p class="eq-detail-source">${item.source === 'select' ? 'Veio do SELECT' : 'Cadastrado na tela'} · atualizado ${escapeHtml(formatServerTimestamp(item.updated_at, 'America/Sao_Paulo'))} por ${escapeHtml(item.updated_by)}</p>`;
}

function renderEquipmentDetail() {
  const modal = document.querySelector('#front-equipment-detail-modal');
  if (!modal || modal.hidden || !equipmentDetailFleet) return;
  const code = units[selectedUnitIndex]?.code;
  const item = unitEquipment(code).find(entry => entry.fleet === equipmentDetailFleet);
  const title = document.querySelector('#front-equipment-detail-title');
  if (title) title.textContent = `Equipamento ${equipmentDetailFleet}`;
  document.querySelector('#front-equipment-detail-content').innerHTML = equipmentDetailHtml(code, item);
}

function openEquipmentDetail(fleet) {
  equipmentDetailFleet = fleet;
  openModal('front-equipment-detail-modal');
  renderEquipmentDetail();
}

function equipmentDuration(seconds) {
  const minutes = Math.max(0, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${Math.round(hours / 24)} dias`;
}

function equipmentStatusControl(code, item) {
  const editable = canEditModule('dashboard') && !managementReportHistorical();
  const tone = equipmentTone(item.group);
  if (!editable) return `<span class="eq-status is-${tone}">${escapeHtml(item.status)}</span>`;
  const statuses = frontEquipmentData[code]?.statuses || [];
  const known = statuses.some(option => option.label === item.status);
  const options = (known ? [] : [`<option value="${escapeHtml(item.status)}" selected disabled>${escapeHtml(item.status)}</option>`])
    .concat(statuses.map(option => `<option value="${escapeHtml(option.label)}"${option.label === item.status ? ' selected' : ''}>${escapeHtml(option.label)}</option>`));
  return `<select class="eq-status is-${tone}" data-eq-status="${escapeHtml(item.fleet)}" aria-label="Situação do equipamento ${escapeHtml(item.fleet)}">${options.join('')}</select>`;
}

// B.O. em uma linha: número, descrição curta e previsão (texto completo no title).
function equipmentBoInline(bo, code) {
  if (!bo) return '<span class="eq-bo-none">—</span>';
  const timeZone = ['RBR', 'PST'].includes(code) ? 'America/Campo_Grande' : 'America/Sao_Paulo';
  const now = Date.now() / 1000;
  const late = bo.forecast_at && bo.forecast_at < now;
  const parts = [
    bo.opened_at ? `Aberto ${formatServerTimestamp(bo.opened_at, timeZone)} (há ${equipmentDuration(now - bo.opened_at)})` : '',
    bo.forecast_at ? `Previsão ${formatServerTimestamp(bo.forecast_at, timeZone)}${late ? ' — atrasado' : ''}` : ''
  ].filter(Boolean);
  const title = [`B.O. ${bo.number || 's/ número'}`, bo.description, ...parts].filter(Boolean).join('\n');
  const forecast = bo.forecast_at ? new Date(bo.forecast_at * 1000).toLocaleString('pt-BR', {
    timeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', '') : '';
  return `<span class="eq-bo-line" title="${escapeHtml(title)}"><b>${escapeHtml(bo.number || 'B.O.')}</b>
    <span class="eq-bo-text">${escapeHtml(bo.description || '')}</span>
    ${forecast ? `<span class="eq-bo-when${late ? ' is-late' : ''}">${late ? 'atrasado · ' : 'prev. '}${escapeHtml(forecast)}</span>` : ''}</span>`;
}

// Tabela compacta: uma linha por equipamento (frente só na primeira linha do grupo).
function equipmentTableHtml(code, items, { showFront = false, manage = false } = {}) {
  const editable = manage && canEditModule('dashboard');
  let lastFront = null;
  const rows = items.map(item => {
    const frontLabel = item.front ? `Frente ${item.front}` : 'Reserva';
    const firstOfFront = showFront && frontLabel !== lastFront;
    lastFront = frontLabel;
    const search = [frontLabel, item.fleet, item.kind, item.status, item.bo?.number, item.bo?.description].filter(Boolean).join(' ');
    return `<tr class="eq-row is-${equipmentTone(item.group)}${firstOfFront ? ' is-first' : ''}" data-eq-search="${escapeHtml(search.toLocaleLowerCase('pt-BR'))}" data-eq-group="${equipmentTone(item.group)}">
      ${showFront ? `<td class="eq-col-front">${firstOfFront ? `<b>${escapeHtml(frontLabel)}</b>${item.front && !item.front_in_position ? '<small class="eq-tag" title="Frente fora da posição de campo de hoje">fora da posição</small>' : ''}` : ''}</td>` : ''}
      <td class="eq-col-fleet" title="${item.source === 'select' ? 'Veio do SELECT' : 'Cadastrado na tela'}">${escapeHtml(item.fleet)}</td>
      <td class="eq-col-kind">${escapeHtml(item.kind)}</td>
      <td class="eq-col-status">${equipmentStatusControl(code, item)}</td>
      <td class="eq-col-bo">${equipmentBoInline(item.bo, code)}</td>
      ${editable ? `<td class="eq-col-actions"><span class="eq-actions">
        <button type="button" class="eq-icon-button" data-eq-edit="${escapeHtml(item.fleet)}" title="Editar ${escapeHtml(item.fleet)}" aria-label="Editar equipamento ${escapeHtml(item.fleet)}">${PENCIL_ICON}</button>
        <button type="button" class="eq-icon-button is-danger" data-eq-delete="${escapeHtml(item.fleet)}" title="Excluir ${escapeHtml(item.fleet)}" aria-label="Excluir equipamento ${escapeHtml(item.fleet)}">${TRASH_ICON}</button>
      </span></td>` : ''}
    </tr>`;
  }).join('');
  return `<div class="eq-table-wrap"><table class="eq-table">
    <thead><tr>${showFront ? '<th class="eq-col-front">Frente</th>' : ''}<th class="eq-col-fleet">Frota</th><th class="eq-col-kind">Tipo</th><th class="eq-col-status">Situação</th><th class="eq-col-bo">B.O. / manutenção</th>${editable ? '<th class="eq-col-actions"><span class="sr-only">Ações</span></th>' : ''}</tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function equipmentSummaryChips(items) {
  const counts = { active: 0, waiting: 0, maintenance: 0, stopped: 0 };
  items.forEach(item => { counts[equipmentTone(item.group)] += 1; });
  return Object.entries(counts).filter(([, count]) => count)
    .map(([group, count]) => `<span class="eq-chip is-${group}"><b>${count}</b> ${EQUIPMENT_GROUP_LABELS[group]}</span>`).join('');
}

// Seção "Equipamentos da frente" do popup de detalhes.
function fieldFrontEquipmentSection(code, front) {
  const data = frontEquipmentData[code];
  const items = frontEquipment(code, front);
  const body = !data ? '<p class="eq-empty">Carregando equipamentos…</p>'
    : !items.length ? '<p class="eq-empty">Nenhum equipamento desta frente no último SELECT importado.</p>'
      : `<div class="eq-summary">${equipmentSummaryChips(items)}</div>${equipmentTableHtml(code, items)}`;
  return `<section class="field-front-detail-section eq-section" aria-label="Equipamentos da frente" data-eq-front="${escapeHtml(front)}">
    <h3>Equipamentos da frente</h3>${body}</section>`;
}

// Popup "Equipamentos" da unidade: resumo, frentes, reserva e o Importar SELECT.
function frontEquipmentModalHtml(code) {
  const data = frontEquipmentData[code];
  const items = unitEquipment(code);
  const editable = canEditModule('dashboard');
  const lastImport = data?.last_import ? `Último SELECT: ${formatServerTimestamp(data.last_import.at, 'America/Sao_Paulo')} · ${escapeHtml(data.last_import.by)}` : 'Nenhum SELECT importado ainda.';
  const filters = items.length ? `<div class="eq-filters">
      <input id="eq-search" type="search" placeholder="Buscar frota, frente, tipo ou B.O." aria-label="Buscar equipamento" autocomplete="off" value="${escapeHtml(equipmentFilter.search)}" />
      <label class="eq-only-down"><input id="eq-only-down" type="checkbox"${equipmentFilter.down ? ' checked' : ''} /> Só fora de operação</label>
      <small id="eq-filter-count" role="status" aria-live="polite"></small>
    </div>` : '';
  return `<div class="eq-modal-top">
      <div class="eq-summary">${items.length ? `<span class="eq-chip"><b>${items.length}</b> equipamentos</span>${equipmentSummaryChips(items)}` : ''}</div>
      <div class="eq-modal-import">
        <small>${lastImport}</small>
        ${editable ? `<button type="button" class="modal-button secondary" data-eq-new>+ Novo equipamento</button>
          <label class="modal-button save eq-import-button" title="Excel do SELECT de equipamentos; substitui os equipamentos de SELECT das unidades do arquivo (o cadastro da tela fica)">Importar SELECT<input id="front-equipment-file" type="file" accept=".xlsx,.xlsm" hidden /></label>` : ''}
      </div>
    </div>
    ${editable && equipmentFormState ? equipmentFormHtml(code) : ''}
    ${data?.error ? '<p class="eq-empty">Não foi possível consultar os equipamentos.</p>'
      : !data ? '<p class="eq-empty">Carregando…</p>'
        : items.length ? `${filters}${equipmentTableHtml(code, items, { showFront: true, manage: true })}
            <p class="eq-filter-empty" hidden>Nenhum equipamento para este filtro.</p>`
          : `<div class="eq-empty eq-howto"><strong>Nenhum equipamento cadastrado na ${escapeHtml(code)}.</strong>
              <p>Cadastre em <b>+ Novo equipamento</b> ou importe o Excel do SELECT. Colunas lidas (o nome pode variar):
              <b>INSTANCIA</b> e <b>CD_EQUIPTO</b> (obrigatórias), tipo, <b>CD_FREN_TRAN</b> (frente), situação e, na
              manutenção, <b>NO_BO</b>, descrição, abertura e previsão do B.O.</p></div>`}`;
}

// Filtro do popup (só na tela): busca e "só fora de operação". Na tabela, a frente aparece na
// primeira linha visível de cada grupo, mesmo filtrando.
const equipmentFilter = { search: '', down: false };

function applyEquipmentFilter() {
  const table = document.querySelector('#front-equipment-content .eq-table');
  if (!table || typeof table.querySelectorAll !== 'function') return;
  const search = equipmentFilter.search.trim().toLocaleLowerCase('pt-BR');
  let visible = 0;
  let lastFront = null;
  let currentFront = '';
  const rows = [...table.querySelectorAll('tbody .eq-row')];
  rows.forEach(row => {
    const frontCell = row.querySelector('.eq-col-front');
    if (row.classList.contains('is-first')) currentFront = frontCell?.innerHTML || '';
    row.dataset.eqFrontHtml ||= currentFront;
    const show = (!search || row.dataset.eqSearch.includes(search))
      && (!equipmentFilter.down || ['maintenance', 'stopped'].includes(row.dataset.eqGroup));
    row.hidden = !show;
    if (!show) return;
    visible += 1;
    const firstVisible = row.dataset.eqFrontHtml !== lastFront;
    if (frontCell) frontCell.innerHTML = firstVisible ? row.dataset.eqFrontHtml : '';
    row.classList.toggle('is-first', firstVisible);
    lastFront = row.dataset.eqFrontHtml;
  });
  const count = document.querySelector('#eq-filter-count');
  if (count) count.textContent = search || equipmentFilter.down ? `${visible} de ${rows.length}` : '';
  const empty = document.querySelector('#front-equipment-content .eq-filter-empty');
  if (empty) empty.hidden = visible > 0;
}

// Formulário de cadastro (novo ou edição) dentro do popup "Equipamentos".
let equipmentFormState = null;

function equipmentLocalInput(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp * 1000);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function equipmentFormHtml(code) {
  const data = frontEquipmentData[code] || {};
  const item = equipmentFormState.fleet ? unitEquipment(code).find(entry => entry.fleet === equipmentFormState.fleet) : null;
  const kinds = [...new Set([...(data.kinds || []), ...(item ? [item.kind] : [])])];
  const fronts = (units[selectedUnitIndex]?.rows || []).map(row => String(row[0] ?? '').trim()).filter(Boolean);
  if (item?.front && !fronts.includes(item.front)) fronts.push(item.front);
  const status = item?.status || 'EM ATIVIDADE';
  const maintenance = (data.statuses || []).find(option => option.label === status)?.group === 'maintenance';
  const option = (value, label, selected) => `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  return `<form id="front-equipment-form" class="eq-form" autocomplete="off">
    <header><strong>${item ? `Editar equipamento ${escapeHtml(item.fleet)}` : 'Novo equipamento'}</strong>
      ${item ? `<small>${item.source === 'select' ? 'Veio do SELECT: a próxima importação volta a valer para ele.' : 'Cadastrado na tela: a importação do SELECT não o apaga.'}</small>` : ''}</header>
    <div class="eq-form-grid">
      <label class="field"><span>Frota</span><input name="fleet" required maxlength="20" value="${escapeHtml(item?.fleet || '')}" placeholder="Ex.: 5010" /></label>
      <label class="field"><span>Tipo</span><select name="kind" required>${kinds.map(kind => option(kind, kind, kind === (item?.kind || 'COLHEDORA'))).join('')}</select></label>
      <label class="field"><span>Frente</span><select name="front">${option('', 'Reserva (sem frente)', !item?.front)}${fronts.map(front => option(front, `Frente ${front}`, front === item?.front)).join('')}</select></label>
      <label class="field"><span>Situação</span><select name="status" data-eq-form-status>${(data.statuses || []).map(entry => option(entry.label, entry.label, entry.label === status)).join('')}</select></label>
    </div>
    <fieldset class="eq-form-bo" data-eq-form-bo ${maintenance ? '' : 'hidden'}>
      <legend>B.O. da manutenção</legend>
      <div class="eq-form-grid">
        <label class="field"><span>Nº do B.O.</span><input name="bo_number" maxlength="30" value="${escapeHtml(item?.bo?.number || '')}" /></label>
        <label class="field"><span>Abertura</span><input name="bo_opened_at" type="datetime-local" value="${equipmentLocalInput(item?.bo?.opened_at)}" /></label>
        <label class="field"><span>Previsão</span><input name="bo_forecast_at" type="datetime-local" value="${equipmentLocalInput(item?.bo?.forecast_at)}" /></label>
        <label class="field eq-form-wide"><span>Descrição</span><input name="bo_description" maxlength="300" value="${escapeHtml(item?.bo?.description || '')}" placeholder="Ex.: mangueira hidráulica estourada" /></label>
      </div>
    </fieldset>
    <footer>
      <small class="eq-form-state" role="status" aria-live="polite"></small>
      <button type="button" class="modal-button secondary" data-eq-cancel>Cancelar</button>
      <button type="submit" class="modal-button save">${item ? 'Salvar alterações' : 'Cadastrar'}</button>
    </footer>
  </form>`;
}

async function submitEquipmentForm(form) {
  const code = units[selectedUnitIndex]?.code;
  const data = new FormData(form);
  const toEpoch = value => (value ? Math.round(new Date(value).getTime() / 1000) : null);
  const payload = {
    unit: code, fleet: data.get('fleet'), kind: data.get('kind'), front: data.get('front'), status: data.get('status'),
    bo_number: data.get('bo_number') || '', bo_description: data.get('bo_description') || '',
    bo_opened_at: toEpoch(data.get('bo_opened_at')), bo_forecast_at: toEpoch(data.get('bo_forecast_at')),
    ...(equipmentFormState?.fleet ? { original_fleet: equipmentFormState.fleet } : {})
  };
  const button = form.querySelector('[type="submit"]');
  const state = form.querySelector('.eq-form-state');
  button.disabled = true;
  if (state) state.textContent = 'Salvando…';
  try {
    const result = await apiRequest('/api/front-equipment', {
      method: equipmentFormState?.fleet ? 'PUT' : 'POST', body: JSON.stringify(payload)
    });
    frontEquipmentData[code] = { ...frontEquipmentData[code], equipment: result.equipment };
    const editing = Boolean(equipmentFormState?.fleet);
    equipmentFormState = null;
    refreshEquipmentViews();
    showToast(editing ? `Equipamento ${result.fleet} atualizado.` : `Equipamento ${result.fleet} cadastrado.`);
  } catch (error) {
    if (state) state.textContent = error.message || 'Não foi possível salvar o equipamento.';
    button.disabled = false;
  }
}

async function deleteEquipment(fleet) {
  const code = units[selectedUnitIndex]?.code;
  const item = unitEquipment(code).find(entry => entry.fleet === fleet);
  const confirmed = await askConfirmation({
    title: `Excluir o equipamento ${fleet}?`, kicker: 'Equipamentos das frentes', confirmLabel: 'Excluir',
    message: item?.source === 'select' ? 'Ele veio do SELECT: volta na próxima importação se ainda estiver no sistema de origem.'
      : 'O equipamento sai do cadastro da unidade.',
    details: item ? [`${item.kind} · ${item.front ? `Frente ${item.front}` : 'Reserva'} · ${item.status}`] : []
  });
  if (!confirmed) return;
  try {
    const result = await apiRequest(`/api/front-equipment?unit=${encodeURIComponent(code)}&fleet=${encodeURIComponent(fleet)}`, { method: 'DELETE' });
    frontEquipmentData[code] = { ...frontEquipmentData[code], equipment: result.equipment };
    if (equipmentFormState?.fleet === fleet) equipmentFormState = null;
    refreshEquipmentViews();
    showToast(`Equipamento ${fleet} excluído.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível excluir o equipamento.', true);
  }
}

function renderFrontEquipmentModal() {
  const content = document.querySelector('#front-equipment-content');
  const code = units[selectedUnitIndex]?.code;
  if (!content || document.querySelector('#front-equipment-modal')?.hidden) return;
  const title = document.querySelector('#front-equipment-title');
  if (title) title.textContent = `Equipamentos das frentes · ${code}`;
  content.innerHTML = frontEquipmentModalHtml(code);
  applyEquipmentFilter();
}

function refreshEquipmentViews() {
  document.querySelectorAll('[data-eq-front-cell]').forEach(cell => {
    cell.innerHTML = fieldMaintenanceChips(units[selectedUnitIndex]?.code, cell.dataset.eqFrontCell);
  });
  renderEquipmentDetail();
  const section = document.querySelector('#field-front-detail-modal:not([hidden]) [data-eq-front]');
  if (section && activeFieldFrontContext) section.outerHTML = fieldFrontEquipmentSection(activeFieldFrontContext.unit, section.dataset.eqFront);
  renderFrontEquipmentModal();
}

async function saveEquipmentStatus(select) {
  const code = units[selectedUnitIndex]?.code;
  const fleet = select.dataset.eqStatus;
  select.disabled = true;
  try {
    const result = await apiRequest('/api/front-equipment/status', {
      method: 'PUT', body: JSON.stringify({ unit: code, fleet, status: select.value })
    });
    frontEquipmentData[code] = { ...frontEquipmentData[code], equipment: result.equipment };
    refreshEquipmentViews();
    showToast(`Equipamento ${fleet}: ${select.value}.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível alterar a situação do equipamento.', true);
    refreshEquipmentViews();
  } finally {
    select.disabled = false;
  }
}

async function importFrontEquipmentFile(input) {
  const file = input.files?.[0];
  if (!file) return;
  const button = input.closest('label');
  button?.classList.add('is-busy');
  try {
    const formData = new FormData();
    formData.append('file', file, file.name);
    const result = await apiRequest('/api/front-equipment/import', { method: 'POST', body: formData });
    const done = Object.entries(result.units || {}).map(([code, info]) => `${code} ${info.equipment}${info.maintenance ? ` (${info.maintenance} em manutenção)` : ''}`);
    const outside = Object.entries(result.outside_position || {}).map(([code, fronts]) => `${code}: frente ${fronts.join(', ')}`);
    const ignored = Object.entries(result.ignored_instances || {}).map(([code, count]) => `${code} (${count})`);
    const notes = [outside.length ? `Frentes fora da posição de hoje — ${outside.join('; ')}.` : '',
      ignored.length ? `Instâncias ignoradas: ${ignored.join(', ')}.` : ''].filter(Boolean).join(' ');
    showToast(`Equipamentos importados: ${done.join(' · ')}.${notes ? ` ${notes}` : ''}`, Boolean(ignored.length));
    // As outras unidades do arquivo são consultadas de novo quando forem abertas.
    Object.keys(result.units || {}).forEach(code => { if (code !== units[selectedUnitIndex]?.code) delete frontEquipmentData[code]; });
    await loadFrontEquipment();
  } catch (error) {
    showToast(error.message || 'Não foi possível importar os equipamentos.', true);
  } finally {
    input.value = '';
    button?.classList.remove('is-busy');
  }
}

function setupFrontEquipmentEvents() {
  document.addEventListener('change', event => {
    const select = event.target.closest?.('select[data-eq-status]');
    if (select) { saveEquipmentStatus(select); return; }
    if (event.target?.id === 'front-equipment-file') importFrontEquipmentFile(event.target);
  });
  document.addEventListener('submit', event => {
    if (event.target?.id !== 'front-equipment-form') return;
    event.preventDefault();
    submitEquipmentForm(event.target);
  });
  document.addEventListener('input', event => {
    if (event.target?.id === 'eq-search' || event.target?.id === 'eq-only-down') {
      equipmentFilter.search = document.querySelector('#eq-search')?.value || '';
      equipmentFilter.down = Boolean(document.querySelector('#eq-only-down')?.checked);
      applyEquipmentFilter();
      return;
    }
    const select = event.target.closest?.('[data-eq-form-status]');
    if (!select) return;
    const group = (frontEquipmentData[units[selectedUnitIndex]?.code]?.statuses || []).find(option => option.label === select.value)?.group;
    const bo = select.form?.querySelector('[data-eq-form-bo]');
    if (bo) bo.hidden = group !== 'maintenance';
  });
  document.addEventListener('click', event => {
    if (event.target.closest('[data-eq-new]')) {
      equipmentFormState = { fleet: '' };
      renderFrontEquipmentModal();
      document.querySelector('#front-equipment-form [name="fleet"]')?.focus();
      return;
    }
    const edit = event.target.closest('[data-eq-edit]');
    if (edit) {
      equipmentFormState = { fleet: edit.dataset.eqEdit };
      renderFrontEquipmentModal();
      document.querySelector('#front-equipment-form')?.scrollIntoView({ block: 'nearest' });
      document.querySelector('#front-equipment-form [name="fleet"]')?.focus();
      return;
    }
    if (event.target.closest('[data-eq-cancel]')) {
      equipmentFormState = null;
      renderFrontEquipmentModal();
      return;
    }
    const remove = event.target.closest('[data-eq-delete]');
    if (remove) { deleteEquipment(remove.dataset.eqDelete); return; }
    const open = event.target.closest('[data-eq-open]');
    if (!open) return;
    equipmentFormState = null;
    openModal('front-equipment-modal');
    renderFrontEquipmentModal();
    loadFrontEquipment();
  });
}
