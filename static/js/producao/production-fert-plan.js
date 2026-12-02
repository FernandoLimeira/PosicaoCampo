// Fertirrigação: plano do dia da frente (popup). Depende de production-fert.js.

let fertPlanSelection = { tractor: [], truck: [] };
let fertPlanPicker = false;
let fertPlanNewTractor = false;
let fertPlanSearch = '';

function fertKindLabel(kind, plural = false) {
  return kind === 'truck' ? (plural ? 'CVs' : 'CV') : (plural ? 'Tratores' : 'Trator');
}

function compareFertTractorPrefixes(a, b) {
  return String(a.prefix).localeCompare(String(b.prefix), 'pt-BR', { numeric: true });
}

function fertTractorCandidates(front) {
  const available = fertData.equipment.filter(item => item.kind === 'tractor' && item.working
    && !fertPlanSelection.tractor.includes(item.id)).sort(compareFertTractorPrefixes);
  return {
    available: available.filter(item => !item.front || item.front.front_id === front.service_front_id),
    elsewhere: available.filter(item => item.front && item.front.front_id !== front.service_front_id),
  };
}

function fertTeamRowHtml(item, front, editable) {
  const origin = item.front && item.front.front_id !== front.service_front_id ? item.front.front : '';
  return `<li class="fert-team-row">
      <div class="fert-team-tractor"><strong>${escapeHtml(item.prefix)}</strong>${origin ? `<small>Origem: ${escapeHtml(origin)}</small>` : ''}</div>
      <span class="fert-team-state${item.working ? '' : ' is-off'}">${escapeHtml(item.status_name)}</span>
      ${editable ? `<button type="button" class="fert-team-remove" data-fert-remove="${item.id}" aria-label="Remover trator ${escapeHtml(item.prefix)} da frente">Remover</button>` : ''}
    </li>`;
}

function fertTractorPickerHtml(front) {
  const candidates = fertTractorCandidates(front);
  if (!candidates.available.length && !candidates.elsewhere.length) {
    return '<div id="production-fert-tractor-picker" class="fert-picker"><p class="fert-meta">Nenhum trator disponível para adicionar.</p></div>';
  }
  const group = (label, items, showOrigin) => items.length ? `<section class="fert-picker-group" data-fert-picker-group>
    <h4>${label}</h4><div class="fert-picks">${items.map(item => `<button type="button" class="fert-pick" data-fert-add="${item.id}"
        data-fert-match="${escapeHtml(fertPlain(`${item.prefix} ${showOrigin ? item.front.front : ''}`))}">
      <b>${escapeHtml(item.prefix)}</b>${showOrigin ? `<small>${escapeHtml(item.front.front)}</small>` : ''}</button>`).join('')}</div>
    </section>` : '';
  return `<div id="production-fert-tractor-picker" class="fert-picker">
    <label class="field"><span>Buscar trator</span><input type="search" data-fert-pick-search value="${escapeHtml(fertPlanSearch)}" autocomplete="off" placeholder="Prefixo ou frente" /></label>
    ${group('Disponíveis', candidates.available, false)}
    ${group('Em outra frente', candidates.elsewhere, true)}
    <p class="fert-meta" data-fert-pick-empty role="status" hidden>Nenhum trator encontrado.</p>
  </div>`;
}

function filterFertTractorPicker() {
  const picker = document.querySelector('#production-fert-tractor-picker');
  if (!picker) return;
  const query = fertPlain(fertPlanSearch.trim());
  let found = false;
  picker.querySelectorAll('[data-fert-picker-group]').forEach(group => {
    let hasMatches = false;
    group.querySelectorAll('[data-fert-match]').forEach(button => {
      button.hidden = !button.dataset.fertMatch.includes(query);
      if (!button.hidden) hasMatches = true;
    });
    group.hidden = !hasMatches;
    if (hasMatches) found = true;
  });
  const empty = picker.querySelector('[data-fert-pick-empty]');
  if (empty) empty.hidden = found;
}

