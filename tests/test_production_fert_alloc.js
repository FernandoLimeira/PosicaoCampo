// Popup "Alocar CV": a frente sugerida para o CV é a que falta CV e está com o envio mais atrasado;
// gás curto e outra receita ficam para o fim.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadScripts } = require('./page_scripts.js');

const handlers = {};
const body = { addEventListener(event, handler) { handlers[event] = handler; } };
const toolbar = { addEventListener(event, handler) { handlers[`toolbar-${event}`] = handler; } };
const context = vm.createContext({
  console, location: { pathname: '/producao' }, window: { setTimeout },
  document: { querySelector: selector => ({ '#production-fert-alloc-body': body, '.fert-toolbar': toolbar })[selector] ?? null,
    querySelectorAll: () => [], addEventListener() {} }
});
loadScripts(context, ['core/format.js', 'producao/production-fert.js', 'producao/production-fert-allocation.js']);

const now = new Date('2026-11-27T15:00:00Z');
const at = minutes => now.getTime() / 1000 + minutes * 60;
const front = (id, name, balance, next, key = 'A', gas = 30) => ({ service_front_id: id, name, calc: { balance },
  next_send_at: next === null ? null : at(next), last_sent_at: next === null ? null : at(next - 30), gas_pct_per_trip: gas,
  orders: { recommendation_key: key } });
vm.runInContext(`fertData = { fronts: ${JSON.stringify([
  front(1, 'FT.54', -3, 10),        // falta, próximo envio daqui a 10 min
  front(2, 'FT.56', -1, -15),       // falta, envio atrasado 15 min
  front(3, 'FT.57', 0, -40),        // completa
  front(4, 'FT.59', -2, null, 'B'), // falta e nenhum CV hoje (a mais atrasada), receita B
  front(5, 'FT.60', -4, -60, 'A', 90)  // atrasada, mas o gás do CV não completa a viagem
])} };`, context);
const rank = item => context.fertRankFronts(item, now).map(entry => `${entry.front.name}${entry.reason ? `(${entry.reason})` : ''}`).join(',');
const freeGas = { id: 9, fuel: 'gas', gas_level_pct: 60, front: null };
assert.equal(rank(freeGas), 'FT.59,FT.56,FT.54,FT.57,FT.60');  // CV livre vai para qualquer receita
const fromFt57 = { id: 9, fuel: 'diesel', gas_level_pct: null, front: { front_id: 3, front: 'FT.57' } };
// CV diesel que está na FT.57 (receita A): não vai para a receita B; a FT.60 (atrasada 60 min) é a sugerida.
assert.equal(rank(fromFt57), 'FT.60,FT.56,FT.54,FT.59(outra receita),FT.57(já está nesta frente)');
// Frente sem trator em atividade não recebe CV (o servidor também recusa).
vm.runInContext(`fertData.fronts[1].calc.tractors = 0;`, context);
assert.equal(rank(freeGas), 'FT.59,FT.54,FT.57,FT.60,FT.56(sem trator em atividade: configure a frente)');
vm.runInContext('fertData.fronts[0].dispatch_locked = true; fertData.fronts[3].dispatch_stopped = true;', context);
const blocked = context.fertRankFronts(freeGas, now).filter(entry => entry.front.dispatch_locked || entry.front.dispatch_stopped);
assert.match(blocked.find(entry => entry.front.service_front_id === 1).reason, /Envios bloqueados/);
assert.match(blocked.find(entry => entry.front.service_front_id === 4).reason, /Bloqueio automático/);
assert(!context.fertRankFronts(freeGas, now)[0].reason);
console.log('OK: sugestão de frente do popup Alocar CV.');

