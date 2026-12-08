// Fertirrigação (Polo SP): painel gerencial único — dimensionamento de CVs por frente, plano do
// dia, frota com situação de cada CV/trator, recomendação de produtos (O.S. do PIMS) e as
// movimentações do dia. A conta é a da planilha "Logística Fertirrigação" (mesma do servidor,
// backend/services/fert_dimensioning.py); aqui ela roda só para a prévia do popup.
const FERT_UNITS = ['PPT', 'NRD'];
const FERT_PARAM_FIELDS = [
  ['hours', 'Horas', 'h'], ['ha_per_hour', 'Rend. trator', 'ha/h'],
  ['capacity_m3', 'Capacidade', 'm³'], ['speed_loaded', 'Vel. carregado', 'km/h'],
  ['speed_empty', 'Vel. vazio', 'km/h'], ['aux_h', 'Auxiliar', 'h'],
  ['load_h', 'Carga na base', 'h']
];
const FERT_REDUCED_TRATOS = ['TRATOS RUA MAE', 'TRATOS PLANTIO', 'TRATOS MEIOSI'];
let fertData = null;
let fertEditing = null;
let fertLoadSeq = 0;
let fertOverviewLoading = false;
let fertCycleSyncing = false;
const FERT_ARRIVAL_MODAL = 'production-fert-arrival-modal';
const FERT_CYCLE_POLL_MS = 10000;
const FERT_DISMISS_MS = 10 * 60 * 1000;
const fertArrivalSnoozed = new Map();
let fertArrival = null;
let fertArrivalSaving = false;
const fertDispatchChanges = new Set();
const FERT_CYCLE_CHECKS = {
  loading: { question: 'já terminou de carregar e saiu da base?', prediction: 'Fim do carregamento previsto', next: 'loaded', yes: 'Sim, saiu' },
  loaded: { question: 'já chegou à frente?', prediction: 'Chegada prevista', next: 'waiting_unload', yes: 'Sim, chegou' },
  unloading: { question: 'já terminou de descarregar?', prediction: 'Fim do descarregamento previsto', next: 'empty', yes: 'Sim, descarregou' },
};

function fertPageActive() {
  return String(globalThis.location?.pathname || '').startsWith('/producao/fertirrigacao');
}

