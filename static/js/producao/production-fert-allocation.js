// Fertirrigação: popup "Alocar CV". Depende de production-fert.js.
// 1) Busca o CV pelo prefixo (a lista só aparece ao digitar); 2) o sistema ordena as frentes e marca a
// sugerida: a que falta CV e cujo próximo envio está mais atrasado (último envio + "saída a cada"),
// sem gás curto para a viagem e respeitando a receita; 3) "Enviar" aloca o CV, que já sai "indo
// carregado" e conta como envio da frente. O popup fecha após a confirmação.
let fertAlloc = null;
const FERT_ALLOC_RESULTS = 6;

function fertGasLabel(item, front) {
  if (item.fuel !== 'gas') return { text: 'diesel', low: false };
  const level = item.gas_level_pct === null || item.gas_level_pct === undefined ? '—' : `${fertNumber(item.gas_level_pct, 0)}%`;
  const trips = front ? fertTripsFor(item, front) : null;
  if (trips === null) return { text: `gás ${level}`, low: false };
  return { text: trips < 1 ? `gás ${level} · não completa 1 viagem` : `gás ${level} · ${trips} ${trips === 1 ? 'viagem' : 'viagens'}`, low: trips < 1 };
}

function fertAllocItem() {
  return fertAlloc && fertData?.equipment.find(item => item.id === fertAlloc.cvId);
}

// Frentes para o CV escolhido, da mais indicada para a menos: primeiro as que podem receber, sem gás
// curto, com falta de CV; entre elas a de envio mais atrasado (sem envio hoje conta como atrasada) e
// depois a de maior falta. As que não podem (mesma frente, outra receita, sem trator) ficam no fim com o motivo.
function fertRankFronts(item, now = new Date()) {
  const nowSeconds = now.getTime() / 1000;
  const keyOf = id => fertData.fronts.find(front => front.service_front_id === id)?.orders.recommendation_key || '';
  const fromKey = item.front ? keyOf(item.front.front_id) : '';
  return fertData.fronts.map(front => {
    let reason = '';
    const blocked = fertDispatchBlockReason(front);
    const sameFront = item.front?.front_id === front.service_front_id;
    if (blocked) reason = blocked;
    else if (sameFront && item.status_group !== 'stopped') reason = 'já está nesta frente';
    else if (item.front && !sameFront && !(fromKey && fromKey === front.orders.recommendation_key)) reason = 'outra receita';
    else if (front.calc.tractors === 0) reason = 'sem trator em atividade: configure a frente';
    const trips = fertTripsFor(item, front);
    const missing = front.calc.balance === null ? 0 : Math.max(0, -front.calc.balance);
    const overdue = front.next_send_at ? (nowSeconds - front.next_send_at) / 60 : (missing ? 1e6 : -1e6);
    return { front, reason, trips, gasShort: trips !== null && trips < 1, missing, overdue };
  }).sort((a, b) => Number(Boolean(a.reason)) - Number(Boolean(b.reason)) || Number(a.gasShort) - Number(b.gasShort)
    || Number(b.missing > 0) - Number(a.missing > 0) || b.overdue - a.overdue || b.missing - a.missing);
}

function fertAllocResultHtml(item) {
  const where = item.front ? `na ${item.front.front}` : 'livre';
  const gas = fertGasLabel(item, null);
  const message = item.working ? where : item.status_group === 'stopped' ? 'Confirme a volta à atividade para alocar' : 'Altere a situação para alocar';
  return `<li><button type="button" class="fert-send-result" data-fert-alloc-pick="${item.id}">
      <span class="fert-cv is-idle${item.fuel === 'gas' ? ' is-gas' : ''}">${escapeHtml(item.prefix)}</span>
      <span class="fert-alloc-text"><b>${escapeHtml(message)}</b>
        <small>${escapeHtml(`${item.status_name} · ${fertNumber(item.capacity_m3 || fertData.defaults.capacity_m3, 0)} m³ · ${gas.text}`)}</small></span>
    </button></li>`;
}

