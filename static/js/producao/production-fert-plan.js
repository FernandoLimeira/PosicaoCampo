// Fertirrigação: plano do dia da frente (popup). Depende de production-fert.js.

// ---------------------------------------------------------------------------
// Configuração da frente (popup) em 2 etapas, só com o que entra na conta: 1) Tratores — a equipe de
// aplicação (só os que estão operando ou disponíveis contam no rendimento); 2) Dados da conta —
// base e raio médio, O.S. (vazão e tratos), horas, ha/hora, capacidade, velocidades e tempos. O topo
// mostra os números ao vivo e a etapa 2 mostra a conta passo a passo. Os CVs ficam no popup "Alocar
// CVs" (o plano salvo aqui não mexe neles).
// ---------------------------------------------------------------------------
let fertPlanSelection = { tractor: [], truck: [] };
let fertPlanPicker = null;
let fertPlanNewKind = null;
const FERT_PLAN_STEPS = [['team', 'Tratores', 'equipe de aplicação'], ['calc', 'Dados da conta', 'raio, vazão e tempos']];

function fertKindLabel(kind, plural = false) {
  return kind === 'truck' ? (plural ? 'CVs' : 'CV') : (plural ? 'Tratores' : 'Trator');
}

// O que pode entrar na frente: disponíveis e, de outra frente, tratores e CVs com a mesma
// recomendação. Oficina, sem motorista, apoio, inativo e CV de outra recomendação ficam de fora.
function fertPlanCandidates(kind, front) {
  const myKey = front.orders.recommendation_key;
  const keyOf = frontId => fertData.fronts.find(item => item.service_front_id === frontId)?.orders.recommendation_key || '';
  const result = { available: [], elsewhere: [], blocked: 0 };
  for (const item of fertData.equipment.filter(entry => entry.kind === kind && !fertPlanSelection[kind].includes(entry.id))) {
    const elsewhere = item.front && item.front.front_id !== front.service_front_id ? item.front : null;
    if (!item.working) result.blocked += 1;
    else if (!elsewhere) result.available.push(item);
    else if (kind !== 'truck' || (myKey && myKey === keyOf(elsewhere.front_id))) result.elsewhere.push(item);
    else result.blocked += 1;
  }
  return result;
}

function fertTeamRowHtml(item, front, editable) {
  const counts = item.working;
  const info = [item.status_name];
  if (item.front && item.front.front_id !== front.service_front_id) info.push(`vem da ${item.front.front}`);
  if (!counts) info.push('fora da conta');
  return `<li class="fert-team-row${counts ? '' : ' is-off'}">
      <span class="fert-tractor${counts ? '' : ' is-off'}">${escapeHtml(item.prefix)}</span>
      <small>${escapeHtml(info.join(' · '))}</small>
      ${editable ? `<button type="button" class="fert-team-remove" data-fert-remove="${item.kind}|${item.id}" aria-label="Tirar ${escapeHtml(item.prefix)} da frente" title="Tirar da frente">×</button>` : ''}
    </li>`;
}

