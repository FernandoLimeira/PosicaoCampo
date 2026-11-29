// Prévia do plano da fertirrigação (popup): a conta em JS é a mesma do servidor e da planilha
// "Logística Fertirrigação - NRD-2026" (frentes FT.54, FT.56, FT.57 e FT.59).
const assert = require('node:assert/strict');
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
