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
const FERT_EVENT_LABELS = { allocate: 'Alocado', move: 'Troca de frente', release: 'Saiu da frente', status: 'Situação', gas: 'Gás',
  create: 'Cadastro', delete: 'Exclusão', dispatch: 'Saiu carregado', stage: 'Etapa' };
let fertData = null;
let fertEditing = null;
let fertLoadSeq = 0;
let fertFleetKind = 'truck';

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
  return `<span class="fert-status is-${escapeHtml(item.status_group || 'waiting')}">${escapeHtml(item.status_name || item.status || '—')}</span>`;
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

function renderFertEvents() {
  const box = document.querySelector('#production-fert-events');
  if (!box) return;
  const events = fertData.events;
  box.innerHTML = `<header class="catalog-section-header"><div><h2>Movimentações do dia</h2>
      <p class="fert-meta">Alocações, trocas de frente e mudanças de situação, com quem fez.</p></div></header>
    ${events.length ? `<ol class="fert-events">${events.map(event => `<li>
      <time>${escapeHtml(fertTime(event.created_at).slice(-5))}</time>
      <strong>${escapeHtml(event.kind === 'truck' ? 'CV' : event.kind === 'tractor' ? 'Trator' : '')} ${escapeHtml(event.prefix)}</strong>
      <span class="fert-event-type is-${escapeHtml(event.action)}">${escapeHtml(FERT_EVENT_LABELS[event.action] || event.action)}</span>
      <span>${escapeHtml(event.detail)}</span><small>${escapeHtml(event.user)}</small></li>`).join('')}</ol>`
    : '<p class="production-empty">Nenhuma movimentação hoje.</p>'}`;
}

// ---------------------------------------------------------------------------
// Ciclo dos CVs: cada frente vira uma "estrada" base → frente. A etapa de cada CV é a que o analista
// informa (a alocação já põe "indo carregado"; na ficha muda para descarregando, voltando vazio e
// carregando), com a hora. O avanço na estrada é o tempo desde a mudança ÷ o tempo da etapa pelo raio
// e velocidades da frente; passou do tempo, o CV aparece atrasado.
// ---------------------------------------------------------------------------
const FERT_CYCLE_STAGES = {
  loading: ['Carregando na base', 'is-loading'], loaded: ['Indo carregado', 'is-loaded'],
  unloading: ['Descarregando na frente', 'is-unloading'], empty: ['Voltando vazio', 'is-empty']
};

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

// Onde está cada CV agora: etapa informada, avanço na etapa (0–1), minutos que faltam e atraso.
// CV na frente sem etapa (alocado antes desta versão) fica "carregando na base".
function fertCyclePositions(front, defaults, now = new Date()) {
  const plan = fertCycleLegs(front, defaults);
  if (!plan) return null;
  const trucks = fertData.equipment.filter(item => front.trucks.includes(item.id) && item.working)
    .sort((a, b) => a.prefix.localeCompare(b.prefix, 'pt-BR', { numeric: true }));
  const nowSeconds = now.getTime() / 1000;
  return { ...plan, trucks: trucks.map(truck => {
    const stage = FERT_CYCLE_STAGES[truck.cycle_stage] ? truck.cycle_stage : 'loading';
    const elapsed = truck.cycle_stage_at ? Math.max(0, (nowSeconds - truck.cycle_stage_at) / 3600) : 0;
    const length = plan.legs[stage] || 0;
    const left = Math.round((length - elapsed) * 60);
    return { truck, stage, since: truck.cycle_stage_at || 0, progress: length > 0 ? Math.min(1, elapsed / length) : 1,
      minutesLeft: Math.max(0, left), lateMinutes: truck.cycle_stage_at ? Math.max(0, -left) : 0 };
  }) };
}