function fertTeamHtml(front, editable) {
  const byId = new Map(fertData.equipment.map(item => [item.id, item]));
  const kind = 'tractor';
  const selected = fertPlanSelection[kind].map(id => byId.get(id)).filter(Boolean);
  const counted = selected.filter(item => item.working).length;
  const candidates = fertPlanCandidates(kind, front);
  const pickerOpen = fertPlanPicker === kind;
  const pick = item => `<button type="button" class="fert-pick" data-fert-add="${kind}|${item.id}">
      <b>${escapeHtml(item.prefix)}</b><small>${item.front ? `da ${escapeHtml(item.front.front)}` : 'disponível'}</small></button>`;
  const newForm = fertPlanNewKind === kind ? `<div class="fert-new" data-fert-new-form="${kind}">
      <label class="field"><span>Prefixo</span><input data-new="prefix" maxlength="20" autocomplete="off" placeholder="Ex.: 1060" /></label>
      <div class="fert-new-actions"><button type="button" class="modal-button secondary" data-fert-new-cancel>Cancelar</button>
        <button type="button" class="modal-button save" data-fert-create="${kind}">Cadastrar e colocar na frente</button></div>
      <p class="fert-new-status" data-fert-new-status></p>
    </div>` : '';
  return `<div class="fert-team-layout"><section class="fert-team-block">
      <header><h3>Tratores da frente <small>${counted} na conta${selected.length > counted ? ` · ${selected.length - counted} fora` : ''}</small></h3>
        ${editable ? `<div class="fert-team-actions">
          <button type="button" class="production-secondary-button" data-fert-picker="${kind}" aria-expanded="${pickerOpen}">+ Adicionar</button>
          <button type="button" class="production-secondary-button" data-fert-new="${kind}">+ Cadastrar novo</button></div>` : ''}
      </header>
      ${selected.length ? `<ul class="fert-team-list">${selected.map(item => fertTeamRowHtml(item, front, editable)).join('')}</ul>`
        : '<p class="fert-meta">Nenhum trator na frente.</p>'}
      ${pickerOpen ? `<div class="fert-picker">
        ${candidates.available.length ? `<p class="fert-picker-title">Disponíveis</p><div class="fert-picks">${candidates.available.map(pick).join('')}</div>` : ''}
        ${candidates.elsewhere.length ? `<p class="fert-picker-title">De outra frente</p><div class="fert-picks">${candidates.elsewhere.map(pick).join('')}</div>` : ''}
        ${!candidates.available.length && !candidates.elsewhere.length ? '<p class="fert-meta">Nenhum trator livre para esta frente.</p>' : ''}
        ${candidates.blocked ? `<p class="fert-meta">${candidates.blocked} indisponíve${candidates.blocked === 1 ? 'l' : 'is'} (fora de operação: solo úmido ou parado).</p>` : ''}
      </div>` : ''}
      ${newForm}
      <p class="fert-meta">Contam no rendimento os tratores Em atividade ou Aguardando. Em Solo úmido ou Parado ficam na frente sem contar.</p>
    </section>
    <section class="fert-fill is-math"><h3>Como a conta fica</h3><div data-fert-plan-math></div></section></div>`;
}

function renderFertTeam() {
  const box = document.querySelector('#production-fert-team');
  if (box && fertEditing) box.innerHTML = fertTeamHtml(fertEditing, fertData.permissions.edit);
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
  const flow = info.flow_m3_ha !== null && info.flow_m3_ha !== undefined ? `${fertNumber(info.flow_m3_ha, 0)} m³/ha` : '<span class="fert-missing">sem vazão na O.S.</span>';
  return `<p class="fert-meta">Da O.S.: vazão <b>${flow}</b> · tratos <b>${escapeHtml(info.tratos || '—')}</b>${fertReducedTratos(info.tratos) ? ' (rendimento ÷ 3)' : ''}</p>`;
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
  const math = fertMathHtml(calc, { flow, radius, params: state.params });
  document.querySelectorAll('#production-fert-plan-form [data-fert-plan-math]').forEach(box => { box.innerHTML = math; });
  const done = { team: calc.tractors > 0, calc: Boolean(state.base) && radius !== null && flow !== null };
  document.querySelectorAll('#production-fert-plan-form [data-fert-plan-tab]').forEach(step => {
    step.classList.toggle('is-done', done[step.dataset.fertPlanTab]);
    step.classList.toggle('is-missing', !done[step.dataset.fertPlanTab]);
  });
  // Obrigatórios para a necessidade de CVs (os outros têm o padrão da planilha): vermelho enquanto faltar.
  const form = document.querySelector('#production-fert-plan-form');
  const mark = (name, missing) => form.querySelector(`[name="${name}"]`)?.closest('.fert-field')?.classList.toggle('is-missing', missing);
  mark('base', !state.base);
  mark('radius_km', radius === null);
  mark('flow_m3_ha', flow === null);
  form.querySelector('.fert-team-block')?.classList.toggle('is-missing', calc.tractors === 0);
  if (foot) foot.innerHTML = flow === null || radius === null
    ? `<span class="fert-missing">Falta ${[flow === null ? 'a vazão' : '', radius === null ? 'o raio' : ''].filter(Boolean).join(' e ')}: etapa 2 (Dados da conta).</span>`
    : '<span>Os números do topo já mostram a frente com o que está na tela.</span>';
}