function fertTeamHtml(front, editable) {
  const selected = fertData.equipment.filter(item => item.kind === 'tractor' && fertPlanSelection.tractor.includes(item.id))
    .sort(compareFertTractorPrefixes);
  const group = (label, items) => items.length ? `<div class="fert-team-group">
    <h4>${label} <span>${items.length}</span></h4>
    <ul class="fert-team-list">${items.map(item => fertTeamRowHtml(item, front, editable)).join('')}</ul>
    </div>` : '';
  const newForm = editable && fertPlanNewTractor ? `<div id="production-fert-new-tractor" class="fert-new fert-new-tractor">
      <label class="field"><span>Prefixo</span><input data-new="prefix" maxlength="20" autocomplete="off" placeholder="Ex.: 1060" /></label>
      <div class="fert-new-actions"><button type="button" class="modal-button secondary" data-fert-new-cancel>Cancelar</button>
        <button type="button" class="modal-button save" data-fert-create="tractor">Cadastrar e adicionar</button></div>
      <p class="fert-new-status" data-fert-new-status role="status"></p>
    </div>` : '';
  return `<section class="fert-team-block" aria-labelledby="production-fert-tractors-title">
      <header><h3 id="production-fert-tractors-title">Tratores da frente</h3>
        ${editable ? `<div class="fert-team-actions">
          <button type="button" class="production-secondary-button" data-fert-picker aria-expanded="${fertPlanPicker}">Adicionar trator</button>
          <button type="button" class="production-secondary-button" data-fert-new aria-expanded="${fertPlanNewTractor}">Cadastrar trator</button></div>` : ''}
      </header>
      ${editable && fertPlanPicker ? fertTractorPickerHtml(front) : ''}
      ${newForm}
      ${selected.length ? group('Contam no rendimento', selected.filter(item => item.working))
        + group('Fora do rendimento', selected.filter(item => !item.working))
        : '<p class="fert-meta">Nenhum trator na frente.</p>'}
    </section>`;
}

function renderFertTeam() {
  const box = document.querySelector('#production-fert-team');
  if (box && fertEditing) box.innerHTML = fertTeamHtml(fertEditing, fertData.permissions.edit);
  filterFertTractorPicker();
  renderFertPreview();
}

// Item da recomendação para a tela: "FERTILIZANTE SOLO H1 · 0,5 L/ha" (dose no padrão brasileiro).
function fertRecLabel(label) {
  const match = String(label).match(/^(.*) = ([\d.]+) (\S+)$/);
  if (!match) return label;
  const amount = Number(match[2]);
  const unit = { M3: 'm³/ha', L: 'L/ha', KG: 'kg/ha' }[match[3]] || match[3];
  return `${match[1]} · ${fertNumber(amount, amount % 1 ? (Math.round(amount * 10) === amount * 10 ? 1 : 2) : 0)} ${unit}`;
}

function fertOrderOption(front, number) {
  return front.orders.options?.find(item => item.order === number) || front.orders;
}

function fertReducedTratos(tratos) {
  return FERT_REDUCED_TRATOS.some(name => fertPlain(tratos).includes(name));
}

// O que vem da O.S. escolhida e entra na conta: vazão e tratos (rua-mãe, plantio e meiosi: rendimento ÷ 3).
function fertAutoHtml(info) {
  const flow = info.flow_m3_ha == null ? '—' : `${fertNumber(info.flow_m3_ha, 0)} m³/ha`;
  return `<dl class="fert-plan-order-data">
    <div><dt>Vazão da O.S.</dt><dd>${flow}</dd></div>
    <div><dt>Tratos</dt><dd>${escapeHtml(info.tratos || '—')}${fertReducedTratos(info.tratos) ? ' · rendimento ÷ 3' : ''}</dd></div>
    ${info.recommendation?.length ? `<div class="fert-plan-recommendation"><dt>Recomendação</dt><dd>${fertRecommendationShortHtml(info.recommendation)}</dd></div>` : ''}
  </dl>`;
}

function fertFormState() {
  const form = document.querySelector('#production-fert-plan-form');
  const field = name => form.querySelector(`[name="${name}"]`)?.value ?? '';
  const params = Object.fromEntries(FERT_PARAM_FIELDS.map(([key]) => [key, field(key).trim().replace(',', '.')]));
  return {
    base: field('base'), flow: field('flow_m3_ha').trim().replace(',', '.'), radius: field('radius_km').trim().replace(',', '.'),
    order: field('order_number'),
    params,
    gasPerTrip: field('gas_pct_per_trip').trim().replace(',', '.'),
    tractors: [...fertPlanSelection.tractor], trucks: [...fertPlanSelection.truck]
  };
}

