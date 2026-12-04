// Fertirrigação: cadastro da frota e ficha operacional. Depende de production-fert.js.

function fertGasTankQuantity(item) {
  const tank = item.gas_tank;
  if (!tank) return '';
  const unit = tank.unit === 'nm3' ? 'Nm³' : 'kg';
  const capacity = fertNumber(tank.capacity, tank.capacity % 1 ? 1 : 0);
  if (item.gas_level_pct == null) return `Tanque de ${capacity} ${unit}`;
  const remaining = Number(tank.capacity) * (Number(item.gas_level_pct) / 100);
  return `≈ ${fertNumber(remaining, 1)} ${unit} de ${capacity} ${unit}`;
}

function fertGasEditorHtml(item) {
  return `<label class="fert-gas-input"><input type="number" min="0" max="100" step="any" inputmode="decimal"
    value="${item.gas_level_pct ?? ''}" data-fert-gas="${item.id}"
    aria-label="Gás no tanque do CV ${escapeHtml(item.prefix)} em percentual" placeholder="—" /><em>%</em></label>`;
}

function fertFleetGasHtml(item, editable) {
  const quantity = fertGasTankQuantity(item);
  const level = item.gas_level_pct;
  const reading = level == null ? 'Gás sem leitura' : `Gás: ${fertNumber(level, level % 1 ? 1 : 0)}% do tanque`;
  const label = editable ? (quantity ? `Gás: ${quantity}` : 'Gás no tanque') : [reading, quantity].filter(Boolean).join(' · ');
  return `<span>${escapeHtml(label)}</span>${editable ? fertGasEditorHtml(item) : ''}`;
}

// Gás do CV: % do tanque (editável pelo analista) e as viagens que ainda faz no raio da frente.
function fertGasHtml(item, editable) {
  if (item.fuel !== 'gas') return '<span class="fert-fuel">Diesel</span>';
  const level = item.gas_level_pct;
  const tone = level === null ? '' : level < 25 ? 'is-low' : level < 50 ? 'is-mid' : 'is-ok';
  const trips = item.gas_trips === null || item.gas_trips === undefined ? ''
    : `<small class="fert-gas-trips ${item.gas_trips < 1 ? 'is-low' : ''}">${item.gas_trips < 1 ? 'não completa 1 viagem' : `≈ ${item.gas_trips} ${item.gas_trips === 1 ? 'viagem' : 'viagens'}`}</small>`;
  const quantity = fertGasTankQuantity(item);
  return `<div class="fert-gas ${tone}"><span class="fert-fuel is-gas">Gás</span>
    ${editable ? fertGasEditorHtml(item)
      : `<b>${level === null ? '—' : `${fertNumber(level, 0)}%`}</b>`}
    <i class="fert-gas-bar" data-gas-level="${level ?? 0}" aria-hidden="true"></i>
    ${quantity ? `<small class="fert-gas-trips">${escapeHtml(quantity)}</small>` : ''}${trips}</div>`;
}

function applyFertGasBars(root) {
  root.querySelectorAll('[data-gas-level]').forEach(bar => bar.style.setProperty('--gas', `${Math.max(0, Math.min(100, Number(bar.dataset.gasLevel)))}%`));
}

