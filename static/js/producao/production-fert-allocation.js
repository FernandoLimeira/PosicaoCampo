// Fertirrigação: popup único "Alocar CVs" (lista de transferência). Depende de production-fert.js.
// No topo escolhe-se a frente de destino; à esquerda os CVs que podem ir para ela (livres e, de outra
// frente, só da mesma receita), com o gás comparado com o consumo por viagem; marcar o CV já o coloca
// na lista "Na frente" (marcado como novo). Trocar a frente leva junto os CVs marcados que também
// servem para a nova. Nada é gravado até "Enviar" (uma gravação só, com as regras do servidor:
// receita, situação, versão do plano e histórico).
let fertAlloc = null;

const FERT_WORKING = ['active', 'available'];

function fertGasLabel(item, front) {
  if (item.fuel !== 'gas') return { text: 'diesel', low: false };
  const trips = fertTripsFor(item, front);
  const level = item.gas_level_pct === null || item.gas_level_pct === undefined ? '—' : `${fertNumber(item.gas_level_pct, 0)}%`;
  if (trips === null) return { text: `gás ${level}`, low: false };
  return { text: trips < 1 ? `gás ${level} · não completa 1 viagem` : `gás ${level} · ${trips} ${trips === 1 ? 'viagem' : 'viagens'}`, low: trips < 1 };
}

function fertAllocFront() {
  return fertAlloc && fertData?.fronts.find(item => item.service_front_id === fertAlloc.frontId);
}

// Separa a frota de CVs para a frente: os que já estavam nela, os que podem ir (inclui os marcados
// agora) e os indisponíveis por motivo.
function fertAllocGroups(front) {
  const key = front.orders.recommendation_key;
  const keyOf = id => fertData.fronts.find(item => item.service_front_id === id)?.orders.recommendation_key || '';
  const selected = new Set(fertAlloc.selected);
  const groups = { inFront: [], candidates: [], blocked: { 'na oficina, sem motorista, apoio ou inativo': 0, 'outra receita': 0 } };
  for (const item of fertData.equipment.filter(entry => entry.kind === 'truck')) {
    const elsewhere = item.front && item.front.front_id !== front.service_front_id ? item.front : null;
    if (selected.has(item.id)) groups.inFront.push({ item, from: elsewhere });
    if (selected.has(item.id) && !fertAlloc.added.has(item.id)) continue;
    if (!FERT_WORKING.includes(item.status)) groups.blocked['na oficina, sem motorista, apoio ou inativo'] += 1;
    else if (elsewhere && !(key && key === keyOf(elsewhere.front_id))) groups.blocked['outra receita'] += 1;
    else groups.candidates.push({ item, from: elsewhere });
  }
  // Livres primeiro; depois os que fazem mais viagens com o gás (diesel não depende do tanque).
  const rank = ({ item, from }) => {
    const trips = fertTripsFor(item, front);
    return [from ? 1 : 0, trips !== null && trips < 1 ? 1 : 0, -(trips ?? 99)];
  };
  groups.candidates.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.item.prefix.localeCompare(b.item.prefix, 'pt-BR', { numeric: true });
  });
  return groups;
}

function fertAllocCalc(front) {
  const working = fertAlloc.selected.filter(id => FERT_WORKING.includes(fertData.equipment.find(item => item.id === id)?.status)).length;
  return { trucks: working, needed: front.calc.trucks_needed, balance: front.calc.trucks_needed === null ? null : working - front.calc.trucks_needed };
}

function fertAllocFrontOption(front) {
  const balance = front.calc.balance;
  const state = balance === null ? 'sem meta' : balance < 0 ? `faltam ${-balance}` : balance > 0 ? `sobram ${balance}` : 'completa';
  return `<option value="${front.service_front_id}" ${front.service_front_id === fertAlloc.frontId ? 'selected' : ''}>${escapeHtml(`${front.name} · setor ${front.sector || '—'} · ${state}`)}</option>`;
}