// A conta da frente passo a passo, com os números que estão no popup (igual à planilha).
function fertMathHtml(calc, { flow, radius, params }) {
  const value = key => (params[key] !== null && params[key] !== undefined && params[key] !== '' ? Number(params[key]) : fertData.defaults[key]);
  const n = (number, digits = 2) => fertNumber(number, digits);
  const rows = [
    ['Rendimento', `${n(value('hours'))} h × ${calc.tractors} trator${calc.tractors === 1 ? '' : 'es'} × ${n(value('ha_per_hour'))} ha/h${calc.reduced ? ' ÷ 3 (tratos)' : ''}`, `${n(calc.yieldHa)} ha`],
    ['Volume do dia', flow === null ? 'falta a vazão' : `${n(calc.yieldHa)} ha × ${n(flow, 1)} m³/ha`, calc.volume === null ? '—' : `${fertNumber(calc.volume, 0)} m³`],
    ['CVs por hora', calc.volume === null ? '—' : `${fertNumber(calc.volume, 0)} m³ ÷ ${n(value('capacity_m3'), 0)} m³ ÷ 24 h`,
      calc.cvHour === null ? '—' : `${n(calc.cvHour)} CV/h`],
    ['Ciclo', radius === null ? 'falta o raio' : `ida ${n(radius, 1)} ÷ ${n(value('speed_loaded'), 1)} + volta ${n(radius, 1)} ÷ ${n(value('speed_empty'), 1)} + auxiliar ${n(value('aux_h'))} + carregamento ${n(value('load_h'))}`,
      calc.cycle === null ? '—' : `${n(calc.cycle)} h`],
    ['CVs necessários', calc.needed === null ? '—' : `${n(calc.cvHour)} CV/h × ${n(calc.cycle)} h, para cima`, calc.needed === null ? '—' : `${calc.needed} CVs`]
  ];
  return `<table class="fert-math"><tbody>${rows.map(([label, how, result]) =>
    `<tr><th scope="row">${escapeHtml(label)}<small>${escapeHtml(how)}</small></th><td class="is-number">${escapeHtml(result)}</td></tr>`).join('')}</tbody></table>`;
}

// Prévia ao vivo: números no topo, conta passo a passo e linha de CVs no rodapé.
function renderFertPreview() {
  const front = fertEditing;
  const head = document.querySelector('#production-fert-plan-kpis');
  const foot = document.querySelector('#production-fert-plan-preview');
  if (!front || !head) return;
  const state = fertFormState();
  const info = fertOrderOption(front, state.order);
  const flow = state.flow !== '' ? Number(state.flow) : info.flow_m3_ha ?? null;
  const radius = state.radius !== '' ? Number(state.radius) : null;
  const active = ids => ids.filter(id => fertData.equipment.find(item => item.id === id)?.working).length;
  const calc = fertCalculate({ tractors: active(state.tractors), trucks: active(state.trucks), flow, radius,
    tratos: info.tratos || '', params: state.params }, fertData.defaults);
  // Seis indicadores do mesmo tamanho; o de CVs leva o saldo embaixo.
  const kpi = (label, value, extra = '') => `<span class="fert-plan-kpi"><small>${escapeHtml(label)}</small><span class="fert-plan-kpi-value"><b>${value}</b>${extra}</span></span>`;
  head.innerHTML = `${kpi('CVs alocados', `${calc.trucks} de ${calc.needed ?? '—'}`, fertBalanceHtml(calc.balance))}
    ${kpi('Tratores na conta', calc.tractors)}${kpi('Área do dia', `${fertNumber(calc.yieldHa, 1)} ha`)}${kpi('Volume', `${fertNumber(calc.volume, 0)} m³`)}
    ${kpi('Ciclo', calc.cycle !== null ? `${fertNumber(calc.cycle, 2)} h` : '—')}${kpi('Saída a cada', calc.interval !== null ? `${fertNumber(calc.interval, 0)} min` : '—')}`;
  const math = document.querySelector('#production-fert-plan-form [data-fert-plan-math]');
  if (math) math.innerHTML = fertMathHtml(calc, { flow, radius, params: state.params });
  // Obrigatórios para a necessidade de CVs (os outros têm o padrão da planilha): vermelho enquanto faltar.
  const form = document.querySelector('#production-fert-plan-form');
  const mark = (name, missing) => form.querySelector(`[name="${name}"]`)?.closest('.fert-field')?.classList.toggle('is-missing', missing);
  mark('base', !state.base);
  mark('radius_km', radius === null);
  mark('flow_m3_ha', flow === null);
  const missing = [!state.base && 'base', radius === null && 'raio', flow === null && 'vazão',
    calc.tractors === 0 && 'trator no rendimento'].filter(Boolean);
  if (foot) foot.textContent = missing.length ? `Para dimensionar os CVs, falta indicar ${missing.join(', ')}.` : '';
}