function renderFertRegistry() {
  const board = document.querySelector('#production-fert-board');
  if (!board) return;
  const editable = fertData.permissions.edit;
  const group = kind => {
    const items = fertData.equipment.filter(item => item.kind === kind).sort(compareFertPrefixes);
    if (!items.length) return '';
    const label = fertKindLabel(kind);
    const title = fertKindLabel(kind, true);
    return `<section class="fert-fleet-group" data-fert-fleet-group>
      <h3>${title} <small>${items.length}</small></h3>
      <ul class="fert-fleet-list">${items.map(item => {
        const prefix = escapeHtml(item.prefix);
        const name = `${label} ${prefix}`;
        const capacity = item.capacity_m3 ?? fertData.defaults.capacity_m3;
        const gas = kind === 'truck' && item.fuel === 'gas';
        return `<li class="fert-fleet-row" data-fert-fleet-match="${escapeHtml(fertPlain(`${item.prefix} ${label} ${title}`))}">
          <div class="fert-fleet-record">
            <button type="button" class="fert-prefix" data-fert-cv="${item.id}" aria-label="Abrir ficha do ${name}">${prefix}</button>
            ${kind === 'truck' ? `<span>Carga: ${fertNumber(capacity, capacity % 1 ? 1 : 0)} m³ · ${gas ? 'Biometano' : 'Diesel'}</span>` : ''}
          </div>
          ${gas ? `<div class="fert-fleet-gas" data-fert-gas-equipment="${item.id}" data-fert-gas-view="fleet">${fertFleetGasHtml(item, editable)}</div>` : ''}
          ${editable ? `<div class="fert-fleet-row-actions">
            <button type="button" class="production-secondary-button" data-fert-edit="${item.id}" aria-label="Editar ${name}">Editar</button>
            <button type="button" class="icon-delete-button" data-fert-delete="${item.id}" aria-label="Excluir ${name}" title="Excluir">${TRASH_ICON}</button>
          </div>` : ''}
        </li>`;
      }).join('')}</ul>
    </section>`;
  };
  board.innerHTML = `${group('truck')}${group('tractor')}
    <p class="production-empty" data-fert-fleet-empty role="status" hidden></p>`;
  filterFertFleet();
}

function filterFertFleet() {
  const board = document.querySelector('#production-fert-board');
  const empty = board?.querySelector('[data-fert-fleet-empty]');
  if (!empty) return;
  const query = fertPlain(document.querySelector('#production-fert-fleet-search')?.value.trim());
  const rows = [...board.querySelectorAll('[data-fert-fleet-match]')];
  for (const row of rows) row.hidden = !row.dataset.fertFleetMatch.includes(query);
  for (const group of board.querySelectorAll('[data-fert-fleet-group]')) group.hidden = !group.querySelector('li:not([hidden])');
  empty.hidden = rows.some(row => !row.hidden);
  if (!empty.hidden) empty.textContent = rows.length ? 'Nenhum equipamento encontrado.' : 'Nenhum equipamento cadastrado nesta unidade.';
}

// Destinos que a regra permite: qualquer frente para quem está livre; de uma frente para outra só
// com a mesma receita (CV); "Disponível" libera.
function fertAllocateSelectHtml(item, front) {
  const key = front?.orders.recommendation_key || '';
  const targets = fertData.fronts.filter(entry => entry.service_front_id !== front?.service_front_id
    && (item.kind !== 'truck' || (!fertDispatchBlockReason(entry) && (!front || key && entry.orders.recommendation_key === key))));
  return `<select data-fert-allocate="${item.id}" aria-label="Alocar ${escapeHtml(item.prefix)} em">
      <option value="">${front ? 'Manter na frente' : 'Escolha a frente'}</option>
      ${targets.map(entry => `<option value="${entry.service_front_id}">${escapeHtml(entry.name)} · setor ${escapeHtml(entry.sector || '—')}</option>`).join('')}
      ${front ? '<option value="pool">Disponível (tirar da frente)</option>' : ''}
    </select>`;
}