function renderFertAlloc() {
  const front = fertAllocFront();
  const body = document.querySelector('#production-fert-alloc-body');
  if (!front || !body) return;
  const groups = fertAllocGroups(front);
  const search = fertPlain(fertAlloc.search);
  const visible = groups.candidates.filter(({ item }) => !search || fertPlain(item.prefix).includes(search));
  const calc = fertAllocCalc(front);
  const missing = calc.needed === null ? 0 : Math.max(0, calc.needed - calc.trucks);
  const stageOf = new Map((fertCyclePositions(front, fertData.defaults)?.trucks || []).map(item => [item.truck.id, item]));
  const gas = (item, from) => {
    const label = fertGasLabel(item, front);
    return `<small class="${label.low ? 'fert-alloc-low' : ''}">${escapeHtml(label.text)}${from ? ` · da ${escapeHtml(from.front)}` : ''}</small>`;
  };
  const blocked = Object.entries(groups.blocked).filter(([, count]) => count);
  const added = fertAlloc.added.size;
  body.innerHTML = `<div class="fert-alloc-target">
      <label class="field"><span>Enviar para a frente</span><select data-fert-alloc-front>${fertData.fronts.map(fertAllocFrontOption).join('')}</select></label>
      <div class="fert-alloc-meta">${fertRecipeTag(front, fertRecipes())}
        <span>${escapeHtml(front.base || 'sem base')} → setor ${escapeHtml(front.sector || '—')}${front.radius_km !== null ? ` · ${fertNumber(front.radius_km, 1)} km` : ''}</span>
        ${front.gas_pct_per_trip ? `<span>gás por viagem: ${fertNumber(front.gas_pct_per_trip, 1)}% do tanque</span>` : ''}</div>
    </div>
    <div class="fert-alloc-head">
      <div class="fert-alloc-goal"><span>CVs <b>${calc.trucks}</b> de ${calc.needed ?? '—'}</span>${fertBalanceHtml(calc.balance)}
        <i class="fert-meter" data-meter="${calc.needed ? Math.min(100, (calc.trucks / calc.needed) * 100) : 0}" aria-hidden="true"></i></div>
      ${missing && groups.candidates.some(({ item, from }) => !from && !fertAlloc.added.has(item.id)) ? `<button type="button" class="production-secondary-button" data-fert-alloc-suggest>Sugerir ${missing} CV${missing === 1 ? '' : 's'}</button>` : ''}
    </div>
    ${calc.needed === null ? '<p class="fert-col-warn">Sem vazão ou raio a frente não tem a meta de CVs: configure a frente.</p>' : ''}
    <div class="fert-alloc-grid">
      <section class="fert-alloc-list">
        <header><h3>Selecione os CVs <small>${groups.candidates.length}</small></h3>
          <input type="search" data-fert-alloc-search value="${escapeHtml(fertAlloc.search)}" placeholder="Buscar prefixo" aria-label="Buscar CV pelo prefixo" /></header>
        <ul>${visible.map(({ item, from }) => `<li><label class="fert-alloc-row${fertAlloc.added.has(item.id) ? ' is-checked' : ''}">
            <input type="checkbox" data-fert-alloc-check="${item.id}" ${fertAlloc.added.has(item.id) ? 'checked' : ''} />
            <span class="fert-cv is-idle${item.fuel === 'gas' ? ' is-gas' : ''}">${escapeHtml(item.prefix)}</span>
            <span class="fert-alloc-text"><b>${item.capacity_m3 ? `${fertNumber(item.capacity_m3, 0)} m³` : 'CV'}</b>${gas(item, from)}</span></label></li>`).join('')
          || `<li class="fert-col-empty">${search ? 'Nenhum CV com esse prefixo.' : 'Nenhum CV livre para esta frente.'}</li>`}</ul>
        <div class="fert-alloc-actions"><button type="button" class="production-secondary-button" data-fert-alloc-new>+ Cadastrar CV</button></div>
        ${fertAlloc.creating ? `<div class="fert-new" data-fert-alloc-form>
          <label class="field"><span>Prefixo</span><input data-new="prefix" maxlength="20" autocomplete="off" placeholder="Ex.: 630" /></label>
          <label class="field"><span>Capacidade</span><input data-new="capacity_m3" inputmode="decimal" placeholder="${fertNumber(fertData.defaults.capacity_m3, 0)} m³" /></label>
          <label class="field"><span>Combustível</span><select data-new="fuel"><option value="diesel">Diesel</option><option value="gas">Gás</option></select></label>
          <label class="field"><span>Gás no tanque</span><input data-new="gas_level_pct" type="number" min="0" max="100" placeholder="% (se a gás)" /></label>
          <div class="fert-new-actions"><button type="button" class="modal-button secondary" data-fert-alloc-new>Cancelar</button>
            <button type="button" class="modal-button save" data-fert-alloc-create>Cadastrar e selecionar</button></div>
          <p class="fert-new-status" data-fert-alloc-create-status></p></div>` : ''}
        ${blocked.length ? `<p class="fert-meta">Indisponíveis: ${blocked.map(([reason, count]) => `${count} ${escapeHtml(reason)}`).join(' · ')}.</p>` : ''}
      </section>
      <section class="fert-alloc-list is-front">
        <header><h3>Na ${escapeHtml(front.name)} <small>${groups.inFront.length}</small></h3>${added ? `<span class="fert-alloc-new-count">+${added} novo${added === 1 ? '' : 's'}</span>` : ''}</header>
        <ul>${groups.inFront.map(({ item, from }) => {
          const stage = stageOf.get(item.id);
          const isNew = fertAlloc.added.has(item.id);
          const label = isNew ? 'Novo · vai para a frente' : stage ? FERT_CYCLE_STAGES[stage.stage][0] : FERT_STATUS_LABELS[item.status];
          return `<li class="fert-alloc-row${isNew ? ' is-new' : ''}">
            <span class="fert-cv ${!isNew && stage ? FERT_CYCLE_STAGES[stage.stage][1] : 'is-idle'}${item.fuel === 'gas' ? ' is-gas' : ''}">${escapeHtml(item.prefix)}</span>
            <span class="fert-alloc-text"><b>${escapeHtml(label)}</b>${gas(item, isNew ? from : null)}</span>
            <button type="button" class="fert-team-remove" data-fert-alloc-remove="${item.id}" aria-label="Tirar ${escapeHtml(item.prefix)} da frente" title="Tirar da frente">×</button>
          </li>`;
        }).join('') || '<li class="fert-col-empty">Nenhum CV na frente.</li>'}</ul>
      </section>
    </div>`;
  body.querySelectorAll('[data-meter]').forEach(bar => bar.style.setProperty('--fill', `${Number(bar.dataset.meter) || 0}%`));
  document.querySelector('#production-fert-alloc-preview').innerHTML =
    `<span>Necessários <b>${calc.needed ?? '—'}</b></span><span>Alocados <b>${calc.trucks}</b></span>${fertBalanceHtml(calc.balance)}`;
  document.querySelector('#production-fert-alloc-save').textContent = `Enviar para ${front.name}`;
}

