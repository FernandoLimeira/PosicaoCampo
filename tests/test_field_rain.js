// Chuva CTT: formatação compartilhada, quadro da tela, popup de lançamento e imagem da emissão global.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { context } = require('./test_reports.js');
const { EXPORT_SCRIPTS, loadScripts, pageScripts } = require('./page_scripts.js');

const shift = (date, letter, reference = false) => ({ date, shift: letter, label: `${date.slice(8, 10)}/${date.slice(5, 7)} T${letter}`, is_reference: reference });
const WINDOW = {
  start: shift('2026-12-07', 'C'), end: shift('2026-12-10', 'B'),
  shifts: [shift('2026-12-07', 'C'), shift('2026-12-08', 'A'), shift('2026-12-08', 'B'), shift('2026-12-08', 'C'),
    shift('2026-12-09', 'A'), shift('2026-12-09', 'B'), shift('2026-12-09', 'C'), shift('2026-12-10', 'A'), shift('2026-12-10', 'B', true)],
  columns: [shift('2026-12-10', 'A'), shift('2026-12-10', 'B', true)],
  accumulation: { start: shift('2026-12-07', 'A'), end: shift('2026-12-09', 'C'), days: 3 }
};
const location = (label, sector, farm, values, accumulated, extra = {}) => ({
  key: label, label, sector, farm, values: values.slice(-2), window_values: values, accumulated,
  since: null, is_mill: false, in_position: true, moved: false, ...extra
});
const PPT = {
  code: 'PPT', name: 'PARAGUAÇU PAULISTA', title: 'Paraguaçu Paulista', off_season: false,
  locations: [
    location('Usina', '', 'Cocal Paraguaçu Paulista', [12, 10, 4, 0, 6, 0, 6, 15, 0], 63, { key: 'USINA', is_mill: true }),
    location('Frente 04', '1535', 'Santa Rosa <script>', [20, 15, 10, 0, 8, 7, 9, 27, 0], 106),
    location('Frente 05', '3', 'Izaura', [null, 18, 10, 0, 6, 8, 10, 20, 0], 82, { since: shift('2026-12-08', 'A'), moved: true }),
    location('Frente 35', '812', 'Português', [10, 10, 10, 10, 10, 10, 7, 15, 0], 82, { in_position: false })
  ],
  launched: WINDOW.shifts,
  last_update: { at: 1765380000, by: 'Analista CTT', ...shift('2026-12-10', 'B') },
  day_update: { at: 1765389600, by: 'Analista CTT', ...shift('2026-12-10', 'B') }
};
const BOARD = { unit: PPT, reference: { ...shift('2026-12-10', 'B'), explicit: false }, current: shift('2026-12-10', 'B'), window: WINDOW };