// Ficha do equipamento: situação e frente lado a lado; ciclo e combustível abaixo.
function openFertCv(equipmentId) {
  const item = fertData?.equipment.find(entry => entry.id === equipmentId);
  const body = document.querySelector('#production-fert-cv-body');
  if (!item || !body) return;
  const modal = document.querySelector('#production-fert-cv-modal');
  if (modal) modal.dataset.equipmentId = equipmentId;
  const editable = fertData.permissions.edit;
  const front = item.front ? fertData.fronts.find(entry => entry.service_front_id === item.front.front_id) : null;
  const stage = front ? fertCyclePositions(front, fertData.defaults)?.trucks.find(entry => entry.truck.id === item.id) : null;
  document.querySelector('#production-fert-cv-title').textContent = `${item.kind === 'truck' ? 'CV' : 'Trator'} ${item.prefix}`;
  document.querySelector('#production-fert-cv-context').textContent = [item.kind === 'truck' ? (item.fuel === 'gas' ? 'A gás' : 'Diesel') : '',
    item.capacity_m3 ? `${fertNumber(item.capacity_m3, 0)} m³` : '', item.status_name].filter(Boolean).join(' · ');
  const stat = (label, value) => `<div><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`;
  const card = (title, content, wide = false) => `<section class="fert-card${wide ? ' is-wide' : ''}"><h3>${escapeHtml(title)}</h3>${content}</section>`;
  const working = item.working;
  // 1) Situação: o que o analista muda e se entra na conta.
  const situation = card('Situação', `<dl class="fert-card-grid">
      ${stat(editable ? 'Mudar a situação' : 'Situação atual', editable ? `<select${item.in_maintenance ? ' class="is-maintenance"' : ''} data-fert-status="${item.id}" aria-label="Situação">${fertStatusOptions(item.status)}</select>` : fertStatusBadge(item))}
      ${stat('Na conta da frente', !front ? '—' : working ? 'Sim' : item.kind === 'tractor' ? 'Não · continua na frente' : 'Não')}
      ${item.notes ? stat('Observação', escapeHtml(item.notes)) : ''}
    </dl>`);
  // 2) Frente: onde está, para onde pode ir e (CV) em que etapa do ciclo.
  const place = card('Frente', `<dl class="fert-card-grid">
      ${stat('Frente', front ? `<button type="button" class="fert-link" data-fert-open-front="${front.service_front_id}">${escapeHtml(front.name)} · setor ${escapeHtml(front.sector)}</button>` : 'Sem frente')}
      ${stat('Base · raio', front ? `${escapeHtml(front.base || '—')} · ${front.radius_km !== null ? `${fertNumber(front.radius_km, 1)} km` : '—'}` : '—')}
      ${editable && working ? stat(front ? 'Mudar de frente' : 'Alocar em', fertAllocateSelectHtml(item, front)) : ''}
    </dl>`);
  const canSetStage = item.kind === 'truck' && front && working;
  const canConfigureCycle = item.kind === 'truck' && fertData.permissions.configure_cycle;
  const currentStage = item.cycle_stage || 'loading';
  const stages = fertCycleStages();
  const stageLabel = stages.find(entry => entry.key === currentStage)?.name || '—';
  const dispatchBlocked = front && fertDispatchBlockReason(front) && stage?.stage !== 'loaded';
  const stagePicker = canSetStage && editable ? `<div class="fert-stage-pick" role="group" aria-label="Mudar a etapa do CV" data-fert-stage-cv="${item.id}">${stages.map(({ key, name, phase, color }) =>
    `<button type="button" class="${FERT_CYCLE_STAGES[phase][1]}${fertStageColorClass(color)}${currentStage === key ? ' is-current' : ''}" data-fert-stage="${key}" aria-pressed="${currentStage === key}"${dispatchBlocked && phase === 'loaded' ? ' disabled title="Envios bloqueados"' : ''}>${escapeHtml(name)}</button>`).join('')}</div>` : '';
  const colors = Object.entries(fertData.cycle_colors || {});
  const cycleConfig = canConfigureCycle ? `<details class="fert-cycle-settings">
    <summary>Configurar etapas</summary>
    <form class="fert-cycle-operation-form" data-fert-cycle-operation-form="${item.id}">
      <label class="field"><span>Nome da operação</span><input name="name" required maxlength="60" /></label>
      <label class="field"><span>Fase do ciclo</span><select name="phase" required><option value="">Selecione</option>
        ${Object.entries(FERT_CYCLE_STAGES).filter(([key]) => key !== 'refueling')
          .map(([key, [name]]) => `<option value="${key}">${escapeHtml(name)}</option>`).join('')}</select></label>
      ${colors.length ? `<fieldset class="fert-stage-palette"><legend>Cor da etapa</legend><div>
        ${colors.map(([key, name]) => `<label class="fert-color-${escapeHtml(key)}"><input name="color" type="radio" value="${escapeHtml(key)}" required /><i aria-hidden="true"></i>${escapeHtml(name)}</label>`).join('')}
      </div></fieldset>` : ''}
      <button type="submit" class="production-primary-button">Adicionar etapa</button>
    </form>
    <small class="fert-meta">As etapas cadastradas ficam disponíveis em PPT e NRD.</small>
  </details>` : '';
  const cycle = canSetStage || canConfigureCycle ? card('Etapa no ciclo', `
    ${canSetStage ? `<p class="fert-stage-now${stage?.lateMinutes ? ' is-late' : ''}">${escapeHtml(stage ? fertStageText(stage) : stageLabel)}${stage?.since ? ` <small>desde ${escapeHtml(fertTime(stage.since).slice(-5))}</small>` : ''}</p>` : ''}
    ${stagePicker}${cycleConfig}`, true) : '';
  // 4) Gás (só CV): nível do tanque, consumo por viagem na frente e viagens que ainda faz.
  const gas = item.kind === 'truck' && item.fuel === 'gas' ? card('Gás no tanque', `<div class="fert-card-grid fert-cv-gas-grid">
      <div data-fert-gas-equipment="${item.id}">${fertGasHtml(item, editable)}</div>
      <dl class="fert-card-grid">${stat('Consumo por viagem', front?.gas_pct_per_trip ? `${fertNumber(front.gas_pct_per_trip, 1)}% do tanque` : 'sem frente')}</dl>
    </div>`, true) : '';
  body.innerHTML = `<div class="fert-cards is-2">${gas}${situation}${place}${cycle}</div>`;
  applyFertGasBars(body);
  openModal('production-fert-cv-modal');
}