// Abre o popup na frente pedida; sem frente, na que mais falta CV (ou na última usada).
function openFertAlloc(frontId = null) {
  if (!fertData?.permissions.edit) return;
  if (!fertData.fronts.length) return showToast('Nenhuma frente de fertirrigação na Posição de Campo desta unidade.', true);
  const byId = id => fertData.fronts.find(item => item.service_front_id === id);
  const neediest = [...fertData.fronts].sort((a, b) => (a.calc.balance ?? 0) - (b.calc.balance ?? 0))[0];
  const front = byId(frontId) || byId(fertAlloc?.frontId) || neediest;
  fertAlloc = { frontId: front.service_front_id, selected: [...front.trucks], added: new Set(), search: '', creating: false, version: front.plan_version || '' };
  document.querySelector('#production-fert-alloc-context').textContent = `${productionUnitLabel(fertData.unit)} · ${formatIsoDateBr(fertData.work_date)}`;
  setFertAllocStatus('');
  renderFertAlloc();
  openModal('production-fert-alloc-modal');
}

function setFertAllocStatus(text, error = false) {
  const status = document.querySelector('#production-fert-alloc-status');
  status.classList.toggle('is-error', error);
  status.textContent = text;
}

// Troca a frente de destino: parte da equipe dela e leva os CVs marcados que também servem para ela.
function switchFertAllocFront(frontId) {
  const front = fertData.fronts.find(item => item.service_front_id === frontId);
  if (!front) return;
  const picked = [...fertAlloc.added];
  fertAlloc = { ...fertAlloc, frontId, selected: [...front.trucks], added: new Set(), version: front.plan_version || '' };
  const fits = new Set(fertAllocGroups(front).candidates.map(({ item }) => item.id));
  const kept = picked.filter(id => fits.has(id));
  kept.forEach(id => addFertAllocTruck(id));
  setFertAllocStatus(kept.length < picked.length
    ? `${picked.length - kept.length} CV(s) marcado(s) não serve(m) para ${front.name} (receita ou situação) e saiu(íram) da seleção.` : '', kept.length < picked.length);
  renderFertAlloc();
}

