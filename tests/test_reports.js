const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { BASE_SCRIPTS, EXPORT_SCRIPTS, loadScripts, pageScripts, withoutInitializeApp } = require('./page_scripts.js');

function context(search = '?unit=PPT', stored = 'NRD', baseUnit = 'PPT', pathname = '/', userId = '7') {
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      value: '', textContent: '', innerHTML: '', listeners: {},
      addEventListener(type, handler) { this.listeners[type] = handler; },
      attributes: {}, dataset: {},
      style: {}, hidden: false,
      contains(target) { return target === this || target?.parent === this; },
      querySelector() { return element('#mock-focus-target'); },
      focus() { ctx.focused = selector; },
      setAttribute(key, value) { this.attributes[key] = value; }, classList: { add() {}, remove() {}, toggle() {} }
    });
    return elements.get(selector);
  };
  const listeners = {};
  const unitButtons = ['PPT', 'NRD', 'RBR', 'PST'].map(code => {
    const button = element(`[data-report-unit="${code}"]`);
    button.dataset.reportUnit = code;
    return button;
  });
  const link = { href: 'http://localhost/sacarose', pathname: '/sacarose' };
  const ctx = vm.createContext({
    URL, URLSearchParams, console, Date, setTimeout, clearTimeout,
    setInterval(handler, delay) { (ctx.intervals ||= []).push({ handler, delay }); ctx.clockInterval = { handler, delay }; },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    document: {
      body: { dataset: { userId, userName: 'Operador Teste', userRole: 'user', userBaseUnit: baseUnit,
        fieldStatuses: fs.readFileSync(path.join(__dirname, '../backend/services/field_statuses.json'), 'utf8') }, classList: { add() {}, remove() {} } },
      querySelector: element,
      querySelectorAll: selector => selector === '[data-unit-context]' ? [link] : selector === '[data-report-unit]' ? unitButtons : [],
      addEventListener(type, handler) { (listeners[type] ||= []).push(handler); },
      dispatchEvent(event) { (listeners[event.type] || []).forEach(handler => handler(event)); }
    },
    window: { innerWidth: 1280, innerHeight: 720, addEventListener() {}, location: { search, href: `http://localhost${pathname}${search}`, origin: 'http://localhost' } },
    history: { replaceState(...args) { ctx.lastURL = args[2]; } },
    sessionStorage: { getItem(key) { ctx.storageKey = key; return stored; }, setItem(key, value) { ctx.storageKey = key; ctx.stored = value; } },
    localStorage: {
      getItem() { throw new Error('Dados operacionais não devem vir do cache compartilhado.'); },
      removeItem(key) { ctx.removedStorageKey = key; }
    },
  });
  loadScripts(ctx, BASE_SCRIPTS);
  return { ctx, elements, link };
}


async function testFieldEmissionAtrWarnings() {
  const { ctx, elements } = context();
  loadScripts(ctx, pageScripts('/emitir-posicao-global'));
  const button = elements.get('#emit-global-position');
  const emit = () => button.listeners.click({ currentTarget: button });
  const units = ['PPT', 'NRD', 'RBR', 'PST'].map((code, i) => ({
    code, manual_atr: [130, null, 0, 0][i], rows: [['01', '101', '', 'EM ATIVIDADE', '129,15']],
    metrics: [['', '', '900 TN/H'], ['', '', '0 TN/H'], [], [], [], []]
  }));
  const weighing = { reference_at: 1, units: units.map(({ code }, i) => ({
    code, loads_day: i === 3 ? 0 : 1, milling_day_t: i === 3 ? 0 : 1200,
    milling_shift_tph: 0, atr: 140
  })) };
  const original = JSON.stringify(units);
  let accept = false;
  let generated = 0;
  let downloads = 0;
  const prompts = [];
  ctx.askConfirmation = async options => { prompts.push(options); return accept; };
  ctx.apiRequest = async path => path === '/api/units' ? { units } : weighing;
  ctx.generateReportImageBlob = async () => { generated++; return {}; };
  ctx.downloadBlobFile = () => { downloads++; };
  await emit();
  assert.equal(prompts.length, 1);
  assert.deepEqual(Array.from(prompts[0].details), ['NRD · ATR não informado', 'RBR · ATR zerado (0,00 kg/t)']);
  assert.deepEqual([generated, downloads, button.disabled], [0, 0, false]);
  assert.match(elements.get('#position-emission-status').textContent, /cancelada/);
  accept = true;
  await emit();
  assert.deepEqual([prompts.length, generated, downloads], [2, 1, 1]);
  assert.equal(JSON.stringify(units), original);
  units[1].manual_atr = 132;
  units[2].manual_atr = 127.5;
  await emit();
  assert.deepEqual([prompts.length, generated, downloads], [2, 2, 2]);
  // Sem SELECT há apenas a moagem do turno digitada. Indústria sozinha não dispara aviso.
  weighing.reference_at = null;
  units[3].metrics[1][2] = '780 TN/H';
  await emit();
  assert.deepEqual(Array.from(prompts[2].details), ['PST · ATR zerado (0,00 kg/t)']);
  accept = false;
  ctx.console = { ...console, warn() {} };
  ctx.apiRequest = async path => {
    if (path === '/api/units') return { units };
    throw new Error('Consulta indisponível');
  };
  await emit();
  assert.match(prompts[3].message, /consulta da balança falhou/);
  assert.deepEqual([generated, downloads, button.disabled], [3, 3, false]);
}

