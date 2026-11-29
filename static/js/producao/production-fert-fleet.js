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
  const fleet = fertData.fleet[fertFleetKind];
  const items = fertData.equipment.filter(item => item.kind === fertFleetKind);
  const chips = (fertData.statuses || []).filter(status => fleet.by_status[status.code])
    .map(status => `<span class="fert-status is-${escapeHtml(status.group)}">${escapeHtml(status.name)} <b>${fleet.by_status[status.code]}</b></span>`).join('');
  board.innerHTML = `<header class="catalog-section-header fert-board-header">
      <div><h2>Frota do dia</h2><p class="fert-meta">Situação de cada ${fertFleetKind === 'truck' ? 'CV' : 'trator'}, onde está e quem mudou por último.</p></div>
      <div class="fert-kind-tabs" role="tablist" aria-label="Tipo de equipamento">
        <button type="button" role="tab" data-fert-kind="truck" aria-selected="${fertFleetKind === 'truck'}" class="${fertFleetKind === 'truck' ? 'is-active' : ''}">CVs <small>${fertData.equipment.filter(item => item.kind === 'truck').length}</small></button>
        <button type="button" role="tab" data-fert-kind="tractor" aria-selected="${fertFleetKind === 'tractor'}" class="${fertFleetKind === 'tractor' ? 'is-active' : ''}">Tratores <small>${fertData.equipment.filter(item => item.kind === 'tractor').length}</small></button>
      </div>
    </header>
    <div class="fert-status-strip">${chips || '<span class="fert-meta">Nenhum cadastrado. Use “Cadastro da frota”.</span>'}</div>
    ${items.length ? `<div class="fert-table-scroll"><table class="fert-table fert-board-table">
      <thead><tr><th>Prefixo</th><th>Situação</th><th>Frente</th>${fertFleetKind === 'truck' ? '<th>Combustível</th><th>Recomendação</th>' : ''}<th>Última mudança</th></tr></thead>
      <tbody>${items.map(item => `<tr class="is-${escapeHtml(item.status_group)}">
        <td><button type="button" class="fert-prefix" data-fert-cv="${item.id}" title="Ver a ficha do ${escapeHtml(item.prefix)}">${escapeHtml(item.prefix)}</button>${item.kind === 'truck' && item.capacity_m3 ? `<small>${fertNumber(item.capacity_m3, 0)} m³</small>` : ''}</td>
        <td>${editable ? `<select data-fert-status="${item.id}" aria-label="Situação do ${escapeHtml(item.prefix)}">
            ${fertStatusOptions(item.status)}
          </select>` : fertStatusBadge(item)}${item.notes ? `<small>${escapeHtml(item.notes)}</small>` : ''}</td>
        <td>${item.front ? escapeHtml(item.front.front) : '<small>—</small>'}</td>
        ${item.kind === 'truck' ? `<td>${fertGasHtml(item, editable)}</td>
        <td class="fert-rec-cell">${item.front?.recommendation?.length ? fertRecommendationShortHtml(item.front.recommendation) : '<small>—</small>'}</td>` : ''}
        <td><small>${item.status_changed_at ? `${escapeHtml(fertTime(item.status_changed_at))}${item.status_changed_by ? ` · ${escapeHtml(item.status_changed_by)}` : ''}` : '—'}</small></td>
      </tr>`).join('')}</tbody></table></div>` : ''}`;
  applyFertGasBars(board);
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