async function main() {
  // Formatação e legendas do modelo (core/field-rain.js).
  const { ctx, elements } = context('?unit=PPT', 'PPT', 'PPT', '/ctt/chuva');
  loadScripts(ctx, pageScripts('/ctt/chuva'), source => source.replace(/initializeRainPage\(\);\s*$/, ''));
  assert.equal(ctx.formatRainVolume(null), '–');
  assert.equal(ctx.formatRainVolume(0), '0');
  assert.equal(ctx.formatRainVolume(6.5), '6,5');
  assert.equal(ctx.formatRainVolume(12), '12');
  // Acumulado = 3 dias completos anteriores; o dia de referência (10/12) não entra.
  assert.equal(ctx.rainWindowCaption(WINDOW), 'Acumulado 07/12 a 09/12');
  assert.equal(ctx.rainColumnsCaption(WINDOW),
    'Volume dos turnos 10/12 TA, 10/12 TB e acumulado de 07/12 a 09/12 (últimos 3 dias).');
  assert.equal(ctx.rainReferenceColumn(WINDOW), 1);

  // Quadro: 9 turnos agrupados por dia, turno de referência destacado e acumulado por local.
  ctx.renderRainPage(BOARD);
  const board = elements.get('#rain-board').innerHTML;
  assert.match(board, /rain-day-collapsed rain-day-tone-2"><button[^>]*data-rain-day="2026-12-09"/);
  assert.match(board, /<th scope="col" class="rain-day-reference rain-turn-a">TA<\/th>/);
  assert.equal((board.match(/class="rain-day[" ]/g) || []).length, 4);
  assert.equal((board.match(/<tr class="rain-row/g) || []).length, 4);
  assert.match(board, /rain-row rain-row-mill/);
  assert.match(board, /desde 08\/12 TA/);
  assert.match(board, /Santa Rosa &lt;script&gt;/);
  assert.doesNotMatch(board, /<script>/);
  assert.match(board, /rain-value rain-day-reference rain-turn-b(?: has-rain)? rain-col-reference/);
  assert.match(board, /Fora da Posição de Campo/);
  // Dias anteriores: só o total do dia (07/12 TC = 12; 08/12 = 10 + 4 + 0); o dia de referência abre os turnos.
  assert.equal((board.match(/rain-day-collapsed/g) || []).length, 3);
  assert.equal((board.match(/<th scope="col"[^>]*>T[ABC]<\/th>/g) || []).length, 2);  // turno B: 10/12 TA e TB, sem o TC
  assert.match(board, /rain-day-total rain-day-tone-0 has-rain"><span class="rain-pill rain-heat-2">12</);
  assert.match(board, /rain-day-total rain-day-tone-1 has-rain"><span class="rain-pill rain-heat-2">14</);
  // Intensidade (cor da pílula), situação da frente e turno sem lançamento.
  assert.equal(ctx.rainHeatLevel(null), 0);
  assert.equal(ctx.rainHeatLevel(0), 0);
  assert.equal(ctx.rainHeatLevel(4), 1);
  assert.equal(ctx.rainHeatLevel(27), 3);
  assert.equal(ctx.rainHeatLevel(60), 5);
  assert.equal(ctx.rainHeatLevel(106, 'accumulated'), 4);
  assert.match(board, /rain-pill rain-heat-4 rain-pill-acc">106</);
  assert.match(board, /rain-status is-mill/);
  assert.match(ctx.rainStatusDot({ status: { label: 'SOLO ÚMIDO', group: 'wet' } }), /is-wet" title="SOLO ÚMIDO"/);
  assert.doesNotMatch(board, /não lançado/);
  ctx.renderRainBoard({ ...BOARD, unit: { ...PPT, launched: WINDOW.shifts.slice(0, -1) } });
  assert.match(elements.get('#rain-board').innerHTML, /class="rain-col-reference is-missing rain-day-reference rain-turn-b" title="Turno ainda não lançado">TB<small class="rain-missing">não lançado/);
  ctx.renderRainBoard(BOARD);
  ctx.toggleRainDay('2026-12-08');
  const opened = elements.get('#rain-board').innerHTML;
  assert.equal((opened.match(/rain-day-collapsed/g) || []).length, 2);
  assert.equal((opened.match(/<th scope="col"[^>]*>T[ABC]<\/th>/g) || []).length, 5);
  assert.match(opened, /<th scope="col" class="rain-day-tone-1 rain-turn-c">TC<\/th>/);
  ctx.toggleRainDay('2026-12-08');
  assert.equal((elements.get('#rain-board').innerHTML.match(/rain-day-collapsed/g) || []).length, 3);
  assert.equal(elements.get('#rain-context').textContent, 'Paraguaçu Paulista · referência 10/12 TB · Acumulado 07/12 a 09/12');
  const summary = elements.get('#rain-summary').innerHTML;
  assert.match(summary, /10\/12\/2026 · Turno B/);
  assert.match(summary, /106 mm/);
  assert.match(summary, /Frente 04 · Santa Rosa &lt;script&gt;/);
  assert.match(summary, /0 de 4 locais/);
  assert.equal(elements.get('#rain-reference-date').value, '2026-12-10');
  assert.equal(elements.get('#rain-reference-shift').value, 'B');
  assert.equal(elements.get('#rain-reference-latest').disabled, true);

  // Setor sem fazenda na Base de Setores: aviso com o setor e as frentes; a Usina não conta.
  assert.equal(elements.get('#rain-sector-alert').hidden, true);
  const noFarm = { ...PPT, locations: [...PPT.locations, location('Frente 08', '3803', '', [1], 1), location('Frente 09', '3803', '', [1], 1)] };
  ctx.renderRainPage({ ...BOARD, unit: noFarm });
  const alert = elements.get('#rain-sector-alert');
  assert.equal(alert.hidden, false);
  assert.match(alert.innerHTML, /Setor sem cadastro na Base de Setores: <strong>3803<\/strong> \(Frente 08, Frente 09\)/);
  assert.match(elements.get('#rain-board').innerHTML, /Sem cadastro na Base de Setores/);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.rainMissingSectors([{ is_mill: true, sector: '704', farm: '' }]))), []);
  ctx.renderRainPage(BOARD);
  assert.equal(elements.get('#rain-sector-alert').hidden, true);

  ctx.renderRainPage({ ...BOARD, unit: { ...PPT, code: 'RBR', title: 'Rio Brilhante', off_season: true, locations: [] } });
  assert.match(elements.get('#rain-board').innerHTML, /Entressafra/);
  assert.match(elements.get('#rain-context').textContent, /Rio Brilhante · referência 10\/12 TB · Entressafra/);

  // Respostas atrasadas (troca rápida de unidade ou de referência) não substituem a atual.
  const pending = [];
  ctx.apiRequest = url => new Promise(resolve => pending.push({ url, resolve }));
  const old = ctx.loadRainBoard();
  const recent = ctx.loadRainBoard();
  assert.equal(pending[0].url, '/api/field-rain?unit=PPT');
  pending[1].resolve(BOARD);
  await recent;
  pending[0].resolve({ ...BOARD, unit: { ...PPT, title: 'Resposta antiga' } });
  await old;
  assert.match(elements.get('#rain-context').textContent, /^Paraguaçu Paulista/);
  elements.get('#rain-reference-date').value = '2026-11-21';
  elements.get('#rain-reference-shift').value = 'A';
  ctx.onRainReferenceChange();
  assert.equal(pending.at(-1).url, '/api/field-rain?unit=PPT&date=2026-11-21&shift=A');

  // CTT mantém o turno explicitamente selecionado e avisa somente sobre essa referência.
  ctx.openModal = () => {};
  ctx.apiRequest = async url => {
    assert.equal(url, '/api/field-rain/shift?unit=PPT&date=2026-11-21&shift=A');
    return { ...shift('2026-11-21', 'A'), unit: 'PPT', locations: [
      { ...PPT.locations[1], volume: 7, recorded_position: true }
    ] };
  };
  await ctx.openRainLaunch();
  assert.match(elements.get('#rain-launch-rows').innerHTML, /Setor do lançamento/);

  const oldIssue = { ...shift('2026-12-10', 'A'), sector: '1535', items: [{ label: 'Frente 04', volume: 7 }] };
  const currentIssue = { ...shift('2026-12-10', 'B'), sector: '3', items: [{ label: 'Frente 05', volume: 9 }] };
  const cttAlert = elements.get('#rain-inconsistency-alert');
  ctx.renderRainPage({ ...BOARD, unit: { ...PPT, inconsistencies: [oldIssue] } });
  assert.equal(cttAlert.hidden, true);
  ctx.renderRainPage({ ...BOARD, unit: { ...PPT, inconsistencies: [oldIssue, currentIssue] } });
  assert.match(cttAlert.innerHTML, /10\/12 TB/);
  assert.doesNotMatch(cttAlert.innerHTML, /10\/12 TA/);

  // Popup: só o volume é enviado; em branco = 0; vírgula decimal; limites conferidos antes do servidor.
  const inputs = [['USINA', '6,5'], ['4', ''], ['5', '12']].map(([key, value]) => ({
    value, dataset: { rainVolume: key, rainLabel: `Local ${key}` }, focus() {}
  }));
  const querySelectorAll = ctx.document.querySelectorAll;
  ctx.document.querySelectorAll = selector => selector === '[data-rain-volume]' ? inputs : querySelectorAll(selector);
  assert.deepEqual({ ...ctx.collectRainLaunchVolumes() }, { USINA: 6.5, 4: 0, 5: 12 });
  inputs[1].value = '-1';
  assert.throws(() => ctx.collectRainLaunchVolumes(), /Volume inválido em Local 4/);
  inputs[1].value = '600';
  assert.throws(() => ctx.collectRainLaunchVolumes(), /acima de 500 mm/);
  inputs[1].value = 'abc';
  assert.throws(() => ctx.collectRainLaunchVolumes(), /Volume inválido/);
  // Enter passa para o próximo campo; no último, vai para o botão Salvar (sem salvar).
  const focused = [];
  const fields = inputs.map(input => Object.assign(input, { closest: () => input, focus: () => focused.push(input.dataset.rainVolume), select() {} }));
  ctx.document.querySelectorAll = selector => selector.includes('[data-rain-volume]') ? fields : querySelectorAll(selector);
  ctx.document.querySelector('#rain-launch-save').focus = () => focused.push('salvar');
  let prevented = 0;
  const enter = target => ctx.onRainLaunchKeydown({ key: 'Enter', target, preventDefault: () => { prevented += 1; } });
  enter(fields[0]);
  enter(fields[1]);
  enter(fields[2]);
  assert.deepEqual(focused, ['4', '5', 'salvar']);
  assert.equal(prevented, 3);
  enter(ctx.document.querySelector('#rain-launch-save'));
  ctx.onRainLaunchKeydown({ key: 'Tab', target: fields[0], preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 3);
  // Mesmo setor com volumes diferentes: aviso antes de salvar.
  const sectorInputs = [['1@3002', 'Preparo', '3002'], ['2@3002', 'Cobrição', '3002'], ['2@3001', 'Cobrição', '3001']]
    .map(([key, label, sector]) => ({ dataset: { rainVolume: key, rainLabel: label, rainSector: sector } }));
  ctx.document.querySelectorAll = selector => selector === '[data-rain-volume]' ? sectorInputs : querySelectorAll(selector);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.rainLaunchInconsistencies({ '1@3002': 5, '2@3002': 5, '2@3001': 9 }))), []);
  const divergent = JSON.parse(JSON.stringify(ctx.rainLaunchInconsistencies({ '1@3002': 5, '2@3002': 8, '2@3001': 9 })));
  assert.equal(divergent.length, 1);
  assert.equal(ctx.rainInconsistencyText(divergent[0]), 'Setor 3002: Preparo 5 mm, Cobrição 8 mm');
  // Popup: digitar em uma frente preserva os valores das outras.
  Object.assign(sectorInputs[0], { value: '12' }); Object.assign(sectorInputs[1], { value: '3' }); Object.assign(sectorInputs[2], { value: '4' });
  ctx.checkRainLaunchInconsistency();
  assert.deepEqual(sectorInputs.map(input => input.value), ['12', '3', '4']);
  assert.match(elements.get('#rain-launch-inconsistency').innerHTML, /Você pode salvar os volumes informados/);
  assert.match(elements.get('#rain-launch-inconsistency').innerHTML, /Preparo 12 mm, Cobrição 3 mm/);
  ctx.renderRainInconsistencyAlert('#rain-inconsistency-alert', [{ sector: '3002', label: '10/12 TA', items: [{ label: 'Preparo', volume: 5 }, { label: 'Cobrição', volume: 8 }] }]);
  assert.equal(elements.get('#rain-inconsistency-alert').hidden, false);
  assert.match(elements.get('#rain-inconsistency-alert').innerHTML, /Setor 3002 · 10\/12 TA: Preparo 5 mm, Cobrição 8 mm/);
  // Tabela: célula do setor com divergência gravada fica marcada, com os valores de cada frente.
  ctx.renderRainBoard({ ...BOARD, unit: { ...PPT, inconsistencies: [{ sector: '1535', ...shift('2026-12-10', 'A'),
    items: [{ label: 'Frente 04', volume: 27 }, { label: 'Frente 09', volume: 20 }] }] } });
  const marked = elements.get('#rain-board').innerHTML;
  assert.equal((marked.match(/is-inconsistent/g) || []).length, 1);
  assert.match(marked, /title="Volumes diferentes no setor: Setor 1535 · 10\/12 TA: Frente 04 27 mm, Frente 09 20 mm"/);
  ctx.renderRainBoard(BOARD);
  assert.doesNotMatch(elements.get('#rain-board').innerHTML, /is-inconsistent/);
  ctx.document.querySelectorAll = querySelectorAll;
  // Usina sem setor: nenhum campo de setor no popup, só o volume.
  const row = ctx.rainLaunchRowHtml({ key: 'USINA', label: 'Usina', sector: '', farm: 'Cocal', volume: 2.5, is_mill: true, in_position: true });
  assert.doesNotMatch(row, /rain-sector-input|data-rain-mill-sector/);
  assert.match(row, /value="2,5"/);
  assert.match(ctx.rainLaunchRowHtml({ key: '8', label: 'Frente 08', sector: '3803', farm: '', volume: null, is_mill: false, in_position: true }), /Sem cadastro/);

  // Abrir o seletor do lançamento e voltar ao grupo preserva o volume digitado.
  ctx.setReportUnit('NRD');
  ctx.launchFixture = {
    unit: 'NRD', date: '2026-12-10', shift: 'B', label: '10/12 TB', revision: 'r1',
    groups: [{ id: 1, name: 'Preparo e Plantio' }, { id: 2, name: 'Tratos Culturais' }],
    locations: [
      { key: '1@12', label: 'Preparo 01', group: 1, sector: '12', farm: 'Fazenda A', volume: 7, in_position: true },
      { key: '2@12', label: 'Tratos 02', group: 2, sector: '12', farm: 'Fazenda A', in_position: true }
    ]
  };
  vm.runInContext("rainSelectedGroup = '1'; rainLaunchGroup = '1'; rainLaunchData = launchFixture;", ctx);
  ctx.renderRainLaunchForm(ctx.launchFixture, { focus: false });
  const launchRows = elements.get('#rain-launch-rows');
  assert.match(launchRows.innerHTML, /Preparo 01/);
  assert.doesNotMatch(launchRows.innerHTML, /Tratos 02/);
  ctx.document.querySelectorAll = selector => selector === '#rain-launch-rows [data-rain-volume]'
    ? [{ dataset: { rainVolume: '1@12' }, value: '7,5' }] : [];
  ctx.onRainLaunchGroupChange({ target: { value: '' } });
  assert.match(launchRows.innerHTML, /Tratos 02/);
  assert.match(launchRows.innerHTML, /value="7,5"/);
  ctx.document.querySelectorAll = querySelectorAll;
  ctx.onRainLaunchGroupChange({ target: { value: '2' } });
  assert.doesNotMatch(launchRows.innerHTML, /Preparo 01/);
  assert.match(launchRows.innerHTML, /Tratos 02/);
  assert.equal(vm.runInContext('rainSelectedGroup', ctx), '1');
  const saves = [];
  const originalUnit = ctx.getReportUnit;
  const originalApi = ctx.apiRequest;
  ctx.getReportUnit = () => 'NRD';
  ctx.apiRequest = async (path, options) => {
    saves.push({ path, body: JSON.parse(options.body) });
    return { unit: 'NRD', label: '10/12 TB', saved: 1 };
  };
  ctx.showSavedRainShift = async () => {};
  ctx.document.querySelectorAll = selector => selector === '[data-rain-volume]'
    ? [{ dataset: { rainVolume: '2@12', rainSector: '12', rainLabel: 'Tratos 02' }, value: '4,5' }] : [];
  ctx.checkRainLaunchInconsistency();
  assert.match(elements.get('#rain-launch-inconsistency').innerHTML, /Tratos 02 4,5 mm, Preparo 01 7 mm/);
  await ctx.saveRainLaunch({ preventDefault() {} });
  assert.deepEqual(saves[0].body, { unit: 'NRD', date: '2026-12-10', shift: 'B', revision: 'r1',
    group: '2', volumes: { '2@12': 4.5 } });
  ctx.getReportUnit = originalUnit;
  ctx.apiRequest = originalApi;
  ctx.document.querySelectorAll = querySelectorAll;

  // A resposta atrasada do popup de NRD é descartada depois de trocar para PPT.
  const launchUnit = context('?unit=NRD', 'NRD', 'NRD', '/producao/chuva');
  const omittedStorage = new Map([['rain-emission-omitted-fronts:PPT', '["1"]']]);
  const emissionStorage = {
    getItem: key => omittedStorage.get(key) ?? null,
    setItem: (key, value) => omittedStorage.set(key, value)
  };
  launchUnit.ctx.localStorage = emissionStorage;
  launchUnit.ctx.document.querySelector('#rain-page').dataset.rainApi = '/api/production-rain';
  loadScripts(launchUnit.ctx, pageScripts('/ctt/chuva'), source => source.replace(/initializeRainPage\(\);\s*$/, ''));
  const turnIssues = [
    { sector: '12', ...shift('2026-12-09', 'B'), location_keys: ['1@12', '2@12'],
      items: [{ label: 'Preparo 01', volume: 7 }, { label: 'Tratos 02', volume: 3 }] },
    { sector: '12', ...shift('2026-12-10', 'A'), location_keys: ['1@12', '2@12'],
      items: [{ label: 'Preparo 01', volume: 8 }, { label: 'Tratos 02', volume: 5 }] }
  ];
  const turnBoard = { ...BOARD, unit: { ...PPT, locations: [
    { ...PPT.locations[1], key: '1@12', label: 'Preparo 01', sector: '12' },
    { ...PPT.locations[2], key: '2@12', label: 'Tratos 02', sector: '12' },
    { ...PPT.locations[3], key: '3@12', label: 'Frente sem medição própria', sector: '12' },
    { ...PPT.locations[2], key: '2@13', label: 'Tratos 02 em outro setor', sector: '13', in_position: false }
  ], inconsistencies: turnIssues } };
  launchUnit.ctx.renderRainPage(turnBoard);
  assert.match(launchUnit.elements.get('#rain-board').innerHTML, /Chuva registrada fora da posição do dia/);
  const turnAlert = launchUnit.elements.get('#rain-inconsistency-alert');
  assert.equal(turnAlert.hidden, true); // A referência é TB e as divergências são de outros turnos.
  const markedTurns = () => [...launchUnit.elements.get('#rain-board').innerHTML.matchAll(
    /class="([^"]*\bis-inconsistent\b[^"]*)" title="([^"]+)"/g)];
  assert.deepEqual(markedTurns().map(match => /rain-turn-([abc])/.exec(match[1])[1]), ['a', 'a']);
  launchUnit.ctx.toggleRainDay('2026-12-09');
  assert.deepEqual(markedTurns().map(match => /rain-turn-([abc])/.exec(match[1])[1]), ['b', 'a', 'b', 'a']);
  launchUnit.ctx.renderRainPage({ ...turnBoard, reference: { ...shift('2026-12-10', 'A'), explicit: true } });
  assert.equal(turnAlert.hidden, false);
  assert.match(turnAlert.innerHTML, /10\/12 TA/);
  assert.doesNotMatch(turnAlert.innerHTML, /09\/12 TB/);

  let resolveLaunch;
  launchUnit.ctx.apiRequest = url => new Promise(resolve => {
    assert.equal(url, '/api/production-rain/shift?unit=NRD');
    resolveLaunch = resolve;
  });
  launchUnit.ctx.renderRainInconsistencyAlert('#rain-launch-inconsistency', turnIssues);
  const oldLaunch = launchUnit.ctx.loadRainLaunchForm({ current: true });
  assert.equal(launchUnit.elements.get('#rain-launch-inconsistency').hidden, true);
  launchUnit.ctx.setReportUnit('PPT');
  resolveLaunch(ctx.launchFixture);
  await oldLaunch;
  assert.equal(vm.runInContext('rainLaunchData', launchUnit.ctx), null);
  launchUnit.ctx.apiRequest = async url => {
    assert.equal(url, '/api/production-rain/shift?unit=PPT');
    return ctx.launchFixture;  // Resposta da unidade incorreta.
  };
  await launchUnit.ctx.loadRainLaunchForm({ current: true });
  assert.match(launchUnit.elements.get('#rain-launch-rows').innerHTML, /não corresponde à unidade selecionada/);
  launchUnit.ctx.apiRequest = async () => ({ ...ctx.launchFixture, unit: 'PPT',
    locations: [ctx.launchFixture.locations[0], { ...ctx.launchFixture.locations[0], key: '1@14', sector: '14' }, ctx.launchFixture.locations[1]] });
  await launchUnit.ctx.loadRainLaunchForm({ current: true });
  const unitRows = launchUnit.elements.get('#rain-launch-rows');
  assert.match(unitRows.innerHTML, /data-rain-volume="1@12"[\s\S]*?<\/td>\s*<td class="rain-emission-column">\s*<input type="checkbox" data-rain-omit-location="1@12"/);
  assert.equal(unitRows.innerHTML.match(/data-rain-omit-location=/g).length, 3);
  assert.doesNotMatch(unitRows.innerHTML, /\bchecked\b/);
  const omissionInputs = ['1@12', '1@14', '2@13'].map(key => ({ dataset: { rainOmitLocation: key }, checked: false }));
  omissionInputs[0].checked = true;
  launchUnit.ctx.onRainLaunchOmissionChange({ target: omissionInputs[0] });
  launchUnit.ctx.renderRainLaunchForm(vm.runInContext('rainLaunchData', launchUnit.ctx), { focus: false });
  assert.match(unitRows.innerHTML, /data-rain-omit-location="1@12"[^>]*\bchecked\b/);
  assert.doesNotMatch(unitRows.innerHTML, /data-rain-omit-location="(?:1@14|2@13)"[^>]*\bchecked\b/);
  omissionInputs[0].checked = false;
  launchUnit.ctx.onRainLaunchOmissionChange({ target: omissionInputs[0] });
  assert.equal(launchUnit.ctx.productionRainOmittedLocations('PPT').size, 0);
  omissionInputs[0].checked = true;
  launchUnit.ctx.onRainLaunchOmissionChange({ target: omissionInputs[0] });
  assert.deepEqual([...launchUnit.ctx.productionRainOmittedLocations('PPT')], ['1@12']);
  assert.equal(launchUnit.ctx.productionRainOmittedLocations('NRD').size, 0);
  assert.match(unitRows.innerHTML, /data-rain-volume="1@14"/);
  const productionRequests = [];
  const unitQuery = launchUnit.ctx.document.querySelectorAll;
  launchUnit.ctx.apiRequest = async (path, options) => {
    productionRequests.push({ path, body: JSON.parse(options.body) });
    return { unit: 'PPT', label: '10/12 TB', saved: 1 };
  };
  launchUnit.ctx.document.querySelectorAll = selector => selector === '[data-rain-volume]'
    ? [
        { dataset: { rainVolume: '1@12', rainSector: '12' }, value: '3' },
        { dataset: { rainVolume: '1@14', rainSector: '14' }, value: '4' },
        { dataset: { rainVolume: '2@12', rainSector: '12' }, value: '5' }
      ] : [];
  launchUnit.ctx.showSavedRainShift = async () => {};
  await launchUnit.ctx.saveRainLaunch({ preventDefault() {} });
  assert.equal(productionRequests[0].path, '/api/production-rain/shift');
  assert.equal(productionRequests[0].body.excluded_locations, undefined);
  assert.deepEqual(productionRequests[0].body.volumes, { '1@12': 3, '1@14': 4, '2@12': 5 });
  const fixedPoint = { key: 'point:1', label: 'Recalque 02', point_type: 'Recalque',
    sector: 'Setor legado', farm: 'Fazenda A', in_position: true, volume: 7 };
  const unitWithFixedPoint = { ...PPT, locations: [...PPT.locations, {
    ...fixedPoint, point_type: 'Ponto fixo', farm: '', values: [7, 0], accumulated: 15
  }] };
  launchUnit.ctx.renderRainPage({ ...BOARD, unit: unitWithFixedPoint });
  const boardWithFixedPoint = launchUnit.elements.get('#rain-board').innerHTML;
  assert.match(boardWithFixedPoint, /Recalque 02[\s\S]*Frente 04[\s\S]*Frente 05/);
  assert.doesNotMatch(boardWithFixedPoint, /Pontos fixos/);
  assert.equal(boardWithFixedPoint.split('</thead>')[0], board.split('</thead>')[0]);
  assert.equal((boardWithFixedPoint.match(/rain-day-total rain-day-tone-[0-2]/g) || []).length, 3 * unitWithFixedPoint.locations.length);
  assert.match(boardWithFixedPoint, /rain-day-collapsed rain-day-tone-2"><button[^>]*data-rain-day="2026-12-09"/);
  assert.match(boardWithFixedPoint, /<th scope="col" class="rain-day-reference rain-turn-a">TA<\/th>/);
  assert.match(boardWithFixedPoint, /<th scope="col" class="rain-col-reference rain-day-reference rain-turn-b">TB<\/th>/);
  launchUnit.ctx.toggleRainDay('2026-12-09');
  const expandedDay = launchUnit.elements.get('#rain-board').innerHTML;
  assert.equal((expandedDay.match(/rain-day-collapsed/g) || []).length, 2);
  for (const turn of ['a', 'b', 'c']) {
    assert.match(expandedDay, new RegExp(`<th scope="col" class="rain-day-tone-2 rain-turn-${turn}">T${turn.toUpperCase()}</th>`));
  }
  assert.equal((expandedDay.match(/<th scope="col"[^>]*>T[ABC]<\/th>/g) || []).length, 5);
  launchUnit.ctx.toggleRainDay('2026-12-09');
  assert.deepEqual(Array.from(launchUnit.ctx.rainGroupLocations([ctx.launchFixture.locations[0], fixedPoint], '2'),
    item => item.key), ['point:1']);
  const fixedRows = launchUnit.ctx.rainRowsWithPoints([ctx.launchFixture.locations[0], fixedPoint],
    location => launchUnit.ctx.rainLaunchRowHtml(location), 5);
  assert.match(fixedRows, /Pontos fixos[\s\S]*Recalque 02[\s\S]*Preparo 01/);
  assert.match(fixedRows, /data-rain-volume="point:1"[^>]*data-rain-sector=""[\s\S]*data-rain-point-value="7"/);
  assert.doesNotMatch(fixedRows, /Setor legado/);
  const fixedInput = { dataset: { rainVolume: 'point:1', rainPointValue: '7' }, value: '' };
  launchUnit.ctx.document.querySelectorAll = selector => selector === '[data-rain-volume]' ? [fixedInput] : [];
  assert.deepEqual({ ...launchUnit.ctx.collectRainLaunchVolumes() }, {});
  fixedInput.value = '7';
  assert.deepEqual({ ...launchUnit.ctx.collectRainLaunchVolumes() }, {});
  fixedInput.value = '0';
  assert.deepEqual({ ...launchUnit.ctx.collectRainLaunchVolumes() }, { 'point:1': 0 });

  vm.runInContext('rainLaunchData = { ...rainLaunchData, partial_entries: true }', launchUnit.ctx);
  const blankField = { dataset: { rainVolume: '1@12', rainOriginalVolume: '3' }, value: '' };
  const zeroField = { dataset: { rainVolume: '2@12', rainOriginalVolume: '' }, value: '' };
  launchUnit.ctx.document.querySelectorAll = selector => selector === '[data-rain-volume]' ? [blankField, zeroField] : [];
  launchUnit.ctx.onRainLaunchVolumeInput({ target: blankField });
  const closedLaunches = [];
  const launchToasts = [];
  let refreshedLaunches = 0;
  launchUnit.ctx.closeModal = id => closedLaunches.push(id);
  launchUnit.ctx.showToast = message => launchToasts.push(message);
  launchUnit.ctx.showSavedRainShift = async () => { refreshedLaunches++; };
  launchUnit.ctx.apiRequest = async (path, options) => {
    const body = JSON.parse(options.body);
    productionRequests.push({ path, body });
    return { unit: 'PPT', label: '10/12 TB', saved: Object.keys(body.volumes).length };
  };
  await launchUnit.ctx.saveRainLaunch({ preventDefault() {} });
  assert.deepEqual(productionRequests.at(-1).body.volumes, {});
  assert.equal(closedLaunches.at(-1), 'rain-launch-modal');
  assert.equal(launchToasts.at(-1), 'Nenhuma alteração no lançamento de chuva.');
  assert.equal(refreshedLaunches, 0);
  zeroField.value = '0';
  launchUnit.ctx.onRainLaunchVolumeInput({ target: zeroField });
  await launchUnit.ctx.saveRainLaunch({ preventDefault() {} });
  assert.deepEqual(productionRequests.at(-1).body.volumes, { '2@12': 0 });
  assert.equal(refreshedLaunches, 1);
  launchUnit.ctx.document.querySelectorAll = unitQuery;

  const historical = context('?unit=PST', 'PST', 'PST', '/producao/chuva');
  historical.ctx.document.querySelector('#rain-page').dataset.rainApi = '/api/production-rain';
  loadScripts(historical.ctx, pageScripts('/ctt/chuva'), source => source.replace(/initializeRainPage\(\);\s*$/, ''));
  historical.ctx.openModal = () => {};
  vm.runInContext(`rainBoardData = {
    unit: { code: 'PST' }, current: { date: '2026-12-10' },
    reference: { explicit: true, date: '2026-12-08', shift: 'A' }
  }; rainSelectedReference = { date: '2026-12-09', shift: 'C' };`, historical.ctx);
  historical.ctx.apiRequest = async url => {
    assert.equal(url, '/api/production-rain/shift?unit=PST&date=2026-12-09&shift=C');
    return { ...ctx.launchFixture, unit: 'PST', date: '2026-12-09', shift: 'C', partial_entries: true,
      current_fronts: [
        { key: '1@12/67742', sector: '67742/12', label: 'Frente atual' },
        { key: '3@10/67743', sector: '67743/10', label: 'Frente nova' }
      ],
      locations: [
        { key: '1@12/67742', sector: '67742/12', label: 'Frente atual', volume: null },
        { key: '3@10/67743', sector: '67743/10', label: 'Frente nova', volume: null },
        { key: '1@10/67742', sector: '67742/10', label: 'Frente atual', volume: 8, recorded_position: true },
        { key: '1@11/67742', sector: '67742/11', label: 'Frente atual', volume: 3 },
        { key: '2@10/67743', sector: '67743/10', label: 'Frente encerrada', volume: 7 }
      ] };
  };
  await historical.ctx.openRainLaunch();
  assert.equal(historical.elements.get('#rain-launch-date').max, '2026-12-10');
  const primaryRows = historical.elements.get('#rain-launch-rows');
  const previousRows = historical.elements.get('#rain-launch-history-rows');
  assert.match(primaryRows.innerHTML, /data-rain-volume="1@12\/67742"/);
  assert.match(primaryRows.innerHTML, /data-rain-volume="3@10\/67743"/);
  assert.doesNotMatch(primaryRows.innerHTML, /Frente encerrada|data-rain-volume="1@(10|11)\/67742"/);
  assert.match(previousRows.innerHTML, /data-rain-volume="1@10\/67742"/);
  assert.doesNotMatch(previousRows.innerHTML, /Frente encerrada/);
  assert.equal(previousRows.hidden, true);
  historical.ctx.toggleRainLaunchHistory();
  assert.equal(previousRows.hidden, false);
  assert.equal(historical.elements.get('#rain-launch-history-toggle').attributes['aria-expanded'], 'true');
  const nrdLocations = {
    unit: 'NRD',
    current_fronts: [
      { key: '1@3000', sector: '3000', label: 'Cobrição' },
      { key: '1@3001', sector: '3001', label: 'Cobrição' },
      { key: '1@3002', sector: '3002', label: 'Cobrição' },
      { key: '2@3000', sector: '3000', label: 'Colheita Muda' }
    ]
  };
  nrdLocations.locations = [...nrdLocations.current_fronts,
    { key: '2@4', sector: '4', label: 'Colheita Muda', volume: 12 },
    { key: '3@100', sector: '100', label: 'Frente encerrada' }];
  const nrdPositions = historical.ctx.rainLaunchPositions(nrdLocations);
  assert.deepEqual(Array.from(nrdPositions.primary, position => position.key), ['1@3000', '1@3001', '1@3002', '2@3000']);
  assert.deepEqual(Array.from(nrdPositions.additional, position => position.key), ['2@4']);
  const sectionInputs = [
    { dataset: { rainVolume: '1@10/67742', rainSectionLock: '67742', rainOriginalVolume: '4' }, value: '4' },
    { dataset: { rainVolume: '2@11/67742', rainSectionLock: '67742', rainOriginalVolume: '9' }, value: '9' },
    { dataset: { rainVolume: '2@10/67743', rainSectionLock: '67743', rainOriginalVolume: '7' }, value: '7' },
    { dataset: { rainVolume: 'point:1', rainPointValue: '3' }, value: '3' }
  ];
  historical.ctx.document.querySelectorAll = selector => selector.includes('[data-rain-volume]') ? sectionInputs : [];
  assert.deepEqual({ ...historical.ctx.collectRainLaunchVolumes() }, {});
  sectionInputs[0].value = '0';
  historical.ctx.onRainLaunchVolumeInput({ target: sectionInputs[0] });
  assert.deepEqual(sectionInputs.map(input => input.value), ['0', '0', '7', '3']);
  assert.deepEqual({ ...historical.ctx.collectRainLaunchVolumes() }, { '1@10/67742': 0, '2@11/67742': 0 });
  assert.match(historical.ctx.rainLaunchRowHtml({
    key: '3@12/67742', section_lock: '67742', sector: '67742/12', label: 'Frente 3', volume: 8, in_position: true
  }), /data-rain-section-lock="67742"[^>]*value="0"/);

  const pstBoard = { ...BOARD, unit: { ...PPT, code: 'PST' } };
  historical.ctx.apiRequest = async url => {
    assert.equal(url, '/api/production-rain?unit=PST&date=2026-12-01&shift=B');
    return { ...pstBoard, reference: { ...shift('2026-12-01', 'B'), explicit: true } };
  };
  vm.runInContext("rainBoardData.reference = { date: '2026-11-21', shift: 'A' };", historical.ctx);
  await historical.ctx.showSavedRainShift(shift('2026-12-01', 'B'));
  assert.equal(historical.elements.get('#rain-reference-date').value, '2026-12-01');
  historical.ctx.apiRequest = async url => {
    assert.equal(url, '/api/production-rain?unit=PST');
    return pstBoard;
  };
  await historical.ctx.showSavedRainShift(shift('2026-12-10', 'B'));
  assert.equal(historical.elements.get('#rain-reference-date').value, '2026-12-10');

  const pointSetup = context('?unit=NRD', 'NRD', 'NRD', '/producao/cadastros');
  const pointsContext = pointSetup.ctx;
  const pointElement = pointsContext.document.querySelector;
  const pointTab = pointElement('#rain-points-tab');
  const pointPanel = pointElement('#rain-points-panel');
  pointTab.dataset.catalogTab = 'rain-points';
  pointPanel.dataset.catalogSection = 'rain-points';
  const unitNames = { NRD: 'Narandiba', PPT: 'Paraguaçu Paulista' };
  const allowedUnits = pointsContext.document.querySelectorAll('[data-report-unit]')
    .filter(button => Object.hasOwn(unitNames, button.dataset.reportUnit));
  allowedUnits.forEach(button => { button.title = unitNames[button.dataset.reportUnit]; });
  pointsContext.document.querySelectorAll = selector => ({
    '[data-report-unit]': allowedUnits, '[data-catalog-tab]': [pointTab], '[data-catalog-section]': [pointPanel]
  })[selector] || [];
  pointsContext.location = new URL(pointsContext.window.location.href);
  pointsContext.openModal = id => { pointElement(`#${id}`).hidden = false; };
  pointsContext.closeModal = id => { pointElement(`#${id}`).hidden = true; };
  pointsContext.showToast = () => {};
  const pointRequests = [];
  const savedPoints = [{ id: 1, version: 1, unit_code: 'NRD', name: 'Base <NRD>', is_active: true }];
  pointsContext.apiRequest = async (path, options) => {
    const body = options?.body && JSON.parse(options.body);
    pointRequests.push({ path, body });
    if (body) {
      const existing = savedPoints.find(point => point.id === body.id);
      if (existing) Object.assign(existing, { name: body.name, is_active: body.is_active ?? existing.is_active, version: existing.version + 1 });
      else savedPoints.push({ id: 2, version: 1, unit_code: body.unit, name: body.name, is_active: true });
      return { ok: true };
    }
    assert.equal(path, '/api/production-rain/points?scope=all');
    return { points: savedPoints.map(point => ({ ...point })) };
  };
  loadScripts(pointsContext, ['producao/production-rain-points.js', 'producao/production-catalog.js']);
  pointTab.listeners.click();
  await new Promise(setImmediate);
  const pointList = pointElement('#rain-points-list');
  assert.equal(pointTab.attributes['aria-selected'], 'true');
  assert.match(pointList.innerHTML, /Base &lt;NRD&gt;/);
  assert.match(pointList.innerHTML, /data-rain-point-edit="1"/);
  assert.equal(pointRequests.at(-1).path, '/api/production-rain/points?scope=all');
  const pointModal = pointElement('#rain-points-modal');
  const pointUnit = pointElement('#rain-points-unit');
  const pointName = pointElement('#rain-points-name');
  const submitPoint = () => pointElement('#rain-points-form').listeners.submit({ preventDefault() {} });
  pointElement('#rain-points-open').listeners.click();
  assert.equal(pointModal.hidden, false);
  assert.equal(pointUnit.value, 'NRD');
  assert.match(pointUnit.innerHTML, /NRD — Narandiba/);
  assert.match(pointUnit.innerHTML, /PPT — Paraguaçu Paulista/);
  assert.doesNotMatch(pointUnit.innerHTML, /RBR|PST/);
  pointUnit.value = 'PPT';
  pointName.value = 'Recalque PPT';
  await submitPoint();
  assert.deepEqual(pointRequests.at(-2).body, { unit: 'PPT', name: 'Recalque PPT' });
  assert.equal(pointRequests.at(-1).path, '/api/production-rain/points?scope=all');
  assert.equal(pointModal.hidden, true);
  assert.equal(pointsContext.getReportUnit(), 'NRD');
  assert.match(pointList.innerHTML, /Recalque PPT/);
  const requestsBeforeUnitChange = pointRequests.length;
  pointsContext.setReportUnit('PPT');
  await new Promise(setImmediate);
  assert.equal(pointRequests.length, requestsBeforeUnitChange);
  assert.match(pointList.innerHTML, /Recalque PPT/);
  assert.match(pointList.innerHTML, /Base &lt;NRD&gt;/);
  pointsContext.setReportUnit('NRD');
  pointList.listeners.click({ target: { closest: () => ({ dataset: { rainPointEdit: '2' } }) } });
  assert.equal(pointModal.hidden, false);
  assert.equal(pointUnit.disabled, true);
  assert.equal(pointUnit.value, 'PPT');
  assert.equal(pointName.value, 'Recalque PPT');
  pointName.value = 'Base Central PPT';
  await submitPoint();
  assert.deepEqual(pointRequests.at(-2).body, { unit: 'PPT', id: 2, version: 1, name: 'Base Central PPT' });
  assert.equal(pointRequests.at(-1).path, '/api/production-rain/points?scope=all');
  assert.match(pointList.innerHTML, /Base Central PPT/);
  pointList.listeners.click({ target: { closest: () => ({ dataset: { rainPointEdit: '2' } }) } });
  await pointElement('#rain-points-toggle').listeners.click();
  assert.deepEqual(pointRequests.at(-2).body, { unit: 'PPT', id: 2, version: 2, name: 'Base Central PPT', is_active: false });
  assert.match(pointList.innerHTML, /Inativo/);

  // Imagem da emissão global: grade 2 × 2 do modelo, sem depender da tela da Chuva CTT.
  const standalone = context('?unit=PPT', 'PPT', 'PPT', '/emitir-posicao-global').ctx;
  standalone.localStorage = emissionStorage;
  const texts = [];
  const fakeCtx = new Proxy({
    measureText: text => ({ width: String(text).length * 4 }),
    fillText: text => texts.push(String(text))
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  standalone.document.createElement = () => ({
    width: 0, height: 0, getContext: () => fakeCtx, toBlob(callback) { callback({ width: this.width, height: this.height }); }
  });
  loadScripts(standalone, [...EXPORT_SCRIPTS, 'core/field-rain.js', 'reports-export/rain-export.js']);
  const off = code => ({ code, name: code, title: code, off_season: true, locations: [], launched: [], last_update: null });
  const reportReference = letter => shift('2026-12-10', letter);
  const report = {
    reference: reportReference('B'), window: WINDOW, generated_at: 1765380000,
    units: [PPT, { ...PPT, code: 'NRD', name: 'NARANDIBA' }, { ...off('RBR'), name: 'RIO BRILHANTE' }, { ...PPT, code: 'PST', name: 'PASSA TEMPO' }]
  };
  const productionReport = { ...report, units: [
    { ...PPT, locations: [
      { ...PPT.locations[1], key: '1@12', label: 'Preparo omitido' },
      { ...PPT.locations[2], key: '1@14', label: 'Preparo outro setor' },
      { ...PPT.locations[3], key: '2@13', label: 'Tratos mantido' }
    ] },
    { ...PPT, code: 'NRD', locations: [{ ...PPT.locations[1], key: '1@12', label: 'Preparo em NRD' }] }
  ] };
  const filteredReport = standalone.productionRainEmissionReport(productionReport);
  assert.deepEqual(Array.from(filteredReport.units[0].locations, item => item.key), ['1@14', '2@13']);
  assert.equal(productionReport.units[0].locations.length, 3);
  await standalone.generateRainReportImageBlob(filteredReport, { compact: true });
  assert(texts.includes('Tratos mantido') && texts.includes('Preparo em NRD') && texts.includes('Preparo outro setor'));
  assert(!texts.includes('Preparo omitido'));
  texts.length = 0;
  launchUnit.ctx.onRainLaunchOmissionChange({ target: { dataset: { rainOmitLocation: '1@12' }, checked: false } });
  assert.equal(standalone.productionRainEmissionReport(productionReport).units[0].locations.length, 3);
  const image = await standalone.generateRainReportImageBlob(report);
  // Layout aprovado (1708 px de largura, escala 2 sobre 854).
  assert.equal(image.width, 854 * 2);
  assert.equal(image.height, 1080 * 2);
  for (const expected of ['GRUPO COCAL  ·  COA / CTT – COLHEITA', 'Informativo de Chuva', 'DATA DE REFERÊNCIA', '10/12/2026',
    'Referência até o turno B', 'PARAGUAÇU PAULISTA', 'RIO BRILHANTE', 'ENTRESSAFRA', 'Safra encerrada',
    'Acumulado 07/12 a 09/12  ·  Turnos de 10/12 até 15h00 (turno B)', 'desde 08/12 TA',
    'FRENTE / LOCAL', 'SETOR', 'TURNO A', 'TURNO B', 'TURNO C', 'ACUM. 3', 'DIAS', '106', 'Frente 35', 'Santa Rosa <script>',
    'Turnos A e B do dia 10/12/2026  ·  ACUM. 3 DIAS = 07/12 + 08/12 + 09/12  ·  Os lançamentos do dia entram no acumulado apenas do dia seguinte.']) {
    assert(texts.includes(expected), `texto ausente na imagem: ${expected}`);
  }
  // Fazendas no formato do modelo e turno depois da referência em branco.
  assert.equal(standalone.rainReportTitleCase('FAZENDA LAGOA DOURADA II - DOIS CORAÇÕES'), 'Fazenda Lagoa Dourada II - Dois Corações');
  assert.equal(standalone.rainReportTitleCase('FAZENDA LOANDA E GUAROPE'), 'Fazenda Loanda e Guarope');
  assert.deepEqual(JSON.parse(JSON.stringify(standalone.rainReportShiftValues({ values: [4, 0] }, report))), [{ value: 4 }, { value: 0 }, { blank: true }]);
  assert(texts.includes('Acumulado 07/12 a 09/12  ·  Turnos de 10/12 até 14h00 (turno B)'));
  const caption = (code, letter) => standalone.rainReportUnitCaption({ code }, { ...report, reference: reportReference(letter) });
  for (const code of ['PPT', 'NRD']) {
    assert.deepEqual(['A', 'B', 'C'].map(letter => caption(code, letter).match(/até (\S+)/)[1]), ['06h00', '15h00', '23h00']);
  }
  for (const code of ['RBR', 'PST']) {
    assert.deepEqual(['A', 'B', 'C'].map(letter => caption(code, letter).match(/até (\S+)/)[1]), ['05h00', '14h00', '22h00']);
  }
  // Na Produção, só a fileira da unidade com mais frentes cresce.
  const many = { ...PPT, locations: Array.from({ length: 16 }, (_, index) => location(`Frente ${index}`, '1', 'Fazenda', [1, 1, 1, 1, 1, 1, 1, 1, 1], 9)) };
  const compactImage = await standalone.generateRainReportImageBlob(report, { compact: true });
  assert.equal(compactImage.height, (95 + 248 + 9 + 248 + 45) * 2);
  texts.length = 0;
  const tall = await standalone.generateRainReportImageBlob({ ...report, units: [many, ...report.units.slice(1)] }, { compact: true });
  assert.equal(tall.height - compactImage.height, (16 - PPT.locations.length) * 40 * 2);
  assert(texts.includes('Frente 15'));
  // Emissão de unidade: compara as alturas do CTT e da Produção.
  texts.length = 0;
  const unitImage = await standalone.generateRainReportImageBlob({ ...report, units: [PPT] });
  assert.equal(unitImage.width, 854 * 2);
  assert.equal(unitImage.height, (95 + 248 + 80 + 45) * 2);
  assert(texts.includes('PARAGUAÇU PAULISTA') && !texts.includes('NARANDIBA') && !texts.includes('ENTRESSAFRA'));
  const compactUnit = await standalone.generateRainReportImageBlob({ ...report, units: [PPT] }, { compact: true });
  assert.equal(compactUnit.height, (95 + 248 + 45) * 2);
  await assert.rejects(standalone.generateRainReportImageBlob({ ...report, units: [] }), /incompleto/);
  await assert.rejects(standalone.generateRainReportImageBlob({ ...report, units: [PPT, PPT, PPT, PPT, PPT] }), /incompleto/);
  // Chuva da Produção: só as unidades liberadas (aqui 2), cabeçalho e ficha vazia do módulo.
  texts.length = 0;
  const empty = { ...off('NRD'), name: 'NARANDIBA', empty_title: 'SEM FRENTES', empty_caption: 'Sem lançamentos de frentes',
    empty_text: 'Nenhuma frente lançada em Frentes e serviços nos últimos 3 dias.' };
  const production = await standalone.generateRainReportImageBlob({ ...report, units: [PPT, empty] }, {
    kicker: 'GRUPO COCAL  ·  PRODUÇÃO AGRÍCOLA', compact: true
  });
  assert.equal(production.width, 854 * 2);
  assert.equal(production.height, compactUnit.height);
  for (const expected of ['GRUPO COCAL  ·  PRODUÇÃO AGRÍCOLA', 'SEM FRENTES', 'Sem lançamentos de frentes',
    'Nenhuma frente lançada em Frentes e serviços nos últimos 3 dias.']) {
    assert(texts.includes(expected), `texto ausente na imagem da Produção: ${expected}`);
  }
  assert(!texts.includes('ENTRESSAFRA'));
  texts.length = 0;
  const pointImage = await standalone.generateRainReportImageBlob({ ...report, units: [unitWithFixedPoint] }, { compact: true });
  assert.deepEqual(texts.filter(label => ['Recalque 02', 'Frente 04'].includes(label)), ['Recalque 02', 'Frente 04']);
  assert(!texts.some(label => /pontos? fixos?/i.test(label)));
  assert(!texts.includes('Setor legado'));
  assert.equal(pointImage.height - compactUnit.height, 40 * 2);
  standalone.setProductionRainLocationOmitted('PPT', 'point:1', true);
  const pointReport = standalone.productionRainEmissionReport({ ...report, units: [{ ...PPT, locations: [...PPT.locations, fixedPoint] }] });
  assert.equal(pointReport.units[0].locations.length, PPT.locations.length);
  console.log('OK: chuva CTT — volumes, legendas do modelo, quadro de 3 dias, lançamento só do volume e imagem da emissão global.');
}

function rainCaption(standalone) {
  return standalone.rainColumnsCaption(WINDOW);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