function refreshFertEquipmentDetail(equipmentId, unit) {
  const modal = document.querySelector('#production-fert-cv-modal');
  if (modal && !modal.hidden && Number(modal.dataset.equipmentId) === equipmentId && fertData?.unit === unit) openFertCv(equipmentId);
}

// ---------------------------------------------------------------------------
// Cadastro da frota. Atualizar a lista preserva o rascunho de edição.
// ---------------------------------------------------------------------------
function renderFertFleet() {
  const registration = document.querySelector('#production-fert-fleet-body');
  const box = document.querySelector('#production-fert-fleet-form');
  const context = document.querySelector('#production-fert-fleet-context');
  if (!registration || !box || !context || !fertData) return;
  const total = fertData.equipment.length;
  context.textContent = `${productionUnitLabel(fertData.unit)} · ${total} ${total === 1 ? 'equipamento' : 'equipamentos'}`;
  const search = document.querySelector('#production-fert-fleet-search');
  if (search.dataset.unit !== fertData.unit) {
    search.value = '';
    search.dataset.unit = fertData.unit;
  }
  renderFertRegistry();
  registration.hidden = !fertData.permissions.edit;
  if (registration.hidden) {
    registration.open = false;
    box.replaceChildren();
    return;
  }
  if (box.querySelector('form')?.dataset.unit === fertData.unit) return;
  registration.open = false;
  box.innerHTML = `<form id="production-fert-equipment-form" class="fert-equipment-form" data-unit="${escapeHtml(fertData.unit)}">
      <label class="field"><span>Tipo</span><select name="kind"><option value="truck">CV</option><option value="tractor">Trator</option></select></label>
      <label class="field"><span>Prefixo</span><input name="prefix" maxlength="20" required autocomplete="off" placeholder="Ex.: 612" /></label>
      <label class="field" data-fert-truck-field><span>Capacidade de carga (m³)</span><input name="capacity_m3" inputmode="decimal" autocomplete="off" placeholder="${fertNumber(fertData.defaults.capacity_m3, 0)}" /></label>
      <label class="field" data-fert-truck-field><span>Combustível</span><select name="fuel"><option value="diesel">Diesel</option><option value="gas">Biometano</option></select></label>
      <label class="field" data-fert-gas-tank-field hidden><span data-fert-tank-capacity-label>Capacidade do tanque de gás (kg)</span><input name="gas_tank_capacity" inputmode="decimal" autocomplete="off" disabled /></label>
      <div class="fert-equipment-actions">
        <button class="production-secondary-button" type="button" data-fert-cancel-edit>Cancelar</button>
        <button class="production-primary-button" type="submit">Salvar cadastro</button>
      </div>
    </form>`;
}

