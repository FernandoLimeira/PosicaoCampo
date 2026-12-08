// Prévia do plano da fertirrigação (popup): a conta em JS é a mesma do servidor e da planilha
// "Logística Fertirrigação - NRD-2026" (frentes FT.54, FT.56, FT.57 e FT.59).
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadScripts } = require('./page_scripts.js');

const context = vm.createContext({
  console, location: { pathname: '/producao' }, window: { setTimeout },
  document: { querySelector: () => null, addEventListener() {} }
});
loadScripts(context, ['core/format.js', 'producao/production-fert.js']);

const defaults = { hours: 3.7, ha_per_hour: 6.19, capacity_m3: 53, speed_loaded: 29.7, speed_empty: 35.4,
  aux_h: 0.8, load_h: 0.3 };
const fronts = {
  'FT.54': [{ tractors: 3, trucks: 2, flow: 35, radius: 42, params: {} }, [68.709, 1.8905778301886798, 3.7005820921075152, 7]],
  'FT.56': [{ tractors: 2, trucks: 4, flow: 30, radius: 49.8, params: {} }, [45.806, 1.0803301886792454, 4.183547337784626, 5]],
  'FT.57': [{ tractors: 3, trucks: 8, flow: 30, radius: 44.2, params: { speed_loaded: 29.4 } }, [68.709, 1.6204952830188681, 3.8519889311656863, 7]],
  'FT.59': [{ tractors: 2, trucks: 3, flow: 30, radius: 48.1, params: {} }, [45.806, 1.0803301886792454, 4.0782856816755118, 5]]
};
const close = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} ≠ ${expected}`);
for (const [name, [input, [yieldHa, cvHour, cycle, needed]]] of Object.entries(fronts)) {
  const calc = context.fertCalculate(input, defaults);
  close(calc.yieldHa, yieldHa, `${name} rendimento`);
  close(calc.cvHour, cvHour, `${name} CV/h`);
  close(calc.cycle, cycle, `${name} ciclo`);
  assert.equal(calc.needed, needed, `${name} CVs`);
}
// Tratos de rua-mãe: rendimento ÷ 3. Sem vazão ou raio, não há CVs calculados.
close(context.fertCalculate({ tractors: 3, trucks: 0, flow: 35, radius: 42, tratos: 'TRATOS RUA MÃE' }, defaults).yieldHa, 68.709 / 3, 'rua-mãe');
assert.equal(context.fertCalculate({ tractors: 3, trucks: 1, flow: null, radius: 42 }, defaults).needed, null);
assert.match(context.fertBalanceHtml(-2), /faltam 2/);
assert.match(context.fertBalanceHtml(0), /is-ok/);
// Ciclo dos CVs: etapa informada com a hora. FT.54 (raio 42 km): ida carregado 42/29,7 h. O 612 saiu
// carregado há 30 min (ainda indo); o 615 está "voltando vazio" há 2 h (passou do tempo: atrasado); o 618
// não tem etapa (fica carregando na base); o 621 parado fica fora.
const now = new Date('2026-11-27T15:00:00Z');
const at = minutesAgo => now.getTime() / 1000 - minutesAgo * 60;
vm.runInContext(`fertData = { equipment: [
  { id: 1, prefix: '612', working: true, cycle_stage: 'loaded', cycle_stage_at: ${at(30)} },
  { id: 2, prefix: '615', working: true, cycle_stage: 'empty', cycle_stage_at: ${at(120)} },
  { id: 4, prefix: '618', working: true, cycle_stage: '', cycle_stage_at: 0 },
  { id: 3, prefix: '621', working: false, cycle_stage: 'loaded', cycle_stage_at: ${at(5)} }] };`, context);
const front = { radius_km: 42, trucks: [1, 2, 3, 4], params: {} };
const cycle = context.fertCyclePositions(front, defaults, now);
close(cycle.cycle, 3.7005820921075152, 'ciclo da estrada = ciclo da planilha');
assert.equal(cycle.trucks.map(item => `${item.truck.prefix}:${item.stage}`).join(','), '612:loaded,615:empty,618:loading');
close(cycle.trucks[0].arrivalAt, at(30) + 42 / 29.7 * 3600, 'previsão de chegada do 612');
assert.equal(cycle.trucks[0].minutesLeft, Math.round((42 / 29.7 - 0.5) * 60));
assert.equal(cycle.trucks[1].lateMinutes, Math.round((2 - 42 / 35.4) * 60));
assert.match(context.fertStageText(cycle.trucks[1]), /devia ter chegado na base há/);
assert.equal(context.fertStageText(cycle.trucks[2]), 'Carregando na base · sem hora informada');
vm.runInContext(`fertData.cycle_stages = [...fertCycleStages(), { key: 'operation-1', phase: 'loaded', name: 'Conferência da carga' }];
  fertData.equipment[0].cycle_stage = 'operation-1';`, context);
const customStage = context.fertCyclePositions(front, defaults, now).trucks[0];
assert.equal(customStage.stage, 'loaded');
assert.match(context.fertStageText(customStage), /^Conferência da carga · chega na frente/);
close(customStage.arrivalAt, cycle.trucks[0].arrivalAt, 'operação mantém a previsão da fase de ida');
const noRadius = context.fertCyclePositions({ ...front, radius_km: null }, defaults, now).trucks[0];
assert.equal(noRadius.arrivalAt, null);
assert.match(context.fertStageText(noRadius), /sem previsão/);
// Controle de envio: próximo = último envio + "saída a cada".
const sendFront = minutes => ({ calc: { balance: -2 }, last_sent_at: at(40), next_send_at: at(40) + minutes * 60 });
assert.match(context.fertSendInfo(sendFront(50), now).text, /em 10 min/);
assert.equal(context.fertSendInfo(sendFront(30), now).tone, 'is-late');
assert.equal(context.fertSendInfo({ calc: { balance: -1 }, last_sent_at: null, next_send_at: null }, now).text, 'nenhum CV enviado hoje');
console.log('OK: prévia da fertirrigação igual à planilha.');

test('mantém a rota, destaca o posto e exibe apenas cards de etapas com CVs', async () => {
  const box = { addEventListener() {}, querySelectorAll: () => [] };
  const ctx = vm.createContext({ document: { querySelector: selector => selector === '#production-fert-cycle' ? box : null },
    showToast() {} });
  loadScripts(ctx, ['core/format.js', 'producao/production-fert.js']);
  ctx.overview = {
    unit: 'NRD', work_date: '2026-11-27', permissions: { edit: true }, defaults,
    fronts: [{ service_front_id: 54, name: 'FT.54', tractors: [9], trucks: [1, 2, 3, 4, 5, 6, 7, 8],
      radius_km: 30, params: {}, orders: {}, calc: { tractors: 1, trucks: 8, cycle_h: null }, dispatch_stopped: false }],
    cycle_colors: { violet: 'Roxo' },
    cycle_stages: [...ctx.fertCycleStages(), { key: 'operation-1', name: 'Conferência da carga', phase: 'loaded', color: 'violet' }],
    equipment: ['loaded', 'loaded', 'empty', 'refueling', 'operation-1', 'loading', 'unloading', 'waiting_unload'].map((cycle_stage, index) => ({
      id: index + 1, prefix: String(612 + index), kind: 'truck', working: true, cycle_stage, cycle_stage_at: at(30) })),
  };
  ctx.overview.equipment.push({ id: 9, kind: 'tractor', working: true, prefix: '4280', status_name: 'Em atividade' });
  ctx.overview.equipment.push(
    { id: 10, kind: 'truck', working: false, prefix: '621', status_name: 'Parado', parked_front_id: 54 },
    { id: 11, kind: 'truck', working: false, prefix: '623', status_name: 'Manutenção' },
    { id: 12, kind: 'truck', working: true, prefix: '624', status_name: 'Aguardando atividade' },
  );
  vm.runInContext('fertData = overview;', ctx);
  ctx.renderFertCycle();
  assert.match(box.innerHTML, /aria-pressed="false"/);
  assert.match(box.innerHTML, /fert-track is-go[^]*data-fert-cv="1"[^]*data-fert-cv="2"[^]*fert-color-violet[^]*data-fert-cv="5"[^]*fert-track is-back[^]*data-fert-cv="3"/);
  assert.match(box.innerHTML, /<strong>2<\/strong><span>Indo carregado/);
  assert.match(box.innerHTML, /<strong>1<\/strong><span>Voltando vazio/);
  assert.match(box.innerHTML, /fert-cycle-count is-loaded fert-color-violet[^]*<strong>1<\/strong><span>Conferência da carga/);
  assert.match(box.innerHTML, /<strong>1<\/strong><span>Abastecimento no posto/);
  assert.match(box.innerHTML, /class="fert-lane-team"><span>Tratores <b>1<\/b><\/span>\s*<button[^]*?data-fert-cv="9"[^]*?<\/button>\s*<div class="fert-station"><span>CVs · Abastecimento no posto<\/span>[^]*?data-fert-cv="4"/);
  assert.match(box.innerHTML, /CVs sem frente[^]*?data-fert-cv="11"[^]*?data-fert-cv="12"/);
  assert.match(box.innerHTML, /fert-lane-team[^]*?data-fert-cv="4"[^]*?CVs fora de operação[^]*?data-fert-cv="10"[^]*?<\/header>/);
  assert.equal((box.innerHTML.match(/data-fert-cv="10"/g) || []).length, 1);
  assert.match(box.innerHTML, /fert-stop is-base[^]*data-fert-cv="6"[^]*fert-road[^]*fert-stop is-front[^]*data-fert-cv="7"/);
  assert.match(box.innerHTML, /fert-unload-queue[^]*?is-waiting-unload[^]*?data-fert-cv="8"/);
  assert.doesNotMatch(box.innerHTML, /<small>Aguardando descarregamento<\/small>/);
  ctx.overview.equipment[3].cycle_stage = 'loading';
  ctx.overview.equipment[4].cycle_stage = 'loaded';
  ctx.renderFertCycle();
  assert.doesNotMatch(box.innerHTML, /fert-cycle-count is-refueling|fert-cycle-count is-loaded fert-color-violet/);
  assert.doesNotMatch(box.innerHTML, /class="fert-station"/);
  assert.match(box.innerHTML, /<strong>3<\/strong><span>Indo carregado/);
  ctx.overview.equipment.forEach(item => { item.working = false; });
  ctx.renderFertCycle();
  assert.doesNotMatch(box.innerHTML, /class="fert-cycle-counts"/);
  assert.match(box.innerHTML, /class="fert-route"/);
  const button = { dataset: { fertFrontLock: '54' } };
  ctx.apiRequest = async (path, request) => {
    assert.equal(path, '/api/production/fert/front-lock');
    const data = JSON.parse(request.body);
    assert.deepEqual(data, { unit_code: 'NRD', work_date: '2026-11-27', service_front_id: 54, locked: true });
    return { locked: true };
  };
  ctx.loadFertOverview = async () => {};
  await ctx.toggleFertDispatch(button);
  assert.match(box.innerHTML, /aria-pressed="true"/);
  assert.match(box.innerHTML, /Envios bloqueados/);
  Object.assign(ctx.overview.fronts[0], { dispatch_locked: false, dispatch_stopped: true });
  ctx.renderFertCycle();
  assert.match(box.innerHTML, /Bloqueio automático/);
});

test('CVs avançam em fila na mesma faixa nos dois sentidos', () => {
  const chip = (stage, departed) => ({ dataset: { cvProgress: '0.25', cvStage: stage, cvDeparted: departed }, offsetWidth: 40, style: {} });
  const outgoing = [chip('loaded', '1'), chip('loaded', '2')];
  const returning = [chip('empty', '1'), chip('empty', '2')];
  const tracks = [outgoing, returning].map(chips => ({ dataset: { fertTravel: chips[0].dataset.cvStage },
    parentElement: { clientWidth: 240 }, style: {}, querySelectorAll: () => chips }));
  const box = { querySelectorAll: () => tracks };
  context.layoutFertTracks(box);
  assert.equal(outgoing[0].style.left, '100px');
  assert.equal(outgoing[1].style.left, '52px');
  assert.equal(outgoing[0].style.top, outgoing[1].style.top);
  assert.equal(returning[0].style.left, '100px');
  assert.equal(returning[1].style.left, '148px');
  assert.equal(returning[0].style.top, returning[1].style.top);
  outgoing.forEach(item => { item.dataset.cvProgress = '0.5'; });
  returning.forEach(item => { item.dataset.cvProgress = '0.5'; });
  context.layoutFertTracks(box);
  assert.equal(outgoing[0].style.left, '148px');
  assert.equal(outgoing[1].style.left, '100px');
  assert.equal(returning[0].style.left, '52px');
  assert.equal(returning[1].style.left, '100px');
  tracks[0].parentElement.clientWidth = 50;
  context.layoutFertTracks(box);
  assert.equal(tracks[0].style.minWidth, '96px');
  assert.equal(outgoing[0].style.left, '52px');
  assert.equal(outgoing[1].style.left, '4px');
});

test('sincroniza as previsões do ciclo, adia dez minutos e fecha avisos atualizados por outro analista', async () => {
  let clock = Date.parse('2026-11-27T14:59:59Z');
  const departure = Date.parse('2026-11-27T14:00:00Z') / 1000;
  const title = {}, detail = {}, handlers = {};
  const modalId = 'production-fert-arrival-modal';
  const buttons = ['later', 'confirm'].map(fertArrivalAnswer => ({ dataset: { fertArrivalAnswer } }));
  const modal = {
    hidden: true,
    querySelector: selector => selector.endsWith('-title') ? title : selector.endsWith('-context') ? detail : buttons[1],
    querySelectorAll: () => buttons,
    addEventListener(event, handler) { handlers[event] = handler; },
  };
  let otherModalOpen = false;
  const allocate = { disabled: false };
  let request;
  let reloads = 0;
  let revision = 0;
  const remote = { cycle_stage: 'loaded', cycle_stage_at: departure, cycle_check_at: null };
  const ctx = vm.createContext({
    URLSearchParams, console,
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [clock])); }
      static now() { return clock; }
    },
    document: { addEventListener() {}, querySelector(selector) {
      if (selector === `#${modalId}`) return modal;
      if (selector === '.modal-backdrop:not([hidden])') return otherModalOpen ? {} : null;
      if (selector === '#production-fert-alloc-open') return allocate;
      return null;
    } },
    openModal(id) { assert.equal(id, modalId); modal.hidden = false; },
    closeModal(id) { assert.equal(id, modalId); modal.hidden = true; },
    showToast() {},
    apiRequest: async (path, options) => {
      if (path.startsWith('/api/production/fert/cycle-revision?')) return { revision };
      assert.ok(buttons.every(button => button.disabled));
      request = { path, method: options.method, data: JSON.parse(options.body) };
      revision++;
      if (request.data.cycle_check.postpone) {
        remote.cycle_check_at = clock / 1000 + 600;
        return { retry_at: remote.cycle_check_at };
      }
      Object.assign(remote, { cycle_stage: request.data.stage, cycle_stage_at: clock / 1000, cycle_check_at: null });
      return { changed: true };
    },
  });
  loadScripts(ctx, ['core/format.js', 'producao/production-fert.js', 'producao/production-fert-fleet.js']);
  vm.runInContext(`fertData = { unit: 'NRD', work_date: '2026-11-27', permissions: { edit: false }, equipment: [
    { id: 1, prefix: '612', working: true, cycle_stage: 'loaded', cycle_stage_at: ${departure} },
    { id: 2, prefix: '615', working: true, cycle_stage: 'empty', cycle_stage_at: ${departure - 7200} },
    { id: 3, prefix: '618', working: false, cycle_stage: 'loaded', cycle_stage_at: ${departure - 7200} },
  ] };`, ctx);
  const route = { service_front_id: 54, name: 'FT.54', sector: '31', farm: 'IZAURA', radius_km: 29.7, params: {}, trucks: [1, 2, 3],
    cycle_estimates: { loading: 120, unloading: 240 } };
  ctx.panel = { fronts: [route], defaults, cycle_revision: revision };
  vm.runInContext('Object.assign(fertData, panel);', ctx);
  const check = () => {
    const time = new ctx.Date();
    const positions = ctx.fertCyclePositions(route, defaults, time);
    ctx.renderFertCycleCheck([{ front: route, positions }], time);
  };
  ctx.renderFertCycle = check;
  ctx.loadFertOverview = async () => {
    reloads++;
    ctx.update = { ...remote };
    ctx.revision = revision;
    vm.runInContext('Object.assign(fertData.equipment[0], update); fertData.cycle_revision = revision;', ctx);
    check();
  };
  const answer = index => handlers.click({ currentTarget: modal, target: { closest: () => buttons[index] } });

  check();
  assert.equal(modal.hidden, true);
  clock += 1000;
  check();
  assert.equal(modal.hidden, true);
  vm.runInContext('fertData.permissions.edit = true;', ctx);
  clock -= 1000;
  check();
  assert.equal(modal.hidden, true);
  clock += 1000;
  otherModalOpen = true;
  check();
  assert.equal(modal.hidden, true);
  otherModalOpen = false;
  allocate.disabled = true;
  check();
  assert.equal(modal.hidden, true);
  allocate.disabled = false;
  check();
  assert.equal(modal.hidden, false);
  assert.equal(title.textContent, 'O CV 612 já chegou à frente?');
  assert.match(detail.textContent, /FT\.54 · Setor 31 · IZAURA · Chegada prevista às 12:00/);
  await answer(0);
  assert.equal(modal.hidden, true);
  assert.deepEqual(request, { path: '/api/production/fert/stage', method: 'PUT', data: {
    unit_code: 'NRD', work_date: '2026-11-27', equipment_id: 1, stage: 'waiting_unload',
    cycle_check: { phase: 'loaded', front_id: 54, since: departure, retry_at: null, postpone: true },
  } });
  clock += 599999;
  check();
  assert.equal(modal.hidden, true);
  clock += 1;
  check();
  assert.equal(modal.hidden, false);
  assert.match(detail.textContent, /Chegada prevista às 12:10/);
  const unloadStarted = clock / 1000;
  Object.assign(remote, { cycle_stage: 'unloading', cycle_stage_at: unloadStarted, cycle_check_at: null });
  revision++;
  await ctx.syncFertCycle();
  assert.equal(modal.hidden, true);
  clock += 240000;
  await ctx.syncFertCycle();
  assert.equal(title.textContent, 'O CV 612 já terminou de descarregar?');
  assert.equal(buttons[1].textContent, 'Sim, descarregou');
  await answer(1);
  assert.deepEqual(request, { path: '/api/production/fert/stage', method: 'PUT', data: {
    unit_code: 'NRD', work_date: '2026-11-27', equipment_id: 1, stage: 'empty',
    cycle_check: { phase: 'unloading', front_id: 54, since: unloadStarted, retry_at: null, postpone: false },
  } });
  assert.equal(reloads, 3);
  assert.equal(modal.hidden, true);
  Object.assign(remote, { cycle_stage: 'loading', cycle_stage_at: clock / 1000, cycle_check_at: null });
  revision++;
  await ctx.syncFertCycle();
  assert.equal(modal.hidden, true);
  clock += 120000;
  await ctx.syncFertCycle();
  assert.match(title.textContent, /terminou de carregar e saiu da base/);
});