function setFertPlanTab(tab) {
  document.querySelectorAll('#production-fert-plan-form [data-fert-plan-tab]').forEach(button => {
    const active = button.dataset.fertPlanTab === tab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-current', active ? 'step' : 'false');
  });
  document.querySelectorAll('#production-fert-plan-form [data-fert-plan-panel]').forEach(panel => {
    panel.hidden = panel.dataset.fertPlanPanel !== tab;
  });
  const index = FERT_PLAN_STEPS.findIndex(([key]) => key === tab);
  const back = document.querySelector('#production-fert-plan-back');
  const next = document.querySelector('#production-fert-plan-next');
  if (back) back.hidden = index <= 0;
  if (next) next.hidden = index >= FERT_PLAN_STEPS.length - 1;
}

function stepFertPlan(offset) {
  const current = document.querySelector('#production-fert-plan-form [data-fert-plan-tab].is-active')?.dataset.fertPlanTab;
  const index = FERT_PLAN_STEPS.findIndex(([key]) => key === current) + offset;
  if (FERT_PLAN_STEPS[index]) setFertPlanTab(FERT_PLAN_STEPS[index][0]);
}

function openFertPlan(frontId) {
  const front = fertData?.fronts.find(item => item.service_front_id === frontId);
  const form = document.querySelector('#production-fert-plan-form');
  if (!front || !form) return;
  fertEditing = front;
  fertPlanSelection = { tractor: [...front.tractors], truck: [...front.trucks] };
  fertPlanPicker = null;
  fertPlanNewKind = null;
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
  const firstStep = front.base && front.radius_km !== null && front.flow_m3_ha !== null ? 'team' : 'calc';
  form.innerHTML = `<div class="fert-plan-head">
      <div class="fert-plan-place">
        <span class="pdash-status ${meta.className}">${escapeHtml(meta.name)}</span>
        <strong>Setor ${escapeHtml(front.sector || '—')}</strong>
        <span>${escapeHtml(front.base || 'sem base')} · ${front.radius_km !== null ? `${fertNumber(front.radius_km, 1)} km` : 'sem raio'}</span>
        ${orders.recommendation.length ? fertRecommendationShortHtml(orders.recommendation) : '<span class="fert-missing">sem recomendação na O.S.</span>'}
      </div>
      <div class="fert-plan-kpis" id="production-fert-plan-kpis" aria-live="polite"></div>
    </div>
    <ol class="fert-steps" aria-label="Etapas da configuração">${FERT_PLAN_STEPS.map(([key, label, hint], index) => `<li>
      <button type="button" class="fert-step${key === firstStep ? ' is-active' : ''}" data-fert-plan-tab="${key}" aria-current="${key === firstStep ? 'step' : 'false'}">
        <i aria-hidden="true">${index + 1}</i><span><b>${label}</b><small>${hint}</small></span></button></li>`).join('')}</ol>
    <div data-fert-plan-panel="team" class="fert-plan-panel" id="production-fert-team"${firstStep === 'team' ? '' : ' hidden'}></div>
    <div data-fert-plan-panel="calc" class="fert-plan-panel fert-calc-cols"${firstStep === 'calc' ? '' : ' hidden'}>
      <div class="fert-calc-col">
      <section class="fert-fill">
        <h3>Distância</h3>
        <div class="fert-grid is-base">
          <label class="field fert-field"><span>Base de carregamento</span>
            <select name="base" ${editable ? '' : 'disabled'}>
              <option value="">Selecione</option>
              ${hasCurrent ? `<option value="${escapeHtml(front.base)}" selected>${escapeHtml(front.base)}</option>` : ''}
              ${bases.map(item => `<option value="${escapeHtml(item.base)}"${fertPlain(item.base) === fertPlain(front.base) ? ' selected' : ''}>${escapeHtml(item.base)}${item.radius_km != null ? ` · ${fertNumber(item.radius_km, 1)} km` : ''}</option>`).join('')}
            </select></label>
          ${input('radius_km', 'Raio médio', 'km', front.radius_km, 'Digite')}
        </div>
        <p class="fert-meta fert-hint">Média da ida e da volta; a conta usa o raio na ida (carregado) e na volta (vazio).</p>
      </section>
      <section class="fert-fill">
        <h3>Vazão</h3>
        ${many ? `<label class="field fert-field fert-order-pick"><span>O.S. em aplicação <small>${orders.options.length} O.S. de fert abertas no setor</small></span>
          <select name="order_number" ${editable ? '' : 'disabled'}>${orders.options.map(option => `<option value="${escapeHtml(option.order)}"${option.order === orders.order ? ' selected' : ''}>${escapeHtml(option.order)} · aberta ${escapeHtml(option.opened_on ? formatIsoDateBr(option.opened_on) : '—')}${option.flow_m3_ha != null ? ` · ${fertNumber(option.flow_m3_ha, 0)} m³/ha` : ''}${option.recommendation_key === orders.recommendation_key ? '' : ' · outra receita'}</option>`).join('')}</select></label>`
          : `<input type="hidden" name="order_number" value="${escapeHtml(orders.order || '')}" /><p class="fert-meta">O.S. ${escapeHtml(orders.order || '— (sem O.S. de fertirrigação no setor)')}</p>`}
        ${orders.missing_order ? `<p class="fert-col-warn">A O.S. ${escapeHtml(orders.missing_order)} escolhida antes não está mais aberta${orders.order ? `: usando a ${escapeHtml(orders.order)} (mais recente do setor). Salve para confirmar.` : '.'}</p>` : ''}
        <div id="production-fert-auto">${fertAutoHtml(orders)}</div>
        <div class="fert-grid">${input('flow_m3_ha', 'Vazão (se diferente da O.S.)', 'm³/ha', front.flow_source === 'plano' ? front.flow_m3_ha : '', orders.flow_m3_ha !== null ? `${fertNumber(orders.flow_m3_ha, 0)} (O.S.)` : 'Informe a vazão')}</div>
      </section>
      </div>
      <section class="fert-fill">
        <h3>Equipe e tempos <small>vazio = padrão</small></h3>
        <div class="fert-grid is-3">${FERT_PARAM_FIELDS.map(([key]) => param(key)).join('')}
          ${input('gas_pct_per_trip', 'Gás por viagem (%)', '', front.params.gas_pct_per_trip,
            front.radius_km ? fertNumber(front.radius_km * 0.85, 1) : 'raio × 0,85')}</div>
      </section>
      <section class="fert-fill is-math"><h3>Como a conta fica</h3><div data-fert-plan-math></div></section>
    </div>`;
  document.querySelector('#production-fert-plan-save').hidden = !editable;
  const status = document.querySelector('#production-fert-plan-status');
  status.classList.remove('is-error');
  status.textContent = front.plan_carried ? `Plano copiado de ${formatIsoDateBr(front.plan_date)}: salve para confirmar o dia.`
    : front.plan_updated_at ? `Atualizado ${fertTime(front.plan_updated_at)}${front.plan_updated_by ? ` por ${front.plan_updated_by}` : ''}.` : '';
  renderFertTeam();
  setFertPlanTab(firstStep);
  openModal('production-fert-plan-modal');
}