// Controle de envio da frente: último CV que saiu carregado e o próximo previsto (último + "saída a cada").
function fertSendInfo(front, now = new Date()) {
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
  const label = FERT_CYCLE_STAGES[item.stage][0];
  if (!item.since) return `${label} · sem hora informada`;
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
function fertLaneTractorsHtml(front, editable) {
  const byId = new Map(fertData.equipment.map(item => [item.id, item]));
  const tractors = front.tractors.map(id => byId.get(id)).filter(Boolean);
  const chips = tractors.map(item => {
    const counts = item.working;
    return `<button type="button" class="fert-tractor${counts ? '' : ' is-off'}" data-fert-cv="${item.id}"
      title="Trator ${escapeHtml(item.prefix)} · ${escapeHtml(item.status_name)}${counts ? '' : ' (fora da conta)'}${editable ? ' · clique para mudar a situação' : ''}">
      ${escapeHtml(item.prefix)}${counts ? '' : `<small>${escapeHtml(item.status_name.toLocaleLowerCase('pt-BR'))}</small>`}</button>`;
  }).join('');
  return `<div class="fert-lane-team"><span>Tratores <b>${front.calc.tractors}</b>${tractors.length > front.calc.tractors ? ` de ${tractors.length}` : ''}</span>
    ${chips || '<em>nenhum trator: clique na frente para escolher</em>'}</div>`;
}

function renderFertCycle() {
  const box = document.querySelector('#production-fert-cycle');
  if (!box || !fertData) return;
  const editable = fertData.permissions.edit;
  const recipes = fertRecipes();
  const lanes = fertData.fronts.map(front => ({ front, positions: fertCyclePositions(front, fertData.defaults) }));
  const counts = { loading: 0, loaded: 0, unloading: 0, empty: 0 };
  lanes.forEach(({ positions }) => positions?.trucks.forEach(item => { counts[item.stage] += 1; }));
  const chip = (item, front, where) => {
    const trips = fertTripsFor(item.truck, front);
    const low = trips !== null && trips < 1;
    return `<span class="fert-cv ${FERT_CYCLE_STAGES[item.stage][1]}${item.truck.fuel === 'gas' ? ' is-gas' : ''}${low ? ' is-gas-low' : ''}${item.lateMinutes ? ' is-late' : ''}" data-fert-cv="${item.truck.id}" data-cv-progress="${where === 'road' ? item.progress : ''}"
      data-cv-stage="${item.stage}" title="CV ${escapeHtml(item.truck.prefix)} · ${escapeHtml(fertStageText(item).toLocaleLowerCase('pt-BR'))}${low ? ' · gás não completa 1 viagem' : ''}">${escapeHtml(item.truck.prefix)}</span>`;
  };
  box.innerHTML = `<div class="fert-cycle-counts">${Object.entries(FERT_CYCLE_STAGES).map(([stage, [label, tone]]) =>
      `<div class="fert-cycle-count ${tone}"><i aria-hidden="true"></i><strong>${counts[stage]}</strong><span>${escapeHtml(label)}</span></div>`).join('')}</div>
    <div class="fert-lanes">${lanes.map(({ front, positions }) => {
      const calc = front.calc;
      const missing = [!front.base && 'a base', front.radius_km === null && 'o raio', front.flow_m3_ha === null && 'a vazão',
        front.orders.missing_order && `a O.S. (${front.orders.missing_order} não está aberta)`].filter(Boolean);
      const tone = calc.balance === null ? '' : calc.balance < 0 ? ' is-short' : calc.balance > 0 ? ' is-over' : ' is-ok';
      // Topo da frente: nome e receita; logo abaixo rota, ciclo e a necessidade de CVs.
      const head = `<header class="fert-lane-head">
          <div class="fert-lane-name"><strong>${escapeHtml(front.name)}</strong>${fertRecipeTag(front, recipes)}${fertBalanceHtml(calc.balance)}</div>
          <div class="fert-lane-title">
            <span>${escapeHtml(front.base || 'sem base')} → setor ${escapeHtml(front.sector || '—')}${front.radius_km !== null ? ` · ${fertNumber(front.radius_km, 1)} km` : ''}</span>
            ${calc.cycle_h !== null ? `<span>ciclo ${fertNumber(calc.cycle_h, 2)} h · saída a cada ${calc.interval_min !== null ? `${fertNumber(calc.interval_min, 0)} min` : '—'}</span>` : ''}
            <span class="fert-lane-need">necessidade <b>${calc.trucks_needed ?? '—'}</b> CVs · alocados <b>${calc.trucks}</b></span>
            ${(() => { const send = fertSendInfo(front); return `<span class="fert-lane-send ${send.tone}">${escapeHtml(send.text)}</span>`; })()}</div>
          ${fertLaneTractorsHtml(front, editable)}
        </header>
        ${missing.length ? `<p class="fert-col-warn">Falta ${escapeHtml(missing.join(', '))}: clique na frente para ${editable ? 'configurar' : 'ver'}.</p>` : ''}`;
      const open = `data-fert-front-open="${front.service_front_id}" tabindex="0" title="Clique para ver os detalhes da ${escapeHtml(front.name)}"`;
      if (!positions) return `<article class="fert-lane is-pending${tone}" ${open}>${head}</article>`;
      const at = stage => positions.trucks.filter(item => item.stage === stage);
      return `<article class="fert-lane${tone}" ${open}>${head}
        <div class="fert-route">
          <div class="fert-stop is-base"><small>Base · carregando</small><b>${escapeHtml(front.base || '—')}</b><div class="fert-stop-cvs">${at('loading').map(item => chip(item, front, 'stop')).join('') || '<em>—</em>'}</div></div>
          <div class="fert-road">
            <div class="fert-track is-go"><span class="fert-track-label">indo carregado →</span>${at('loaded').map(item => chip(item, front, 'road')).join('')}</div>
            <div class="fert-track is-back"><span class="fert-track-label">← voltando vazio</span>${at('empty').map(item => chip(item, front, 'road')).join('')}</div>
          </div>
          <div class="fert-stop is-front"><small>Frente · descarregando</small><b>Setor ${escapeHtml(front.sector || '—')}</b><div class="fert-stop-cvs">${at('unloading').map(item => chip(item, front, 'stop')).join('') || '<em>—</em>'}</div></div>
        </div>
      </article>`;
    }).join('') || '<p class="production-empty">Nenhuma frente de fertirrigação na Posição de Campo desta unidade.</p>'}</div>`;
  // A CSP bloqueia "style" no HTML: a posição de cada CV na estrada é aplicada aqui.
  box.querySelectorAll('[data-cv-progress]').forEach(element => {
    if (element.dataset.cvProgress === '') return;
    const progress = Number(element.dataset.cvProgress);
    const percent = element.dataset.cvStage === 'empty' ? 100 - progress * 100 : progress * 100;
    element.style.left = `calc(${Math.min(96, Math.max(4, percent))}% - 18px)`;
  });
}

function renderFertOverview() {
  if (!fertData || !document.querySelector('#production-fert-body')) return;
  renderFertKpis();
  const allocButton = document.querySelector('#production-fert-alloc-open');
  if (allocButton) allocButton.hidden = !fertData.permissions.edit;
  renderFertCycle();
  renderFertFronts();
  renderFertWeek();
  renderFertBoard();
  renderFertEvents();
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
  if (!FERT_UNITS.includes(unit)) {
    fertData = null;
    showFertMessage('A fertirrigação está disponível para o Polo SP: escolha PPT ou NRD no menu de unidades.');
    return;
  }
  try {
    const data = await apiRequest(`/api/production/fert?unit=${encodeURIComponent(unit)}&date=${encodeURIComponent(saoPauloIsoDate())}`);
    if (seq !== fertLoadSeq) return;
    fertData = data;
    showFertMessage('');
    renderFertOverview();
    if (!document.querySelector('#production-fert-fleet-modal')?.hidden) renderFertFleet();
  } catch (error) {
    if (seq !== fertLoadSeq) return;
    console.error(error);
    showFertMessage(error.message || 'Não foi possível carregar a fertirrigação.');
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

document.addEventListener('report-unit-change', () => {
  if (fertPageActive()) window.setTimeout(loadFertOverview, 0);
});
if (fertPageActive()) {
  loadFertOverview();
  // O ciclo anda com o relógio: redesenha a cada minuto só na tela (sem consultar o servidor).
  globalThis.setInterval?.(() => { if (fertData && document.visibilityState !== 'hidden') renderFertCycle(); }, 60000);
}