// O popup único reúne a configuração e a equipe, com um só envio do plano.
test('configura a frente e troca tratores no mesmo popup, preservando os CVs', async () => {
  const handlers = {};
  const fields = { base: 'NRD', radius_km: '42', order_number: '123', flow_m3_ha: '' };
  const form = {
    addEventListener(event, handler) { handlers[event] = handler; },
    querySelector(selector) {
      const value = fields[selector.match(/\[name="(.*)"\]/)?.[1]];
      return value === undefined ? null : { value, closest: () => null };
    },
  };
  const elements = Object.fromEntries(['title', 'context', 'save', 'dismiss', 'status', 'kpis', 'preview']
    .map(name => [`#production-fert-plan-${name}`, {}]));
  elements['#production-fert-plan-form'] = form;
  const team = elements['#production-fert-team'] = {};
  elements['#production-fert-plan-status'].classList = { remove() {} };
  context.document.querySelector = selector => elements[selector] ?? null;
  let saved;
  Object.assign(context, {
    statusMeta: () => ({ name: 'Em atividade', className: 'is-active' }), productionUnitLabel: () => 'NRD',
    openModal: id => assert.equal(id, 'production-fert-plan-modal'), closeModal() {}, showToast() {}, loadFertOverview() {},
    apiRequest: async (path, request) => {
      assert.equal(path, '/api/production/fert/plan');
      assert.equal(request.method, 'PUT');
      saved = JSON.parse(request.body);
      return {};
    },
  });
  const order = { order: '123', flow_m3_ha: 35 };
  const planFront = { service_front_id: 54, name: 'FT.54', sector: '31', base: 'NRD', base_options: [], orders: order,
    radius_km: 42, params: {}, tractors: [1, 2], trucks: [8], plan_version: 'versao-1' };
  const tractor = (id, working, origin = null) => ({ id, prefix: `42${id}`, kind: 'tractor', working, front: origin,
    status_name: working ? 'Em atividade' : 'Parado' });
  context.overview = { unit: 'NRD', work_date: '2026-11-27', permissions: { edit: true }, defaults, fronts: [planFront], equipment: [
    tractor(1, true), tractor(2, false), tractor(3, true), tractor(4, true, { front_id: 56, front: 'FT.56' }),
    tractor(5, false), { id: 8, kind: 'truck', working: true },
  ] };
  vm.runInContext('fertData = overview;', context);
  loadScripts(context, ['producao/production-fert-plan.js']);
  context.openFertPlan(54);
  for (const name of ['base', 'radius_km', 'order_number', 'flow_m3_ha', 'hours']) assert.ok(form.innerHTML.includes(`name="${name}"`));
  assert.match(form.innerHTML, /production-fert-team[\s\S]+<details/);
  assert.doesNotMatch(form.innerHTML, /Média da ida e da volta/);
  assert.doesNotMatch(form.innerHTML, /production-fert-plan-kpis/);
  assert.match(team.innerHTML, /Contam no rendimento[\s\S]+421[\s\S]+Fora do rendimento[\s\S]+422/);
  const maintenance = { ...context.overview.equipment[1], status_name: 'Em manutenção', in_maintenance: true };
  assert.match(context.fertLaneTractorsHtml({ ...planFront, calc: { tractors: 1 } }, true, new Map([[2, maintenance]])), /fert-tractor is-off is-maintenance/);
  assert.match(context.fertTeamRowHtml(maintenance, planFront, true), /fert-team-state is-off is-maintenance/);
  assert.match(context.fertStatusBadge(maintenance), /is-maintenance/);

  const click = (attribute, dataset = {}) => handlers.click({ target: { closest: matcher => matcher === `[${attribute}]` ? { dataset } : null } });
  click('data-fert-picker');
  assert.match(team.innerHTML, /Disponíveis[\s\S]+data-fert-add="3"[\s\S]+Em outra frente[\s\S]+data-fert-add="4"[\s\S]+FT\.56/);
  assert.doesNotMatch(team.innerHTML, /data-fert-add="[58]"/);
  click('data-fert-add', { fertAdd: '3' });
  click('data-fert-remove', { fertRemove: '2' });
  await handlers.submit({ preventDefault() {} });
  assert.deepEqual(saved.tractors, [1, 3]);
  assert.deepEqual(saved.trucks, [8]);
  assert.equal(saved.version, 'versao-1');
  assert.equal(saved.params.radius_km, '42');

  context.overview.permissions.edit = false;
  context.openFertPlan(54);
  assert.match(form.innerHTML, /name="base" disabled/);
  assert.doesNotMatch(team.innerHTML, /data-fert-(picker|new|remove)/);
  assert.equal(elements['#production-fert-plan-save'].hidden, true);
});

