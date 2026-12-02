// Fertirrigação: frota (quadro do dia, ficha do CV e cadastro). Depende de production-fert.js.

// Gás do CV: % do tanque (editável pelo analista) e as viagens que ainda faz no raio da frente.
function fertGasHtml(item, editable) {
  if (item.fuel !== 'gas') return '<span class="fert-fuel">Diesel</span>';
  const level = item.gas_level_pct;
  const tone = level === null ? '' : level < 25 ? 'is-low' : level < 50 ? 'is-mid' : 'is-ok';
  const trips = item.gas_trips === null || item.gas_trips === undefined ? ''
    : `<small class="fert-gas-trips ${item.gas_trips < 1 ? 'is-low' : ''}">${item.gas_trips < 1 ? 'não completa 1 viagem' : `≈ ${item.gas_trips} ${item.gas_trips === 1 ? 'viagem' : 'viagens'}`}</small>`;
  return `<div class="fert-gas ${tone}"><span class="fert-fuel is-gas">Gás</span>
    ${editable ? `<label class="fert-gas-input"><input type="number" min="0" max="100" step="1" inputmode="numeric" value="${level ?? ''}"
        data-fert-gas="${item.id}" aria-label="Gás do ${escapeHtml(item.prefix)} em %" placeholder="—" /><em>%</em></label>`
      : `<b>${level === null ? '—' : `${fertNumber(level, 0)}%`}</b>`}
    <i class="fert-gas-bar" data-gas-level="${level ?? 0}" aria-hidden="true"></i>${trips}</div>`;
}

function applyFertGasBars(root) {
  root.querySelectorAll('[data-gas-level]').forEach(bar => bar.style.setProperty('--gas', `${Math.max(0, Math.min(100, Number(bar.dataset.gasLevel)))}%`));
}

function renderFertBoard() {
  const board = document.querySelector('#production-fert-board');
  if (!board) return;
  const editable = fertData.permissions.edit;
  const fleet = fertData.fleet.truck;
  const items = fertData.equipment.filter(item => item.kind === 'truck');
  const chips = (fertData.statuses || []).filter(status => fleet.by_status[status.code])
    .map(status => `<span class="fert-status is-${escapeHtml(status.group)}">${escapeHtml(status.name)} <b>${fleet.by_status[status.code]}</b></span>`).join('');
  board.innerHTML = `<div class="fert-status-strip">${chips}</div>
    <div class="fert-fleet-grid">${items.map(item => `<article class="fert-card fert-fleet-cv" data-fert-fleet-match="${escapeHtml(fertPlain(`${item.prefix} ${item.front?.front || ''}`))}">
      <header>
        <div><button type="button" class="fert-prefix" data-fert-cv="${item.id}" aria-label="Ver ficha do CV ${escapeHtml(item.prefix)}">${escapeHtml(item.prefix)}</button>
          <small>${fertNumber(item.capacity_m3 ?? fertData.defaults.capacity_m3, 0)} m³</small></div>
        ${editable ? `<button type="button" class="icon-delete-button" data-fert-delete="${item.id}" aria-label="Excluir CV ${escapeHtml(item.prefix)}" title="Excluir CV">${TRASH_ICON}</button>` : ''}
      </header>
      <dl class="fert-card-grid">
        <div><dt>Situação</dt><dd>${editable ? `<select data-fert-status="${item.id}" aria-label="Situação do CV ${escapeHtml(item.prefix)}">${fertStatusOptions(item.status)}</select>` : fertStatusBadge(item)}</dd></div>
        <div><dt>Frente</dt><dd>${escapeHtml(item.front?.front || 'Sem frente')}</dd></div>
        <div><dt>Combustível</dt><dd>${fertGasHtml(item, editable)}</dd></div>
        <div><dt>Última mudança</dt><dd>${item.status_changed_at ? `${escapeHtml(fertTime(item.status_changed_at))}${item.status_changed_by ? ` · ${escapeHtml(item.status_changed_by)}` : ''}` : '—'}</dd></div>
        ${item.front?.recommendation?.length ? `<div class="is-wide"><dt>Recomendação</dt><dd>${fertRecommendationShortHtml(item.front.recommendation)}</dd></div>` : ''}
        ${item.notes ? `<div class="is-wide"><dt>Observação</dt><dd>${escapeHtml(item.notes)}</dd></div>` : ''}
      </dl>
    </article>`).join('')}</div>
    <p class="production-empty" data-fert-fleet-empty role="status" hidden></p>`;
  applyFertGasBars(board);
  filterFertFleet();
}