function fertNumber(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return Number(value).toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fertPlain(text) {
  return String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
}

function compareFertPrefixes(a, b) {
  return String(a.prefix).localeCompare(String(b.prefix), 'pt-BR', { numeric: true });
}

function fertKindLabel(kind, plural = false) {
  return kind === 'truck' ? (plural ? 'CVs' : 'CV') : (plural ? 'Tratores' : 'Trator');
}

function fertTime(seconds) {
  if (!seconds) return '';
  return new Date(seconds * 1000).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
}

// Mesma conta do servidor (fert_dimensioning.calculate).
function fertCalculate({ tractors, trucks, flow, radius, tratos = '', params = {} }, defaults) {
  const value = key => (params[key] !== null && params[key] !== undefined && params[key] !== '' ? Number(params[key]) : defaults[key]);
  const reduced = FERT_REDUCED_TRATOS.some(name => fertPlain(tratos).includes(name));
  const yieldHa = value('hours') * tractors * value('ha_per_hour') / (reduced ? 3 : 1);
  const result = { tractors, trucks, yieldHa, reduced, volume: null, cvHour: null, cycle: null, trips: null, interval: null, needed: null, balance: null };
  if (flow !== null && flow !== undefined) {
    result.volume = flow * yieldHa;
    result.cvHour = result.volume / value('capacity_m3') / 24;
    if (result.cvHour > 0) result.interval = 60 / result.cvHour;
  }
  if (radius !== null && radius !== undefined) {
    result.cycle = radius / value('speed_loaded') + radius / value('speed_empty') + value('aux_h') + value('load_h');
    result.trips = result.cycle > 0 ? 24 / result.cycle : null;
  }
  if (result.cvHour !== null && result.cycle !== null) {
    result.needed = Math.ceil(Math.round(result.cvHour * result.cycle * 1e9) / 1e9);
    result.balance = trucks - result.needed;
  }
  return result;
}

function fertBalanceHtml(balance) {
  if (balance === null || balance === undefined) return '<span class="fert-balance is-pending">—</span>';
  const tone = balance < 0 ? 'is-short' : balance > 0 ? 'is-over' : 'is-ok';
  const label = balance < 0 ? `faltam ${-balance}` : balance > 0 ? `sobram ${balance}` : 'ok';
  return `<span class="fert-balance ${tone}">${escapeHtml(label)}</span>`;
}

// Situação do equipamento = status cadastrado na aba Status (nome e grupo vêm do servidor). Em
// atividade e Aguardando contam na conta; Solo úmido e Parado ficam fora.
function fertStatusBadge(item) {
  return `<span class="fert-status is-${escapeHtml(item.status_group || 'waiting')}${item.in_maintenance ? ' is-maintenance' : ''}">${escapeHtml(item.status_name || item.status || '—')}</span>`;
}

function fertStatusOptions(selected) {
  return (fertData?.statuses || []).map(status => `<option value="${escapeHtml(status.code)}"${status.code === selected ? ' selected' : ''}>${escapeHtml(status.name)}</option>`).join('');
}

function fertEquipmentPrefixes(ids) {
  const byId = new Map((fertData?.equipment || []).map(item => [item.id, item]));
  return ids.map(id => byId.get(id)?.prefix).filter(Boolean);
}

function fertRecommendationText(orders) {
  return orders?.recommendation?.length ? orders.recommendation.join(' + ') : '';
}

// Recomendação resumida para as tabelas: o produto em m³ e o fertilizante de maior dose
// (sem o "FERTILIZANTE" na frente), mais quantos itens faltam; a lista completa fica no título.
function fertRecommendationShortHtml(recommendation) {
  if (!recommendation?.length) return '';
  const parsed = recommendation.map(label => {
    const match = label.match(/^(.*) = ([\d.]+) (\S+)$/);
    return { label, name: (match?.[1] || label).replace(/^FERTILIZANTE\s+/i, ''), amount: Number(match?.[2] || 0), unit: match?.[3] || '' };
  });
  const flow = parsed.find(item => item.unit === 'M3');
  const main = parsed.filter(item => item.unit !== 'M3').sort((a, b) => b.amount - a.amount)[0];
  const shown = [flow, main].filter(Boolean);
  const rest = parsed.length - shown.length;
  const text = shown.map(item => `${item.name} ${fertNumber(item.amount, item.amount % 1 ? 1 : 0)} ${item.unit === 'M3' ? 'm³' : item.unit}`).join(' · ');
  return `<span class="fert-rec" title="${escapeHtml(recommendation.join(' · '))}">${escapeHtml(text)}${rest > 0 ? ` <b>+${rest}</b>` : ''}</span>`;
}

// ---------------------------------------------------------------------------
// Painel: indicadores, frentes, frota do dia e movimentações.
// ---------------------------------------------------------------------------
function renderFertKpis() {
  const kpis = document.querySelector('#production-fert-kpis');
  const totals = fertData.totals;
  const short = totals.balance !== null && totals.balance < 0;
  const card = (label, value, detail = '', tone = '') => `<article class="fert-kpi ${tone}"><small>${escapeHtml(label)}</small>
    <strong>${value}</strong>${detail ? `<span>${escapeHtml(detail)}</span>` : ''}</article>`;
  const fleet = fertData.fleet.truck;
  const outOfService = fleet.out;
  kpis.innerHTML = [
    card('CVs necessários', escapeHtml(totals.trucks_needed ?? '—'), totals.incomplete ? `${totals.incomplete} frente(s) sem vazão ou raio` : 'para atender as frentes'),
    card('CVs nas frentes', escapeHtml(totals.trucks), `${fleet.free} ${fleet.free === 1 ? "livre" : "livres"} · ${outOfService} fora de operação`),
    card('Saldo de CVs', totals.balance === null ? '—' : escapeHtml(totals.balance > 0 ? `+${totals.balance}` : totals.balance),
      short ? `faltam ${-totals.balance} CVs${fleet.free ? ` · ${fleet.free} ${fleet.free === 1 ? "livre" : "livres"}` : ''}` : totals.balance > 0 ? 'CVs sobrando' : 'frota ajustada',
      short ? 'is-short' : totals.balance > 0 ? 'is-over' : 'is-ok'),
    card('Volume do dia', `${fertNumber(totals.volume_m3, 0)} <em>m³</em>`, `vazão média ${fertNumber(totals.flow_m3_ha, 1)} m³/ha`),
    card('Área do dia', `${fertNumber(totals.yield_ha, 1)} <em>ha</em>`, `${totals.tractors} tratores · raio médio ${fertNumber(totals.radius_km, 1)} km`)
  ].join('');
}

function renderFertFronts() {
  const body = document.querySelector('#production-fert-body');
  const meta = document.querySelector('#production-fert-meta');
  if (meta) meta.textContent = `${fertData.totals.fronts} ${fertData.totals.fronts === 1 ? 'frente' : 'frentes'} · ${formatIsoDateBr(fertData.work_date)} · clique na frente para configurar`;
  body.innerHTML = fertData.fronts.map(front => {
    const calc = front.calc;
    const missing = calc.trucks_needed === null
      ? `<small class="fert-missing">Informe ${escapeHtml([front.flow_m3_ha === null ? 'a vazão' : '', front.radius_km === null ? (front.base ? 'o raio' : 'a base') : ''].filter(Boolean).join(' e '))}</small>` : '';
    const recommendation = fertRecommendationText(front.orders);
    return `<tr tabindex="0" data-fert-front="${front.service_front_id}" class="${calc.balance !== null && calc.balance < 0 ? 'is-short' : ''}">
      <td><strong>${escapeHtml(front.name)}</strong><small>${escapeHtml(statusMeta(front.status).name)}${front.plan_carried ? ` · plano de ${escapeHtml(formatIsoDateBr(front.plan_date))}` : ''}</small></td>
      <td>${escapeHtml(front.sector)}<small>${escapeHtml(front.farm || '-')}</small></td>
      <td class="fert-rec-cell">${recommendation ? fertRecommendationShortHtml(front.orders.recommendation) : '<small class="fert-missing">Sem recomendação na O.S.</small>'}<small>O.S. ${escapeHtml(front.orders.orders[0] || '—')}</small></td>
      <td>${escapeHtml(front.base || '—')}<small>${front.radius_km !== null ? `${fertNumber(front.radius_km, 1)} km` : 'sem raio'}</small>${missing}</td>
      <td>${front.flow_m3_ha !== null ? `${fertNumber(front.flow_m3_ha, 0)} m³/ha` : '—'}<small>${escapeHtml(front.flow_source || '')}</small></td>
      <td class="is-number">${calc.tractors}</td>
      <td class="is-number">${fertNumber(calc.yield_ha, 1)}${calc.reduced_yield ? '<small>÷ 3 (tratos)</small>' : ''}</td>
      <td class="is-number">${fertNumber(calc.volume_m3, 0)}</td>
      <td class="is-number">${calc.cycle_h !== null ? `${fertNumber(calc.cycle_h, 2)} h` : '—'}</td>
      <td class="is-number">${calc.interval_min !== null ? `${fertNumber(calc.interval_min, 0)} min` : '—'}</td>
      <td class="is-number is-strong">${calc.trucks_needed ?? '—'}</td>
      <td class="is-number">${calc.trucks}<small>${escapeHtml(fertEquipmentPrefixes(front.trucks).join(', '))}</small></td>
      <td>${fertBalanceHtml(calc.balance)}</td>
    </tr>`;
  }).join('');
  document.querySelector('#production-fert-empty').hidden = fertData.fronts.length > 0;
}

// ---------------------------------------------------------------------------
// O analista informa a etapa do CV. Raio e velocidades definem a duração prevista de cada etapa.
// ---------------------------------------------------------------------------
const FERT_CYCLE_STAGES = {
  loading: ['Carregando na base', 'is-loading'], loaded: ['Indo carregado', 'is-loaded'],
  waiting_unload: ['Aguardando descarregamento', 'is-waiting-unload'],
  unloading: ['Descarregando na frente', 'is-unloading'], empty: ['Voltando vazio', 'is-empty'],
  refueling: ['Abastecimento no posto', 'is-refueling']
};
const FERT_TRAVEL_STAGES = ['loaded', 'empty'];

function fertCycleStages() {
  return fertData?.cycle_stages || Object.entries(FERT_CYCLE_STAGES).map(([key, [name]]) => ({ key, name, phase: key }));
}

function fertSelectableCycleStages(currentStage) {
  const stages = fertCycleStages();
  const currentIsWaiting = stages.some(item => item.key === currentStage && item.phase === 'waiting_unload');
  const waiting = currentIsWaiting ? currentStage : 'waiting_unload';
  return stages.filter(item => item.phase !== 'waiting_unload' || item.key === waiting);
}

function fertStageColorClass(color) {
  return color && Object.hasOwn(fertData?.cycle_colors || {}, color) ? ` fert-color-${color}` : '';
}

// Etapas do ciclo da frente (horas), na ordem: base (carregamento), ida, frente (tempo auxiliar:
// descarregar e manobrar) e volta. Somadas dão o ciclo da planilha.
function fertCycleLegs(front, defaults) {
  if (front.radius_km === null || front.radius_km === undefined) return null;
  const value = key => (front.params[key] !== null && front.params[key] !== undefined ? Number(front.params[key]) : defaults[key]);
  const legs = { loading: value('load_h'), loaded: front.radius_km / value('speed_loaded'),
    unloading: value('aux_h'), empty: front.radius_km / value('speed_empty') };
  const cycle = legs.loading + legs.loaded + legs.unloading + legs.empty;
  return cycle > 0 ? { legs, cycle } : null;
}

// Etapa informada, minutos que faltam e atraso. Sem raio, a etapa ainda aparece na frente.
function fertCyclePositions(front, defaults, now = new Date(), equipmentById) {
  const plan = fertCycleLegs(front, defaults);
  const byId = equipmentById || new Map(fertData.equipment.map(item => [item.id, item]));
  const trucks = Array.from(new Set(front.trucks), id => byId.get(id)).filter(item => item?.working)
    .sort(compareFertPrefixes);
  const stages = new Map(fertCycleStages().map(item => [item.key, item]));
  const nowSeconds = now.getTime() / 1000;
  return { ...plan, trucks: trucks.map(truck => {
    const selected = stages.get(truck.cycle_stage) || stages.get('loading');
    const stage = selected.phase;
    const elapsed = truck.cycle_stage_at ? Math.max(0, (nowSeconds - truck.cycle_stage_at) / 3600) : 0;
    const estimate = front.cycle_estimates?.[stage];
    const length = estimate === undefined ? plan?.legs[stage] : estimate === null ? undefined : estimate / 3600;
    const checkAt = length !== undefined && truck.cycle_stage_at && Object.hasOwn(FERT_CYCLE_CHECKS, stage)
      ? (truck.cycle_check_at ?? truck.cycle_stage_at + length * 3600) : null;
    const left = checkAt !== null ? Math.round((checkAt - nowSeconds) / 60)
      : length === undefined ? null : Math.round((length - elapsed) * 60);
    const arrivalAt = stage === 'loaded' ? checkAt : null;
    const travelLength = arrivalAt === null ? length : (arrivalAt - truck.cycle_stage_at) / 3600;
    const progress = travelLength === undefined ? null : travelLength > 0 ? Math.min(1, elapsed / travelLength) : 1;
    return { truck, stage, stageKey: selected.key, progress, color: selected.color, stageName: selected.name, since: truck.cycle_stage_at || 0,
      arrivalAt, checkAt, minutesLeft: left === null ? null : Math.max(0, left), lateMinutes: truck.cycle_stage_at ? Math.max(0, -left) : 0 };
  }) };
}

function renderFertCycleCheck(lanes, now) {
  const modal = document.querySelector(`#${FERT_ARRIVAL_MODAL}`);
  if (!modal || fertArrivalSaving || document.visibilityState === 'hidden') return;
  const nowMs = now.getTime();
  const { unit, work_date: workDate, permissions } = fertData;
  const canConfirm = permissions.edit && workDate === saoPauloIsoDate(now)
    && document.querySelector('#production-fert-message')?.hidden !== false;
  const due = canConfirm ? lanes.flatMap(({ front, positions }) => (positions?.trucks || [])
    .filter(item => Number.isFinite(item.checkAt) && item.checkAt * 1000 <= nowMs
      && (item.stage !== 'loading' || !fertDispatchBlockReason(front)))
    .map(item => ({ item, front, unit, workDate,
      key: `${unit}/${workDate}/${front.service_front_id}/${item.truck.id}/${item.stage}/${item.since}/${item.checkAt}` }))) : [];

  if (fertArrival) {
    const stillDue = due.some(entry => entry.key === fertArrival.key);
    if (stillDue && !modal.hidden) return;
    if (!modal.hidden) closeModal(FERT_ARRIVAL_MODAL);
    else if (stillDue) fertArrivalSnoozed.set(fertArrival.key, nowMs + FERT_DISMISS_MS);
    fertArrival = null;
  }
  if (!due.length || document.querySelector('.modal-backdrop:not([hidden])')
      || document.querySelector('#production-fert-alloc-open')?.disabled) return;
  for (const [key, until] of fertArrivalSnoozed) {
    if (until <= nowMs) fertArrivalSnoozed.delete(key);
  }
  const next = due.filter(entry => !fertArrivalSnoozed.has(entry.key))
    .sort((a, b) => a.item.checkAt - b.item.checkAt)[0];
  if (!next) return;
  fertArrival = next;
  const { item, front } = next;
  const check = FERT_CYCLE_CHECKS[item.stage];
  const team = [front.name, front.sector && `Setor ${front.sector}`, front.farm].filter(Boolean).join(' · ');
  modal.querySelector('#production-fert-arrival-title').textContent = `O CV ${item.truck.prefix} ${check.question}`;
  modal.querySelector('#production-fert-arrival-context').textContent = `${team} · ${check.prediction} às ${fertTime(item.checkAt).slice(-5)}`;
  modal.querySelector('[data-fert-arrival-answer="confirm"]').textContent = check.yes;
  openModal(FERT_ARRIVAL_MODAL);
}

document.querySelector(`#${FERT_ARRIVAL_MODAL}`)?.addEventListener('click', async event => {
  const answer = event.target.closest('[data-fert-arrival-answer]');
  const reminder = fertArrival;
  if (!answer || !reminder || fertArrivalSaving) return;
  const { item, front, unit, workDate } = reminder;
  if (fertData?.unit !== unit || fertData.work_date !== workDate || !fertData.permissions.edit || workDate !== saoPauloIsoDate()) {
    fertArrival = null;
    closeModal(FERT_ARRIVAL_MODAL);
    return;
  }
  const postpone = answer.dataset.fertArrivalAnswer === 'later';
  fertArrivalSaving = true;
  const buttons = event.currentTarget.querySelectorAll('[data-fert-arrival-answer]');
  buttons.forEach(button => { button.disabled = true; });
  try {
    const result = await apiRequest('/api/production/fert/stage', { method: 'PUT', body: JSON.stringify({
      unit_code: unit, work_date: workDate, equipment_id: item.truck.id, stage: FERT_CYCLE_CHECKS[item.stage].next,
      cycle_check: { phase: item.stage, front_id: front.service_front_id, since: item.since,
        retry_at: item.truck.cycle_check_at ?? null, postpone },
    }) });
    if (fertArrival === reminder) {
      fertArrival = null;
      closeModal(FERT_ARRIVAL_MODAL);
    }
    if (postpone && result.retry_at) item.truck.cycle_check_at = result.retry_at;
    showToast(postpone && result.retry_at
      ? `CV ${item.truck.prefix} · nova previsão às ${fertTime(result.retry_at).slice(-5)}.`
      : `Etapa do CV ${item.truck.prefix} atualizada.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível atualizar a previsão.', true);
  } finally {
    if (fertData?.unit === unit) await loadFertOverview();
    fertArrivalSaving = false;
    buttons.forEach(button => { button.disabled = false; });
    if (fertData?.unit === unit) renderFertCycle();
  }
});

// Controle de envio da frente: último CV que saiu carregado e o próximo previsto (último + "saída a cada").
function fertDispatchBlockReason(front) {
  if (front.dispatch_stopped) return 'Bloqueio automático · equipamentos fora de operação';
  return front.dispatch_locked ? 'Envios bloqueados' : '';
}

function fertSendInfo(front, now = new Date()) {
  const blocked = fertDispatchBlockReason(front);
  if (blocked) return { text: blocked, tone: 'is-locked' };
  if (!front.last_sent_at) return { text: 'nenhum CV enviado hoje', tone: front.calc.balance < 0 ? 'is-late' : '' };
  const last = fertTime(front.last_sent_at).slice(-5);
  if (!front.next_send_at) return { text: `último envio ${last}`, tone: '' };
  const minutes = Math.round((front.next_send_at - now.getTime() / 1000) / 60);
  const at = fertTime(front.next_send_at).slice(-5);
  return minutes >= 0
    ? { text: `último envio ${last} · próximo às ${at} (em ${minutes} min)`, tone: minutes <= 5 ? 'is-soon' : '' }
    : { text: `último envio ${last} · próximo era às ${at} (atrasado ${-minutes} min)`, tone: 'is-late' };
}

// Receita A, B, C…: uma por recomendação de produtos diferente, na ordem das frentes. Frentes com
// a mesma receita trocam CVs entre si.
function fertRecipes() {
  const recipes = new Map();
  for (const front of fertData?.fronts || []) {
    const key = front.orders.recommendation_key;
    if (key && !recipes.has(key)) recipes.set(key, recipes.size);
  }
  return recipes;
}

function fertRecipeTag(front, recipes) {
  const key = front.orders.recommendation_key;
  if (!key) return '<span class="fert-recipe is-none" title="Sem recomendação de produtos na O.S.">Sem receita</span>';
  const index = recipes.get(key);
  return `<span class="fert-recipe is-r${index % 6}" title="${escapeHtml(front.orders.recommendation.join(' · '))}">Receita ${String.fromCharCode(65 + (index % 26))}</span>`;
}

// Viagens completas que o CV a gás faz com o tanque, no raio da frente (null: diesel ou sem dado).
function fertTripsFor(item, front) {
  if (item.fuel !== 'gas' || item.gas_level_pct === null || item.gas_level_pct === undefined || !front.gas_pct_per_trip) return null;
  return Math.floor(item.gas_level_pct / front.gas_pct_per_trip + 1e-9);
}

// Etapa do CV no ciclo e quanto falta: "Indo carregado · chega na frente em 12 min" (ou atrasado).
function fertStageText(item) {
  const label = item.stageName || FERT_CYCLE_STAGES[item.stage][0];
  if (!item.since) return `${label} · sem hora informada`;
  if (item.stage === 'refueling' || item.stage === 'waiting_unload') return label;
  if (item.minutesLeft === null) return `${label} · sem previsão`;
  if (item.lateMinutes > 0) {
    const late = { loaded: 'devia ter chegado na frente', empty: 'devia ter chegado na base', loading: 'devia ter saído da base' }[item.stage]
      || 'devia ter terminado';
    return `${label} · ${late} há ${item.lateMinutes} min`;
  }
  const left = `${item.minutesLeft} min`;
  const next = { loaded: `chega na frente em ${left}`, empty: `chega na base em ${left}`, loading: `sai da base em ${left}` }[item.stage]
    || `termina em ${left}`;
  return `${label} · ${next}`;
}

// Tratores da equipe no card da frente: clique abre a ficha para mudar a situação. Só os que estão
// operando ou disponíveis entram no rendimento (e nos CVs necessários).
function fertLaneTractorsHtml(front, editable, byId, atStation = '', outOfService = '') {
  const tractors = front.tractors.map(id => byId.get(id)).filter(Boolean);
  const chips = tractors.map(item => {
    const counts = item.working;
    return `<button type="button" class="fert-tractor${counts ? '' : ' is-off'}${item.in_maintenance ? ' is-maintenance' : ''}" data-fert-cv="${item.id}"
      title="Trator ${escapeHtml(item.prefix)} · ${escapeHtml(item.status_name)}${counts ? '' : ' (fora da conta)'}${editable ? ' · clique para mudar a situação' : ''}">
      ${escapeHtml(item.prefix)}${counts ? '' : `<small>${escapeHtml(item.status_name.toLocaleLowerCase('pt-BR'))}</small>`}</button>`;
  }).join('');
  return `<div class="fert-lane-team"><span>Tratores <b>${front.calc.tractors}</b>${tractors.length > front.calc.tractors ? ` de ${tractors.length}` : ''}</span>
    ${chips || '<em>nenhum trator: clique na frente para escolher</em>'}
    ${fertCvGroupHtml('CVs · Abastecimento no posto', atStation)}
    ${fertCvGroupHtml('CVs fora de operação', outOfService, ' is-off')}
  </div>`;
}

function fertCvGroupHtml(label, chips, tone = '') {
  return chips ? `<div class="fert-station${tone}"><span>${label}</span><div class="fert-stop-cvs">${chips}</div></div>` : '';
}

function fertInactiveCvHtml(item) {
  const label = `CV ${item.prefix} · ${item.status_name || 'Situação não informada'}`;
  return `<button type="button" class="fert-cv fert-cycle-cv ${item.working ? 'is-idle' : 'is-out-of-service'}" data-fert-cv="${item.id}"
    title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${escapeHtml(item.prefix)}</button>`;
}

function fertDispatchButton(front) {
  const action = front.dispatch_locked ? 'Retirar bloqueio manual' : 'Bloquear envios';
  const pressed = Boolean(front.dispatch_locked);
  const key = `${fertData.unit}/${front.service_front_id}`;
  const lock = pressed || front.dispatch_stopped;
  return `<button class="fert-front-lock${lock ? ' is-locked' : ''}" type="button" data-fert-front-lock="${front.service_front_id}"
    title="${action}" aria-label="${action} da ${escapeHtml(front.name)}" aria-pressed="${pressed}"${fertDispatchChanges.has(key) ? ' disabled' : ''}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
      <rect x="5" y="11" width="14" height="10" rx="2"/><path d="${lock ? 'M8 11V7a4 4 0 1 1 8 0v4' : 'M8 11V7a4 4 0 0 1 7.5-2'}"/>
    </svg></button>`;
}

async function toggleFertDispatch(button) {
  const overview = fertData;
  const front = overview?.fronts.find(item => item.service_front_id === Number(button.dataset.fertFrontLock));
  if (!front || !overview.permissions.edit || button.disabled) return;
  const { unit, work_date: workDate } = overview;
  const key = `${unit}/${front.service_front_id}`;
  if (fertDispatchChanges.has(key)) return;
  fertDispatchChanges.add(key);
  button.disabled = true;
  try {
    const { locked } = await apiRequest('/api/production/fert/front-lock', { method: 'PUT', body: JSON.stringify({
      unit_code: unit, work_date: workDate, service_front_id: front.service_front_id, locked: !front.dispatch_locked,
    }) });
    if (fertData?.unit === unit) {
      const current = fertData.fronts.find(item => item.service_front_id === front.service_front_id);
      if (current) current.dispatch_locked = locked;
      showToast(locked ? `Envios bloqueados para a ${front.name}.` : `Bloqueio manual retirado da ${front.name}.`);
      await loadFertOverview();
    }
  } catch (error) {
    showToast(error.message || 'Não foi possível alterar o bloqueio da frente.', true);
  } finally {
    fertDispatchChanges.delete(key);
    if (fertData?.unit === unit) renderFertCycle();
  }
}

function layoutFertTracks(box) {
  // Mede as faixas antes de ajustar as posições para evitar reler o layout a cada CV.
  const tracks = Array.from(box.querySelectorAll('.fert-track-positions:not(.is-unmeasured)'), track => ({
    track, width: track.parentElement.clientWidth,
    chips: Array.from(track.querySelectorAll('[data-cv-progress]'), element => ({ element, width: element.offsetWidth })),
  }));
  for (const { track, width, chips } of tracks) {
    if (width && chips.length) layoutFertTravelQueue(track, width, chips);
  }
}

function layoutFertTravelQueue(track, availableWidth, chips) {
  const gap = 8;
  const inset = 4;
  const returning = track.dataset.fertTravel === 'empty';
  let remaining = chips.reduce((sum, chip) => sum + chip.width, 0) + gap * (chips.length - 1);
  const width = Math.max(availableWidth, remaining + inset * 2);
  const ordered = chips.map(({ element, width: chipWidth }) => ({ element, chipWidth,
    progress: Number(element.dataset.cvProgress), departed: Number(element.dataset.cvDeparted),
  })).sort((a, b) => a.progress - b.progress || b.departed - a.departed);
  let nextLeft = inset;
  for (const { element, chipWidth, progress } of ordered) {
    const preferred = inset + progress * (width - chipWidth - inset * 2);
    const left = Math.min(width - inset - remaining, Math.max(nextLeft, preferred));
    element.style.left = `${returning ? width - left - chipWidth : left}px`;
    element.style.top = '4px';
    nextLeft = left + chipWidth + gap;
    remaining -= chipWidth + gap;
  }
  track.style.minWidth = `${width}px`;
  track.style.height = '32px';
}

function renderFertCycle() {
  const box = document.querySelector('#production-fert-cycle');
  if (!box || !fertData) return;
  const editable = fertData.permissions.edit;
  const recipes = fertRecipes();
  const byId = new Map(fertData.equipment.map(item => [item.id, item]));
  const now = new Date();
  const stages = fertCycleStages();
  const lanes = fertCycleLanes(now, byId);
  const frontIds = new Set(lanes.map(({ front }) => front.service_front_id));
  const assignedTrucks = new Map(lanes.flatMap(({ front }) => front.trucks.map(id => [id, front.service_front_id])));
  const outOfServiceByFront = new Map();
  const unassignedTrucks = [];
  for (const item of fertData.equipment) {
    if (item.kind !== 'truck') continue;
    const front = assignedTrucks.get(item.id);
    if (item.working && front !== undefined) continue;
    const parked = front ?? item.parked_front_id;
    if (!item.working && frontIds.has(parked)) {
      if (!outOfServiceByFront.has(parked)) outOfServiceByFront.set(parked, []);
      outOfServiceByFront.get(parked).push(item);
    } else {
      unassignedTrucks.push(item);
    }
  }
  const counts = new Map(stages.map(({ key }) => [key, 0]));
  for (const { positions } of lanes) {
    for (const { stageKey } of positions.trucks) counts.set(stageKey, counts.get(stageKey) + 1);
  }
  const scrollPositions = new Map(Array.from(box.querySelectorAll('[data-fert-track-scroll]'), viewport =>
    [viewport.dataset.fertTrackScroll, viewport.scrollLeft]));
  const chip = (item, front) => {
    const trips = fertTripsFor(item.truck, front);
    const low = trips !== null && trips < 1;
    const placement = item.progress !== null && FERT_TRAVEL_STAGES.includes(item.stage)
      ? ` data-cv-progress="${item.progress}" data-cv-stage="${item.stage}" data-cv-departed="${item.since}"` : '';
    return `<button type="button" class="fert-cv fert-cycle-cv ${FERT_CYCLE_STAGES[item.stage][1]}${fertStageColorClass(item.color)}${item.truck.fuel === 'gas' ? ' is-gas' : ''}${low ? ' is-gas-low' : ''}${item.lateMinutes ? ' is-late' : ''}" data-fert-cv="${item.truck.id}"${placement}
      title="CV ${escapeHtml(item.truck.prefix)} · ${escapeHtml(fertStageText(item).toLocaleLowerCase('pt-BR'))}${low ? ' · gás não completa 1 viagem' : ''}">${escapeHtml(item.truck.prefix)}</button>`;
  };
  const stageCards = stages.filter(({ key }) => counts.get(key) > 0).map(({ key, name, phase, color }) =>
    `<div class="fert-cycle-count ${FERT_CYCLE_STAGES[phase][1]}${fertStageColorClass(color)}"><i aria-hidden="true"></i><strong>${counts.get(key)}</strong><span>${escapeHtml(name)}</span></div>`).join('');
  box.innerHTML = `${stageCards ? `<div class="fert-cycle-counts" data-fert-track-scroll="${fertData.unit}/stages">${stageCards}</div>` : ''}
    <div class="fert-lanes">${fertCvGroupHtml('CVs sem frente', unassignedTrucks.map(fertInactiveCvHtml).join(''), ' is-unassigned')}
    ${lanes.map(({ front, positions }) => {
      const calc = front.calc;
      const missing = [!front.base && 'a base', front.radius_km === null && 'o raio', front.flow_m3_ha === null && 'a vazão',
        front.orders.missing_order && `a O.S. (${front.orders.missing_order} não está aberta)`].filter(Boolean);
      const tone = calc.balance === null ? '' : calc.balance < 0 ? ' is-short' : calc.balance > 0 ? ' is-over' : ' is-ok';
      const chipsAt = stage => positions.trucks.filter(item => item.stage === stage).map(item => chip(item, front)).join('');
      const atStation = chipsAt('refueling');
      const outOfService = (outOfServiceByFront.get(front.service_front_id) || []).map(fertInactiveCvHtml).join('');
      const waitingUnload = chipsAt('waiting_unload');
      // Topo da frente: nome e receita; logo abaixo rota, ciclo e a necessidade de CVs.
      const head = `<header class="fert-lane-head">
          <div class="fert-lane-name"><strong>${escapeHtml(front.name)}</strong>${fertRecipeTag(front, recipes)}${fertBalanceHtml(calc.balance)}${editable ? fertDispatchButton(front) : ''}</div>
          <div class="fert-lane-title">
            <span>${escapeHtml(front.base || 'sem base')} → setor ${escapeHtml(front.sector || '—')}${front.radius_km !== null ? ` · ${fertNumber(front.radius_km, 1)} km` : ''}</span>
            ${calc.cycle_h !== null ? `<span>ciclo ${fertNumber(calc.cycle_h, 2)} h · saída a cada ${calc.interval_min !== null ? `${fertNumber(calc.interval_min, 0)} min` : '—'}</span>` : ''}
            <span class="fert-lane-need">necessidade <b>${calc.trucks_needed ?? '—'}</b> CVs · alocados <b>${calc.trucks}</b></span>
            ${(() => { const send = fertSendInfo(front, now); return `<span class="fert-lane-send ${send.tone}">${escapeHtml(send.text)}</span>`; })()}</div>
          ${fertLaneTractorsHtml(front, editable, byId, atStation, outOfService)}
        </header>
        ${missing.length ? `<p class="fert-col-warn">Falta ${escapeHtml(missing.join(', '))}: clique na frente para ${editable ? 'configurar' : 'ver'}.</p>` : ''}`;
      const open = `data-fert-front-open="${front.service_front_id}" tabindex="0" title="Clique para ver os detalhes da ${escapeHtml(front.name)}"`;
      const tracks = FERT_TRAVEL_STAGES.map(stage => `<div class="fert-track ${stage === 'loaded' ? 'is-go' : 'is-back'}">
        <span class="fert-track-label">${stage === 'loaded' ? 'Indo carregado →' : '← Voltando vazio'}</span>
        <div class="fert-track-viewport" data-fert-track-scroll="${fertData.unit}/${front.service_front_id}/${stage}"><div class="fert-track-positions${positions.legs ? '' : ' is-unmeasured'}" data-fert-travel="${stage}">${chipsAt(stage)}</div></div>
      </div>`).join('');
      return `<article class="fert-lane${tone}" ${open}>${head}
        <div class="fert-route" aria-label="Rota dos CVs">
          <div class="fert-stop is-base"><small>Base · carregando</small><b>${escapeHtml(front.base || '—')}</b><div class="fert-stop-cvs">${chipsAt('loading') || '<em>—</em>'}</div></div>
          <div class="fert-road">${tracks}</div>
          <div class="fert-stop is-front"><small>Frente · descarregando</small><b>Setor ${escapeHtml(front.sector || '—')}</b><div class="fert-stop-cvs">${chipsAt('unloading') || '<em>—</em>'}</div>
            ${waitingUnload ? `<div class="fert-unload-queue"><small>Aguardando descarregamento</small><div class="fert-stop-cvs">${waitingUnload}</div></div>` : ''}</div>
        </div></article>`;
    }).join('') || '<p class="production-empty">Nenhuma frente de fertirrigação na Posição de Campo desta unidade.</p>'}</div>`;
  layoutFertTracks(box);
  for (const viewport of box.querySelectorAll('[data-fert-track-scroll]')) {
    const scroll = scrollPositions.get(viewport.dataset.fertTrackScroll);
    if (scroll) viewport.scrollLeft = scroll;
  }
  renderFertCycleCheck(lanes, now);
}

function fertCycleLanes(now, byId = new Map(fertData.equipment.map(item => [item.id, item]))) {
  return fertData.fronts.map(front => ({ front, positions: fertCyclePositions(front, fertData.defaults, now, byId) }));
}

function renderFertOverview() {
  if (!fertData || !document.querySelector('#production-fert-body')) return;
  renderFertKpis();
  const allocButton = document.querySelector('#production-fert-alloc-open');
  if (allocButton) allocButton.hidden = !fertData.permissions.edit;
  renderFertCycle();
  if (document.querySelector('#production-fert-fronts-modal')?.hidden === false) renderFertFronts();
  if (document.querySelector('#production-fert-week-view-modal')?.hidden === false) renderFertWeek();
}

function showFertMessage(message) {
  const box = document.querySelector('#production-fert-message');
  if (!box) return;
  box.textContent = message;
  box.hidden = !message;
  for (const selector of ['#production-fert-kpis', '#production-fert-views']) {
    const element = document.querySelector(selector);
    if (element) element.hidden = Boolean(message);
  }
}

async function loadFertOverview() {
  if (!fertPageActive()) return;
  const unit = currentProductionUnit();
  const seq = ++fertLoadSeq;
  if (fertData && fertData.unit !== unit) {
    fertData = null;
    fertArrival = null;
    document.querySelectorAll('.modal-backdrop[id^="production-fert-"]:not([hidden])').forEach(modal => closeModal(modal.id));
  }
  if (!FERT_UNITS.includes(unit)) {
    fertData = null;
    fertOverviewLoading = false;
    showFertMessage('A fertirrigação está disponível para o Polo SP: escolha PPT ou NRD no menu de unidades.');
    return;
  }
  fertOverviewLoading = true;
  try {
    const data = await apiRequest(`/api/production/fert?unit=${encodeURIComponent(unit)}&date=${encodeURIComponent(saoPauloIsoDate())}`);
    if (seq !== fertLoadSeq) return;
    fertData = data;
    showFertMessage('');
    renderFertOverview();
    if (!document.querySelector('#production-fert-fleet-modal')?.hidden) renderFertFleet();
    return true;
  } catch (error) {
    if (seq !== fertLoadSeq) return;
    console.error(error);
    showFertMessage(error.message || 'Não foi possível carregar a fertirrigação.');
  } finally {
    if (seq === fertLoadSeq) fertOverviewLoading = false;
  }
}

async function syncFertCycle() {
  const view = fertData;
  if (!view || !Number.isInteger(view.cycle_revision) || document.visibilityState === 'hidden'
      || fertCycleSyncing || fertArrivalSaving || fertOverviewLoading || view.work_date !== saoPauloIsoDate()) return;
  fertCycleSyncing = true;
  try {
    const query = new URLSearchParams({ unit: view.unit, date: view.work_date });
    const { revision } = await apiRequest(`/api/production/fert/cycle-revision?${query}`, { cache: 'no-store' });
    if (view !== fertData || fertOverviewLoading || fertArrivalSaving || document.visibilityState === 'hidden') return;
    if (revision !== view.cycle_revision) {
      await loadFertOverview();
    } else {
      const now = new Date();
      renderFertCycleCheck(fertCycleLanes(now), now);
    }
  } catch (error) {
    console.warn('Não foi possível sincronizar o ciclo da fertirrigação.', error);
  } finally {
    fertCycleSyncing = false;
  }
}

// Abrir o plano da frente pela tabela e pelo ciclo.
document.querySelector('#production-fert-body')?.addEventListener('click', event => {
  const row = event.target.closest('[data-fert-front]');
  if (row) openFertPlan(Number(row.dataset.fertFront));
});
document.querySelector('#production-fert-body')?.addEventListener('keydown', event => {
  if (!['Enter', ' '].includes(event.key) || !event.target.matches?.('[data-fert-front]')) return;
  event.preventDefault();
  openFertPlan(Number(event.target.dataset.fertFront));
});
document.querySelector('#production-fert-cycle')?.addEventListener('click', event => {
  const lock = event.target.closest('[data-fert-front-lock]');
  if (lock) return toggleFertDispatch(lock);
  const cv = event.target.closest('[data-fert-cv]');
  if (cv) return openFertCv(Number(cv.dataset.fertCv));
  const lane = event.target.closest('[data-fert-front-open]');
  if (lane) openFertPlan(Number(lane.dataset.fertFrontOpen));
});
document.querySelector('#production-fert-cycle')?.addEventListener('keydown', event => {
  if (!['Enter', ' '].includes(event.key) || !event.target.matches?.('[data-fert-front-open]')) return;
  event.preventDefault();
  openFertPlan(Number(event.target.dataset.fertFrontOpen));
});

if (fertPageActive()) {
  const cycle = document.querySelector('#production-fert-cycle');
  if (cycle && typeof ResizeObserver === 'function') {
    let lastWidth;
    new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      if (width === lastWidth) return;
      lastWidth = width;
      layoutFertTracks(cycle);
    }).observe(cycle);
  }
  document.addEventListener('production-page-ready', () => {
    loadFertOverview();
    document.addEventListener('report-unit-change', () => window.setTimeout(loadFertOverview, 0));
  }, { once: true });
  function tickFertCycle() {
    if (!fertData || document.visibilityState === 'hidden') return;
    renderFertCycle();
    if (fertData.work_date !== saoPauloIsoDate() && !document.querySelector('.modal-backdrop:not([hidden])')) loadFertOverview();
  }
  document.addEventListener('visibilitychange', () => {
    tickFertCycle();
    syncFertCycle();
  });
  globalThis.setInterval?.(tickFertCycle, 60000);
  globalThis.setInterval?.(syncFertCycle, FERT_CYCLE_POLL_MS);
}
