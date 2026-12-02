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
close(cycle.trucks[0].progress, 0.5 / (42 / 29.7), 'avanço do 612 na ida');
assert.equal(cycle.trucks[0].minutesLeft, Math.round((42 / 29.7 - 0.5) * 60));
assert.equal(cycle.trucks[1].lateMinutes, Math.round((2 - 42 / 35.4) * 60));
assert.match(context.fertStageText(cycle.trucks[1]), /devia ter chegado na base há/);
assert.equal(context.fertStageText(cycle.trucks[2]), 'Carregando na base · sem hora informada');
assert.equal(context.fertCyclePositions({ radius_km: null, trucks: [], params: {} }, defaults, now), null);
// Controle de envio: próximo = último envio + "saída a cada".
const sendFront = minutes => ({ calc: { balance: -2 }, last_sent_at: at(40), next_send_at: at(40) + minutes * 60 });
assert.match(context.fertSendInfo(sendFront(50), now).text, /em 10 min/);
assert.equal(context.fertSendInfo(sendFront(30), now).tone, 'is-late');
assert.equal(context.fertSendInfo({ calc: { balance: -1 }, last_sent_at: null, next_send_at: null }, now).text, 'nenhum CV enviado hoje');
console.log('OK: prévia da fertirrigação igual à planilha.');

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

test('a frota exibe e filtra CVs e abre a ficha com os controles operacionais', async () => {
  const handlers = {};
  const empty = {};
  const cards = ['612 FT.54', '615 FT.56'].map(fertFleetMatch => ({ dataset: { fertFleetMatch } }));
  const board = {
    addEventListener(event, handler) { handlers[event] = handler; },
    querySelector: () => empty,
    querySelectorAll: selector => selector === '[data-fert-fleet-match]' ? cards : [],
  };
  const search = { value: '', addEventListener(event, handler) { handlers[event] = handler; } };
  const detail = { querySelectorAll: () => [], addEventListener() {} };
  const elements = { '#production-fert-board': board, '#production-fert-fleet-search': search, '#production-fert-cv-body': detail,
    '#production-fert-cv-title': {}, '#production-fert-cv-context': {} };
  const ctx = vm.createContext({
    document: { querySelector: selector => elements[selector] ?? null, addEventListener() {} },
    openModal: id => assert.equal(id, 'production-fert-cv-modal'),
    closeModal: id => assert.equal(id, 'production-fert-fleet-modal'),
  });
  loadScripts(ctx, ['core/format.js', 'producao/production-fert.js', 'producao/production-fert-fleet.js']);
  vm.runInContext(`fertData = {
    permissions: { edit: true }, defaults: { capacity_m3: 53 }, fleet: { truck: { by_status: { waiting: 2 } } },
    fronts: [{ service_front_id: 54, name: 'FT.54', radius_km: null,
      orders: { recommendation: ['FERTILIZANTE SOLO H1 = 0.5 L'] } }],
    statuses: [{ code: 'waiting', name: 'Aguardando', group: 'waiting' }],
    equipment: [
      { id: 1, prefix: '612', kind: 'truck', fuel: 'gas', gas_level_pct: 60, status: 'waiting', status_changed_at: 1,
        status_changed_by: 'Ana', notes: 'Conferido', front: { front_id: 54, front: 'FT.54' } },
      { id: 2, prefix: '615', kind: 'truck', fuel: 'diesel', front: { front_id: 56, front: 'FT.56' } },
      { id: 3, prefix: '42001', kind: 'tractor' }
    ]
  };`, ctx);
  ctx.renderFertBoard();
  assert.match(board.innerHTML, /data-fert-cv="1"[\s\S]+data-fert-status="1"[\s\S]+data-fert-gas="1"[\s\S]+Ana[\s\S]+Conferido/);
  assert.doesNotMatch(board.innerHTML, /42001|data-fert-cv="3"/);
  search.value = 'ft.54';
  handlers.input();
  assert.deepEqual(cards.map(card => card.hidden), [false, true]);
  await handlers.click({ target: { closest: selector => selector === '[data-fert-cv]' ? { dataset: { fertCv: '1' } } : null } });
  assert.match(detail.innerHTML, /data-fert-status="1"[\s\S]+data-fert-gas="1"/);
  assert.doesNotMatch(detail.innerHTML, /Última mudança|Recomendação que está levando/);
});
