// Equipamentos das frentes do CTT: cadastro na tela (frota, tipo, frente, implemento acoplado e
// situação) e O.S. de manutenção do SELECT (Importar O.S. no popup "Equipamentos"). Equipamento
// com O.S. aberta aparece em manutenção; na lista de frentes só aparecem os em manutenção (passar
// o mouse mostra o problema, clicar abre o detalhe). Carregado ao abrir a página, ao trocar de
// unidade, ao atualizar e depois de importar/salvar (sem consulta periódica).
const frontEquipmentData = {};
let frontEquipmentRequest = 0;
const EQUIPMENT_GROUP_LABELS = { active: 'Em atividade', waiting: 'Aguardando', maintenance: 'Manutenção', stopped: 'Parado' };

function equipmentFrontKey(front) {
  const text = String(front ?? '').trim();
  return /^\d+$/.test(text) ? String(Number(text)) : text.toLocaleLowerCase('pt-BR');
}

function equipmentTimeZone(code) {
  return ['RBR', 'PST'].includes(code) ? 'America/Campo_Grande' : 'America/Sao_Paulo';
}

async function loadFrontEquipment(code = units[selectedUnitIndex]?.code) {
  if (!code) return null;
  const request = ++frontEquipmentRequest;
  try {
    frontEquipmentData[code] = await apiRequest(`/api/front-equipment?unit=${encodeURIComponent(code)}`, { cache: 'no-store' });
  } catch (error) {
    console.warn('Não foi possível consultar os equipamentos das frentes.', error);
    if (!frontEquipmentData[code]) frontEquipmentData[code] = { equipment: [], statuses: [], error: true };
  }
  if (request === frontEquipmentRequest && units[selectedUnitIndex]?.code === code) refreshEquipmentViews();
  return frontEquipmentData[code];
}

// Resposta de salvar/excluir/situação: a lista completa da unidade.
function storeEquipmentResult(code, result) {
  frontEquipmentData[code] = { ...frontEquipmentData[code], ...result };
}

function unitEquipment(code) {
  return frontEquipmentData[code]?.equipment || [];
}

function frontEquipment(code, front) {
  const key = equipmentFrontKey(front);
  return unitEquipment(code).filter(item => item.front_key && item.front_key === key);
}

// Etiqueta do tipo na manutenção: Colhedora, Transbordo ou CH (caminhão).
const EQUIPMENT_KIND_TAGS = {
  COLHEDORA: ['Colhedora', 'is-harvester'],
  'TRATOR TRANSBORDO': ['Transbordo', 'is-transshipment'],
  'CAMINHÃO': ['CH', 'is-truck'],
  APOIO: ['Apoio', 'is-support']
};

function equipmentKindTag(kind) {
  const [label, tone] = EQUIPMENT_KIND_TAGS[kind] || [String(kind || 'Outro'), 'is-other'];
  return `<span class="eq-kind-tag ${tone}" title="${escapeHtml(kind || '')}">${escapeHtml(label)}</span>`;
}

function equipmentTone(group) {
  return ['active', 'waiting', 'maintenance', 'stopped'].includes(group) ? group : 'stopped';
}

