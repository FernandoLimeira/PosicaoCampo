// Popup "Alocar CV": a frente sugerida para o CV é a que falta CV e está com o envio mais atrasado;
// gás curto e outra receita ficam para o fim.
const assert = require('node:assert/strict');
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