function syncFertRegistryFields(form) {
  const isTruck = form.elements.kind.value === 'truck';
  const isGas = isTruck && form.elements.fuel.value === 'gas';
  form.querySelectorAll('[data-fert-truck-field], [data-fert-gas-tank-field]').forEach(label => {
    label.hidden = !(label.hasAttribute('data-fert-gas-tank-field') ? isGas : isTruck);
    label.querySelector('input, select').disabled = label.hidden;
  });
}

function fertRegistryFormData(form) {
  const { gas_tank_capacity: capacity, ...data } = Object.fromEntries(new FormData(form));
  if (capacity !== undefined) data.gas_tank = capacity.trim() ? { capacity: capacity.trim(), unit: form.dataset.gasTankUnit || 'kg' } : null;
  return data;
}

function setFertRegistryEditor(form, item = null) {
  const registration = form.closest('details');
  const summary = registration.querySelector('summary');
  form.reset();
  form.dataset.equipmentId = item?.id ?? '';
  form.dataset.gasTankUnit = item?.gas_tank?.unit === 'nm3' ? 'nm3' : 'kg';
  form.querySelector('[data-fert-tank-capacity-label]').textContent = `Capacidade do tanque de gás (${form.dataset.gasTankUnit === 'nm3' ? 'Nm³' : 'kg'})`;
  form.elements.kind.disabled = Boolean(item);
  summary.textContent = item ? `Editar ${fertKindLabel(item.kind)} ${item.prefix}` : 'Cadastrar equipamento';
  if (item) {
    form.elements.kind.value = item.kind;
    form.elements.prefix.value = item.prefix;
    form.elements.capacity_m3.value = item.capacity_m3 ?? '';
    form.elements.fuel.value = item.fuel === 'gas' ? 'gas' : 'diesel';
    form.elements.gas_tank_capacity.value = String(item.gas_tank?.capacity ?? '');
  }
  syncFertRegistryFields(form);
  form.dataset.original = item ? JSON.stringify(fertRegistryFormData(form)) : '';
  registration.open = Boolean(item);
  (item ? form.elements.prefix : summary).focus();
}

async function fertEquipmentRequest(url, options, success, { refresh = true } = {}) {
  let result = null;
  try {
    result = (await apiRequest(url, options)) ?? {};
    if (success) showToast(success);
  } catch (error) {
    showToast(error.message || 'Não foi possível salvar a frota.', true);
  }
  if (refresh) await loadFertOverview();
  return result;
}