test('exibe o intervalo de envio e fecha a alocação após a confirmação', async () => {
  const save = {};
  const status = { classList: { toggle() {} } };
  const elements = { '#production-fert-alloc-body': body, '#production-fert-alloc-save': save,
    '#production-fert-alloc-status': status, '#production-fert-alloc-preview': {} };
  context.document.querySelector = selector => elements[selector] ?? null;
  context.frente = { ...front(1, 'FT.54', -3, 10), calc: { tractors: 2, balance: -3, interval_min: 48 },
    orders: { recommendation_key: 'A', recommendation: [] } };
  const events = [];
  let rejected = true;
  Object.assign(context, {
    apiRequest: async (path, request) => {
      assert.equal(path, '/api/production/fert/allocate');
      assert.equal(JSON.parse(request.body).service_front_id, 1);
      events.push('envio');
      if (rejected) throw new Error('A frente mudou de situação.');
      return { moved: 0 };
    },
    closeModal: id => { assert.equal(id, 'production-fert-alloc-modal'); events.push('fechou'); },
    showToast: () => {},
    loadFertOverview: async () => { events.push('atualizou'); },
  });
  vm.runInContext(`fertData = { unit: 'NRD', work_date: '2026-11-27', permissions: { edit: true }, fronts: [frente],
    defaults: { capacity_m3: 53 }, equipment: [{ id: 9, kind: 'truck', prefix: '612', fuel: 'diesel', working: true }] };
    fertAlloc = { cvId: 9, frontId: 1 };`, context);
  context.renderFertAlloc();
  assert.match(body.innerHTML, /saída a cada 48 min/);
  await context.saveFertAlloc();
  assert.deepEqual(events, ['envio']);
  assert.equal(save.disabled, false);
  assert.equal(status.textContent, 'A frente mudou de situação.');

  rejected = false;
  await context.saveFertAlloc();
  assert.deepEqual(events, ['envio', 'envio', 'fechou', 'atualizou']);
  assert.equal(vm.runInContext('fertAlloc', context), null);
});

test('o CV parado só pode ser alocado após a confirmação da nova situação', async () => {
  const save = {};
  const status = { classList: { toggle() {} } };
  const elements = { '#production-fert-alloc-body': body, '#production-fert-alloc-save': save,
    '#production-fert-alloc-status': status, '#production-fert-alloc-preview': {}, '#production-fert-alloc-modal': { hidden: false } };
  context.document.querySelector = selector => elements[selector] ?? null;
  vm.runInContext(`fertData = { unit: 'NRD', work_date: '2026-11-27', permissions: { edit: true }, fronts: [frente],
    defaults: { capacity_m3: 53 }, equipment: [{ id: 9, kind: 'truck', prefix: '612', fuel: 'diesel', working: false,
      status_group: 'stopped', status_name: 'Em manutenção' }],
    statuses: [{ code: 'AGO', group: 'waiting', name: 'Aguardando atividade' }, { code: 'WET', group: 'wet', name: 'Solo úmido' }] };
    fertAlloc = { search: '612', cvId: null, frontId: null };`, context);
  context.renderFertAlloc();
  assert.match(body.innerHTML, /data-fert-alloc-pick="9"\s*>[\s\S]+Altere a situação para alocar/);
  await handlers.click({ target: { closest: selector => selector === '[data-fert-alloc-pick]' ? { dataset: { fertAllocPick: '9' } } : null } });
  assert.match(body.innerHTML, /CV parado\.[\s\S]+Atualizar situação/);
  assert.match(body.innerHTML, /Solo úmido/);
  assert.doesNotMatch(body.innerHTML, /data-fert-alloc-front/);
  assert.equal(save.disabled, true);

  let resolveStatus;
  let request;
  context.fertSaveEquipment = (item, changes) => {
    request = { equipment: item.id, changes };
    return new Promise(resolve => { resolveStatus = resolve; });
  };
  const button = {};
  const form = { matches: selector => selector === '[data-fert-alloc-status-form]', elements: { status: { value: 'AGO' } },
    querySelector: () => button };
  const update = handlers.submit({ target: form, preventDefault() {} });
  assert.equal(request.equipment, 9);
  assert.equal(request.changes.status, 'AGO');
  assert.equal(save.disabled, true);
  resolveStatus({ equipment: { working: true, status: 'AGO', status_group: 'waiting', status_name: 'Aguardando atividade' } });
  await update;
  assert.match(body.innerHTML, /data-fert-alloc-front="1"/);
  assert.match(body.innerHTML, /<option value="AGO" selected>/);
  assert.equal(save.disabled, false);

  // A situação também pode ser editada em um CV apto, sem enviar enquanto a mudança estiver pendente.
  form.elements.status.value = 'WET';
  const makeUnavailable = handlers.submit({ target: form, preventDefault() {} });
  assert.equal(request.changes.status, 'WET');
  assert.equal(save.disabled, true);
  resolveStatus({ equipment: { working: false, status: 'WET', status_group: 'wet', status_name: 'Solo úmido' } });
  await makeUnavailable;
  assert.match(body.innerHTML, /<option value="WET" selected>/);
  assert.doesNotMatch(body.innerHTML, /data-fert-alloc-front/);
  assert.equal(save.disabled, true);
  assert.match(context.fertAllocResultHtml(vm.runInContext('fertData.equipment[0]', context)), /data-fert-alloc-pick="9">/);
});

