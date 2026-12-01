// Equipamentos das frentes do CTT: cadastro na tela (frota, tipo, frente, implemento acoplado e
// situação) e O.S. de manutenção do SELECT. Equipamento
// com O.S. aberta aparece em manutenção; na lista de frentes só aparecem os em manutenção (passar
// o mouse mostra o problema, clicar abre o detalhe). Carregado ao abrir a página, ao trocar de
// unidade, ao atualizar e depois de importar/salvar (sem consulta periódica).
const frontEquipmentData = {};
const frontEquipmentRequests = new Map();
const frontEquipmentSaving = new Set();
const EQUIPMENT_GROUP_LABELS = { active: 'Em atividade', waiting: 'Aguardando', maintenance: 'Manutenção', stopped: 'Parado' };

function equipmentFrontKey(front) {
  const text = String(front ?? '').trim().replace(/^(\d+)\.0$/, '$1').replace(/^(?:FRENTE|FRT|FT|F)[ .:#-]*(?=\d)/i, '');
  return /^\d+$/.test(text) ? String(Number(text)) : text.toLocaleLowerCase('pt-BR');
}

function equipmentTimeZone(code) {
  return ['RBR', 'PST'].includes(code) ? 'America/Campo_Grande' : 'America/Sao_Paulo';
}

function equipmentPageActive() {
  return document.body?.dataset?.page === 'equipment';
}

function currentEquipmentUnit() {
  return equipmentPageActive() ? getReportUnit() : units[selectedUnitIndex]?.code;
}

async function loadFrontEquipment(code = currentEquipmentUnit()) {
  if (!code) return null;
  const request = {};
  frontEquipmentRequests.set(code, request);
  let result;
  try {
    result = await apiRequest(`/api/front-equipment?unit=${encodeURIComponent(code)}`, { cache: 'no-store' });
  } catch (error) {
    console.warn('Não foi possível consultar os equipamentos das frentes.', error);
    result = { ...frontEquipmentData[code], error: true };
  }
  if (frontEquipmentRequests.get(code) !== request) return null;
  frontEquipmentData[code] = result;
  if (currentEquipmentUnit() === code) refreshEquipmentViews();
  return frontEquipmentData[code];
}

// Resposta de salvar/excluir/situação: a lista completa da unidade.
function storeEquipmentResult(code, result) {
  frontEquipmentRequests.delete(code);
  frontEquipmentData[code] = result;
}

async function writeEquipment(code, endpoint, options) {
  if (frontEquipmentSaving.has(code)) throw new Error('Aguarde a alteração em andamento nesta unidade.');
  frontEquipmentSaving.add(code);
  try {
    const result = await apiRequest(endpoint, options);
    storeEquipmentResult(code, result);
    return result;
  } finally {
    frontEquipmentSaving.delete(code);
  }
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
const EQUIPMENT_KIND_GROUPS = {
  COLHEDORA: 'Colhedoras', 'TRATOR TRANSBORDO': 'Tratores transbordo', 'CAMINHÃO': 'Caminhões',
  APOIO: 'Apoio', OUTRO: 'Outros equipamentos'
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
  if (!canEditModule('equipment') || (!equipmentPageActive() && managementReportHistorical())) return `<span class="eq-status is-${tone}">${escapeHtml(item.status)}</span>`;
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

function equipmentTableHtml(code, items, kind) {
  const editable = canEditModule('equipment');
  const hasImplement = kind !== 'COLHEDORA';
  const rows = items.map(item => {
    const frontLabel = item.front ? `Frente ${item.front}` : 'Reserva';
    const search = [frontLabel, item.fleet, item.kind, item.implement, item.status,
      ...(item.orders?.length ? item.orders : [item.bo]).flatMap(order => [order?.number, order?.description])]
      .filter(Boolean).join(' ').toLocaleLowerCase('pt-BR');
    return `<tr class="eq-row is-${equipmentTone(item.group)}" data-eq-search="${escapeHtml(search)}" data-eq-group="${equipmentTone(item.group)}">
      <td class="eq-col-fleet"><button type="button" class="eq-fleet-link" data-eq-detail="${escapeHtml(item.fleet)}" title="Ver detalhe do ${escapeHtml(item.fleet)}">${escapeHtml(item.fleet)}</button></td>
      ${hasImplement ? `<td class="eq-col-implement"${item.implement ? ' data-eq-implement' : ''}>${escapeHtml(item.implement || '—')}</td>` : ''}
      <td class="eq-col-status">${equipmentStatusControl(code, item)}</td>
      <td class="eq-col-bo">${equipmentOrderInline(item.bo, code)}</td>
      ${editable ? `<td class="eq-col-actions"><span class="eq-actions">
        <button type="button" class="eq-transfer-button" data-eq-transfer="${escapeHtml(item.fleet)}" aria-label="Transferir equipamento ${escapeHtml(item.fleet)}">Transferir</button>
        <button type="button" class="eq-icon-button" data-eq-edit="${escapeHtml(item.fleet)}" title="Editar ${escapeHtml(item.fleet)}" aria-label="Editar equipamento ${escapeHtml(item.fleet)}">${PENCIL_ICON}</button>
        <button type="button" class="eq-icon-button is-danger" data-eq-delete="${escapeHtml(item.fleet)}" title="Excluir ${escapeHtml(item.fleet)}" aria-label="Excluir equipamento ${escapeHtml(item.fleet)}">${TRASH_ICON}</button>
      </span></td>` : ''}
    </tr>`;
  }).join('');
  return `<div class="eq-table-wrap"><table class="eq-table">
    <thead><tr><th class="eq-col-fleet">Frota</th>${hasImplement ? '<th class="eq-col-implement">Implemento</th>' : ''}<th class="eq-col-status">Situação</th><th class="eq-col-bo">O.S. de manutenção</th>${editable ? '<th class="eq-col-actions"><span class="sr-only">Ações</span></th>' : ''}</tr></thead>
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
    : !items.length ? '<p class="eq-empty">Nenhum equipamento cadastrado nesta frente.</p>'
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
      ${item.kind === 'COLHEDORA' ? '' : field('Implemento acoplado', escapeHtml(item.implement || '—'))}
      ${field('Situação', equipmentStatusControl(code, item))}
    </dl>
    ${orders.map(orderHtml).join('')}
    <p class="eq-detail-source">Cadastro atualizado ${escapeHtml(formatServerTimestamp(item.updated_at, 'America/Sao_Paulo'))} por ${escapeHtml(item.updated_by)}</p>`;
}

function renderEquipmentDetail() {
  const modal = document.querySelector('#front-equipment-detail-modal');
  if (!modal || modal.hidden || !equipmentDetailFleet) return;
  const code = currentEquipmentUnit();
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

function equipmentOption(value, label, selected = false) {
  return `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
}

function groupEquipmentBy(items, field) {
  const groups = new Map();
  for (const item of items) {
    const key = item[field];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function equipmentGroupLabel(front) {
  return front ? `Frente ${front}` : 'Reserva';
}

function equipmentKindGroupsHtml(code, groups) {
  return [...groups].map(([kind, equipment]) => {
    const label = EQUIPMENT_KIND_GROUPS[kind] || kind;
    const tone = EQUIPMENT_KIND_TAGS[kind]?.[1] || 'is-other';
    return `<section class="eq-kind-group ${tone}" data-eq-kind-group="${escapeHtml(kind)}" aria-label="${escapeHtml(label)}">
      <header><h2>${escapeHtml(label)}</h2><span class="eq-kind-count">${equipment.length}</span></header>
      ${equipmentTableHtml(code, equipment, kind)}
    </section>`;
  }).join('');
}

function frontEquipmentPageHtml(code, openFronts) {
  const data = frontEquipmentData[code];
  const items = unitEquipment(code);
  const editable = canEditModule('equipment') && data && !data.error;
  const loose = data?.orders_unregistered || [];
  const groups = groupEquipmentBy(items, 'front_key');
  const kinds = [...new Set([...(data?.kinds || []), ...items.map(item => item.kind)])];
  const lastImport = data?.last_import ? `O.S. importadas ${escapeHtml(formatServerTimestamp(data.last_import.at, 'America/Sao_Paulo'))} · ${escapeHtml(data.last_import.by)}` : '';
  const filters = items.length ? `<div class="eq-filters" role="search" aria-label="Filtrar equipamentos">
      <input id="eq-search" type="search" placeholder="Buscar frota, frente, implemento ou O.S." aria-label="Buscar equipamento" autocomplete="off" value="${escapeHtml(equipmentFilter.search)}" />
      <select id="eq-filter-front" aria-label="Filtrar frente">${equipmentOption('*', 'Todas as frentes')}${[...groups].map(([key, [item]]) =>
        equipmentOption(key, equipmentGroupLabel(item.front), equipmentFilter.front === key)).join('')}</select>
      <select id="eq-filter-kind" aria-label="Filtrar tipo">${equipmentOption('', 'Todos os tipos')}${kinds.map(kind =>
        equipmentOption(kind, kind, equipmentFilter.kind === kind)).join('')}</select>
      <label class="eq-only-down"><input id="eq-only-down" type="checkbox"${equipmentFilter.down ? ' checked' : ''} /> Só fora de operação</label>
      <small id="eq-filter-count" role="status" aria-live="polite"></small>
    </div>` : '';
  const frontGroups = [...groups].map(([key, frontItems]) => {
    const [item] = frontItems;
    const typeGroups = groupEquipmentBy(frontItems, 'kind');
    return `<details class="eq-front-group" data-eq-front-group="${escapeHtml(key)}"${openFronts.has(key) || groups.size === 1 ? ' open' : ''}>
      <summary><strong>${escapeHtml(equipmentGroupLabel(item.front))}</strong>
        ${item.front && !item.front_in_position ? '<span class="eq-tag">Fora da posição</span>' : ''}
        <span class="eq-group-count">${frontItems.length} ${frontItems.length === 1 ? 'equipamento' : 'equipamentos'}</span>
        <span class="eq-summary">${[...typeGroups].map(([kind, equipment]) =>
          `<span class="eq-chip">${escapeHtml(EQUIPMENT_KIND_GROUPS[kind] || kind)} <b>${equipment.length}</b></span>`).join('')}</span>
      </summary>
      <div class="eq-kind-groups">${equipmentKindGroupsHtml(code, typeGroups)}</div>
    </details>`;
  }).join('');
  const looseHtml = loose.length ? `<div class="eq-loose" role="note">
      <strong>Frotas com O.S. e sem cadastro (${loose.length})</strong>
      <span>${loose.map(entry => editable
        ? `<button type="button" class="eq-loose-item" data-eq-new-fleet="${escapeHtml(entry.fleet)}" title="${escapeHtml(`O.S. ${entry.number} · ${entry.description || ''}`)}">${escapeHtml(entry.fleet)}</button>`
        : `<span class="eq-tag">${escapeHtml(entry.fleet)}</span>`).join('')}</span>
    </div>` : '';
  return `<div class="eq-page-top">
      <div class="eq-summary">${items.length ? `<span class="eq-chip"><b>${items.length}</b> equipamentos</span>${equipmentSummaryChips(items)}` : ''}</div>
      <div class="eq-page-actions">
        ${lastImport ? `<small>${lastImport}</small>` : ''}
        ${editable ? '<button type="button" class="modal-button save" data-eq-new>+ Novo equipamento</button>' : ''}
        ${editable && canEditModule('dashboard') ? '<button type="button" class="modal-button secondary" data-eq-import>Importar O.S. (SELECT)</button><input id="front-equipment-file" type="file" accept=".xlsx,.xlsm" hidden />' : ''}
      </div>
    </div>
    <div id="front-equipment-editor">${editable && equipmentFormState ? equipmentFormHtml(code) : ''}</div>
    ${looseHtml}
    ${data?.error ? '<p class="eq-empty">Não foi possível consultar os equipamentos.</p>'
      : !data ? '<p class="eq-empty">Carregando…</p>'
        : items.length ? `${filters}${frontGroups}
            <p class="eq-filter-empty" hidden>Nenhum equipamento para este filtro.</p>`
          : '<p class="eq-empty">Nenhum equipamento cadastrado nesta unidade.</p>'}`;
}

const equipmentFilter = { search: '', front: '*', kind: '', down: false };

function applyEquipmentFilter() {
  const groups = document.querySelectorAll('#front-equipment-content [data-eq-front-group]');
  if (!groups.length) return;
  const search = equipmentFilter.search.trim().toLocaleLowerCase('pt-BR');
  const filtering = search || equipmentFilter.front !== '*' || equipmentFilter.kind || equipmentFilter.down;
  let visible = 0;
  let total = 0;
  groups.forEach(group => {
    let count = 0;
    const matchesFront = equipmentFilter.front === '*' || group.dataset.eqFrontGroup === equipmentFilter.front;
    group.querySelectorAll('[data-eq-kind-group]').forEach(kindGroup => {
      const matchesGroup = matchesFront && (!equipmentFilter.kind || kindGroup.dataset.eqKindGroup === equipmentFilter.kind);
      let kindCount = 0;
      kindGroup.querySelectorAll('.eq-row').forEach(row => {
        const show = matchesGroup && (!search || row.dataset.eqSearch.includes(search))
          && (!equipmentFilter.down || ['maintenance', 'stopped'].includes(row.dataset.eqGroup));
        row.hidden = !show;
        total += 1;
        if (show) kindCount += 1;
      });
      kindGroup.hidden = kindCount === 0;
      kindGroup.querySelector('.eq-kind-count').textContent = kindCount;
      count += kindCount;
    });
    group.hidden = count === 0;
    if (filtering && count) group.open = true;
    visible += count;
  });
  const count = document.querySelector('#eq-filter-count');
  if (count) count.textContent = filtering ? `${visible} de ${total}` : '';
  const empty = document.querySelector('#front-equipment-content .eq-filter-empty');
  if (empty) empty.hidden = visible > 0;
}

// Edição e transferência na página de equipamentos.
let equipmentFormState = null;

function equipmentLocalInput(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp * 1000);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function equipmentFormHtml(code) {
  const data = frontEquipmentData[code] || {};
  if (equipmentFormState.transfer) return equipmentTransferFormHtml(data, equipmentFormState);
  const item = equipmentFormState.fleet ? unitEquipment(code).find(entry => entry.fleet === equipmentFormState.fleet) : null;
  const kinds = [...new Set([...(data.kinds || []), ...(item ? [item.kind] : [])])];
  const fronts = (data.fronts || []).map(front => front.label);
  if (item?.front && !fronts.includes(item.front)) fronts.push(item.front);
  const front = item ? item.front : (data.fronts || []).find(front => front.key === equipmentFilter.front)?.label || '';
  const fleet = item?.fleet || equipmentFormState.newFleet || '';
  const inferred = equipmentInferredKind(code, fleet);
  const kind = inferred || item?.kind || 'OUTRO';
  const status = item?.registered_status || 'EM ATIVIDADE';
  const maintenance = (data.statuses || []).find(option => option.label === status)?.group === 'maintenance';
  const manualOs = item?.registered_bo;
  return `<form id="front-equipment-form" class="eq-form" autocomplete="off">
    <header><strong>${item ? `Editar equipamento ${escapeHtml(item.fleet)}` : 'Novo equipamento'}</strong>
      ${item?.orders?.length ? '<small>Tem O.S. aberta no SELECT: aparece em manutenção até a O.S. sair do SELECT.</small>' : ''}</header>
    <div class="eq-form-grid is-5">
      <label class="field"><span>Frota</span><input name="fleet" required maxlength="20" value="${escapeHtml(fleet)}" placeholder="Ex.: 430001" /></label>
      <label class="field"><span>Tipo</span><select name="kind" required${inferred ? ' disabled' : ''}>${kinds.map(value => equipmentOption(value, value, value === kind)).join('')}</select></label>
      <label class="field"><span>Frente</span><select name="front">${equipmentOption('', 'Reserva (sem frente)', !front)}${fronts.map(value => equipmentOption(value, `Frente ${value}`, value === front)).join('')}</select></label>
      <label class="field" data-eq-form-implement${kind === 'COLHEDORA' ? ' hidden' : ''}><span>Implemento acoplado</span><input name="implement" maxlength="40" value="${escapeHtml(item?.implement || '')}" placeholder="Ex.: TB 6020"${kind === 'COLHEDORA' ? ' disabled' : ''} /></label>
      <label class="field"><span>Situação</span><select name="status" data-eq-form-status>${(data.statuses || []).map(entry => equipmentOption(entry.label, entry.label, entry.label === status)).join('')}</select></label>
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

function equipmentInferredKind(code, fleet) {
  return frontEquipmentData[code]?.kind_prefixes?.[String(fleet || '').trim().slice(0, 2)] || '';
}

function updateEquipmentKindFields(form) {
  const { fleet, kind, implement } = form.elements;
  const inferred = equipmentInferredKind(currentEquipmentUnit(), fleet.value);
  if (inferred) {
    if (!kind.disabled) kind.dataset.manual = kind.value;
    kind.value = inferred;
  } else if (kind.disabled) kind.value = kind.dataset.manual || 'OUTRO';
  kind.disabled = Boolean(inferred);
  const hide = kind.value === 'COLHEDORA';
  form.querySelector('[data-eq-form-implement]').hidden = hide;
  implement.disabled = hide;
}

function equipmentTransferFormHtml(data, state) {
  const destinations = (data.fronts || []).filter(front => front.key !== state.frontKey);
  return `<form id="front-equipment-transfer-form" class="eq-form">
    <header><strong>Transferir equipamento ${escapeHtml(state.fleet)}</strong></header>
    <div class="eq-form-grid eq-transfer-fields">
      <div><span class="eq-transfer-origin">Origem</span><strong>${escapeHtml(equipmentGroupLabel(state.front))}</strong></div>
      <label class="field"><span>Destino</span><select name="front" required><option value="" disabled selected>Selecione a frente</option>
        ${destinations.map(front => equipmentOption(front.label, equipmentGroupLabel(front.label))).join('')}
        ${state.frontKey ? equipmentOption('0', 'Reserva (sem frente)') : ''}
      </select></label>
    </div>
    <footer><small class="eq-form-state" role="status" aria-live="polite"></small>
      <button type="button" class="modal-button secondary" data-eq-cancel>Cancelar</button>
      <button type="submit" class="modal-button save">Transferir</button>
    </footer>
  </form>`;
}

async function submitEquipmentForm(form) {
  const code = currentEquipmentUnit();
  const editing = equipmentFormState;
  if (!editing || !canEditModule('equipment')) return;
  const data = new FormData(form);
  const toEpoch = value => (value ? Math.round(new Date(value).getTime() / 1000) : null);
  const payload = {
    unit: code, fleet: data.get('fleet'), kind: equipmentInferredKind(code, data.get('fleet')) || data.get('kind'),
    front: data.get('front'), status: data.get('status'),
    implement: data.get('implement') || '',
    bo_number: data.get('bo_number') || '', bo_description: data.get('bo_description') || '',
    bo_opened_at: toEpoch(data.get('bo_opened_at')), bo_forecast_at: toEpoch(data.get('bo_forecast_at')),
    ...(editing.fleet ? { original_fleet: editing.fleet, expected_front_key: editing.frontKey } : {})
  };
  const button = form.querySelector('[type="submit"]');
  const state = form.querySelector('.eq-form-state');
  if (button.disabled) return;
  button.disabled = true;
  if (state) state.textContent = 'Salvando…';
  try {
    const result = await writeEquipment(code, '/api/front-equipment', {
      method: editing.fleet ? 'PUT' : 'POST', body: JSON.stringify(payload)
    });
    if (equipmentFormState === editing) equipmentFormState = null;
    if (code === currentEquipmentUnit()) refreshEquipmentViews();
    showToast(editing.fleet ? `Equipamento ${result.fleet} atualizado em ${code}.` : `Equipamento ${result.fleet} cadastrado em ${code}.`);
  } catch (error) {
    if (state) state.textContent = error.message || 'Não foi possível salvar o equipamento.';
    button.disabled = false;
  }
}

async function submitEquipmentTransfer(form) {
  const editing = equipmentFormState;
  if (!editing?.transfer || !canEditModule('equipment')) return;
  const code = currentEquipmentUnit();
  const front = form.elements.front.value;
  const button = form.querySelector('[type="submit"]');
  if (!front || button.disabled) return;
  button.disabled = true;
  const state = form.querySelector('.eq-form-state');
  state.textContent = 'Transferindo…';
  try {
    await writeEquipment(code, '/api/front-equipment/transfer', { method: 'PUT', body: JSON.stringify({
      unit: code, fleet: editing.fleet, expected_front_key: editing.frontKey, front
    }) });
    if (equipmentFormState === editing) equipmentFormState = null;
    if (code === currentEquipmentUnit()) refreshEquipmentViews();
    showToast(`Equipamento ${editing.fleet} transferido para ${front === '0' ? 'a reserva' : `a frente ${front}`} em ${code}.`);
  } catch (error) {
    state.textContent = error.message || 'Não foi possível transferir o equipamento.';
    button.disabled = false;
  }
}

async function deleteEquipment(fleet) {
  if (!canEditModule('equipment')) return;
  const code = currentEquipmentUnit();
  const item = unitEquipment(code).find(entry => entry.fleet === fleet);
  const confirmed = await askConfirmation({
    title: `Excluir o equipamento ${fleet}?`, kicker: 'Equipamentos das frentes', confirmLabel: 'Excluir',
    message: 'O equipamento sai do cadastro da unidade. Se tiver O.S. no SELECT, ela passa a aparecer como frota sem cadastro.',
    details: item ? [`${item.kind} · ${item.front ? `Frente ${item.front}` : 'Reserva'} · ${item.status}`] : []
  });
  if (!confirmed) return;
  try {
    await writeEquipment(code, `/api/front-equipment?unit=${encodeURIComponent(code)}&fleet=${encodeURIComponent(fleet)}`, { method: 'DELETE' });
    if (code === currentEquipmentUnit()) {
      if (equipmentFormState?.fleet === fleet) equipmentFormState = null;
      refreshEquipmentViews();
    }
    showToast(`Equipamento ${fleet} excluído.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível excluir o equipamento.', true);
  }
}

function renderFrontEquipmentPage() {
  const content = document.querySelector('#front-equipment-content');
  const code = currentEquipmentUnit();
  const openFronts = new Set([...content.querySelectorAll('[data-eq-front-group][open]')].map(group => group.dataset.eqFrontGroup));
  const editor = equipmentFormState && content.querySelector('#front-equipment-editor')?.firstElementChild;
  document.querySelector('#front-equipment-unit').textContent = `${code} · ${REPORT_UNIT_NAMES[code]}`;
  const items = unitEquipment(code);
  if (equipmentFilter.front !== '*' && !items.some(item => item.front_key === equipmentFilter.front)) equipmentFilter.front = '*';
  content.innerHTML = frontEquipmentPageHtml(code, openFronts);
  if (editor) content.querySelector('#front-equipment-editor').replaceChildren(editor);
  applyEquipmentFilter();
}

function renderEquipmentEditor() {
  const editor = document.querySelector('#front-equipment-editor');
  editor.innerHTML = equipmentFormState ? equipmentFormHtml(currentEquipmentUnit()) : '';
  if (!equipmentFormState) return;
  editor.scrollIntoView({ block: 'nearest' });
  editor.querySelector(equipmentFormState.transfer ? '[name="front"]' : '[name="fleet"]')?.focus();
}

function refreshEquipmentViews() {
  if (equipmentPageActive()) {
    renderFrontEquipmentPage();
    renderEquipmentDetail();
    return;
  }
  document.querySelectorAll('[data-eq-front-cell]').forEach(cell => {
    cell.innerHTML = fieldMaintenanceChips(units[selectedUnitIndex]?.code, cell.dataset.eqFrontCell);
  });
  renderEquipmentDetail();
  const section = document.querySelector('#field-front-detail-modal:not([hidden]) [data-eq-front]');
  if (section && activeFieldFrontContext) section.outerHTML = fieldFrontEquipmentSection(activeFieldFrontContext.unit, section.dataset.eqFront);
}

async function saveEquipmentStatus(select) {
  if (!canEditModule('equipment')) return;
  const code = currentEquipmentUnit();
  const fleet = select.dataset.eqStatus;
  const status = select.value;
  select.disabled = true;
  try {
    await writeEquipment(code, '/api/front-equipment/status', {
      method: 'PUT', body: JSON.stringify({ unit: code, fleet, status })
    });
    if (code === currentEquipmentUnit()) refreshEquipmentViews();
    showToast(`Equipamento ${fleet}: ${status}.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível alterar a situação do equipamento.', true);
    if (code === currentEquipmentUnit()) refreshEquipmentViews();
  } finally {
    select.disabled = false;
  }
}

async function importFrontEquipmentFile(input) {
  const file = input.files?.[0];
  if (!file || !canEditModule('equipment') || !canEditModule('dashboard')) return;
  const button = document.querySelector('[data-eq-import]');
  if (button) button.disabled = true;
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
    Object.keys(result.units || {}).forEach(code => {
      if (code !== currentEquipmentUnit()) {
        frontEquipmentRequests.delete(code);
        delete frontEquipmentData[code];
      }
    });
    await loadFrontEquipment();
  } catch (error) {
    showToast(error.message || 'Não foi possível importar as O.S.', true);
  } finally {
    input.value = '';
    if (button) button.disabled = false;
  }
}

function setupFrontEquipmentEvents() {
  document.addEventListener('change', event => {
    const select = event.target.closest?.('select[data-eq-status]');
    if (select) { saveEquipmentStatus(select); return; }
    if (event.target?.id === 'front-equipment-file') importFrontEquipmentFile(event.target);
    if (event.target?.id === 'eq-filter-front') equipmentFilter.front = event.target.value;
    else if (event.target?.id === 'eq-filter-kind') equipmentFilter.kind = event.target.value;
    else if (event.target?.id === 'eq-only-down') equipmentFilter.down = event.target.checked;
    else if (event.target.matches?.('#front-equipment-form [name="kind"]')) {
      updateEquipmentKindFields(event.target.form);
      return;
    } else if (event.target.matches?.('[data-eq-form-status]')) {
      const group = (frontEquipmentData[currentEquipmentUnit()]?.statuses || []).find(option => option.label === event.target.value)?.group;
      event.target.form.querySelector('[data-eq-form-bo]').hidden = group !== 'maintenance';
      return;
    } else return;
    applyEquipmentFilter();
  });
  document.addEventListener('submit', event => {
    if (event.target?.id === 'front-equipment-form') {
      event.preventDefault();
      submitEquipmentForm(event.target);
    } else if (event.target?.id === 'front-equipment-transfer-form') {
      event.preventDefault();
      submitEquipmentTransfer(event.target);
    }
  });
  document.addEventListener('input', event => {
    if (event.target?.id === 'eq-search') {
      equipmentFilter.search = event.target.value;
      applyEquipmentFilter();
    } else if (event.target.matches?.('#front-equipment-form [name="fleet"]')) updateEquipmentKindFields(event.target.form);
  });
  document.addEventListener('click', async event => {
    const detail = event.target.closest('.eq-fleet-link[data-eq-detail]');
    if (detail) { openEquipmentDetail(detail.dataset.eqDetail); return; }
    if (!equipmentPageActive()) return;
    const reload = event.target.closest('[data-eq-reload]');
    if (reload) {
      reload.disabled = true;
      try { await loadFrontEquipment(); } finally { reload.disabled = false; }
      return;
    }
    if (!canEditModule('equipment')) return;
    if (event.target.closest('[data-eq-import]')) {
      document.querySelector('#front-equipment-file')?.click();
      return;
    }
    const newButton = event.target.closest('[data-eq-new], [data-eq-new-fleet]');
    if (newButton) {
      equipmentFormState = { fleet: '', newFleet: newButton.dataset.eqNewFleet || '' };
      renderEquipmentEditor();
      return;
    }
    const edit = event.target.closest('[data-eq-edit], [data-eq-transfer]');
    if (edit) {
      const item = unitEquipment(currentEquipmentUnit()).find(item => item.fleet === (edit.dataset.eqEdit || edit.dataset.eqTransfer));
      if (!item) return;
      equipmentFormState = { fleet: item.fleet, front: item.front, frontKey: item.front_key, transfer: Boolean(edit.dataset.eqTransfer) };
      renderEquipmentEditor();
      return;
    }
    if (event.target.closest('[data-eq-cancel]')) {
      equipmentFormState = null;
      renderEquipmentEditor();
      return;
    }
    const remove = event.target.closest('[data-eq-delete]');
    if (remove) await deleteEquipment(remove.dataset.eqDelete);
  });
}

if (typeof document !== 'undefined' && equipmentPageActive()) {
  setupFrontEquipmentEvents();
  document.addEventListener('report-unit-change', () => {
    equipmentFormState = null;
    Object.assign(equipmentFilter, { search: '', front: '*', kind: '', down: false });
    closeModal('front-equipment-detail-modal');
    document.querySelector('#front-equipment-content').replaceChildren();
    renderFrontEquipmentPage();
    loadFrontEquipment();
  });
  renderFrontEquipmentPage();
  loadFrontEquipment();
}