function renderFertAlloc() {
  const body = document.querySelector('#production-fert-alloc-body');
  if (!body || !fertAlloc) return;
  const item = fertAllocItem();
  const save = document.querySelector('#production-fert-alloc-save');
  const preview = document.querySelector('#production-fert-alloc-preview');
  if (!item) {
    const search = fertPlain(fertAlloc.search.trim());
    const matches = search ? fertData.equipment.filter(entry => entry.kind === 'truck' && fertPlain(entry.prefix).includes(search))
      .sort((a, b) => Number(!fertPlain(a.prefix).startsWith(search)) - Number(!fertPlain(b.prefix).startsWith(search))
        || compareFertPrefixes(a, b)) : [];
    body.innerHTML = `<label class="field fert-send-search"><span>1. Qual CV?</span>
        <input type="search" data-fert-alloc-search value="${escapeHtml(fertAlloc.search)}" placeholder="Buscar CV pelo prefixo" autocomplete="off" aria-label="Buscar CV pelo prefixo" /></label>
      ${search ? `<ul class="fert-send-results">${matches.slice(0, FERT_ALLOC_RESULTS).map(fertAllocResultHtml).join('')
        || `<li class="fert-col-empty">CV ${escapeHtml(fertAlloc.search.trim())} não cadastrado.
            <button type="button" class="production-secondary-button lookup-action" data-fert-alloc-new>Cadastrar CV ${escapeHtml(fertAlloc.search.trim())}</button></li>`}</ul>
        ${matches.length > FERT_ALLOC_RESULTS ? `<p class="fert-meta">Mais ${matches.length - FERT_ALLOC_RESULTS}: continue digitando.</p>` : ''}`
        : '<p class="fert-meta">Digite o prefixo; Enter escolhe o primeiro da lista.</p>'}
      ${fertAlloc.creating ? `<div class="fert-new" data-fert-alloc-form>
        <label class="field"><span>Prefixo</span><input data-new="prefix" maxlength="20" autocomplete="off" value="${escapeHtml(fertAlloc.search.trim())}" /></label>
        <label class="field"><span>Capacidade</span><input data-new="capacity_m3" inputmode="decimal" placeholder="${fertNumber(fertData.defaults.capacity_m3, 0)} m³" /></label>
        <label class="field"><span>Combustível</span><select data-new="fuel"><option value="diesel">Diesel</option><option value="gas">Gás</option></select></label>
        <label class="field"><span>Gás no tanque</span><input data-new="gas_level_pct" type="number" min="0" max="100" placeholder="% (se a gás)" /></label>
        <div class="fert-new-actions"><button type="button" class="modal-button secondary" data-fert-alloc-new>Cancelar</button>
          <button type="button" class="modal-button save" data-fert-alloc-create>Cadastrar e escolher</button></div>
        <p class="fert-new-status" data-fert-alloc-create-status></p></div>` : ''}`;
    save.disabled = true;
    save.textContent = 'Enviar';
    preview.innerHTML = '<span>Escolha o CV e depois a frente.</span>';
    return;
  }
  const gas = fertGasLabel(item, null);
  const reactivate = item.status_group === 'stopped';
  fertAlloc.reactivate = reactivate;
  const where = reactivate ? 'parado' : item.front ? `na ${item.front.front}` : 'livre';
  const selected = `<div class="fert-send-cv">
      <span class="fert-cv is-idle${item.fuel === 'gas' ? ' is-gas' : ''}">${escapeHtml(item.prefix)}</span>
      <span class="fert-alloc-text"><b>CV ${escapeHtml(item.prefix)} · ${escapeHtml(where)}</b>
        <small>${escapeHtml(`${item.status_name} · ${fertNumber(item.capacity_m3 || fertData.defaults.capacity_m3, 0)} m³ · ${gas.text}`)}</small></span>
      <button type="button" class="production-secondary-button" data-fert-alloc-change>Trocar CV</button>
    </div>`;
  const statusForm = !reactivate && fertData.statuses?.length ? `<form class="fert-send-status" data-fert-alloc-status-form>
    <label class="field"><span>Situação do CV</span><select name="status" required><option value="">Selecione</option>
      ${fertStatusOptions(item.status)}</select></label>
    <button type="submit" class="production-secondary-button">Atualizar situação</button>
  </form>` : '';
  if (!item.working && !reactivate) {
    fertAlloc.frontId = null;
    body.innerHTML = `${selected}<section class="fert-send-warning">
      <p role="status">CV indisponível para alocação. Atualize a situação para liberar a escolha da frente.</p>
      ${statusForm}
    </section>`;
    save.disabled = true;
    save.textContent = 'Enviar';
    preview.innerHTML = '<span>O CV precisa estar disponível para alocação.</span>';
    return;
  }
  const assigned = fertData.fronts.find(front => front.service_front_id === item.front?.front_id);
  const currentStage = item.cycle_stage || 'loading';
  const stages = fertSelectableCycleStages(currentStage);
  const dispatchBlocked = assigned && fertDispatchBlockReason(assigned) && stages.find(stage => stage.key === currentStage)?.phase !== 'loaded';
  const stageForm = item.working && assigned ? `<form class="fert-send-status" data-fert-alloc-stage-form>
    <label class="field"><span>Etapa do ciclo</span><select name="stage" required>
      ${stages.map(({ key, name, phase }) => `<option value="${escapeHtml(key)}"${key === currentStage ? ' selected' : ''}${dispatchBlocked && phase === 'loaded' ? ' disabled' : ''}>${escapeHtml(name)}</option>`).join('')}
    </select></label><button type="submit" class="production-secondary-button">Atualizar etapa</button>
  </form>` : '';
  const ranked = fertRankFronts(item);
  const canSend = ranked.some(entry => !entry.reason);
  const suggested = ranked.find(entry => !entry.reason && !entry.gasShort);
  if (!fertAlloc.frontId || !ranked.some(entry => entry.front.service_front_id === fertAlloc.frontId && !entry.reason)) {
    fertAlloc.frontId = reactivate ? null : suggested?.front.service_front_id || null;
  }
  const recipes = fertRecipes();
  body.innerHTML = `${selected}${statusForm || stageForm ? `<div class="fert-alloc-editors">${statusForm}${stageForm}</div>` : ''}
    ${reactivate ? '<section class="fert-send-warning"><p role="status">Selecione a frente e confirme a volta do CV à atividade.</p></section>' : ''}
    <p class="fert-send-step">Frente de destino${canSend ? '' : ' <small>nenhuma frente pode receber este CV</small>'}</p>
    <ul class="fert-send-fronts">${ranked.map(entry => {
      const { front } = entry;
      const send = fertSendInfo(front);
      const chosen = front.service_front_id === fertAlloc.frontId;
      const interval = front.calc.interval_min > 0 ? `saída a cada ${fertNumber(front.calc.interval_min, 0)} min` : '';
      const gasRange = entry.trips === null ? '' : entry.gasShort ? 'gás não completa 1 viagem'
        : `${entry.trips} ${entry.trips === 1 ? 'viagem' : 'viagens'} com o gás`;
      const info = [send.text, interval, gasRange].filter(Boolean).join(' · ');
      return `<li><button type="button" class="fert-send-front${chosen ? ' is-chosen' : ''}${entry.reason ? ' is-off' : ''}" data-fert-alloc-front="${front.service_front_id}"
          ${entry.reason ? 'disabled' : ''} aria-pressed="${chosen}">
        <span class="fert-send-front-name"><b>${escapeHtml(front.name)}</b>${fertRecipeTag(front, recipes)}${entry === suggested ? '<em class="fert-send-tag">Sugerida</em>' : ''}</span>
        <span class="fert-send-front-need">${fertBalanceHtml(front.calc.balance)}<small>${front.calc.trucks} de ${front.calc.trucks_needed ?? '—'} CVs</small></span>
        <small class="fert-send-front-info ${entry.reason ? '' : send.tone}">${escapeHtml(entry.reason || info)}</small>
      </button></li>`;
    }).join('')}</ul>`;
  const front = fertData.fronts.find(entry => entry.service_front_id === fertAlloc.frontId);
  save.disabled = !front;
  save.textContent = reactivate ? 'Confirmar volta e enviar' : front ? `Enviar para ${front.name}` : 'Enviar';
  preview.innerHTML = front ? `<span>CV <b>${escapeHtml(item.prefix)}</b> → <b>${escapeHtml(front.name)}</b> · sai agora indo carregado</span>` : '<span>Escolha a frente.</span>';
}