async function main() {
  await testFieldEmissionAtrWarnings();
  const { ctx, elements, link } = context('?unit=rbr');
  assert.equal(ctx.removedStorageKey, 'posicao-campo-v1-state');
  for (const [hour, expected] of [[0, 'Boa noite!'], [4, 'Boa noite!'], [5, 'Bom dia!'], [11, 'Bom dia!'], [12, 'Boa tarde!'], [17, 'Boa tarde!'], [18, 'Boa noite!'], [23, 'Boa noite!']]) {
    assert.equal(ctx.greetingForHour(hour), expected);
  }
  assert.equal(ctx.clockInterval.delay, 1000);
  ctx.Date = class extends Date { constructor() { super(2026, 9, 6, 11, 59, 59); } };
  ctx.clockInterval.handler();
  assert.equal(elements.get('#greeting').textContent, 'Bom dia, Operador Teste!');
  assert.equal(elements.get('#today').textContent, '06/10/2026');
  assert.equal(elements.get('#current-time').textContent, '11:59');
  ctx.Date = class extends Date { constructor() { super(2026, 9, 6, 12, 0, 0); } };
  ctx.clockInterval.handler();
  assert.equal(elements.get('#greeting').textContent, 'Boa tarde, Operador Teste!');
  assert.equal(elements.get('#current-time').textContent, '12:00');
  ctx.Date = Date;
  assert.equal(ctx.getReportUnit(), 'RBR');
  assert.equal(elements.get('[data-report-unit="RBR"]').attributes['aria-pressed'], 'true');
  assert.equal(elements.get('[data-report-unit="PPT"]').attributes['aria-pressed'], 'false');
  assert.equal(link.href, '/sacarose?unit=RBR');
  assert.equal(ctx.matchesReportUnit('Usina Paraguaçu Paulista', 'PPT'), true);
  assert.equal(ctx.matchesReportUnit('UNIDADE - NRD', 'PPT'), false);
  assert.equal(ctx.matchesReportUnit('', 'PPT'), false);
  assert.equal(context('?unit=invalida', 'PST').ctx.getReportUnit(), 'PST');
  assert.equal(context('', 'invalida').ctx.getReportUnit(), 'PPT');
  assert.equal(context('', 'PPT', 'NRD').ctx.getReportUnit(), 'NRD', 'Entrada inicial sempre usa a unidade base');
  assert.equal(context('?unit=PST', 'PPT', 'NRD').ctx.getReportUnit(), 'PST', 'URL pode escolher outra unidade');
  assert.equal(context('', 'RBR', 'NRD', '/sacarose').ctx.getReportUnit(), 'RBR', 'Navegação mantém a unidade escolhida');
  const sacarose = context('?unit=PPT', 'NRD', 'PPT', '/sacarose').ctx;
  loadScripts(sacarose, pageScripts('/sacarose'),
    source => source.replace(/loadData\(\)\.catch\(.*\);\s*$/, ''));
  vm.runInContext(`
    sectorBase = [{ sector: '101', section: '10' }, { sector: '101', section: '20' }];
    savedUnits = { PPT: [{ front: '12', sector: '101', section: '' }] };
    sacaroseUnits = { ...savedUnits };
    collectRows = () => [{ front: '12', sector: '101', section: '10' }];
  `, sacarose);
  assert.equal(sacarose.hasUnsavedChanges('PPT'), false, 'Seção inferida na abertura não sinaliza edição');
  vm.runInContext("collectRows = () => [{ front: '12', sector: '101', section: '20' }];", sacarose);
  assert.equal(sacarose.hasUnsavedChanges('PPT'), true, 'Troca explícita da seção sinaliza edição');
  assert.equal(context('', null, 'PST', '/sacarose').ctx.getReportUnit(), 'PST');
  assert.equal(context('', null, 'XYZ').ctx.getReportUnit(), 'PPT');
  assert.equal(context('', null, 'NRD', '/', '8').ctx.storageKey, 'posicao-campo-report-unit:8');
  assert.equal(ctx.storageKey, 'posicao-campo-report-unit:7');
  loadScripts(ctx, pageScripts('/'), withoutInitializeApp);
  ctx.renderDashboard();
  elements.get('[data-report-unit="PST"]').listeners.click();
  ctx.renderDashboard();
  assert.equal(elements.get('[data-report-unit="PST"]').attributes['aria-pressed'], 'true');
  assert.equal(elements.get('[data-report-unit="RBR"]').attributes['aria-pressed'], 'false');
  assert.equal(ctx.stored, 'PST');
  assert.equal(link.href, '/sacarose?unit=PST');

  const refresh = context('?unit=PPT');
  loadScripts(refresh.ctx, pageScripts('/'), withoutInitializeApp);
  refresh.ctx.setupEvents();
  vm.runInContext(`
    unitMeta = { PPT: { version: 1 }, NRD: { version: 9 } };
    units[1].observation = 'Dados da NRD';
    units[1].metrics = makeMetrics([1100]);
    weighingSummary = {
      work_date: '2026-11-17', reference_at: 1794960000, last_import: { imported_at: 1 },
      units: [{ code: 'NRD', work_date: '2026-11-17', reference_at: 1794960000, data_until: 1794960000,
        closed_until: 1794960001, loads_day: 2, milling_day_t: 880, milling_projection_t: 980 }]
    };
  `, refresh.ctx);
  refresh.ctx.loadUnitEditor(0);
  const untouched = vm.runInContext('[units[1], unitMeta.NRD, weighingSummary.units[0]]', refresh.ctx);
  const requests = [];
  let resolvePosition;
  refresh.ctx.showToast = () => {};
  refresh.ctx.apiRequest = async path => {
    requests.push(path);
    if (path === '/api/units?unit=PPT') return new Promise(resolve => { resolvePosition = resolve; });
    if (path === '/api/weighings/summary?unit=PPT') return {
      work_date: '2026-11-18', last_import: { imported_at: 2 },
      units: [{ code: 'PPT', work_date: '2026-11-18', reference_at: 1795046400, data_until: 1795046400,
        closed_until: 1795046401, loads_day: 3,
        milling_day_t: 1500, milling_projection_t: 1800 }]
    };
    return {};
  };
  const refreshButton = refresh.elements.get('#dashboard-refresh');
  const refreshing = refreshButton.listeners.click({ currentTarget: refreshButton });
  assert(refreshButton.disabled);
  refresh.ctx.setReportUnit('NRD');
  resolvePosition({ units: [{ code: 'PPT', observation: 'PPT atualizado',
    metrics: refresh.ctx.makeMetrics([900]) }], meta: { PPT: { version: 2 } } });
  await refreshing;
  assert.deepEqual(requests, ['/api/units?unit=PPT', '/api/weighings/summary?unit=PPT', '/api/front-notes?unit=NRD',
    '/api/front-equipment?unit=NRD']);
  assert.equal(refresh.ctx.getReportUnit(), 'NRD');
  assert(!refreshButton.disabled);
  assert.equal(vm.runInContext('units[0].observation', refresh.ctx), 'PPT atualizado');
  assert.equal(vm.runInContext('unitMeta.PPT.version', refresh.ctx), 2);
  assert.equal(vm.runInContext('editorUnitVersion', refresh.ctx), 1);
  assert.equal(vm.runInContext('units[1]', refresh.ctx), untouched[0]);
  assert.equal(vm.runInContext('unitMeta.NRD', refresh.ctx), untouched[1]);
  assert.equal(vm.runInContext('weighingSummary.units.find(unit => unit.code === "NRD")', refresh.ctx), untouched[2]);
  const nrdOverview = refresh.ctx.managementReportHtml();
  assert.match(nrdOverview, /Visão geral · NRD/);
  assert.match(nrdOverview, /class="mr-kpi is-yellow"><small>Indústria<\/small><strong>1\.100 <em>t\/h<\/em><\/strong><\/article><article class="mr-kpi is-green"><small>Moagem no turno/);
  assert.match(nrdOverview, /Processado no dia<\/small><strong>880 /);

  const deletion = context('?unit=NRD');
  loadScripts(deletion.ctx, pageScripts('/'), withoutInitializeApp);
  deletion.ctx.setupEvents();
  vm.runInContext("weighingSummary = { units: [{ code: 'NRD', imported_loads: 2, batch_id: 'current' }] };", deletion.ctx);
  deletion.ctx.renderDashboard();
  const deleteButton = deletion.elements.get('#dashboard-delete-weighings');
  assert.equal(deleteButton.hidden, false);
  const deleteRequests = [];
  deletion.ctx.apiRequest = async (path, options) => {
    deleteRequests.push([path, options?.method, options?.body]);
    return options?.method === 'DELETE' ? { removed: 2 } : { units: [] };
  };
  deletion.ctx.askConfirmation = async () => false;
  await deleteButton.listeners.click({ currentTarget: deleteButton });
  assert.equal(deleteRequests.length, 0);
  deletion.ctx.askConfirmation = async options => {
    assert.match(options.title, /NRD/);
    return true;
  };
  await deleteButton.listeners.click({ currentTarget: deleteButton });
  assert.deepEqual(deleteRequests[0], ['/api/weighings/import', 'DELETE', '{"unit":"NRD","batch_id":"current"}']);
  assert.equal(deleteButton.hidden, true);
  assert.match(nrdOverview, /Balança até 17\/11/);
  assert.doesNotMatch(nrdOverview, /PPT|1\.500|data-overview-unit/);
  refresh.ctx.setReportUnit('PPT');
  const pptOverview = refresh.ctx.managementReportHtml();
  assert.match(pptOverview, /Visão geral · PPT/);
  assert.match(pptOverview, /Indústria<\/small><strong>900 <em>t\/h<\/em>/);
  assert.match(pptOverview, /Processado no dia<\/small><strong>1\.500 /);
  assert.match(pptOverview, /Balança até 18\/11/);
  assert.doesNotMatch(pptOverview, /NRD|880/);
  assert.doesNotMatch(refresh.elements.get('#units-grid').innerHTML, /Painel gerencial · Balança/);
  // Preencher: o ATR da frente já vem com o calculado pela balança e só é gravado se mudar.
  const savedSummary = vm.runInContext('weighingSummary', refresh.ctx);
  vm.runInContext(`weighingSummary = {
      work_date: '2026-11-18', reference_at: 1795046400,
      units: [{ code: 'PPT', work_date: '2026-11-18', reference_at: 1795046400, data_until: 1795046400,
        closed_until: 1795046401, loads_day: 3, fronts: [{ front: '05', atr: 135.15, tons: 60 }, { front: '19', atr: 140.3, tons: 20 }] }]
    };
    editorFrontAtr = editorFrontAtrValues(units[0]);`, refresh.ctx);
  const calculatedRow = refresh.ctx.frontRowHtml('FT 05', '5010', 'EM ATIVIDADE', '');
  assert.match(calculatedRow, /class="atr-input is-calculated"[^>]*value="135,15"[^>]*data-calculated="135,15"/);
  assert.match(calculatedRow, /title="ATR da balança: 135,15"/);
  const typedRow = refresh.ctx.frontRowHtml('FT 19', '1900', 'EM ATIVIDADE', '141');
  assert.match(typedRow, /class="atr-input"[^>]*value="141"[^>]*data-calculated="140,30"/);
  assert.match(refresh.ctx.frontRowHtml('FT 77', '7700', 'EM ATIVIDADE', ''), /value="" data-calculated=""/);
  const fakeRow = (front, atr, calculated, saved = '') => ({ querySelector: selector => ({
    '.front-input': { value: front }, '.sector-input': { value: '1' },
    '.status-input': { value: 'EM ATIVIDADE', dataset: {} },
    '.atr-input': { value: atr, dataset: { calculated, saved } } })[selector] });
  const originalQueryAll = refresh.ctx.document.querySelectorAll;
  refresh.ctx.document.querySelectorAll = selector => selector === '.front-edit-row'
    ? [
      fakeRow('FT 05', '135,15', '135,15'),
      fakeRow('FT 19', '141', '140,30'),
      fakeRow('FT 77', '', ''),
      fakeRow('FT 78', '135,15', '135,15', '135,15')
    ]
    : originalQueryAll(selector);
  assert.equal(JSON.stringify(refresh.ctx.collectFrontRows().map(row => row[4])), '["","141","","135,15"]');
  refresh.ctx.document.querySelectorAll = originalQueryAll;
  refresh.ctx.savedSummary = savedSummary;
  vm.runInContext('weighingSummary = savedSummary; editorFrontAtr = new Map();', refresh.ctx);
  vm.runInContext(`units[0].rows = [['FT 99', '9900', '', 'EM ATIVIDADE', '']];
    units[0].observation = 'Observação atual';`, refresh.ctx);
  refresh.ctx.apiRequest = async path => {
    assert.match(path, /^\/api\/weighings\/summary\?date=2026-11-18/);
    assert.match(path, /unit=PPT&position=1/);
    return {
      work_date: '2026-11-18', reference_at: 1795046400,
      units: [{ code: 'PPT', work_date: '2026-11-18', data_until: 1795046400,
        closed_until: 1795032000, position_until: 1795032000, loads_day: 2, milling_day_t: 700,
        milling_shift_tph: 275, fronts: [{ front: '5', atr: 119.5 }] }],
      position: { unit: { code: 'PPT', rows: [['FT 05', '5010', '', 'PARADA', '']],
        metrics: refresh.ctx.makeMetrics([950]),
        observation: 'Observação do fechamento' } },
      note_summaries: { 'ft 05': { texts: ['Acontecimento do corte'] } }
    };
  };
  vm.runInContext("managementReportDate = '2026-11-18'; managementReportTime = '17:00';", refresh.ctx);
  await refresh.ctx.loadManagementReport();
  assert.match(refresh.ctx.managementReportHtml(), /Processado no dia<\/small><strong>700 /);
  assert.match(refresh.ctx.managementReportHtml(), /Indústria<\/small><strong>950 <em>t\/h<\/em>/);
  assert.match(refresh.ctx.managementReportHtml(), /value="17:00"/);
  refresh.ctx.renderDashboard();
  const closingGrid = refresh.elements.get('#units-grid').innerHTML;
  for (const text of ['FT 05', 'PARADA', '5010', '119,50', '275', 'Observação do fechamento', 'Acontecimento do corte']) {
    assert(closingGrid.includes(text), text);
  }
  assert.doesNotMatch(closingGrid, /FT 99|Observação atual/);
  assert.equal(refresh.elements.get('#open-data-modal').hidden, true);
  refresh.ctx.openModal = () => {};
  refresh.ctx.apiRequest = async path => {
    assert.match(path, /front=FT\+05&cutoff=1795032000/);
    return { text: 'Detalhe no horário', revision: 1 };
  };
  const loadClosingNotes = refresh.ctx.loadFieldFrontObservation;
  let closingNotes;
  refresh.ctx.loadFieldFrontObservation = (...args) => (closingNotes = loadClosingNotes(...args));
  refresh.ctx.openFieldFrontDetails(0);
  assert.doesNotMatch(refresh.elements.get('#field-front-detail-content').innerHTML, /<form/);
  await closingNotes;
  assert.match(refresh.elements.get('#field-front-detail-content').innerHTML, /<textarea[^>]*readonly/);
  assert.equal(refresh.elements.get('#field-front-note-text').value, 'Detalhe no horário');

  let resolveOld;
  refresh.ctx.apiRequest = path => path.includes('hora=17%3A00')
    ? new Promise(resolve => { resolveOld = resolve; })
    : Promise.resolve({ units: [{ code: 'PPT', position_until: 1795035600 }], position: null });
  const outdatedClosing = refresh.ctx.loadManagementReport();
  vm.runInContext("managementReportTime = '18:00';", refresh.ctx);
  await refresh.ctx.loadManagementReport();
  resolveOld({ units: [{ code: 'PPT', position_until: 1795032000 }] });
  await outdatedClosing;
  assert.equal(refresh.ctx.managementReportView().cutoff, 1795035600);

  vm.runInContext("managementReportTime = '';", refresh.ctx);
  await refresh.ctx.loadManagementReport();
  assert.match(refresh.ctx.managementReportHtml(), /Processado no dia<\/small><strong>1\.500 /);
  refresh.ctx.renderDashboard();
  assert.match(refresh.elements.get('#units-grid').innerHTML, /FT 99|Observação atual/);
  assert.equal(refresh.elements.get('#open-data-modal').hidden, false);

  // Exports run without app.js: no dashboard globals or editor dependencies.
  const standalone = context().ctx;
  const drawn = [];
  const fakeCtx = new Proxy({ measureText: text => ({ width: String(text).length * 7 }), createLinearGradient: () => ({ addColorStop() {} }), createRadialGradient: () => ({ addColorStop() {} }) }, {
    get: (target, key) => key in target ? target[key] : () => {}
  });
  standalone.document.createElement = () => {
    const canvas = { width: 0, height: 0, getContext: () => fakeCtx, toBlob(callback) { callback({ width: this.width, height: this.height }); } };
    return canvas;
  };
  // Emissões sem o painel: só os scripts de emissão (global e Sacarose).
  loadScripts(standalone, [...EXPORT_SCRIPTS, 'reports-export/sacarose-export.js']);
  standalone.loadSacaroseHeaderIconImage = async () => null;
  standalone.drawSacaroseExportUnit = (ctx, code) => { drawn.push({ code }); return 200; };
  const unit = { code: 'NRD', name: 'Narandiba', rows: [['1', '10', 'green', 'EM ATIVIDADE']], rain: [] };
  const global = ['PPT', 'NRD', 'RBR', 'PST'].map(code => ({ ...unit, code }));
  // A emissão global usa o layout da referência (780 px, escala 2,5x)
  // e desenha cada unidade em globalDrawCard.
  const drawGlobalCard = standalone.globalDrawCard;
  standalone.globalDrawCard = (ctx, layout, unit) => drawn.push({ code: unit.code, layout });
  const globalImage = await standalone.generateReportImageBlob(global);
  assert.equal(globalImage.width, 1950);
  assert.deepEqual(drawn.map(item => item.code).sort(), ['NRD', 'PPT', 'PST', 'RBR']);
  standalone.globalDrawCard = drawGlobalCard;
  await assert.rejects(standalone.generateReportImageBlob([unit]), /quatro unidades/);

  // Dados da imagem "Troca de Turno CTT": a balança substitui o digitado; sem pesagem, vale o digitado.
  const typed = [['', 'INDÚSTRIA', '850 TN/H'], ['', 'MOAGEM TURNO', '700 TN/H'], ['', 'ENTREGA TURNO', '690 TN/H'],
    ['', 'ESTOQUE', '40 CARGAS', 'stock'], ['', 'MOAGEM ÚLT. 3 H', '710 TN/H'], ['', 'ENTREGA ÚLT. 3 H', '705 TN/H']];
  const ppt = standalone.normalizeReportUnit({ code: 'PPT', name: 'PARAGUAÇU PAULISTA', metrics: typed,
    rows: [['FT 02', '1631', '', 'EM ATIVIDADE', ''], ['FT 19', '3432', '', 'SOLO ÚMIDO', '125']] }, 0);
  const summary = { reference_at: 1, support: [
    { front: '19', from_unit: 'NRD', to_unit: 'PPT', loads: 12, tons: 410.5, atr: 127.91 },
    { front: '05', from_unit: 'PPT', to_unit: 'RBR', loads: 3, tons: 98 }],
    units: [{ code: 'PPT', loads_day: 300, milling_shift_tph: 846.6, delivery_shift_tph: 818, stock_loads: 48,
      milling_last3h_tph: 832, delivery_last3h_tph: 878, atr: 118.64, milling_day_t: 11763, milling_projection_t: 18822,
      fronts: [{ front: '02', atr: 121.06 }, { front: '19', home_unit: 'NRD', atr: 127.91 }] }] };
  const data = standalone.fieldUnitIndicators(ppt, summary);
  const labels = [];
  fakeCtx.fillText = text => labels.push(String(text));
  await standalone.generateReportImageBlob([ppt, ...global.filter(unit => unit.code !== 'PPT')], {
    ...summary, units: [{ ...summary.units[0], received: [{ front: '19', home_unit: 'NRD', atr: 127.91 }] }]
  });
  assert(labels.includes('Troca de Turno'));
  assert(labels.includes('DATA DE REFERÊNCIA'));
  assert(labels.includes('PROCESSADO DIA'));
  assert(labels.includes('ATR GERAL'));
  assert(labels.includes('últ. 3 h · 832'));
  assert(!labels.some(label => label.includes('da ind.') || label.startsWith('ind. ')));
  assert(!labels.includes('ATR RECEBIDO'));
  assert.deepEqual([data.industry, data.millingShift, data.deliveryShift, data.stock, data.milling3h, data.delivery3h,
    data.atr, data.day, data.projection], [850, 846.6, 818, 48, 832, 878, null, 11763, 18822]);
  assert.equal(standalone.fieldUnitsAtr([data]).atr, null);
  assert.equal(data.active, 1, 'Solo úmido não conta como frente em atividade');
  assert.equal(data.frontAtr(ppt.rows[0]), '121,06', 'Sem ATR digitado, usa o ATR da balança da frente');
  assert.equal(data.frontAtr(ppt.rows[1]), '125', 'O ATR digitado tem prioridade');
  // 846,6 ÷ 850 = 99,6%: barra amarela (verde só a partir de 100%).
  assert.equal(standalone.globalIndustryShare(data).color, '#fdcc05');
  // Correção dos "Indicadores do turno": vale só no fechamento em que foi feita (ref = data_until).
  summary.units[0].data_until = 1794772799;
  summary.units[0].closed_until = 1794772800;
  const corrected = standalone.normalizeReportUnit({ ...ppt, image_overrides: { ref: 1794772799,
    values: { millingShift: 850.5, stock: 50, day: 11945, atr: 132.45 } } }, 0);
  const fixed = standalone.fieldUnitIndicators(corrected, summary);
  assert.deepEqual([fixed.millingShift, fixed.stock, fixed.day, fixed.deliveryShift, fixed.balance.millingShift, fixed.balance.stock],
    [850.5, 50, 11945, 818, 846.6, 48]);
  assert.equal(fixed.atr, 132.45);
  assert.equal(standalone.fieldUnitsAtr([fixed]).atr, 132.45);
  assert.deepEqual(Array.from(fixed.corrected), ['millingShift', 'stock', 'day', 'atr']);
  const earlier = { ...summary, units: [{ ...summary.units[0], closed_until: 1794751200, stock_loads: 31, milling_day_t: 5367.7 }] };
  const historical = standalone.fieldUnitIndicators(corrected, earlier);
  assert.deepEqual([historical.day, historical.stock, historical.corrected.length], [5367.7, 31, 0]);
  assert.deepEqual([historical.atr, historical.atrRequired], [null, false]);

  const batchId = 'a'.repeat(32);
  const batchCorrection = standalone.normalizeReportUnit({ ...corrected,
    image_overrides: { ...corrected.image_overrides, batch_id: batchId } }, 0);
  const currentBatch = { ...summary, units: [{ ...summary.units[0], batch_id: batchId }] };
  assert.equal(standalone.fieldUnitIndicators(batchCorrection, currentBatch).day, 11945);
  assert.equal(standalone.fieldUnitIndicators(corrected, currentBatch).day, 11763, 'Correção antiga sem lote');
  const replacedBatch = { ...summary, units: [{ ...summary.units[0], batch_id: 'b'.repeat(32), milling_day_t: 11900 }] };
  const reimported = standalone.fieldUnitIndicators(batchCorrection, replacedBatch);
  assert.deepEqual([reimported.closingRef, reimported.closingBatchId, reimported.day, reimported.corrected.length],
    [1794772799, 'b'.repeat(32), 11900, 0]);
  assert.deepEqual([reimported.atr, reimported.atrRequired], [132.45, true]);

  const wizard = context('?unit=PPT');
  loadScripts(wizard.ctx, pageScripts('/'), withoutInitializeApp);
  wizard.ctx.requestAnimationFrame = callback => callback();
  wizard.ctx.showToast = message => { wizard.ctx.toast = message; };
  wizard.ctx.setupEvents();
  wizard.ctx.testWeighing = currentBatch;
  vm.runInContext('weighingSummary = testWeighing; renderMetricsForm(units[0]); setEditorStep(1);', wizard.ctx);
  const metricsForm = wizard.elements.get('#metrics-form');
  assert.match(metricsForm.innerHTML, /data-override-key="atr"[^>]+aria-required="true" value=""/);
  assert.match(wizard.ctx.managementReportHtml(), /Aguardando conferência no Preencher/);
  const nextStep = wizard.elements.get('#wizard-next').listeners.click;
  nextStep();
  assert.equal(vm.runInContext('currentEditorStep', wizard.ctx), 1);
  assert.match(wizard.ctx.toast, /ATR geral conferido/);
  const manualAtr = wizard.ctx.document.querySelector('#metrics-form [data-override-key="atr"]');
  manualAtr.value = '0,00';
  manualAtr.dataset = { overrideKey: 'atr', balance: '118.64' };
  const wizardQueryAll = wizard.ctx.document.querySelectorAll;
  wizard.ctx.document.querySelectorAll = selector => selector === '#metrics-form [data-override-key]' ? [manualAtr] : wizardQueryAll(selector);
  nextStep();
  assert.equal(vm.runInContext('currentEditorStep', wizard.ctx), 2);
  const confirmedDraft = vm.runInContext('collectImageOverrides(editorWeighingClosing)', wizard.ctx);
  assert.equal(confirmedDraft.values.atr, 0);
  assert.equal(confirmedDraft.batch_id, batchId);
  wizard.ctx.nextWeighing = replacedBatch;
  vm.runInContext('refreshEditorWeighing = async () => (weighingSummary = nextWeighing);', wizard.ctx);
  await wizard.elements.get('#operation-form').listeners.submit({ preventDefault() {} });
  assert.equal(vm.runInContext('currentEditorStep', wizard.ctx), 1);
  assert.match(metricsForm.innerHTML, /data-override-key="atr"[^>]+value=""/);
  assert.equal(manualAtr.value, '0,00', 'O ATR em edição continua no campo após uma nova importação');
  wizard.ctx.nextWeighing = currentBatch;
  vm.runInContext('weighingSummary = nextWeighing; renderMetricsForm(units[0]);', wizard.ctx);
  const frontFields = {
    '.front-input': { value: 'FT 02' }, '.sector-input': { value: '1631' },
    '.status-input': { value: 'EM ATIVIDADE', dataset: {} }, '.atr-input': { value: '0', dataset: { calculated: '121,06' } },
  };
  const previousQueryAll = wizard.ctx.document.querySelectorAll;
  wizard.ctx.document.querySelectorAll = selector => selector === '.front-edit-row'
    ? [{ querySelector: selector => frontFields[selector] }] : previousQueryAll(selector);
  const operationForm = wizard.elements.get('#operation-form');
  vm.runInContext('units[0].metrics[1][2] = "820 TN/H";', wizard.ctx);
  const millingInput = wizard.ctx.document.querySelector('.metric-input[data-metric-index="1"]');
  millingInput.dataset.overrideKey = 'millingShift';
  millingInput.value = millingInput.defaultValue = '847';
  operationForm.querySelectorAll = () => [];
  wizard.ctx.closeModal = () => {};
  wizard.ctx.refreshUnitsAfterSave = async () => {};
  let savedPosition;
  wizard.ctx.saveUnitToServer = async (index, unit, version, atrBatchId) => {
    assert.equal(atrBatchId, batchId);
    savedPosition = unit;
    return { unit };
  };
  nextStep();
  await operationForm.listeners.submit({ preventDefault() {} });
  assert.equal(savedPosition.image_overrides.values.atr, 0);
  assert.equal(savedPosition.metrics[1][2], '820 TN/H', 'Salvar ATR preserva a moagem manual anterior');
  assert.equal(savedPosition.rows[0][4], '0');
  const zeroUnit = wizard.ctx.fieldUnitIndicators(savedPosition, currentBatch);
  assert.deepEqual([zeroUnit.atr, savedPosition.manual_atr, zeroUnit.frontAtr(savedPosition.rows[0])], [0, 0, '0']);
  assert.equal(standalone.fieldUnitIndicators(savedPosition, replacedBatch).atr, 0);
  assert.match(wizard.ctx.managementReportHtml(), /0,00 <em>kg\/t<\/em>/);
  wizard.ctx.renderMetricsForm(savedPosition);
  assert.match(metricsForm.innerHTML, /data-override-key="atr"[^>]+value="0"/);

  // Sem SELECT, o ATR da unidade é informado no mesmo campo e fica na posição.
  wizard.ctx.nextWeighing = { reference_at: null, units: [] };
  vm.runInContext('weighingSummary = nextWeighing; renderMetricsForm(units[0]);', wizard.ctx);
  assert.match(metricsForm.innerHTML, /data-override-key="atr"[^>]+value="0"/);
  assert.doesNotMatch(metricsForm.innerHTML, /data-override-key="day"|metrics-balance-reset/);
  manualAtr.value = '120,123';
  assert.equal(wizard.ctx.checkEditorManualAtr(null), false);
  wizard.ctx.saveUnitToServer = async (index, unit, version, atrBatchId) => {
    assert.equal(atrBatchId, null);
    savedPosition = unit;
    return { unit };
  };
  for (const [text, expected] of [['135,50', 135.5], ['0,00', 0], ['', null]]) {
    manualAtr.value = text;
    wizard.ctx.setEditorStep(2);
    await operationForm.listeners.submit({ preventDefault() {} });
    assert.equal(savedPosition.manual_atr, expected);
    wizard.ctx.renderMetricsForm(savedPosition);
    assert.match(metricsForm.innerHTML, new RegExp(`data-override-key="atr"[^>]+value="${expected ?? ''}"`));
    const manualPosition = standalone.normalizeReportUnit(savedPosition, 0);
    const manualIndicators = standalone.fieldUnitIndicators(manualPosition, null);
    assert.equal(manualIndicators.atr, expected);
    assert.equal(manualIndicators.frontAtr(manualPosition.rows[0]), '0');
    assert.equal(standalone.fieldUnitIndicators(manualPosition, replacedBatch).atr, expected);
    if (expected !== null) {
      assert.ok(wizard.ctx.managementReportHtml().includes(`${text} <em>kg/t</em>`));
      const start = labels.length;
      await standalone.generateReportImageBlob(global.map(unit => unit.code === 'PPT' ? manualPosition : unit), null);
      assert.ok(labels.slice(start).includes(text), `ATR manual na imagem: ${text}`);
    }
  }

  const stoppedUnit = { ...corrected, rows: [['FT 02', '', '', 'PARADA'], ['FT 19', '', '', 'PARADO']] };
  const currentWeighing = { ...summary.units[0], zero_milling_at_latest_close: true,
    hours: [{ hour: 20, shift: 'C', milling_t: 0, delivery_t: 0, loads: 0, trucks: 0 }] };
  const stoppedSummary = { ...summary, units: [currentWeighing] };
  const stopped = standalone.fieldUnitIndicators(stoppedUnit, stoppedSummary);
  assert.deepEqual([stopped.projectionStopped, stopped.projection, stopped.day, stopped.stock],
    [true, null, 11945, 50]);
  const resumedUnit = { ...stoppedUnit, rows: [stoppedUnit.rows[0], ['FT 19', '', '', 'EM ATIVIDADE']] };
  const resumed = standalone.fieldUnitIndicators(resumedUnit, stoppedSummary);
  assert.deepEqual([resumed.projectionStopped, resumed.projection], [false, 18822]);
  assert.equal(standalone.fieldIndicatorTotals([stopped, resumed]).projection, 18822);
  assert.equal(standalone.fieldIndicatorTotals([stopped]).projection, null);
  assert.equal(standalone.fieldUnitIndicators(stoppedUnit, summary).projection, 18822);
  assert.equal(standalone.fieldUnitIndicators({ ...stoppedUnit, rows: [] }, stoppedSummary).projection, 18822);
  assert.equal(standalone.fieldUnitIndicators({ ...stoppedUnit, rows: [['FT 02', '', '', '']] }, stoppedSummary).projection, 18822);
  const idleAllDay = { ...stoppedSummary, units: [{ ...currentWeighing, loads_day: 0,
    milling_day_t: 0, milling_projection_t: 0 }] };
  assert.equal(standalone.fieldUnitIndicators(resumedUnit, idleAllDay).projection, 0);
  ctx.testOverviewUnit = stoppedUnit;
  ctx.testProjectionSummary = stoppedSummary;
  ctx.setReportUnit('PPT');
  vm.runInContext('units[0] = testOverviewUnit; weighingSummary = testProjectionSummary', ctx);
  assert.match(ctx.managementReportHtml(), /Unidade parada/);
  assert.match(ctx.managementReportHtml(), /300 cargas pesadas/);
  ctx.testOverviewUnit = resumedUnit;
  vm.runInContext('units[0] = testOverviewUnit', ctx);
  assert.doesNotMatch(ctx.managementReportHtml(), /Unidade parada/);
  vm.runInContext('weighingSummary = null', ctx);

  summary.units[0].data_until = 1794776399;  // outro SELECT importado: a correção deixa de valer
  summary.units[0].closed_until = 1794776400;
  const stale = standalone.fieldUnitIndicators(corrected, summary);
  assert.deepEqual([stale.millingShift, stale.stock, stale.corrected.length], [846.6, 48, 0]);
  // Moagem do dia consolidada: soma das 4 unidades (processado e projeção), como o modelo
  // (11.763 + 16.498 + 12.390 + 6.612 = 47.263 t; projeções 78.354 t). Unidade sem balança fica fora.
  const consolidated = standalone.fieldIndicatorTotals([[11763, 18822], [16498, 26342], [12390, 21240], [6612, 11950]]
    .map(([day, projection]) => ({ rows: [], active: 0, day, projection, atr: null })));
  assert.deepEqual([consolidated.day, consolidated.projection], [47263, 78354]);
  const partial = standalone.fieldIndicatorTotals([{ rows: [], active: 0, day: 100, projection: 240, atr: null },
    { rows: [], active: 0, day: null, projection: null, atr: null }]);
  assert.deepEqual([partial.day, partial.projection], [100, 240]);
  const fallback = standalone.fieldUnitIndicators(ppt, null);
  // O ATR das frentes e o da balança não substituem o geral manual.
  assert.deepEqual([fallback.millingShift, fallback.stock, fallback.atr, fallback.day], [700, 40, null, null]);
  const noAtr = { ...summary, units: [{ ...summary.units[0], atr: null }] };
  const frontsAtr = standalone.fieldUnitIndicators(ppt, noAtr);
  assert.equal(frontsAtr.atr, null);
  assert.equal(standalone.fieldUnitsAtr([frontsAtr]).atr, null);
  const weighedFronts = { ...summary, units: [{ ...summary.units[0], atr: null,
    fronts: [{ front: '02', atr: 121.06, tons: 300 }, { front: '19', atr: 130, tons: 100 }] }] };
  assert.equal(standalone.fieldUnitsAtr([standalone.fieldUnitIndicators(ppt, weighedFronts)]).atr, null);
  const zeroFront = { ...ppt, rows: [[...ppt.rows[0].slice(0, 4), '0'], ppt.rows[1]] };
  assert.equal(standalone.fieldUnitIndicators(zeroFront, weighedFronts).frontAtr(zeroFront.rows[0]), '0');
  assert.equal(standalone.fieldUnitsAtr([{ day: 50, atr: 0 }, { day: 75, atr: 120 }, { day: 100, atr: null }]).atr, 72);
  // ATR médio geral ponderado pelo processado do dia de cada unidade:
  // (118,64 × 11.763 + 128,41 × 16.498) ÷ 28.261.
  const weighted = standalone.fieldIndicatorTotals([[118.64, 11763], [128.41, 16498], [null, 12390]]
    .map(([atr, day]) => ({ rows: [], active: 0, day, projection: null, atr })));
  assert.equal(weighted.atrUnits, 2);
  assert.equal(weighted.atrWeighted, true);
  assert(Math.abs(weighted.atr - (118.64 * 11763 + 128.41 * 16498) / 28261) < 1e-9);
  // Mesmo quando o valor digitado coincide com a balança, vale o número informado.
  const sampledSummary = { reference_at: 1, units: [
    { code: 'PPT', loads_day: 2, milling_day_t: 50, atr: 100.01, atr_weight_t: 25, atr_sample_kg: 2500.125 },
    { code: 'NRD', loads_day: 1, milling_day_t: 75, atr: 120.01, atr_weight_t: 75, atr_sample_kg: 9000.375 }
  ] };
  const sampled = standalone.fieldIndicatorTotals([{ ...ppt, manual_atr: 100.01 }, { ...ppt, code: 'NRD', manual_atr: 120.01 }]
    .map(unit => standalone.fieldUnitIndicators(unit, sampledSummary)));
  assert(Math.abs(sampled.atr - 112.01) < 1e-9);
  assert.equal(standalone.fieldIndicatorNumber(sampled.atr, 2), '112,01');
  // Reimportar troca a análise da balança, preservando o último ATR manual, inclusive zero.
  const four = ['PPT', 'NRD', 'RBR', 'PST'].map((code, i) => ({
    ...ppt, code, manual_atr: [120, 135.50, 130, 0][i]
  }));
  const importSummary = { reference_at: 1, units: four.map(({ code }, i) => ({
    code, loads_day: 1, milling_day_t: 10 * (i + 1), atr: 115
  })) };
  const manualTotal = () => standalone.fieldIndicatorTotals(four.map(unit => standalone.fieldUnitIndicators(unit, importSummary)));
  assert.equal(manualTotal().atr, 78.10);
  four[1].manual_atr = 142.75;
  importSummary.units.forEach(unit => { unit.atr = 158; });
  assert.equal(manualTotal().atr, 79.55);
  const start = labels.length;
  await standalone.generateReportImageBlob(four, importSummary);
  assert.ok(labels.slice(start).includes('79,55'));
  assert.ok(labels.slice(start).includes('142,75'));
  // Correção digitada no ATR da unidade vale no geral, ponderada pela moagem dela.
  const corrected2 = standalone.fieldIndicatorTotals([{ rows: [], active: 0, day: 50, atr: 110, atrWeight: 25, atrSample: null },
    { rows: [], active: 0, day: 75, atr: 120, atrWeight: 75, atrSample: 9000 }]);
  assert(Math.abs(corrected2.atr - (110 * 50 + 120 * 75) / 125) < 1e-9);
  // Unidade sem moagem no dia não entra na média (não tem cana processada para pesar); sem moagem
  // em nenhuma, não há ATR geral.
  const noMilling = standalone.fieldIndicatorTotals([[118.64, 11763], [128.41, 0], [119.8, null]]
    .map(([atr, day]) => ({ rows: [], active: 0, day, projection: null, atr })));
  assert.deepEqual([noMilling.atr, noMilling.atrUnits, noMilling.atrWithoutMilling], [118.64, 1, 2]);
  const atrTotals = standalone.fieldIndicatorTotals([118.64, 128.41, 119.8, 113.78, null]
    .map(atr => ({ rows: [], active: 0, day: null, projection: null, atr })));
  assert.deepEqual([atrTotals.atr, atrTotals.atrUnits, atrTotals.atrWeighted, atrTotals.atrWithoutMilling], [null, 0, false, 4]);
  drawn.length = 0;
  await standalone.generateSacaroseReportImageBlob(['PPT'], { PPT: [{ front: '1', sector: '10' }], NRD: [{ front: '9', sector: '90' }] }, []);
  assert.deepEqual(drawn.map(item => item.code), ['PPT']);
  const rows = standalone.getSacaroseExportRows('PPT', { PPT: [{ front: '1', sector: '10', exclude_image: true }, { front: '2', sector: '20' }] }, [{ sector: '20', section: '1', description: 'Fazenda' }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].description, 'Fazenda');
  console.log('OK: saudação, filtro compartilhado, isolamento de unidades e emissões HD.');
}

module.exports = { context };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