// Cadastra o equipamento pelo popup e já coloca na frente (o plano é salvo no "Salvar plano").
async function createFertEquipmentFromPlan(kind) {
  const box = document.querySelector(`[data-fert-new-form="${kind}"]`);
  if (!box || !fertData?.permissions.edit) return;
  const value = name => box.querySelector(`[data-new="${name}"]`)?.value.trim() ?? '';
  const status = box.querySelector('[data-fert-new-status]');
  if (!value('prefix')) {
    status.textContent = 'Informe o prefixo.';
    return;
  }
  const button = box.querySelector('[data-fert-create]');
  button.disabled = true;
  try {
    const result = await apiRequest('/api/production/fert/equipment', { method: 'POST', body: JSON.stringify({
      unit_code: fertData.unit, work_date: fertData.work_date, kind, prefix: value('prefix'),
      capacity_m3: value('capacity_m3'), fuel: value('fuel') || 'diesel', gas_level_pct: value('gas_level_pct')
    }) });
    fertData.equipment.push({ ...result.equipment, front: null, gas_trips: null });
    fertPlanSelection[kind].push(result.equipment.id);
    fertPlanNewKind = null;
    showToast(`${fertKindLabel(kind)} ${result.equipment.prefix} cadastrado. Salve o plano para confirmar na frente.`);
    renderFertTeam();
  } catch (error) {
    status.textContent = error.message || 'Não foi possível cadastrar.';
    button.disabled = false;
  }
}