test('edita a etapa do CV alocado pelo popup e preserva a frente de destino', async () => {
  const save = {};
  const elements = { '#production-fert-alloc-body': body, '#production-fert-alloc-save': save,
    '#production-fert-alloc-preview': {}, '#production-fert-alloc-modal': { hidden: false } };
  context.document.querySelector = selector => elements[selector] ?? null;
  vm.runInContext(`fertData = { unit: 'NRD', work_date: '2026-11-27', permissions: { edit: true },
    fronts: [frente, { ...frente, service_front_id: 2, name: 'FT.56' }],
    defaults: { capacity_m3: 53 }, statuses: [{ code: 'ATV', name: 'Em atividade' }],
    equipment: [{ id: 9, prefix: '612', kind: 'truck', fuel: 'diesel', status: 'ATV',
      working: true, cycle_stage: 'loaded', front: { front_id: 1, front: 'FT.54' } }] };
    fertAlloc = { cvId: 9, frontId: 2 };`, context);
  context.saveFertStage = async (id, stage) => {
    assert.equal(save.disabled, true);
    assert.equal(id, 9);
    assert.equal(stage, 'waiting_unload');
    vm.runInContext("fertData.equipment[0].cycle_stage = 'waiting_unload'", context);
    return { changed: true };
  };
  context.renderFertAlloc();
  assert.match(body.innerHTML, /fert-alloc-editors[^]*?data-fert-alloc-status-form[^]*?data-fert-alloc-stage-form/);
  assert.match(body.innerHTML, /<option value="waiting_unload">Aguardando descarregamento<\/option>/);
  const button = {};
  const form = { matches: selector => selector === '[data-fert-alloc-stage-form]', elements: { stage: { value: 'waiting_unload' } },
    querySelector: () => button };
  await handlers.submit({ target: form, preventDefault() {} });
  assert.match(body.innerHTML, /value="waiting_unload" selected/);
  assert.equal(save.textContent, 'Enviar para FT.56');
  assert.equal(save.disabled, false);
});

test('só renderiza a semana e o dimensionamento quando os respectivos popups estão abertos', async () => {
  const week = 'production-fert-week-view-modal';
  const fronts = 'production-fert-fronts-modal';
  const elements = { '#production-fert-body': {}, ['#' + week]: { hidden: true }, ['#' + fronts]: { hidden: true } };
  context.document.querySelector = selector => elements[selector] ?? null;
  const rendered = [];
  Object.assign(context, {
    renderFertKpis: () => {},
    renderFertCycle: () => rendered.push('ciclo'), renderFertWeek: () => rendered.push('semana'), renderFertFronts: () => rendered.push('frentes'),
    openModal: id => { elements['#' + id].hidden = false; },
  });
  const open = id => handlers['toolbar-click']({ target: { closest: selector => selector === '[data-fert-open]'
    ? { dataset: { fertOpen: id } } : null } });
  context.renderFertOverview();
  assert.deepEqual(rendered.splice(0), ['ciclo']);
  await open(week);
  assert.deepEqual(rendered.splice(0), ['semana']);
  context.renderFertOverview();
  assert.deepEqual(rendered.splice(0), ['ciclo', 'semana']);
  elements['#' + week].hidden = true;
  await open(fronts);
  assert.deepEqual(rendered.splice(0), ['frentes']);
  context.renderFertOverview();
  assert.deepEqual(rendered.splice(0), ['ciclo', 'frentes']);
});