function focusFertAllocSearch() {
  const input = document.querySelector('[data-fert-alloc-search]');
  input?.focus();
  input?.setSelectionRange(input.value.length, input.value.length);
}

function setFertAllocStatus(text, error = false) {
  const status = document.querySelector('#production-fert-alloc-status');
  status.classList.toggle('is-error', error);
  status.textContent = text;
}

// Abre o popup; com um CV (ex.: ficha), já vem escolhido.
function openFertAlloc(cvId = null) {
  if (!fertData?.permissions.edit) return;
  if (!fertData.fronts.length) return showToast('Nenhuma frente de fertirrigação na Posição de Campo desta unidade.', true);
  fertAlloc = { search: '', cvId, frontId: null, creating: false };
  document.querySelector('#production-fert-alloc-context').textContent = `${productionUnitLabel(fertData.unit)} · ${formatIsoDateBr(fertData.work_date)}`;
  setFertAllocStatus('');
  renderFertAlloc();
  openModal('production-fert-alloc-modal');
  focusFertAllocSearch();
}

function pickFertAllocCv(id) {
  fertAlloc.cvId = id;
  fertAlloc.frontId = null;
  fertAlloc.creating = false;
  setFertAllocStatus('');
  renderFertAlloc();
  const first = document.querySelector('[data-fert-alloc-status-form] select')
    || document.querySelector('[data-fert-alloc-front]:not([disabled])');
  first?.focus();
}