function openFertPlan(frontId) {
  const front = fertData?.fronts.find(item => item.service_front_id === frontId);
  const form = document.querySelector('#production-fert-plan-form');
  if (!front || !form) return;
  fertEditing = front;
  fertPlanSelection = { tractor: [...front.tractors], truck: [...front.trucks] };
  fertPlanPicker = false;
  fertPlanNewTractor = false;
  fertPlanSearch = '';
  const editable = fertData.permissions.edit;
  const meta = statusMeta(front.status);
  document.querySelector('#production-fert-plan-title').textContent = front.name;
  document.querySelector('#production-fert-plan-context').textContent =
    `${productionUnitLabel(fertData.unit)} · ${formatIsoDateBr(fertData.work_date)}`;
  const orders = front.orders;
  const bases = front.base_options;
  const hasCurrent = front.base && !bases.some(item => fertPlain(item.base) === fertPlain(front.base));
  const input = (name, label, unit, value, placeholder) => `<label class="field fert-field"><span>${escapeHtml(label)}</span>
      <div class="fert-input"><input name="${name}" ${name === 'radius_km' ? 'id="production-fert-radius"' : ''} inputmode="decimal" autocomplete="off"
        value="${escapeHtml(value ?? '')}" placeholder="${escapeHtml(placeholder)}" ${editable ? '' : 'disabled'} />${unit ? `<em>${escapeHtml(unit)}</em>` : ''}</div></label>`;
  const param = key => {
    const [, label, unit] = FERT_PARAM_FIELDS.find(([name]) => name === key);
    return input(key, `${label} (${unit})`, '', front.params[key], fertNumber(fertData.defaults[key], 2));
  };
  const many = orders.options?.length > 1;
  form.innerHTML = `<div class="fert-plan-head">
      <div class="fert-plan-place">
        <span class="pdash-status ${meta.className}">${escapeHtml(meta.name)}</span>
        <strong>Setor ${escapeHtml(front.sector || '—')}</strong>
      </div>
      <div class="fert-plan-kpis" id="production-fert-plan-kpis" aria-live="polite"></div>
    </div>
    <div class="fert-plan-layout">
      <div class="fert-plan-column">
        <section class="fert-fill">
          <h3>Rota</h3>
          <div class="fert-grid is-base">
            <label class="field fert-field"><span>Base de carregamento</span>
              <select name="base" ${editable ? '' : 'disabled'}>
                <option value="">Selecione</option>
                ${hasCurrent ? `<option value="${escapeHtml(front.base)}" selected>${escapeHtml(front.base)}</option>` : ''}
                ${bases.map(item => `<option value="${escapeHtml(item.base)}"${fertPlain(item.base) === fertPlain(front.base) ? ' selected' : ''}>${escapeHtml(item.base)}${item.radius_km != null ? ` · ${fertNumber(item.radius_km, 1)} km` : ''}</option>`).join('')}
              </select></label>
            ${input('radius_km', 'Raio médio', 'km', front.radius_km, 'Digite')}
          </div>
        </section>
        <section class="fert-fill">
          <h3>Aplicação</h3>
          <div class="fert-grid is-base">
          ${many ? `<label class="field fert-field"><span>O.S. em aplicação</span>
            <select name="order_number" ${editable ? '' : 'disabled'}>${orders.options.map(option => `<option value="${escapeHtml(option.order)}"${option.order === orders.order ? ' selected' : ''}>${escapeHtml(option.order)} · aberta ${escapeHtml(option.opened_on ? formatIsoDateBr(option.opened_on) : '—')}${option.flow_m3_ha != null ? ` · ${fertNumber(option.flow_m3_ha, 0)} m³/ha` : ''}${option.recommendation_key === orders.recommendation_key ? '' : ' · outra receita'}</option>`).join('')}</select></label>`
            : `<input type="hidden" name="order_number" value="${escapeHtml(orders.order || '')}" /><div class="fert-plan-static-field"><span>O.S. em aplicação</span><strong>${escapeHtml(orders.order || 'Sem O.S. no setor')}</strong></div>`}
          ${input('flow_m3_ha', 'Vazão (ajuste manual)', 'm³/ha', front.flow_source === 'plano' ? front.flow_m3_ha : '', orders.flow_m3_ha != null ? `Da O.S. · ${fertNumber(orders.flow_m3_ha, 0)}` : 'Informe a vazão')}
          </div>
          ${orders.missing_order ? `<p class="fert-col-warn">A O.S. ${escapeHtml(orders.missing_order)} escolhida antes não está mais aberta${orders.order ? `: usando a ${escapeHtml(orders.order)} (mais recente do setor). Salve para confirmar.` : '.'}</p>` : ''}
          <div id="production-fert-auto">${fertAutoHtml(orders)}</div>
        </section>
        <section class="fert-fill">
          <h3>Parâmetros de cálculo <small>Em branco, usa o padrão</small></h3>
          <div class="fert-grid is-3">${FERT_PARAM_FIELDS.map(([key]) => param(key)).join('')}
            ${input('gas_pct_per_trip', 'Gás por viagem (%)', '', front.params.gas_pct_per_trip,
              front.radius_km ? fertNumber(front.radius_km * 0.85, 1) : 'raio × 0,85')}</div>
        </section>
      </div>
      <div class="fert-plan-column">
        <div id="production-fert-team"></div>
        <details class="fert-fill is-math"><summary>Memória de cálculo</summary><div data-fert-plan-math></div></details>
      </div>
    </div>`;
  const save = document.querySelector('#production-fert-plan-save');
  save.hidden = !editable;
  save.disabled = false;
  document.querySelector('#production-fert-plan-dismiss').textContent = editable ? 'Cancelar' : 'Fechar';
  const status = document.querySelector('#production-fert-plan-status');
  status.classList.remove('is-error');
  status.textContent = front.plan_carried ? `Plano copiado de ${formatIsoDateBr(front.plan_date)}: salve para confirmar o dia.`
    : front.plan_updated_at ? `Atualizado ${fertTime(front.plan_updated_at)}${front.plan_updated_by ? ` por ${front.plan_updated_by}` : ''}.` : '';
  renderFertTeam();
  openModal('production-fert-plan-modal');
}