async function saveFertPlan(event) {
  event.preventDefault();
  const front = fertEditing;
  if (!front || !fertData?.permissions.edit) return;
  const state = fertFormState();
  const button = document.querySelector('#production-fert-plan-save');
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
document.querySelector('#production-fert-plan-back')?.addEventListener('click', () => stepFertPlan(-1));
document.querySelector('#production-fert-plan-next')?.addEventListener('click', () => stepFertPlan(1));
document.querySelector('#production-fert-plan-form')?.addEventListener('input', renderFertPreview);
// Trocar a base traz o raio já guardado do setor até ela (ou deixa em branco para digitar).
document.querySelector('#production-fert-plan-form')?.addEventListener('change', event => {
  if (event.target.name === 'order_number' && fertEditing) {
    const box = document.querySelector('#production-fert-auto');
    const option = fertOrderOption(fertEditing, event.target.value);
    if (box) box.innerHTML = fertAutoHtml(option);
    const flow = document.querySelector('#production-fert-plan-form [name="flow_m3_ha"]');
    if (flow) flow.placeholder = option.flow_m3_ha !== null && option.flow_m3_ha !== undefined ? `${fertNumber(option.flow_m3_ha, 0)} (O.S.)` : 'Informe a vazão';
  }
  if (event.target.name === 'base' && fertEditing) {
    const option = fertEditing.base_options.find(item => fertPlain(item.base) === fertPlain(event.target.value));
    const radius = document.querySelector('#production-fert-radius');
    if (radius) radius.value = option?.radius_km ?? '';
  }
  renderFertPreview();
});
document.querySelector('#production-fert-plan-form')?.addEventListener('click', event => {
  const tab = event.target.closest('[data-fert-plan-tab]');
  if (tab) return setFertPlanTab(tab.dataset.fertPlanTab);
  const remove = event.target.closest('[data-fert-remove]');
  const add = event.target.closest('[data-fert-add]');
  if (remove || add) {
    const [kind, id] = (remove || add).dataset[remove ? 'fertRemove' : 'fertAdd'].split('|');
    fertPlanSelection[kind] = remove ? fertPlanSelection[kind].filter(item => item !== Number(id)) : [...fertPlanSelection[kind], Number(id)];
    return renderFertTeam();
  }
  const picker = event.target.closest('[data-fert-picker]');
  if (picker) {
    fertPlanPicker = fertPlanPicker === picker.dataset.fertPicker ? null : picker.dataset.fertPicker;
    fertPlanNewKind = null;
    return renderFertTeam();
  }
  const newButton = event.target.closest('[data-fert-new]');
  if (newButton) {
    fertPlanNewKind = fertPlanNewKind === newButton.dataset.fertNew ? null : newButton.dataset.fertNew;
    fertPlanPicker = null;
    renderFertTeam();
    document.querySelector(`[data-fert-new-form="${fertPlanNewKind}"] [data-new="prefix"]`)?.focus();
    return;
  }
  if (event.target.closest('[data-fert-new-cancel]')) {
    fertPlanNewKind = null;
    return renderFertTeam();
  }
  const create = event.target.closest('[data-fert-create]');
  if (create) createFertEquipmentFromPlan(create.dataset.fertCreate);
});
// Enter no cadastro rápido cadastra (sem enviar o plano).
document.querySelector('#production-fert-plan-form')?.addEventListener('keydown', event => {
  const box = event.target.closest?.('[data-fert-new-form]');
  if (!box || event.key !== 'Enter') return;
  event.preventDefault();
  createFertEquipmentFromPlan(box.dataset.fertNewForm);
});