// Ficha do CV ou do trator (clique no painel), compacta: situação e frente lado a lado; no CV, gás e
// recomendação embaixo. O histórico fica no popup "Movimentações" da barra do painel.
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
  const changed = item.status_changed_at ? `${escapeHtml(fertTime(item.status_changed_at))}${item.status_changed_by ? ` · ${escapeHtml(item.status_changed_by)}` : ''}` : '—';
  // 1) Situação: o que o analista muda e se entra na conta.
  const situation = card('Situação', `<dl class="fert-card-grid">
      ${stat(editable ? 'Mudar a situação' : 'Situação atual', editable ? `<select data-fert-status="${item.id}" aria-label="Situação">${fertStatusOptions(item.status)}</select>` : fertStatusBadge(item))}
      ${stat('Na conta da frente', !front ? '—' : working ? 'Sim' : item.kind === 'tractor' ? 'Não · continua na frente' : 'Não')}
      ${stat('Última mudança', changed)}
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
  const recommendation = item.kind === 'truck' && front?.orders.recommendation.length
    ? card('Recomendação que está levando', `<ul class="fert-rec-list">${front.orders.recommendation.map(entry => `<li>${escapeHtml(fertRecLabel(entry))}</li>`).join('')}</ul>`, true) : '';
  body.innerHTML = `<div class="fert-cards is-2">${situation}${place}${cycle}${gas}${recommendation}</div>`;
  applyFertGasBars(body);
  openModal('production-fert-cv-modal');
}

// ---------------------------------------------------------------------------
// Frota (cadastro) e raio setor × base.
// ---------------------------------------------------------------------------
function renderFertFleet() {
  const body = document.querySelector('#production-fert-fleet-body');
  if (!body || !fertData) return;
  const editable = fertData.permissions.edit;
  const list = kind => {
    const items = fertData.equipment.filter(item => item.kind === kind);
    return items.length ? `<ul class="fert-fleet-list">${items.map(item => `<li class="is-${escapeHtml(item.status_group)}">
        <strong>${escapeHtml(item.prefix)}</strong><span>${kind === 'truck' ? `${item.capacity_m3 ? `${fertNumber(item.capacity_m3, 0)} m³` : 'padrão'}${item.fuel === 'gas' ? ' · gás' : ''}` : ''}</span>
        ${fertStatusBadge(item)}
        ${editable ? `<button type="button" class="icon-delete-button" data-fert-delete="${item.id}" aria-label="Excluir ${escapeHtml(item.prefix)}" title="Excluir">${TRASH_ICON}</button>` : '<span></span>'}
      </li>`).join('')}</ul>` : '<p class="production-empty">Nenhum cadastrado.</p>';
  };
  const count = kind => fertData.equipment.filter(item => item.kind === kind).length;
  body.innerHTML = `${editable ? `<form id="production-fert-equipment-form" class="fert-equipment-form">
      <label class="field"><span>Tipo</span><select name="kind"><option value="truck">CV (caminhão)</option><option value="tractor">Trator</option></select></label>
      <label class="field"><span>Prefixo</span><input name="prefix" maxlength="20" required autocomplete="off" placeholder="Ex.: 612" /></label>
      <label class="field"><span>Capacidade (CV)</span><input name="capacity_m3" inputmode="decimal" autocomplete="off" placeholder="${fertNumber(fertData.defaults.capacity_m3, 0)} m³" /></label>
      <label class="field"><span>Combustível</span><select name="fuel"><option value="diesel">Diesel</option><option value="gas">Gás (biometano)</option></select></label>
      <label class="field"><span>Gás no tanque</span><input name="gas_level_pct" type="number" min="0" max="100" step="1" inputmode="numeric" placeholder="% (CV a gás)" /></label>
      <label class="field"><span>Situação</span><select name="status">${fertStatusOptions((fertData.statuses || []).find(status => status.group === 'waiting')?.code)}</select></label>
      <button class="production-primary-button" type="submit">Adicionar</button>
    </form>` : ''}
    <p class="fert-meta">A situação de cada equipamento muda no quadro “Frota do dia” do painel.</p>
    <div class="fert-fleet-columns">
      <section><h3>CVs <small>${count('truck')}</small></h3>${list('truck')}</section>
      <section><h3>Tratores <small>${count('tractor')}</small></h3>${list('tractor')}</section>
    </div>`;
}

async function fertEquipmentRequest(url, options, success) {
  try {
    await apiRequest(url, options);
    if (success) showToast(success);
  } catch (error) {
    showToast(error.message || 'Não foi possível salvar a frota.', true);
  }
  await loadFertOverview();
}

// Quadro "Frota do dia": troca de aba (CVs/Tratores) e situação de cada equipamento.
document.querySelector('#production-fert-board')?.addEventListener('click', event => {
  const cv = event.target.closest('[data-fert-cv]');
  if (cv) {
    openFertCv(Number(cv.dataset.fertCv));
    return;
  }
  const tab = event.target.closest('[data-fert-kind]');
  if (!tab) return;
  fertFleetKind = tab.dataset.fertKind;
  renderFertBoard();
});
document.querySelector('#production-fert-board')?.addEventListener('change', onFertEquipmentChange);
document.querySelector('#production-fert-fleet-body')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  const unit = fertData?.unit;
  if (!unit) return;
  if (form.id === 'production-fert-equipment-form') {
    const data = Object.fromEntries(new FormData(form));
    await fertEquipmentRequest('/api/production/fert/equipment', { method: 'POST',
      body: JSON.stringify({ ...data, unit_code: unit, work_date: fertData.work_date }) },
      `${data.kind === 'truck' ? 'CV' : 'Trator'} ${data.prefix} cadastrado.`);
  }
});
document.querySelector('#production-fert-fleet-body')?.addEventListener('click', async event => {
  const button = event.target.closest('[data-fert-delete]');
  if (!button) return;
  const item = fertData.equipment.find(entry => entry.id === Number(button.dataset.fertDelete));
  if (!item || !await askConfirmation({ kicker: 'Frota', title: `Excluir ${item.prefix}?`,
    message: 'O equipamento sai da frota e das frentes onde estava alocado.', confirmLabel: 'Excluir' })) return;
  fertEquipmentRequest(`/api/production/fert/equipment/${item.id}?unit=${encodeURIComponent(fertData.unit)}`, { method: 'DELETE' }, `${item.prefix} excluído.`);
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
