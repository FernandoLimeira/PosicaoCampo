// Popup "Alocar CV": a frente sugerida para o CV é a que falta CV e está com o envio mais atrasado;
// gás curto e outra receita ficam para o fim.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadScripts } = require('./page_scripts.js');

const context = vm.createContext({
  console, location: { pathname: '/producao' }, window: { setTimeout },
  document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {} }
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
console.log('OK: sugestão de frente do popup Alocar CV.');

test('exibe o intervalo de envio e fecha a alocação após a confirmação', async () => {
  const body = {};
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
    defaults: { capacity_m3: 53 }, equipment: [{ id: 9, kind: 'truck', prefix: '612', fuel: 'diesel' }] };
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