function filterFertFleet() {
  const board = document.querySelector('#production-fert-board');
  const empty = board?.querySelector('[data-fert-fleet-empty]');
  if (!empty) return;
  const query = fertPlain(document.querySelector('#production-fert-fleet-search')?.value.trim());
  const cards = [...board.querySelectorAll('[data-fert-fleet-match]')];
  for (const card of cards) card.hidden = !card.dataset.fertFleetMatch.includes(query);
  empty.hidden = cards.some(card => !card.hidden);
  if (!empty.hidden) empty.textContent = cards.length ? 'Nenhum CV encontrado.' : 'Nenhum CV cadastrado nesta unidade.';
}

// Destinos que a regra permite: qualquer frente para quem está livre; de uma frente para outra só
// com a mesma receita (CV); "Disponível" libera.
function fertAllocateSelectHtml(item, front) {
  const key = front?.orders.recommendation_key || '';
  const targets = fertData.fronts.filter(entry => entry.service_front_id !== front?.service_front_id
    && (!front || item.kind !== 'truck' || (key && entry.orders.recommendation_key === key)));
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
      ${stat(editable ? 'Mudar a situação' : 'Situação atual', editable ? `<select data-fert-status="${item.id}" aria-label="Situação">${fertStatusOptions(item.status)}</select>` : fertStatusBadge(item))}
      ${stat('Na conta da frente', !front ? '—' : working ? 'Sim' : item.kind === 'tractor' ? 'Não · continua na frente' : 'Não')}
      ${item.notes ? stat('Observação', escapeHtml(item.notes)) : ''}
    </dl>`);
  // 2) Frente: onde está, para onde pode ir e (CV) em que etapa do ciclo.
  const place = card('Frente', `<dl class="fert-card-grid">
      ${stat('Frente', front ? `<button type="button" class="fert-link" data-fert-open-front="${front.service_front_id}">${escapeHtml(front.name)} · setor ${escapeHtml(front.sector)}</button>` : 'Sem frente')}
      ${stat('Base · raio', front ? `${escapeHtml(front.base || '—')} · ${front.radius_km !== null ? `${fertNumber(front.radius_km, 1)} km` : '—'}` : '—')}
      ${editable && working ? stat(front ? 'Mudar de frente' : 'Alocar em', fertAllocateSelectHtml(item, front)) : ''}
    </dl>`);
  // 3) Etapa no ciclo (só CV na frente): onde está agora e os botões para mudar; cada mudança guarda a hora.
  const cycle = item.kind === 'truck' && front && working ? card('Etapa no ciclo', `<p class="fert-stage-now${stage?.lateMinutes ? ' is-late' : ''}">${escapeHtml(stage ? fertStageText(stage) : '—')}${stage?.since ? ` <small>desde ${escapeHtml(fertTime(stage.since).slice(-5))}</small>` : ''}</p>
      ${editable ? `<div class="fert-stage-pick" role="group" aria-label="Mudar a etapa do CV" data-fert-stage-cv="${item.id}">${Object.entries(FERT_CYCLE_STAGES).map(([key, [label, tone]]) =>
        `<button type="button" class="${tone}${stage?.stage === key ? ' is-current' : ''}" data-fert-stage="${key}" aria-pressed="${stage?.stage === key}">${escapeHtml(label)}</button>`).join('')}</div>` : ''}`, true) : '';
  // 4) Gás (só CV): nível do tanque, consumo por viagem na frente e viagens que ainda faz.
  const gas = item.kind === 'truck' && item.fuel === 'gas' ? card('Combustível', `<dl class="fert-card-grid">
      ${stat(item.fuel === 'gas' ? 'Gás no tanque' : 'Combustível', fertGasHtml(item, editable))}
      ${item.fuel === 'gas' ? stat('Consumo por viagem', front?.gas_pct_per_trip ? `${fertNumber(front.gas_pct_per_trip, 1)}% do tanque` : 'sem frente') : ''}
    </dl>`, true) : '';
  body.innerHTML = `<div class="fert-cards is-2">${situation}${place}${cycle}${gas}</div>`;
  applyFertGasBars(body);
  openModal('production-fert-cv-modal');
}

// ---------------------------------------------------------------------------
// Cadastro de CVs. O formulário fica aberto ao atualizar a lista, preservando o rascunho.
// ---------------------------------------------------------------------------
function renderFertFleet() {
  const registration = document.querySelector('#production-fert-fleet-body');
  const box = document.querySelector('#production-fert-fleet-form');
  const context = document.querySelector('#production-fert-fleet-context');
  if (!registration || !box || !context || !fertData) return;
  const total = fertData.fleet.truck.total;
  context.textContent = `${productionUnitLabel(fertData.unit)} · ${total} ${total === 1 ? 'CV' : 'CVs'}`;
  const search = document.querySelector('#production-fert-fleet-search');
  if (search.dataset.unit !== fertData.unit) {
    search.value = '';
    search.dataset.unit = fertData.unit;
  }
  renderFertBoard();
  registration.hidden = !fertData.permissions.edit;
  if (registration.hidden) {
    registration.open = false;
    box.replaceChildren();
    return;
  }
  if (box.querySelector('form')?.dataset.unit === fertData.unit) return;
  registration.open = false;
  box.innerHTML = `<form id="production-fert-equipment-form" class="fert-equipment-form" data-unit="${escapeHtml(fertData.unit)}">
      <label class="field"><span>Prefixo</span><input name="prefix" maxlength="20" required autocomplete="off" placeholder="Ex.: 612" /></label>
      <label class="field"><span>Capacidade (m³)</span><input name="capacity_m3" inputmode="decimal" autocomplete="off" placeholder="${fertNumber(fertData.defaults.capacity_m3, 0)}" /></label>
      <label class="field"><span>Combustível</span><select name="fuel"><option value="diesel">Diesel</option><option value="gas">Gás (biometano)</option></select></label>
      <label class="field" data-fert-register-gas hidden><span>Gás no tanque (%)</span><input name="gas_level_pct" type="number" min="0" max="100" step="1" inputmode="numeric" disabled /></label>
      <label class="field"><span>Situação</span><select name="status">${fertStatusOptions((fertData.statuses || []).find(status => status.group === 'waiting')?.code)}</select></label>
      <button class="production-primary-button" type="submit">Salvar CV</button>
    </form>`;
}

async function fertEquipmentRequest(url, options, success) {
  let saved = false;
  try {
    await apiRequest(url, options);
    saved = true;
    if (success) showToast(success);
  } catch (error) {
    showToast(error.message || 'Não foi possível salvar a frota.', true);
  }
  await loadFertOverview();
  return saved;
}

document.querySelector('#production-fert-fleet-search')?.addEventListener('input', filterFertFleet);
document.querySelector('#production-fert-board')?.addEventListener('click', async event => {
  const cv = event.target.closest('[data-fert-cv]');
  if (cv) {
    closeModal('production-fert-fleet-modal');
    openFertCv(Number(cv.dataset.fertCv));
    return;
  }
  const button = event.target.closest('[data-fert-delete]');
  if (!button || !fertData?.permissions.edit) return;
  const unit = fertData.unit;
  const item = fertData.equipment.find(entry => entry.kind === 'truck' && entry.id === Number(button.dataset.fertDelete));
  if (!item || !await askConfirmation({ kicker: 'Frota', title: `Excluir CV ${item.prefix}?`,
    message: 'O CV sai da frota e das frentes onde estava alocado.', confirmLabel: 'Excluir' })) return;
  if (fertData?.unit !== unit || !fertData.permissions.edit) return;
  await fertEquipmentRequest(`/api/production/fert/equipment/${item.id}?unit=${encodeURIComponent(unit)}`, { method: 'DELETE' }, `CV ${item.prefix} excluído.`);
});
document.querySelector('#production-fert-board')?.addEventListener('change', onFertEquipmentChange);
document.querySelector('#production-fert-fleet-body')?.addEventListener('change', event => {
  if (event.target.name !== 'fuel') return;
  const gas = event.target.form.querySelector('[data-fert-register-gas]');
  gas.hidden = event.target.value !== 'gas';
  gas.querySelector('input').disabled = gas.hidden;
});
document.querySelector('#production-fert-fleet-body')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  if (form.id !== 'production-fert-equipment-form' || !fertData?.permissions.edit || form.dataset.unit !== fertData.unit) return;
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  const data = Object.fromEntries(new FormData(form));
  button.disabled = true;
  try {
    const saved = await fertEquipmentRequest('/api/production/fert/equipment', { method: 'POST',
      body: JSON.stringify({ ...data, kind: 'truck', unit_code: fertData.unit, work_date: fertData.work_date }) },
      `CV ${data.prefix} cadastrado.`);
    if (saved && form.isConnected) {
      form.reset();
      form.elements.fuel.dispatchEvent(new Event('change', { bubbles: true }));
      const registration = form.closest('details');
      registration.open = false;
      registration.querySelector('summary').focus();
    }
  } finally {
    button.disabled = false;
  }
});

// Ficha do CV: situação, gás e abrir a frente.
function fertSaveEquipment(item, changes, message) {
  return fertEquipmentRequest(`/api/production/fert/equipment/${item.id}`, { method: 'PUT', body: JSON.stringify({
    unit_code: fertData.unit, work_date: fertData.work_date, kind: item.kind, prefix: item.prefix,
    capacity_m3: item.capacity_m3, status: item.status, notes: item.notes, ...changes
  }) }, message);
}
async function onFertEquipmentChange(event) {
  const status = event.target.closest('[data-fert-status]');
  const gas = event.target.closest('[data-fert-gas]');
  if (!fertData || (!status && !gas)) return;
  const item = fertData.equipment.find(entry => entry.id === Number((status || gas).dataset[status ? 'fertStatus' : 'fertGas']));
  if (!item) return;
  const inModal = Boolean(event.target.closest('#production-fert-cv-modal'));
  if (status) {
    await fertSaveEquipment(item, { status: status.value },
      `${item.kind === 'truck' ? 'CV' : 'Trator'} ${item.prefix}: ${(status.selectedOptions[0]?.textContent || '').toLocaleLowerCase('pt-BR')}.`);
  } else {
    await fertSaveEquipment(item, { gas_level_pct: gas.value }, `CV ${item.prefix}: gás ${gas.value || '—'}%.`);
  }
  if (inModal) openFertCv(item.id);
}
document.querySelector('#production-fert-cv-body')?.addEventListener('change', onFertEquipmentChange);
// Etapa do CV no ciclo (ficha): grava a etapa com a hora; "Indo carregado" conta como envio da frente.
async function saveFertStage(equipmentId, stage) {
  try {
    await apiRequest('/api/production/fert/stage', { method: 'PUT', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, equipment_id: equipmentId, stage }) });
    showToast(`CV ${fertData.equipment.find(item => item.id === equipmentId)?.prefix || ''}: ${FERT_CYCLE_STAGES[stage][0].toLocaleLowerCase('pt-BR')}.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível mudar a etapa.', true);
  }
  await loadFertOverview();
  openFertCv(equipmentId);
}
document.querySelector('#production-fert-cv-body')?.addEventListener('click', event => {
  const stageButton = event.target.closest('[data-fert-stage]');
  if (stageButton && fertData?.permissions.edit) {
    saveFertStage(Number(stageButton.closest('[data-fert-stage-cv]').dataset.fertStageCv), stageButton.dataset.fertStage);
    return;
  }
  const open = event.target.closest('[data-fert-open-front]');
  if (!open) return;
  closeModal('production-fert-cv-modal');
  openFertPlan(Number(open.dataset.fertOpenFront));
});