function addFertAllocTruck(id) {
  if (!fertAlloc.selected.includes(id)) fertAlloc.selected.push(id);
  fertAlloc.added.add(id);
}

function removeFertAllocTruck(id) {
  fertAlloc.selected = fertAlloc.selected.filter(item => item !== id);
  fertAlloc.added.delete(id);
}

// Completa a meta com CVs livres que fazem ao menos uma viagem (os de outra frente não são tirados).
function suggestFertAlloc() {
  const front = fertAllocFront();
  const calc = fertAllocCalc(front);
  const missing = calc.needed === null ? 0 : calc.needed - calc.trucks;
  const picks = fertAllocGroups(front).candidates
    .filter(({ item, from }) => !from && !fertAlloc.added.has(item.id) && !(fertTripsFor(item, front) !== null && fertTripsFor(item, front) < 1))
    .slice(0, Math.max(0, missing)).map(({ item }) => item.id);
  picks.forEach(addFertAllocTruck);
  setFertAllocStatus(picks.length < missing
    ? `Só há ${picks.length} CV${picks.length === 1 ? '' : 's'} livre${picks.length === 1 ? '' : 's'} que dá${picks.length === 1 ? '' : 'o'} conta da viagem; faltam ${missing - picks.length}.`
    : `${picks.length} CV${picks.length === 1 ? '' : 's'} sugerido${picks.length === 1 ? '' : 's'}: confira e envie.`, picks.length < missing);
  renderFertAlloc();
}

async function createFertAllocTruck() {
  const box = document.querySelector('[data-fert-alloc-form]');
  if (!box) return;
  const value = name => box.querySelector(`[data-new="${name}"]`)?.value.trim() ?? '';
  const status = box.querySelector('[data-fert-alloc-create-status]');
  if (!value('prefix')) {
    status.textContent = 'Informe o prefixo.';
    return;
  }
  try {
    const result = await apiRequest('/api/production/fert/equipment', { method: 'POST', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, kind: 'truck', prefix: value('prefix'), status: 'available',
      capacity_m3: value('capacity_m3'), fuel: value('fuel') || 'diesel', gas_level_pct: value('gas_level_pct')
    }) });
    fertData.equipment.push({ ...result.equipment, front: null, gas_trips: null });
    addFertAllocTruck(result.equipment.id);
    fertAlloc.creating = false;
    showToast(`CV ${result.equipment.prefix} cadastrado. Clique em "Enviar" para colocá-lo na frente.`);
    renderFertAlloc();
  } catch (error) {
    status.textContent = error.message || 'Não foi possível cadastrar.';
  }
}