test('o cadastro lista CVs e tratores e mantém a operação na ficha', async () => {
  const handlers = {};
  const empty = {};
  const rows = ['612 CV CVS', '615 CV CVS', '42001 TRATOR TRATORES'].map(fertFleetMatch => ({ dataset: { fertFleetMatch } }));
  const board = {
    addEventListener(event, handler) { handlers[event] = handler; },
    querySelector: () => empty,
    querySelectorAll: selector => selector === '[data-fert-fleet-match]' ? rows : [],
  };
  const search = { value: '', dataset: {}, addEventListener(event, handler) { handlers[event] = handler; } };
  const detail = { querySelectorAll: () => [], addEventListener(event, handler) { handlers[`detail-${event}`] = handler; } };
  const summary = { focus() {} };
  const registration = { addEventListener(event, handler) { handlers[`register-${event}`] = handler; }, querySelector: () => summary };
  const registryFields = { querySelector: () => null };
  const inputs = Object.fromEntries(Object.entries({ kind: 'truck', prefix: '', capacity_m3: '', fuel: 'diesel', gas_tank_capacity: '' })
    .map(([name, value]) => [name, { value, defaultValue: value, focus() {} }]));
  const truckFields = ['capacity_m3', 'fuel', 'gas_tank_capacity']
    .map(name => ({ querySelector: () => inputs[name], hasAttribute: () => name.startsWith('gas_tank_') }));
  inputs.gas_tank_capacity.disabled = true;
  const save = {};
  const tankLabel = {};
  const form = { id: 'production-fert-equipment-form', dataset: { unit: 'NRD' }, elements: inputs, isConnected: true,
    querySelector: selector => selector === '[data-fert-tank-capacity-label]' ? tankLabel : save,
    querySelectorAll: () => truckFields, closest: () => registration,
    reset() { Object.values(inputs).forEach(field => { field.value = field.defaultValue; }); } };
  const elements = { '#production-fert-board': board, '#production-fert-fleet-search': search, '#production-fert-cv-body': detail,
    '#production-fert-cv-title': {}, '#production-fert-cv-context': {}, '#production-fert-equipment-form': form,
    '#production-fert-fleet-body': registration, '#production-fert-fleet-form': registryFields, '#production-fert-fleet-context': {} };
  const gasPanels = ['fleet', 'detail'].map(fertGasView => ({ dataset: { fertGasView }, querySelector: () => null, querySelectorAll: () => [] }));
  const ctx = vm.createContext({
    document: { querySelector: selector => elements[selector] ?? null,
      querySelectorAll: selector => selector === '[data-fert-gas-equipment="1"]' ? gasPanels : [], addEventListener() {} },
    openModal: id => assert.equal(id, 'production-fert-cv-modal'),
    closeModal: id => assert.equal(id, 'production-fert-fleet-modal'),
    productionUnitLabel: unit => unit,
    FormData: function (form) {
      return Object.entries(form.elements).filter(([, field]) => !field.disabled).map(([name, field]) => [name, field.value]);
    },
  });
  loadScripts(ctx, ['core/format.js', 'producao/production-fert.js', 'producao/production-fert-fleet.js']);
  vm.runInContext(`fertData = {
    unit: 'NRD', work_date: '2026-11-27',
    permissions: { edit: true }, defaults: { capacity_m3: 53 }, fleet: { truck: { by_status: { waiting: 2 } } },
    fronts: [{ service_front_id: 54, name: 'FT.54', radius_km: null,
      orders: { recommendation: ['FERTILIZANTE SOLO H1 = 0.5 L'] } }],
    statuses: [{ code: 'waiting', name: 'Aguardando', group: 'waiting' }],
    equipment: [
      { id: 1, prefix: '612', kind: 'truck', fuel: 'gas', gas_level_pct: 60, gas_tank: { capacity: 100, unit: 'kg' }, status: 'waiting', status_changed_at: 1,
        status_changed_by: 'Ana', notes: 'Conferido', front: { front_id: 54, front: 'FT.54' } },
      { id: 2, prefix: '615', kind: 'truck', fuel: 'diesel', front: { front_id: 56, front: 'FT.56' } },
      { id: 3, prefix: '42001', kind: 'tractor' }
    ]
  };`, ctx);
  ctx.renderFertFleet();
  assert.match(registryFields.innerHTML, /Capacidade do tanque de gás \(kg\)/);
  assert.doesNotMatch(registryFields.innerHTML, /Unidade do tanque|gas_tank_unit|Observação|name="notes"/);
  assert.match(board.innerHTML, /CVs[\s\S]+data-fert-cv="1"[\s\S]+53 m³ · Biometano[\s\S]+data-fert-edit="1"[\s\S]+Tratores[\s\S]+42001[\s\S]+data-fert-edit="3"/);
  assert.match(board.innerHTML, /Gás: ≈ 60,0 kg de 100 kg/);
  assert.match(board.innerHTML, /value="60" data-fert-gas="1"/);
  assert.doesNotMatch(board.innerHTML, /data-fert-status|data-fert-gas="2"|data-fert-gas="3"|FT\.54|Ana|Conferido/);
  search.value = 'trator';
  handlers.input();
  assert.deepEqual(rows.map(row => row.hidden), [true, true, false]);
  await handlers.click({ target: { closest: selector => selector === '[data-fert-cv]' ? { dataset: { fertCv: '1' } } : null } });
  assert.match(detail.innerHTML, /Gás no tanque[\s\S]+data-fert-gas="1"[\s\S]+≈ 60,0 kg de 100 kg[\s\S]+data-fert-status="1"/);
  assert.doesNotMatch(board.innerHTML + detail.innerHTML, /Salvar nível/);
  assert.doesNotMatch(detail.innerHTML, /Última mudança|Recomendação que está levando/);
  assert.match(detail.innerHTML, /Observação[\s\S]+Conferido/);

  let request;
  ctx.apiRequest = async (path, options) => {
    request = { path, method: options.method, data: JSON.parse(options.body) };
    return { equipment: { gas_level_pct: request.data.gas_level_pct } };
  };
  ctx.showToast = () => {};
  ctx.loadFertOverview = async () => {};
  await handlers.click({ target: { closest: selector => selector === '[data-fert-edit]' ? { dataset: { fertEdit: '1' } } : null } });
  assert.equal(inputs.kind.disabled, true);
  assert.equal(inputs.prefix.value, '612');
  inputs.prefix.value = '628';
  await handlers['register-submit']({ target: form, preventDefault() {} });
  assert.deepEqual(request, { path: '/api/production/fert/equipment/1', method: 'PATCH',
    data: { unit_code: 'NRD', work_date: '2026-11-27', kind: 'truck', prefix: '628' } });
  vm.runInContext("fertData.equipment[0].gas_tank.unit = 'nm3';", ctx);
  await handlers.click({ target: { closest: selector => selector === '[data-fert-edit]' ? { dataset: { fertEdit: '1' } } : null } });
  assert.equal(inputs.gas_tank_capacity.value, '100');
  assert.match(tankLabel.textContent, /\(Nm³\)/);
  inputs.gas_tank_capacity.value = '120,5';
  await handlers['register-submit']({ target: form, preventDefault() {} });
  assert.deepEqual(request.data, { unit_code: 'NRD', work_date: '2026-11-27', kind: 'truck', gas_tank: { capacity: '120,5', unit: 'nm3' } });
  vm.runInContext("fertData.equipment[0].gas_tank.unit = 'kg';", ctx);
  let blurred = false;
  const gasReading = { value: '72.5', defaultValue: '60', dataset: { fertGas: '1' }, reportValidity: () => true,
    matches: selector => selector === '[data-fert-gas]', closest(selector) { return this.matches(selector) ? this : null; },
    blur() { blurred = true; } };
  handlers['detail-keydown']({ key: 'Enter', target: gasReading, preventDefault() {} });
  assert.equal(blurred, true);
  await handlers.change({ target: gasReading });
  assert.deepEqual(request.data, { unit_code: 'NRD', work_date: '2026-11-27', kind: 'truck', gas_level_pct: 72.5 });
  gasPanels.forEach(panel => assert.match(panel.innerHTML, /72,5 kg de 100 kg/));
  gasReading.value = '0';
  await handlers['detail-change']({ target: gasReading });
  assert.deepEqual(request.data, { unit_code: 'NRD', work_date: '2026-11-27', kind: 'truck', gas_level_pct: 0 });
  const savedReading = request;
  gasReading.value = '';
  gasReading.defaultValue = '0';
  await handlers['detail-change']({ target: gasReading });
  assert.equal(request, savedReading);
  inputs.kind.value = 'tractor';
  handlers['register-change']({ target: { name: 'kind', form } });
  inputs.prefix.value = '42002';
  await handlers['register-submit']({ target: form, preventDefault() {} });
  assert.deepEqual(request, { path: '/api/production/fert/equipment', method: 'POST',
    data: { unit_code: 'NRD', work_date: '2026-11-27', kind: 'tractor', prefix: '42002' } });
  vm.runInContext(`fertData.permissions.configure_cycle = true;
    fertData.cycle_colors = { violet: 'Roxo', amber: 'Âmbar' };
    fertData.cycle_stages = [...fertCycleStages(), { key: 'operation-1', name: 'Conferência da carga', phase: 'loaded', color: 'violet' }];
    Object.assign(fertData.equipment[0], { working: true, cycle_stage: 'operation-1' });`, ctx);
  ctx.openFertCv(1);
  assert.match(detail.innerHTML, /data-fert-stage="operation-1" aria-pressed="true">Conferência da carga/);
  assert.match(detail.innerHTML, /Configurar etapas[\s\S]+disponíveis em PPT e NRD/);
  assert.match(detail.innerHTML, /data-fert-stage="refueling"/);
  assert.match(detail.innerHTML, /Cor da etapa[^]*name="color" type="radio" value="violet" required/);

  const modal = elements['#production-fert-cv-modal'] = { id: 'production-fert-cv-modal', hidden: false, dataset: { equipmentId: '1' } };
  const stageButton = { dataset: { fertStage: 'empty' }, closest: () => ({ dataset: { fertStageCv: '1' } }) };
  const changeStage = () => handlers['detail-click']({ target: { closest: selector => selector === '[data-fert-stage]' ? stageButton : null } });
  ctx.closeModal = id => { assert.equal(id, modal.id); modal.hidden = true; };
  ctx.apiRequest = async () => { throw new Error('Etapa recusada'); };
  await changeStage();
  assert.equal(modal.hidden, false);
  ctx.apiRequest = async (path, request) => {
    assert.equal(path, '/api/production/fert/stage');
    assert.equal(JSON.parse(request.body).stage, 'empty');
    return { changed: true };
  };
  ctx.loadFertOverview = async () => assert.equal(modal.hidden, true);
  await changeStage();
  assert.equal(modal.hidden, true);

  vm.runInContext('fertData.permissions = { edit: false, configure_cycle: false };', ctx);
  ctx.openFertCv(1);
  assert.doesNotMatch(detail.innerHTML, /Configurar etapas|data-fert-gas="/);
  ctx.renderFertRegistry();
  assert.doesNotMatch(board.innerHTML, /data-fert-edit|data-fert-delete|data-fert-gas="/);
  assert.match(board.innerHTML, /Gás: 0% do tanque · ≈ 0,0 kg de 100 kg/);
});