document.querySelector('#production-fert-fleet-search')?.addEventListener('input', filterFertFleet);
document.querySelector('#production-fert-board')?.addEventListener('click', async event => {
  const cv = event.target.closest('[data-fert-cv]');
  if (cv) {
    closeModal('production-fert-fleet-modal');
    openFertCv(Number(cv.dataset.fertCv));
    return;
  }
  const edit = event.target.closest('[data-fert-edit]');
  const remove = event.target.closest('[data-fert-delete]');
  if ((!edit && !remove) || !fertData?.permissions.edit) return;
  const unit = fertData.unit;
  const id = Number(edit ? edit.dataset.fertEdit : remove.dataset.fertDelete);
  const item = fertData.equipment.find(entry => entry.id === id);
  const form = document.querySelector('#production-fert-equipment-form');
  if (!item || form?.querySelector('button[type="submit"]').disabled) return;
  if (edit) {
    if (form) setFertRegistryEditor(form, item);
    return;
  }
  const label = `${fertKindLabel(item.kind)} ${item.prefix}`;
  if (!await askConfirmation({ kicker: 'Frota', title: `Excluir ${label}?`,
    message: 'O equipamento sai da frota e das frentes onde estava alocado.', confirmLabel: 'Excluir' })) return;
  if (fertData?.unit !== unit || !fertData.permissions.edit) return;
  const saved = await fertEquipmentRequest(`/api/production/fert/equipment/${id}?unit=${encodeURIComponent(unit)}`, { method: 'DELETE' }, `${label} excluído.`);
  if (saved && form?.isConnected && Number(form.dataset.equipmentId) === id) setFertRegistryEditor(form);
});
document.querySelector('#production-fert-fleet-body')?.addEventListener('change', event => {
  if (event.target.name === 'kind' || event.target.name === 'fuel') syncFertRegistryFields(event.target.form);
});
document.querySelector('#production-fert-fleet-body')?.addEventListener('click', event => {
  const cancel = event.target.closest('[data-fert-cancel-edit]');
  if (cancel && !cancel.form.querySelector('button[type="submit"]').disabled) setFertRegistryEditor(cancel.form);
});
document.querySelector('#production-fert-fleet-body')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  if (form.id !== 'production-fert-equipment-form' || !fertData?.permissions.edit || form.dataset.unit !== fertData.unit) return;
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  const id = form.dataset.equipmentId;
  const kind = form.elements.kind.value;
  const data = fertRegistryFormData(form);
  if (id) {
    const original = JSON.parse(form.dataset.original);
    for (const field of Object.keys(data)) {
      if (JSON.stringify(data[field]) === JSON.stringify(original[field])) delete data[field];
    }
    if (!Object.keys(data).length) {
      setFertRegistryEditor(form);
      return;
    }
  }
  const url = id ? `/api/production/fert/equipment/${id}` : '/api/production/fert/equipment';
  button.disabled = true;
  try {
    const saved = await fertEquipmentRequest(url, { method: id ? 'PATCH' : 'POST',
      body: JSON.stringify({ ...data, kind, unit_code: fertData.unit, work_date: fertData.work_date }) },
      `${fertKindLabel(kind)} ${data.prefix} ${id ? 'atualizado' : 'cadastrado'}.`);
    if (saved && form.isConnected) setFertRegistryEditor(form);
  } finally {
    button.disabled = false;
  }
});

// Ficha do CV: situação, gás e abrir a frente.
function fertSaveEquipment(item, changes, message, settings) {
  return fertEquipmentRequest(`/api/production/fert/equipment/${item.id}`, { method: 'PATCH', body: JSON.stringify({
    unit_code: fertData.unit, work_date: fertData.work_date, kind: item.kind, ...changes
  }) }, message, settings);
}

async function saveFertGasLevel(field) {
  if (!fertData?.permissions.edit || field.disabled) return;
  if (!field.reportValidity() || field.value === '') {
    field.value = field.defaultValue;
    return;
  }
  const id = Number(field.dataset.fertGas);
  const item = fertData.equipment.find(entry => entry.id === id && entry.kind === 'truck' && entry.fuel === 'gas');
  const level = Number(field.value);
  if (!item || item.gas_level_pct === level) return;
  const unit = fertData.unit;
  field.disabled = true;
  try {
    const result = await fertSaveEquipment(item, { gas_level_pct: level }, `Nível de gás do CV ${item.prefix} atualizado.`, { refresh: false });
    if (!result?.equipment) {
      field.value = field.defaultValue;
      return;
    }
    if (fertData?.unit !== unit) return;
    const current = fertData.equipment.find(entry => entry.id === id && entry.fuel === 'gas');
    if (!current) return;
    const { gas_level_pct, gas_updated_at, gas_updated_by } = result.equipment;
    Object.assign(current, { gas_level_pct, gas_updated_at, gas_updated_by });
    current.gas_trips = current.front ? fertTripsFor(current, current.front) : null;
    for (const panel of document.querySelectorAll(`[data-fert-gas-equipment="${id}"]`)) {
      const input = panel.querySelector('[data-fert-gas]');
      if (input && input !== field && input.value !== input.defaultValue) continue;
      panel.innerHTML = panel.dataset.fertGasView === 'fleet' ? fertFleetGasHtml(current, fertData.permissions.edit)
        : fertGasHtml(current, fertData.permissions.edit);
      applyFertGasBars(panel);
    }
    renderFertCycle();
  } finally {
    field.disabled = false;
  }
}