async function createFertAllocTruck() {
  const box = document.querySelector('[data-fert-alloc-form]');
  if (!box || !fertData?.permissions.edit || !fertAlloc) return;
  const overview = fertData;
  const draft = fertAlloc;
  const button = box.querySelector('[data-fert-alloc-create]');
  if (button.disabled) return;
  const value = name => box.querySelector(`[data-new="${name}"]`)?.value.trim() ?? '';
  const status = box.querySelector('[data-fert-alloc-create-status]');
  if (!value('prefix')) {
    status.textContent = 'Informe o prefixo.';
    return;
  }
  button.disabled = true;
  try {
    const result = await apiRequest('/api/production/fert/equipment', { method: 'POST', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, kind: 'truck', prefix: value('prefix'),
      capacity_m3: value('capacity_m3'), fuel: value('fuel') || 'diesel', gas_level_pct: value('gas_level_pct')
    }) });
    if (fertData !== overview) {
      if (fertData?.unit === overview.unit) await loadFertOverview();
      return;
    }
    overview.equipment.push({ ...result.equipment, front: null, gas_trips: null });
    showToast(`CV ${result.equipment.prefix} cadastrado.`);
    if (fertAlloc === draft && box.isConnected && !document.querySelector('#production-fert-alloc-modal')?.hidden) {
      pickFertAllocCv(result.equipment.id);
    }
  } catch (error) {
    status.textContent = error.message || 'Não foi possível cadastrar.';
  } finally {
    button.disabled = false;
  }
}