// Cadastra o equipamento pelo popup e já coloca na frente (o plano é salvo no "Salvar plano").
async function createFertTractorFromPlan() {
  const box = document.querySelector('#production-fert-new-tractor');
  if (!box || !fertData?.permissions.edit) return;
  const overview = fertData;
  const selection = fertPlanSelection;
  const prefix = box.querySelector('[data-new="prefix"]');
  const status = box.querySelector('[data-fert-new-status]');
  if (!prefix.value.trim()) {
    status.textContent = 'Informe o prefixo.';
    prefix.focus();
    return;
  }
  const button = box.querySelector('[data-fert-create]');
  const save = document.querySelector('#production-fert-plan-save');
  if (button.disabled || save.disabled) return;
  button.disabled = true;
  save.disabled = true;
  status.textContent = 'Cadastrando trator…';
  try {
    const result = await apiRequest('/api/production/fert/equipment', { method: 'POST', body: JSON.stringify({
      unit_code: overview.unit, work_date: overview.work_date, kind: 'tractor', prefix: prefix.value.trim(), fuel: 'diesel'
    }) });
    if (fertData !== overview) return;
    overview.equipment.push({ ...result.equipment, front: null, gas_trips: null });
    if (fertPlanSelection !== selection || document.querySelector('#production-fert-plan-modal')?.hidden) return;
    selection.tractor.push(result.equipment.id);
    fertPlanNewTractor = false;
    showToast(`Trator ${result.equipment.prefix} cadastrado. Salve o plano para confirmar na frente.`);
    renderFertTeam();
    document.querySelector('#production-fert-team [data-fert-new]')?.focus();
  } catch (error) {
    status.textContent = error.message || 'Não foi possível cadastrar.';
  } finally {
    button.disabled = false;
    if (fertPlanSelection === selection) save.disabled = false;
  }
}