async function saveFertAlloc() {
  if (!fertAlloc || !fertData?.permissions.edit) return;
  const front = fertAllocFront();
  const button = document.querySelector('#production-fert-alloc-save');
  button.disabled = true;
  try {
    const result = await apiRequest('/api/production/fert/team', { method: 'PUT', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, service_front_id: fertAlloc.frontId,
      trucks: fertAlloc.selected, version: fertAlloc.version
    }) });
    closeModal('production-fert-alloc-modal');
    showToast(`Alocação da ${front?.name || 'frente'} salva${result.moved ? ` · ${result.moved} CV(s) mudou(aram) de frente` : ''}.`);
    await loadFertOverview();
  } catch (error) {
    setFertAllocStatus(error.message || 'Não foi possível salvar a alocação.', true);
  } finally {
    button.disabled = false;
  }
}

// Ficha do CV: "Alocar em" leva um CV para uma frente ou o libera (mesmas regras do servidor).
async function fertAllocate(equipmentId, target) {
  const item = fertData?.equipment.find(entry => entry.id === equipmentId);
  if (!item || !fertData.permissions.edit) return;
  const front = target === 'pool' ? null : fertData.fronts.find(entry => entry.service_front_id === Number(target));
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
fertAllocBody?.addEventListener('change', event => {
  if (!fertAlloc) return;
  const target = event.target.closest('[data-fert-alloc-front]');
  if (target) return switchFertAllocFront(Number(target.value));
  const check = event.target.closest('[data-fert-alloc-check]');
  if (!check) return;
  const id = Number(check.dataset.fertAllocCheck);
  if (check.checked) addFertAllocTruck(id);
  else removeFertAllocTruck(id);
  renderFertAlloc();
});
fertAllocBody?.addEventListener('input', event => {
  if (!event.target.matches('[data-fert-alloc-search]') || !fertAlloc) return;
  fertAlloc.search = event.target.value;
  renderFertAlloc();
  const input = document.querySelector('[data-fert-alloc-search]');
  input?.focus();
  input?.setSelectionRange(input.value.length, input.value.length);
});
fertAllocBody?.addEventListener('click', event => {
  if (!fertAlloc) return;
  if (event.target.closest('[data-fert-alloc-suggest]')) return suggestFertAlloc();
  const remove = event.target.closest('[data-fert-alloc-remove]');
  if (remove) {
    removeFertAllocTruck(Number(remove.dataset.fertAllocRemove));
    return renderFertAlloc();
  }
  if (event.target.closest('[data-fert-alloc-new]')) {
    fertAlloc.creating = !fertAlloc.creating;
    renderFertAlloc();
    document.querySelector('[data-fert-alloc-form] [data-new="prefix"]')?.focus();
    return;
  }
  if (event.target.closest('[data-fert-alloc-create]')) createFertAllocTruck();
});
fertAllocBody?.addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target.closest?.('[data-fert-alloc-form]')) {
    event.preventDefault();
    createFertAllocTruck();
  }
});
document.querySelector('#production-fert-alloc-save')?.addEventListener('click', saveFertAlloc);
// Ficha do CV: "Alocar em".
document.querySelector('#production-fert-cv-body')?.addEventListener('change', async event => {
  const select = event.target.closest('[data-fert-allocate]');
  if (!select || !select.value) return;
  const id = Number(select.dataset.fertAllocate);
  await fertAllocate(id, select.value);
  openFertCv(id);
});
// Barra do painel: o botão único "Alocar CVs" e os popups de Frota, Semana, Dimensionamento e
// Movimentações.
document.querySelector('.fert-toolbar')?.addEventListener('click', event => {
  if (!fertData) return;
  if (event.target.closest('[data-fert-alloc-open]')) return openFertAlloc();
  const button = event.target.closest('[data-fert-open]');
  if (!button) return;
  if (button.dataset.fertOpen === 'production-fert-fleet-modal') renderFertFleet();
  openModal(button.dataset.fertOpen);
});