// Envia o CV para a frente, fecha o popup e recarrega os dados do painel.
async function saveFertAlloc() {
  const item = fertAllocItem();
  const front = item && fertData.fronts.find(entry => entry.service_front_id === fertAlloc.frontId);
  const reactivate = fertAlloc?.reactivate === true;
  if (!front || (!item.working && !reactivate) || !fertData.permissions.edit || fertDispatchBlockReason(front)) return;
  const button = document.querySelector('#production-fert-alloc-save');
  if (button.disabled || fertAlloc.pending) return;
  const draft = fertAlloc;
  const unit = fertData.unit;
  draft.pending = true;
  button.disabled = true;
  let result;
  try {
    result = await apiRequest('/api/production/fert/allocate', { method: 'PUT', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, equipment_id: item.id, service_front_id: front.service_front_id,
      ...(reactivate ? { reactivate: true } : {})
    }) });
  } catch (error) {
    draft.pending = false;
    if (fertAlloc === draft && fertData?.unit === unit) {
      setFertAllocStatus(error.message || 'Não foi possível enviar o CV.', true);
      button.disabled = false;
    }
    return;
  }
  if (fertAlloc === draft) {
    fertAlloc = null;
    closeModal('production-fert-alloc-modal');
  }
  showToast(`CV ${item.prefix} ${reactivate ? 'reativado e enviado para' : result.moved ? 'mudou para' : 'enviado para'} a ${front.name}.`);
  await loadFertOverview();
}

