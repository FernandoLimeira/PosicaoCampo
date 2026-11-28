// Fertirrigação: popup "Alocar CVs" da frente (lista de transferência). Depende de production-fert.js.
// À esquerda o que pode entrar (livres e, de outra frente, só da mesma receita), com o gás comparado
// com o consumo por viagem desta frente; à direita os CVs da frente. "Sugerir" completa o que falta
// com CVs livres que dão conta da viagem. Nada é gravado até "Confirmar alocação" (uma gravação só,
// com as regras do servidor: receita, situação, versão do plano e histórico).
let fertAlloc = null;

const FERT_WORKING = ['active', 'available'];

function fertGasLabel(item, front) {
  if (item.fuel !== 'gas') return { text: 'diesel', low: false };
  const trips = fertTripsFor(item, front);
  const level = item.gas_level_pct === null || item.gas_level_pct === undefined ? '—' : `${fertNumber(item.gas_level_pct, 0)}%`;
  if (trips === null) return { text: `gás ${level}`, low: false };
  return { text: trips < 1 ? `gás ${level} · não completa 1 viagem` : `gás ${level} · ${trips} ${trips === 1 ? 'viagem' : 'viagens'}`, low: trips < 1 };
}

// Separa a frota de CVs para esta frente: na frente, pode entrar (livre ou mesma receita) e indisponível.
function fertAllocGroups(front) {
  const key = front.orders.recommendation_key;
  const keyOf = id => fertData.fronts.find(item => item.service_front_id === id)?.orders.recommendation_key || '';
  const selected = new Set(fertAlloc.selected);
  const groups = { inFront: [], candidates: [], blocked: { 'na oficina, sem motorista, apoio ou inativo': 0, 'outra receita': 0 } };
  for (const item of fertData.equipment.filter(entry => entry.kind === 'truck')) {
    if (selected.has(item.id)) {
      groups.inFront.push(item);
      continue;
    }
    const elsewhere = item.front && item.front.front_id !== front.service_front_id ? item.front : null;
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

function renderFertAlloc() {
  const front = fertAlloc && fertData.fronts.find(item => item.service_front_id === fertAlloc.frontId);
  const body = document.querySelector('#production-fert-alloc-body');
  if (!front || !body) return;
  const editable = fertData.permissions.edit;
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
  body.innerHTML = `<div class="fert-alloc-head">
      <div class="fert-alloc-meta">${fertRecipeTag(front, fertRecipes())}
        <span>Setor ${escapeHtml(front.sector || '—')} · ${escapeHtml(front.base || 'sem base')}${front.radius_km !== null ? ` · ${fertNumber(front.radius_km, 1)} km` : ''}</span>
        ${front.gas_pct_per_trip ? `<span>gás por viagem: ${fertNumber(front.gas_pct_per_trip, 1)}% do tanque</span>` : ''}</div>
      <div class="fert-alloc-goal"><span>CVs <b>${calc.trucks}</b> de ${calc.needed ?? '—'}</span>${fertBalanceHtml(calc.balance)}
        <i class="fert-meter" data-meter="${calc.needed ? Math.min(100, (calc.trucks / calc.needed) * 100) : 0}" aria-hidden="true"></i>
        ${editable && missing ? `<button type="button" class="production-secondary-button" data-fert-alloc-suggest>Sugerir ${missing} CV${missing === 1 ? '' : 's'}</button>` : ''}</div>
    </div>
    ${calc.needed === null ? '<p class="fert-col-warn">Sem vazão ou raio a frente não tem a meta de CVs: configure a frente.</p>' : ''}
    <div class="fert-alloc-grid">
      <section class="fert-alloc-list">
        <header><h3>Podem entrar <small>${groups.candidates.length}</small></h3>
          <input type="search" data-fert-alloc-search value="${escapeHtml(fertAlloc.search)}" placeholder="Buscar prefixo" aria-label="Buscar CV pelo prefixo" /></header>
        <ul>${visible.map(({ item, from }) => `<li><label class="fert-alloc-row">
            <input type="checkbox" data-fert-alloc-check="${item.id}" ${fertAlloc.checked.has(item.id) ? 'checked' : ''} ${editable ? '' : 'disabled'} />
            <span class="fert-cv is-idle${item.fuel === 'gas' ? ' is-gas' : ''}">${escapeHtml(item.prefix)}</span>
            <span class="fert-alloc-text"><b>${item.capacity_m3 ? `${fertNumber(item.capacity_m3, 0)} m³` : 'CV'}</b>${gas(item, from)}</span></label></li>`).join('')
          || `<li class="fert-col-empty">${search ? 'Nenhum CV com esse prefixo.' : 'Nenhum CV livre para esta frente.'}</li>`}</ul>
        ${editable ? `<div class="fert-alloc-actions">
          <button type="button" class="production-secondary-button" data-fert-alloc-new>+ Cadastrar CV</button>
          <button type="button" class="modal-button save" data-fert-alloc-add ${fertAlloc.checked.size ? '' : 'disabled'}>Adicionar${fertAlloc.checked.size ? ` ${fertAlloc.checked.size}` : ''} →</button></div>` : ''}
        ${fertAlloc.creating ? `<div class="fert-new" data-fert-alloc-form>
          <label class="field"><span>Prefixo</span><input data-new="prefix" maxlength="20" autocomplete="off" placeholder="Ex.: 630" /></label>
          <label class="field"><span>Capacidade</span><input data-new="capacity_m3" inputmode="decimal" placeholder="${fertNumber(fertData.defaults.capacity_m3, 0)} m³" /></label>
          <label class="field"><span>Combustível</span><select data-new="fuel"><option value="diesel">Diesel</option><option value="gas">Gás</option></select></label>
          <label class="field"><span>Gás no tanque</span><input data-new="gas_level_pct" type="number" min="0" max="100" placeholder="% (se a gás)" /></label>
          <div class="fert-new-actions"><button type="button" class="modal-button secondary" data-fert-alloc-new>Cancelar</button>
            <button type="button" class="modal-button save" data-fert-alloc-create>Cadastrar e colocar na frente</button></div>
          <p class="fert-new-status" data-fert-alloc-create-status></p></div>` : ''}
        ${blocked.length ? `<p class="fert-meta">Indisponíveis: ${blocked.map(([reason, count]) => `${count} ${escapeHtml(reason)}`).join(' · ')}.</p>` : ''}
      </section>
      <section class="fert-alloc-list is-front">
        <header><h3>Na frente <small>${groups.inFront.length}</small></h3></header>
        <ul>${groups.inFront.map(item => {
          const stage = stageOf.get(item.id);
          return `<li class="fert-alloc-row">
            <span class="fert-cv ${stage ? FERT_CYCLE_STAGES[stage.stage][1] : 'is-idle'}${item.fuel === 'gas' ? ' is-gas' : ''}">${escapeHtml(item.prefix)}</span>
            <span class="fert-alloc-text"><b>${escapeHtml(stage ? FERT_CYCLE_STAGES[stage.stage][0] : FERT_STATUS_LABELS[item.status])}</b>${gas(item, null)}</span>
            ${editable ? `<button type="button" class="fert-team-remove" data-fert-alloc-remove="${item.id}" aria-label="Tirar ${escapeHtml(item.prefix)} da frente" title="Tirar da frente">×</button>` : ''}
          </li>`;
        }).join('') || '<li class="fert-col-empty">Nenhum CV na frente.</li>'}</ul>
      </section>
    </div>`;
  body.querySelectorAll('[data-meter]').forEach(bar => bar.style.setProperty('--fill', `${Number(bar.dataset.meter) || 0}%`));
  document.querySelector('#production-fert-alloc-preview').innerHTML =
    `<span>Necessários <b>${calc.needed ?? '—'}</b></span><span>Alocados <b>${calc.trucks}</b></span>${fertBalanceHtml(calc.balance)}`;
  document.querySelector('#production-fert-alloc-save').hidden = !editable;
}

function openFertAlloc(frontId) {
  const front = fertData?.fronts.find(item => item.service_front_id === frontId);
  if (!front) return;
  fertAlloc = { frontId, selected: [...front.trucks], checked: new Set(), search: '', creating: false, version: front.plan_version || '' };
  document.querySelector('#production-fert-alloc-title').textContent = `Alocar CVs · ${front.name}`;
  document.querySelector('#production-fert-alloc-context').textContent = `${productionUnitLabel(fertData.unit)} · ${formatIsoDateBr(fertData.work_date)}`;
  const status = document.querySelector('#production-fert-alloc-status');
  status.classList.remove('is-error');
  status.textContent = '';
  renderFertAlloc();
  openModal('production-fert-alloc-modal');
}

// Completa a meta com CVs livres que fazem ao menos uma viagem (os de outra frente não são tirados).
function suggestFertAlloc() {
  const front = fertData.fronts.find(item => item.service_front_id === fertAlloc.frontId);
  const calc = fertAllocCalc(front);
  const missing = calc.needed === null ? 0 : calc.needed - calc.trucks;
  const picks = fertAllocGroups(front).candidates
    .filter(({ item, from }) => !from && !(fertTripsFor(item, front) !== null && fertTripsFor(item, front) < 1))
    .slice(0, Math.max(0, missing)).map(({ item }) => item.id);
  fertAlloc.selected.push(...picks);
  const status = document.querySelector('#production-fert-alloc-status');
  status.classList.toggle('is-error', picks.length < missing);
  status.textContent = picks.length < missing
    ? `Só há ${picks.length} CV${picks.length === 1 ? '' : 's'} livre${picks.length === 1 ? '' : 's'} que dá${picks.length === 1 ? '' : 'o'} conta da viagem; faltam ${missing - picks.length}.`
    : `${picks.length} CV${picks.length === 1 ? '' : 's'} sugerido${picks.length === 1 ? '' : 's'}: confira e confirme.`;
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
    fertAlloc.selected.push(result.equipment.id);
    fertAlloc.creating = false;
    showToast(`CV ${result.equipment.prefix} cadastrado. Confirme a alocação para colocá-lo na frente.`);
    renderFertAlloc();
  } catch (error) {
    status.textContent = error.message || 'Não foi possível cadastrar.';
  }
}

async function saveFertAlloc() {
  if (!fertAlloc || !fertData?.permissions.edit) return;
  const button = document.querySelector('#production-fert-alloc-save');
  const status = document.querySelector('#production-fert-alloc-status');
  button.disabled = true;
  try {
    const result = await apiRequest('/api/production/fert/team', { method: 'PUT', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, service_front_id: fertAlloc.frontId,
      trucks: fertAlloc.selected, version: fertAlloc.version
    }) });
    closeModal('production-fert-alloc-modal');
    showToast(result.moved ? `Alocação salva · ${result.moved} CV(s) mudou(aram) de frente.` : 'Alocação salva.');
    await loadFertOverview();
  } catch (error) {
    status.classList.add('is-error');
    status.textContent = error.message || 'Não foi possível salvar a alocação.';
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
  const check = event.target.closest('[data-fert-alloc-check]');
  if (!check || !fertAlloc) return;
  const id = Number(check.dataset.fertAllocCheck);
  if (check.checked) fertAlloc.checked.add(id);
  else fertAlloc.checked.delete(id);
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
  if (event.target.closest('[data-fert-alloc-add]')) {
    fertAlloc.selected.push(...fertAlloc.checked);
    fertAlloc.checked.clear();
    return renderFertAlloc();
  }
  const remove = event.target.closest('[data-fert-alloc-remove]');
  if (remove) {
    fertAlloc.selected = fertAlloc.selected.filter(id => id !== Number(remove.dataset.fertAllocRemove));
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
// Barra do painel: Frota, Semana, Dimensionamento e Movimentações em popups.
document.querySelector('.fert-toolbar')?.addEventListener('click', event => {
  const button = event.target.closest('[data-fert-open]');
  if (!button || !fertData) return;
  if (button.dataset.fertOpen === 'production-fert-fleet-modal') renderFertFleet();
  openModal(button.dataset.fertOpen);
});