function equipmentDuration(seconds) {
  const minutes = Math.max(0, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${Math.round(hours / 24)} dias`;
}

function equipmentShortDate(timestamp, code) {
  return new Date(timestamp * 1000).toLocaleString('pt-BR', {
    timeZone: equipmentTimeZone(code), day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
  }).replace(',', '');
}

// Lista de frentes: só os equipamentos em manutenção. O mouse mostra o problema (O.S.); o clique
// abre o detalhe do equipamento.
function equipmentProblemText(item, code) {
  const os = item.bo;
  const now = Date.now() / 1000;
  return [`${item.fleet} · ${item.kind}${item.implement ? ` · implemento ${item.implement}` : ''}`,
    os ? `O.S. ${os.number || 's/ número'}${os.description ? ` — ${os.description}` : ''}` : 'Sem O.S. informada',
    os?.forecast_at ? `Previsão ${formatServerTimestamp(os.forecast_at, equipmentTimeZone(code))}${os.forecast_at < now ? ' (atrasada)' : ''}` : '',
    'Clique para ver o detalhe'].filter(Boolean).join('\n');
}

function fieldMaintenanceChips(code, front) {
  const items = frontEquipment(code, front).filter(item => item.group === 'maintenance');
  if (!items.length) return '';
  const now = Date.now() / 1000;
  return `<span class="ffc-eq-label">Em manutenção</span>${items.map(item => {
    const late = item.bo?.forecast_at && item.bo.forecast_at < now;
    return `<button type="button" class="ffc-eq${late ? ' is-late' : ''}" data-eq-detail="${escapeHtml(item.fleet)}" title="${escapeHtml(equipmentProblemText(item, code))}" aria-label="${escapeHtml(`Equipamento ${item.fleet} em manutenção: ${item.bo?.description || 'ver detalhe'}`)}">
      ${equipmentKindTag(item.kind)}<b>${escapeHtml(item.fleet)}</b><span>${escapeHtml(item.bo?.description || 'sem descrição')}</span></button>`;
  }).join('')}`;
}

// Situação: editável no cadastro; com O.S. aberta no SELECT fica em manutenção até a O.S. sair.
function equipmentStatusControl(code, item) {
  const tone = equipmentTone(item.group);
  if (item.orders?.length) {
    return `<span class="eq-status is-${tone}" title="O.S. aberta no SELECT: volta para ${escapeHtml(item.registered_status)} quando a O.S. sair">${escapeHtml(item.status)}</span>`;
  }
  if (!canEditModule('dashboard') || managementReportHistorical()) return `<span class="eq-status is-${tone}">${escapeHtml(item.status)}</span>`;
  const statuses = frontEquipmentData[code]?.statuses || [];
  return `<select class="eq-status is-${tone}" data-eq-status="${escapeHtml(item.fleet)}" aria-label="Situação do equipamento ${escapeHtml(item.fleet)}">${statuses
    .map(option => `<option value="${escapeHtml(option.label)}"${option.label === item.status ? ' selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}</select>`;
}

// O.S. em uma linha: número, descrição curta e previsão (texto completo no title).
function equipmentOrderInline(os, code) {
  if (!os) return '<span class="eq-bo-none">—</span>';
  const now = Date.now() / 1000;
  const late = os.forecast_at && os.forecast_at < now;
  const tz = equipmentTimeZone(code);
  const title = [`O.S. ${os.number || 's/ número'}`, os.description,
    os.opened_at ? `Aberta ${formatServerTimestamp(os.opened_at, tz)} (há ${equipmentDuration(now - os.opened_at)})` : '',
    os.forecast_at ? `Previsão ${formatServerTimestamp(os.forecast_at, tz)}${late ? ' — atrasada' : ''}` : ''].filter(Boolean).join('\n');
  return `<span class="eq-bo-line" title="${escapeHtml(title)}"><b>${escapeHtml(os.number || 'O.S.')}</b>
    <span class="eq-bo-text">${escapeHtml(os.description || '')}</span>
    ${os.forecast_at ? `<span class="eq-bo-when${late ? ' is-late' : ''}">${late ? 'atrasada · ' : 'prev. '}${escapeHtml(equipmentShortDate(os.forecast_at, code))}</span>` : ''}</span>`;
}

// Tabela compacta: uma linha por equipamento (frente só na primeira linha do grupo).
function equipmentTableHtml(code, items, { showFront = false, manage = false } = {}) {
  const editable = manage && canEditModule('dashboard');
  let lastFront = null;
  const rows = items.map(item => {
    const frontLabel = item.front ? `Frente ${item.front}` : 'Reserva';
    const firstOfFront = showFront && frontLabel !== lastFront;
    lastFront = frontLabel;
    const search = [frontLabel, item.fleet, item.kind, item.implement, item.status, item.bo?.number, item.bo?.description]
      .filter(Boolean).join(' ').toLocaleLowerCase('pt-BR');
    return `<tr class="eq-row is-${equipmentTone(item.group)}${firstOfFront ? ' is-first' : ''}" data-eq-search="${escapeHtml(search)}" data-eq-group="${equipmentTone(item.group)}">
      ${showFront ? `<td class="eq-col-front">${firstOfFront ? `<b>${escapeHtml(frontLabel)}</b>${item.front && !item.front_in_position ? '<small class="eq-tag" title="Frente fora da posição de campo de hoje">fora da posição</small>' : ''}` : ''}</td>` : ''}
      <td class="eq-col-fleet"><button type="button" class="eq-fleet-link" data-eq-detail="${escapeHtml(item.fleet)}" title="Ver detalhe do ${escapeHtml(item.fleet)}">${escapeHtml(item.fleet)}</button></td>
      <td class="eq-col-kind">${escapeHtml(item.kind)}</td>
      <td class="eq-col-implement">${escapeHtml(item.implement || '—')}</td>
      <td class="eq-col-status">${equipmentStatusControl(code, item)}</td>
      <td class="eq-col-bo">${equipmentOrderInline(item.bo, code)}</td>
      ${editable ? `<td class="eq-col-actions"><span class="eq-actions">
        <button type="button" class="eq-icon-button" data-eq-edit="${escapeHtml(item.fleet)}" title="Editar ${escapeHtml(item.fleet)}" aria-label="Editar equipamento ${escapeHtml(item.fleet)}">${PENCIL_ICON}</button>
        <button type="button" class="eq-icon-button is-danger" data-eq-delete="${escapeHtml(item.fleet)}" title="Excluir ${escapeHtml(item.fleet)}" aria-label="Excluir equipamento ${escapeHtml(item.fleet)}">${TRASH_ICON}</button>
      </span></td>` : ''}
    </tr>`;
  }).join('');
  return `<div class="eq-table-wrap"><table class="eq-table">
    <thead><tr>${showFront ? '<th class="eq-col-front">Frente</th>' : ''}<th class="eq-col-fleet">Frota</th><th class="eq-col-kind">Tipo</th><th class="eq-col-implement">Implemento</th><th class="eq-col-status">Situação</th><th class="eq-col-bo">O.S. de manutenção</th>${editable ? '<th class="eq-col-actions"><span class="sr-only">Ações</span></th>' : ''}</tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function equipmentSummaryChips(items) {
  const counts = { active: 0, waiting: 0, maintenance: 0, stopped: 0 };
  items.forEach(item => { counts[equipmentTone(item.group)] += 1; });
  return Object.entries(counts).filter(([, count]) => count)
    .map(([group, count]) => `<span class="eq-chip is-${group}"><b>${count}</b> ${EQUIPMENT_GROUP_LABELS[group]}</span>`).join('');
}

// Seção "Equipamentos" do popup de detalhes da frente.
function fieldFrontEquipmentSection(code, front) {
  const data = frontEquipmentData[code];
  const items = frontEquipment(code, front);
  // Só as frotas (cor da situação) para ganhar espaço; o mouse mostra o resumo e o clique, o detalhe.
  const body = !data ? '<p class="eq-empty">Carregando equipamentos…</p>'
    : !items.length ? '<p class="eq-empty">Nenhum equipamento cadastrado nesta frente (botão Equipamentos).</p>'
      : `<div class="fd-fleets">${items.map(item => {
        const tip = item.group === 'maintenance' ? equipmentProblemText(item, code)
          : `${item.fleet} · ${item.kind}${item.implement ? ` · implemento ${item.implement}` : ''} · ${item.status}\nClique para ver o detalhe`;
        return `<button type="button" class="fd-fleet eq-fleet-link is-${equipmentTone(item.group)}" data-eq-detail="${escapeHtml(item.fleet)}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(`Equipamento ${item.fleet}, ${item.kind}, ${item.status}. Ver detalhe`)}">${item.group === 'maintenance' ? equipmentKindTag(item.kind) : ''}${escapeHtml(item.fleet)}</button>`;
      }).join('')}</div>`;
  return `<section class="fd-section eq-section" aria-label="Equipamentos da frente" data-eq-front="${escapeHtml(front)}">
    <h3>Equipamentos ${items.length ? `<span class="eq-summary">${equipmentSummaryChips(items)}</span>` : ''}</h3>${body}</section>`;
}

// Detalhe de um equipamento: cadastro, implemento e as O.S. abertas.
let equipmentDetailFleet = '';

function equipmentDetailHtml(code, item) {
  if (!item) return '<p class="eq-empty">Equipamento não encontrado. Atualize a lista.</p>';
  const now = Date.now() / 1000;
  const tz = equipmentTimeZone(code);
  const field = (label, value) => `<div><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`;
  const orders = item.orders?.length ? item.orders : item.bo ? [item.bo] : [];
  const orderHtml = os => {
    const late = os.forecast_at && os.forecast_at < now;
    return `<section class="eq-detail-bo${late ? ' is-late' : ''}">
      <header><strong>O.S. ${escapeHtml(os.number || 'sem número')}</strong>
        <span class="eq-detail-origin">${os.source === 'select' ? 'SELECT' : 'informada na tela'}</span>
        ${late ? `<span class="eq-detail-late">Atrasada ${escapeHtml(equipmentDuration(now - os.forecast_at))}</span>` : ''}</header>
      <p>${escapeHtml(os.description || 'Problema não informado.')}</p>
      <dl class="eq-detail-grid">
        ${field('Abertura', os.opened_at ? `${escapeHtml(formatServerTimestamp(os.opened_at, tz))}<small>há ${escapeHtml(equipmentDuration(now - os.opened_at))}</small>` : '—')}
        ${field('Previsão de liberação', os.forecast_at ? escapeHtml(formatServerTimestamp(os.forecast_at, tz)) : '—')}
      </dl>
    </section>`;
  };
  return `<dl class="eq-detail-grid is-head">
      ${field('Tipo', `${equipmentKindTag(item.kind)} ${escapeHtml(item.kind)}`)}
      ${field('Frente', item.front ? `Frente ${escapeHtml(item.front)}` : 'Reserva')}
      ${field('Implemento acoplado', escapeHtml(item.implement || '—'))}
      ${field('Situação', equipmentStatusControl(code, item))}
    </dl>
    ${orders.map(orderHtml).join('')}
    <p class="eq-detail-source">Cadastro atualizado ${escapeHtml(formatServerTimestamp(item.updated_at, 'America/Sao_Paulo'))} por ${escapeHtml(item.updated_by)}</p>`;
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

// Popup "Equipamentos" da unidade: cadastro, O.S. sem cadastro e o Importar O.S. (SELECT).
function frontEquipmentModalHtml(code) {
  const data = frontEquipmentData[code];
  const items = unitEquipment(code);
  const editable = canEditModule('dashboard');
  const loose = data?.orders_unregistered || [];
  const lastImport = data?.last_import ? `O.S. importadas ${formatServerTimestamp(data.last_import.at, 'America/Sao_Paulo')} · ${escapeHtml(data.last_import.by)}` : 'Nenhuma O.S. importada ainda.';
  const filters = items.length ? `<div class="eq-filters">
      <input id="eq-search" type="search" placeholder="Buscar frota, frente, implemento ou O.S." aria-label="Buscar equipamento" autocomplete="off" value="${escapeHtml(equipmentFilter.search)}" />
      <label class="eq-only-down"><input id="eq-only-down" type="checkbox"${equipmentFilter.down ? ' checked' : ''} /> Só fora de operação</label>
      <small id="eq-filter-count" role="status" aria-live="polite"></small>
    </div>` : '';
  const looseHtml = loose.length ? `<div class="eq-loose" role="note">
      <strong>${loose.length} O.S. de frota sem cadastro</strong>
      <span>${loose.map(entry => `<button type="button" class="eq-loose-item" data-eq-new-fleet="${escapeHtml(entry.fleet)}" title="${escapeHtml(`O.S. ${entry.number}${entry.description ? ` — ${entry.description}` : ''}\nClique para cadastrar a frota`)}">${escapeHtml(entry.fleet)}</button>`).join('')}</span>
      <small>Cadastre a frota para a O.S. aparecer na frente.</small>
    </div>` : '';
  return `<div class="eq-modal-top">
      <div class="eq-summary">${items.length ? `<span class="eq-chip"><b>${items.length}</b> equipamentos</span>${equipmentSummaryChips(items)}` : ''}</div>
      <div class="eq-modal-import">
        <small>${lastImport}</small>
        ${editable ? `<button type="button" class="modal-button secondary" data-eq-new>+ Novo equipamento</button>
          <label class="modal-button save eq-import-button" title="Excel do SELECT de abertura de O.S.: substitui as O.S. das unidades do arquivo (o cadastro não muda)">Importar O.S. (SELECT)<input id="front-equipment-file" type="file" accept=".xlsx,.xlsm" hidden /></label>` : ''}
      </div>
    </div>
    ${editable && equipmentFormState ? equipmentFormHtml(code) : ''}
    ${looseHtml}
    ${data?.error ? '<p class="eq-empty">Não foi possível consultar os equipamentos.</p>'
      : !data ? '<p class="eq-empty">Carregando…</p>'
        : items.length ? `${filters}${equipmentTableHtml(code, items, { showFront: true, manage: true })}
            <p class="eq-filter-empty" hidden>Nenhum equipamento para este filtro.</p>`
          : `<div class="eq-empty eq-howto"><strong>Nenhum equipamento cadastrado na ${escapeHtml(code)}.</strong>
              <p>Cadastre em <b>+ Novo equipamento</b> (frota, tipo, frente e implemento acoplado). As O.S. de manutenção vêm do
              Excel do SELECT: <b>INSTANCIA</b> e <b>CD_EQUIPTO</b> (obrigatórias), número da O.S., descrição, abertura e previsão.</p></div>`}`;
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
  const status = item?.registered_status || 'EM ATIVIDADE';
  const maintenance = (data.statuses || []).find(option => option.label === status)?.group === 'maintenance';
  const manualOs = item?.bo?.source === 'cadastro' ? item.bo : null;
  const option = (value, label, selected) => `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  return `<form id="front-equipment-form" class="eq-form" autocomplete="off">
    <header><strong>${item ? `Editar equipamento ${escapeHtml(item.fleet)}` : 'Novo equipamento'}</strong>
      ${item?.orders?.length ? '<small>Tem O.S. aberta no SELECT: aparece em manutenção até a O.S. sair do SELECT.</small>' : ''}</header>
    <div class="eq-form-grid is-5">
      <label class="field"><span>Frota</span><input name="fleet" required maxlength="20" value="${escapeHtml(item?.fleet || equipmentFormState.newFleet || '')}" placeholder="Ex.: 5010" /></label>
      <label class="field"><span>Tipo</span><select name="kind" required>${kinds.map(kind => option(kind, kind, kind === (item?.kind || 'COLHEDORA'))).join('')}</select></label>
      <label class="field"><span>Frente</span><select name="front">${option('', 'Reserva (sem frente)', !item?.front)}${fronts.map(front => option(front, `Frente ${front}`, front === item?.front)).join('')}</select></label>
      <label class="field"><span>Implemento acoplado</span><input name="implement" maxlength="40" value="${escapeHtml(item?.implement || '')}" placeholder="Ex.: TB 6020" /></label>
      <label class="field"><span>Situação</span><select name="status" data-eq-form-status>${(data.statuses || []).map(entry => option(entry.label, entry.label, entry.label === status)).join('')}</select></label>
    </div>
    <fieldset class="eq-form-bo" data-eq-form-bo ${maintenance ? '' : 'hidden'}>
      <legend>O.S. da manutenção (quando não vier do SELECT)</legend>
      <div class="eq-form-grid">
        <label class="field"><span>Nº da O.S.</span><input name="bo_number" maxlength="30" value="${escapeHtml(manualOs?.number || '')}" /></label>
        <label class="field"><span>Abertura</span><input name="bo_opened_at" type="datetime-local" value="${equipmentLocalInput(manualOs?.opened_at)}" /></label>
        <label class="field"><span>Previsão</span><input name="bo_forecast_at" type="datetime-local" value="${equipmentLocalInput(manualOs?.forecast_at)}" /></label>
        <label class="field eq-form-wide"><span>Descrição</span><input name="bo_description" maxlength="300" value="${escapeHtml(manualOs?.description || '')}" placeholder="Ex.: mangueira hidráulica estourada" /></label>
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
    implement: data.get('implement') || '',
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
    storeEquipmentResult(code, result);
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
    message: 'O equipamento sai do cadastro da unidade. Se tiver O.S. no SELECT, ela passa a aparecer como frota sem cadastro.',
    details: item ? [`${item.kind} · ${item.front ? `Frente ${item.front}` : 'Reserva'} · ${item.status}`] : []
  });
  if (!confirmed) return;
  try {
    const result = await apiRequest(`/api/front-equipment?unit=${encodeURIComponent(code)}&fleet=${encodeURIComponent(fleet)}`, { method: 'DELETE' });
    storeEquipmentResult(code, result);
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
    storeEquipmentResult(code, result);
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
    const done = Object.entries(result.units || {}).map(([code, info]) => `${code} ${info.orders} O.S. (${info.maintenance} equipamento${info.maintenance === 1 ? '' : 's'} com O.S.)`);
    const loose = Object.entries(result.units || {}).filter(([, info]) => info.unregistered?.length)
      .map(([code, info]) => `${code}: ${info.unregistered.join(', ')}`);
    const ignored = Object.entries(result.ignored_instances || {}).map(([code, count]) => `${code} (${count})`);
    const notes = [loose.length ? `Frotas sem cadastro — ${loose.join('; ')}.` : '',
      ignored.length ? `Instâncias ignoradas: ${ignored.join(', ')}.` : ''].filter(Boolean).join(' ');
    showToast(`O.S. importadas: ${done.join(' · ')}.${notes ? ` ${notes}` : ''}`, Boolean(ignored.length || loose.length));
    // As outras unidades do arquivo são consultadas de novo quando forem abertas.
    Object.keys(result.units || {}).forEach(code => { if (code !== units[selectedUnitIndex]?.code) delete frontEquipmentData[code]; });
    await loadFrontEquipment();
  } catch (error) {
    showToast(error.message || 'Não foi possível importar as O.S.', true);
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
    const fieldset = select.form?.querySelector('[data-eq-form-bo]');
    if (fieldset) fieldset.hidden = group !== 'maintenance';
  });
  document.addEventListener('click', event => {
    const newButton = event.target.closest('[data-eq-new], [data-eq-new-fleet]');
    if (newButton) {
      equipmentFormState = { fleet: '', newFleet: newButton.dataset.eqNewFleet || '' };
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
    // Frota na tabela do popup ou da frente: abre o detalhe (os da lista de frentes vêm do painel).
    const detail = event.target.closest('.eq-fleet-link[data-eq-detail]');
    if (detail) { openEquipmentDetail(detail.dataset.eqDetail); return; }
    const open = event.target.closest('[data-eq-open]');
    if (!open) return;
    equipmentFormState = null;
    openModal('front-equipment-modal');
    renderFrontEquipmentModal();
    loadFrontEquipment();
  });
}