// Ficha do CV: "Mudar de frente" leva o CV para uma frente ou o libera (mesmas regras do servidor).
async function fertAllocate(equipmentId, target) {
  const item = fertData?.equipment.find(entry => entry.id === equipmentId);
  if (!item || !fertData.permissions.edit) return;
  const front = target === 'pool' ? null : fertData.fronts.find(entry => entry.service_front_id === Number(target));
  if (!front && target !== 'pool') {
    showToast('Selecione uma frente válida.', true);
    return;
  }
  try {
    const result = await apiRequest('/api/production/fert/allocate', { method: 'PUT', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, equipment_id: equipmentId,
      service_front_id: front ? front.service_front_id : null
    }) });
    showToast(front ? `${fertKindLabel(item.kind)} ${item.prefix} ${result.moved ? 'mudou para' : 'alocado na'} ${front.name}.`
      : `${fertKindLabel(item.kind)} ${item.prefix} liberado.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível alocar.', true);
  }
  await loadFertOverview();
}

const fertAllocBody = document.querySelector('#production-fert-alloc-body');
fertAllocBody?.addEventListener('submit', async event => {
  const form = event.target;
  const isStage = form.matches('[data-fert-alloc-stage-form]');
  if (!isStage && !form.matches('[data-fert-alloc-status-form]')) return;
  event.preventDefault();
  const item = fertAllocItem();
  const draft = fertAlloc;
  if (!fertData?.permissions.edit || !item || item.status_group === 'stopped' || draft.pending) return;
  const field = isStage ? form.elements.stage : form.elements.status;
  const stage = isStage && item.working && item.front ? fertCycleStages().find(option => option.key === field.value) : null;
  const status = isStage ? null : fertData.statuses?.find(option => option.code === field.value);
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled || (isStage ? !stage || stage.key === (item.cycle_stage || 'loading') : !status || status.code === item.status)) return;
  const send = document.querySelector('#production-fert-alloc-save');
  const wasDisabled = send.disabled;
  const unit = fertData.unit;
  draft.pending = true;
  field.disabled = true;
  button.disabled = true;
  send.disabled = true;
  let saved;
  try {
    saved = isStage ? await saveFertStage(item.id, stage.key)
      : await fertSaveEquipment(item, { status: status.code }, `Situação do CV ${item.prefix} atualizada.`);
    if (saved?.equipment && fertData?.unit === unit && fertAllocItem() === item) {
      // Se a leitura do painel falhou após o PATCH, use a situação que acabou de ser gravada.
      Object.assign(item, saved.equipment);
      if (!item.working) Object.assign(item, { front: null, gas_trips: null });
    }
  } finally {
    draft.pending = false;
    field.disabled = false;
    button.disabled = false;
    if (fertAlloc === draft && fertData?.unit === unit && !document.querySelector('#production-fert-alloc-modal')?.hidden) {
      if (saved) {
        renderFertAlloc();
        const next = document.querySelector(isStage ? '[data-fert-alloc-stage-form] select' : '[data-fert-alloc-front][aria-pressed="true"]')
          || document.querySelector('[data-fert-alloc-status-form] select');
        next?.focus();
      } else {
        send.disabled = wasDisabled;
      }
    }
  }
});
fertAllocBody?.addEventListener('input', event => {
  if (!event.target.matches('[data-fert-alloc-search]') || !fertAlloc) return;
  fertAlloc.search = event.target.value;
  fertAlloc.creating = false;
  renderFertAlloc();
  focusFertAllocSearch();
});
fertAllocBody?.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || !fertAlloc) return;
  if (event.target.closest?.('[data-fert-alloc-form]')) {
    event.preventDefault();
    createFertAllocTruck();
    return;
  }
  if (event.target.matches('[data-fert-alloc-search]')) {
    event.preventDefault();
    const first = document.querySelector('[data-fert-alloc-pick]:not([disabled])');
    if (first) pickFertAllocCv(Number(first.dataset.fertAllocPick));
  }
});
fertAllocBody?.addEventListener('click', event => {
  if (!fertAlloc || fertAlloc.pending) return;
  const pick = event.target.closest('[data-fert-alloc-pick]');
  if (pick) return pickFertAllocCv(Number(pick.dataset.fertAllocPick));
  const front = event.target.closest('[data-fert-alloc-front]');
  if (front) {
    fertAlloc.frontId = Number(front.dataset.fertAllocFront);
    return renderFertAlloc();
  }
  if (event.target.closest('[data-fert-alloc-change]')) {
    fertAlloc.cvId = null;
    renderFertAlloc();
    return focusFertAllocSearch();
  }
  if (event.target.closest('[data-fert-alloc-new]')) {
    fertAlloc.creating = !fertAlloc.creating;
    renderFertAlloc();
    document.querySelector('[data-fert-alloc-form] [data-new="capacity_m3"]')?.focus();
    return;
  }
  if (event.target.closest('[data-fert-alloc-create]')) createFertAllocTruck();
});
document.querySelector('#production-fert-alloc-save')?.addEventListener('click', saveFertAlloc);
// Ficha do CV: "Mudar de frente".
document.querySelector('#production-fert-cv-body')?.addEventListener('change', async event => {
  const select = event.target.closest('[data-fert-allocate]');
  if (!select || !select.value || select.disabled || !fertData?.permissions.edit) return;
  const id = Number(select.dataset.fertAllocate);
  const unit = fertData.unit;
  select.disabled = true;
  try {
    await fertAllocate(id, select.value);
    refreshFertEquipmentDetail(id, unit);
  } finally {
    select.disabled = false;
  }
});
// Barra do painel: "Alocar CV" e os popups de Frota, Semana e Dimensionamento.
document.querySelector('.fert-toolbar')?.addEventListener('click', async event => {
  if (!fertData) return;
  const allocate = event.target.closest('[data-fert-alloc-open]');
  if (allocate) {
    if (allocate.disabled || !fertData.permissions.edit) return;
    allocate.disabled = true;
    try {
      if (await loadFertOverview()) openFertAlloc();
    } finally {
      allocate.disabled = false;
    }
    return;
  }
  const button = event.target.closest('[data-fert-open]');
  if (!button) return;
  const id = button.dataset.fertOpen;
  if (id === 'production-fert-fleet-modal') renderFertFleet();
  if (id === 'production-fert-fronts-modal') renderFertFronts();
  if (id === 'production-fert-week-view-modal') renderFertWeek();
  openModal(id);
});