async function onFertEquipmentChange(event) {
  const gas = event.target.closest('[data-fert-gas]');
  if (gas) return saveFertGasLevel(gas);
  const field = event.target.closest('[data-fert-status]');
  if (!fertData?.permissions.edit || !field || field.disabled || !field.reportValidity()) return;
  const unit = fertData.unit;
  const item = fertData.equipment.find(entry => entry.id === Number(field.dataset.fertStatus));
  if (!item) return;
  field.disabled = true;
  try {
    await fertSaveEquipment(item, { status: field.value },
      `${fertKindLabel(item.kind)} ${item.prefix}: ${(field.selectedOptions[0]?.textContent || '').toLocaleLowerCase('pt-BR')}.`);
    refreshFertEquipmentDetail(item.id, unit);
  } finally {
    field.disabled = false;
  }
}
for (const selector of ['#production-fert-cv-body', '#production-fert-board']) {
  const area = document.querySelector(selector);
  area?.addEventListener('change', onFertEquipmentChange);
  area?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || !event.target.matches('[data-fert-gas]')) return;
    event.preventDefault();
    event.target.blur();
  });
}
// Etapa do CV no ciclo (ficha): grava a etapa com a hora; "Indo carregado" conta como envio da frente.
async function saveFertStage(equipmentId, stage, arrival = null) {
  const unit = fertData.unit;
  const prefix = fertData.equipment.find(item => item.id === equipmentId)?.prefix || '';
  const label = fertCycleStages().find(entry => entry.key === stage)?.name;
  let saved = false;
  try {
    const result = await apiRequest('/api/production/fert/stage', { method: 'PUT', body: JSON.stringify({
      unit_code: unit, work_date: fertData.work_date, equipment_id: equipmentId, stage, ...(arrival && { arrival }) }) });
    saved = true;
    if (!arrival && result.changed && fertData?.unit === unit) {
      const modal = document.querySelector('#production-fert-cv-modal');
      if (modal && !modal.hidden && Number(modal.dataset.equipmentId) === equipmentId) closeModal(modal.id);
    }
    showToast(`CV ${prefix}: ${arrival ? 'chegada confirmada' : label || 'etapa atualizada'}.`);
  } catch (error) {
    showToast(error.message || (arrival ? 'Não foi possível confirmar a chegada.' : 'Não foi possível mudar a etapa.'), true);
  }
  if (!arrival || fertData?.unit === unit) {
    await loadFertOverview();
    refreshFertEquipmentDetail(equipmentId, unit);
  }
  return saved;
}
document.querySelector('#production-fert-cv-body')?.addEventListener('submit', async event => {
  const form = event.target;
  if (!form.matches('[data-fert-cycle-operation-form]')) return;
  event.preventDefault();
  if (!fertData?.permissions.configure_cycle) return;
  const save = form.querySelector('button[type="submit"]');
  if (save.disabled) return;
  const unit = fertData.unit;
  save.disabled = true;
  try {
    const { stage } = await apiRequest('/api/production/fert/cycle-operations', { method: 'POST', body: JSON.stringify({
      unit_code: unit, name: form.elements.name.value.trim(), phase: form.elements.phase.value, color: form.elements.color?.value || null
    }) });
    if (fertData?.unit === unit) {
      fertData.cycle_stages = [...fertCycleStages(), stage];
      refreshFertEquipmentDetail(Number(form.dataset.fertCycleOperationForm), unit);
    }
    showToast('Etapa disponível em PPT e NRD.');
  } catch (error) {
    showToast(error.message || 'Não foi possível cadastrar a etapa.', true);
  } finally {
    save.disabled = false;
  }
});
document.querySelector('#production-fert-cv-body')?.addEventListener('click', event => {
  const stageButton = event.target.closest('[data-fert-stage]');
  if (stageButton && fertData?.permissions.edit) {
    return saveFertStage(Number(stageButton.closest('[data-fert-stage-cv]').dataset.fertStageCv), stageButton.dataset.fertStage);
  }
  const open = event.target.closest('[data-fert-open-front]');
  if (!open) return;
  closeModal('production-fert-cv-modal');
  openFertPlan(Number(open.dataset.fertOpenFront));
});