async function saveFertPlan(event) {
  event.preventDefault();
  const front = fertEditing;
  if (!front || !fertData?.permissions.edit) return;
  const state = fertFormState();
  const button = document.querySelector('#production-fert-plan-save');
  if (button.disabled) return;
  const status = document.querySelector('#production-fert-plan-status');
  button.disabled = true;
  try {
    const result = await apiRequest('/api/production/fert/plan', { method: 'PUT', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, service_front_id: front.service_front_id,
      version: front.plan_version || '',
      params: { ...state.params, base: state.base, order_number: state.order, flow_m3_ha: state.flow, radius_km: state.radius,
        gas_pct_per_trip: state.gasPerTrip },
      tractors: state.tractors, trucks: state.trucks
    }) });
    closeModal('production-fert-plan-modal');
    showToast(result.moved ? `Plano salvo · ${result.moved} equipamento(s) mudou(aram) de frente.` : 'Plano da frente salvo.');
    await loadFertOverview();
  } catch (error) {
    status.classList.add('is-error');
    status.textContent = error.message || 'Não foi possível salvar o plano.';
  } finally {
    button.disabled = false;
  }
}

document.querySelector('#production-fert-plan-form')?.addEventListener('submit', saveFertPlan);
document.querySelector('#production-fert-plan-form')?.addEventListener('input', event => {
  if (event.target.matches('[data-fert-pick-search]')) {
    fertPlanSearch = event.target.value;
    filterFertTractorPicker();
  } else renderFertPreview();
});
// Trocar a base traz o raio já guardado do setor até ela (ou deixa em branco para digitar).
document.querySelector('#production-fert-plan-form')?.addEventListener('change', event => {
  if (event.target.name === 'order_number' && fertEditing) {
    const box = document.querySelector('#production-fert-auto');
    const option = fertOrderOption(fertEditing, event.target.value);
    if (box) box.innerHTML = fertAutoHtml(option);
    const flow = document.querySelector('#production-fert-plan-form [name="flow_m3_ha"]');
    if (flow) flow.placeholder = option.flow_m3_ha != null ? `Da O.S. · ${fertNumber(option.flow_m3_ha, 0)}` : 'Informe a vazão';
  }
  if (event.target.name === 'base' && fertEditing) {
    const option = fertEditing.base_options.find(item => fertPlain(item.base) === fertPlain(event.target.value));
    const radius = document.querySelector('#production-fert-radius');
    if (radius) radius.value = option?.radius_km ?? '';
  }
  renderFertPreview();
});
document.querySelector('#production-fert-plan-form')?.addEventListener('click', event => {
  if (!fertData?.permissions.edit || document.querySelector('#production-fert-plan-save')?.disabled) return;
  const remove = event.target.closest('[data-fert-remove]');
  const add = event.target.closest('[data-fert-add]');
  if (remove || add) {
    const id = Number(remove ? remove.dataset.fertRemove : add.dataset.fertAdd);
    if (remove) fertPlanSelection.tractor = fertPlanSelection.tractor.filter(item => item !== id);
    else if (!fertPlanSelection.tractor.includes(id)) fertPlanSelection.tractor.push(id);
    renderFertTeam();
    const search = document.querySelector('#production-fert-team [data-fert-pick-search]');
    (search || document.querySelector('#production-fert-team [data-fert-picker]'))?.focus();
    return;
  }
  if (event.target.closest('[data-fert-picker]')) {
    fertPlanPicker = !fertPlanPicker;
    fertPlanNewTractor = false;
    fertPlanSearch = '';
    renderFertTeam();
    (document.querySelector('#production-fert-team [data-fert-pick-search]')
      || document.querySelector('#production-fert-team [data-fert-picker]'))?.focus();
    return;
  }
  if (event.target.closest('[data-fert-new], [data-fert-new-cancel]')) {
    fertPlanNewTractor = event.target.closest('[data-fert-new]') ? !fertPlanNewTractor : false;
    fertPlanPicker = false;
    renderFertTeam();
    (document.querySelector('#production-fert-new-tractor [data-new="prefix"]')
      || document.querySelector('#production-fert-team [data-fert-new]'))?.focus();
    return;
  }
  if (event.target.closest('[data-fert-create]')) createFertTractorFromPlan();
});
document.querySelector('#production-fert-plan-form')?.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  if (event.target.matches('[data-fert-pick-search]')) event.preventDefault();
  if (event.target.matches('#production-fert-new-tractor [data-new="prefix"]')) {
    event.preventDefault();
    createFertTractorFromPlan();
  }
});
