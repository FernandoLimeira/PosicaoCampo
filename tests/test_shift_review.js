const assert = require('node:assert/strict');
const vm = require('node:vm');
const { context } = require('./test_reports.js');
const { loadScripts, pageScripts, withoutInitializeApp } = require('./page_scripts.js');
const { loadDemoUnits } = require('./fixtures_units.js');

async function main() {
  const { ctx } = context('?unit=PPT');
  loadScripts(ctx, pageScripts('/'), withoutInitializeApp);
  ctx.refreshEditorSaveStatus = () => {};
  const messages = [];
  ctx.showToast = message => messages.push(message);
  const observation = ctx.document.querySelector('#observation-input');
  observation.value = 'Observação anterior';
  const response = { unit: 'PPT', work_date: '2026-10-22', shift: 'A', total: 2, last_note_id: 12,
    suggested_text: 'Frente 01 · Setor 101\nManutenção em andamento\n\nRetorno previsto às 07h' };
  const requests = [];
  ctx.apiRequest = async (path, options) => { requests.push({ path, options }); return response; };
  ctx.resetEditorObservations({ code: 'PPT' });
  await ctx.loadEditorObservations();
  assert.equal(observation.value, response.suggested_text);
  assert(!requests.some(request => request.options?.method === 'PUT'), 'Abrir não salva automaticamente');
  assert.equal(vm.runInContext('editorObservationContext.appliedPeriod.last_note_id', ctx), 12);

  observation.value += '\nEquipe já avisada.';
  const reviewed = observation.value;
  const savedPeriod = { work_date: response.work_date, shift: response.shift, last_note_id: 12 };
  ctx.resetEditorObservations({ code: 'PPT', observation_period: savedPeriod });
  ctx.apiRequest = async path => {
    assert(path.includes('after_id=12'));
    return { ...response, total: 0, suggested_text: '' };
  };
  await ctx.loadEditorObservations();
  assert.equal(observation.value, reviewed, 'Reabrir preserva a revisão sem repetir acontecimentos');
  ctx.apiRequest = async () => ({ ...response, total: 1, last_note_id: 13, suggested_text: 'Frente 02 · Setor 102\nAguardar pipa' });
  await ctx.loadEditorObservations();
  assert.equal(observation.value, reviewed + '\n\nFrente 02 · Setor 102\nAguardar pipa');
  assert.equal(vm.runInContext('editorObservationContext.appliedPeriod.last_note_id', ctx), 13);
  const latest = observation.value;
  ctx.apiRequest = async () => { throw new Error('Sem rede'); };
  await ctx.loadEditorObservations();
  assert.equal(observation.value, latest);

  ctx.resetEditorObservations({ code: 'PPT', observation_period: savedPeriod });
  ctx.apiRequest = async () => ({ ...response, shift: 'B', last_note_id: 20, suggested_text: 'Acontecimentos do novo turno' });
  await ctx.loadEditorObservations();
  assert.equal(observation.value, 'Acontecimentos do novo turno');

  // Consultas atrasadas não sobrescrevem digitação, janelas fechadas ou outra unidade.
  const pending = [];
  ctx.apiRequest = () => new Promise(resolve => pending.push(resolve));
  ctx.resetEditorObservations({ code: 'PPT' });
  const editing = ctx.loadEditorObservations();
  observation.value = 'Texto digitado pelo analista';
  pending[0](response);
  await editing;
  assert.equal(observation.value, 'Texto digitado pelo analista');
  assert.equal(vm.runInContext('editorObservationContext.appliedPeriod', ctx), null);

  ctx.resetEditorObservations({ code: 'PPT' });
  const closed = ctx.loadEditorObservations();
  ctx.document.querySelector('#data-modal').hidden = true;
  pending[1](response);
  await closed;
  assert.equal(observation.value, 'Texto digitado pelo analista');
  ctx.document.querySelector('#data-modal').hidden = false;
  ctx.resetEditorObservations({ code: 'PPT' });
  const previous = ctx.loadEditorObservations();
  ctx.resetEditorObservations({ code: 'NRD' });
  const recent = ctx.loadEditorObservations();
  pending[3]({ ...response, unit: 'NRD', shift: 'B', suggested_text: 'Somente NRD' });
  await recent;
  pending[2](response);
  await previous;
  assert.equal(observation.value, 'Somente NRD');
  ctx.resetEditorObservations({ code: 'NRD' });
  ctx.apiRequest = async () => ({ ...response, suggested_text: 'x'.repeat(10001) });
  await ctx.loadEditorObservations();
  assert.equal(observation.value.length, 10001, 'Texto extenso não pode ser cortado');
  assert(messages.some(message => message.includes('10.000')));

  loadDemoUnits(vm, ctx);
  vm.runInContext(`moduleAccess.dashboard = {view: true, edit: true};
    units[0].observation = 'Texto da imagem'; units[0].observation_period = {shift: 'A', work_date: '2026-10-22', last_note_id: 12};
    unitMeta = {PPT: {version: 1}}; selectedUnitIndex = 0; serverStateReady = true;`, ctx);
  ctx.requestAnimationFrame = callback => callback();
  ctx.openModal = id => { ctx.document.querySelector('#' + id).hidden = false; };
  ctx.closeModal = id => { ctx.document.querySelector('#' + id).hidden = true; };
  ctx.renderDashboard = () => {};
  assert.match(vm.runInContext('fieldEmissionObservation(units[0], {historical: false})', ctx), /data-edit-emission-observation/);
  assert.doesNotMatch(vm.runInContext('fieldEmissionObservation(units[0], {historical: true})', ctx), /data-edit-emission-observation/);
  ctx.openEmissionObservation();
  const modal = ctx.document.querySelector('#field-emission-observation-modal');
  const input = ctx.document.querySelector('#field-emission-observation-input');
  const form = ctx.document.querySelector('#field-emission-observation-form');
  const button = { disabled: false };
  const state = { textContent: '' };
  form.elements = { observation: input };
  form.querySelector = selector => selector === '[type="submit"]' ? button : state;
  assert.equal(input.value, 'Texto da imagem');
  assert.equal(modal.hidden, false);
  input.value = 'Texto revisado\nRetorno às 15h';
  const latestUnit = JSON.parse(vm.runInContext('JSON.stringify(units[0])', ctx));
  latestUnit.changes = 'Mudança editada por outro analista';
  const savedRequests = [];
  ctx.apiRequest = async (path, options) => {
    assert.equal(path, '/api/units/PPT');
    const payload = JSON.parse(options.body);
    savedRequests.push(payload);
    if (savedRequests.length === 1) throw Object.assign(new Error('Conflito'), {
      status: 409, payload: { current: { unit: latestUnit, meta: { version: 2 } } }
    });
    return { unit: payload.unit, meta: { version: 3 } };
  };
  await ctx.submitEmissionObservation({ preventDefault() {}, currentTarget: form });
  assert.deepEqual(savedRequests.map(request => request.expected_version), [1, 2]);
  assert.equal(savedRequests[1].unit.observation, 'Texto revisado\nRetorno às 15h');
  assert.equal(savedRequests[1].unit.changes, latestUnit.changes);
  assert.deepEqual(savedRequests[1].unit.observation_period, latestUnit.observation_period);
  assert.equal(modal.hidden, true);

  ctx.openEmissionObservation();
  input.value = 'Minha alteração concorrente';
  let contestedCalls = 0;
  ctx.apiRequest = async () => {
    contestedCalls += 1;
    const unit = JSON.parse(vm.runInContext('JSON.stringify(units[0])', ctx));
    unit.observation = 'Alteração de outro analista';
    throw Object.assign(new Error('Conflito'), { status: 409, payload: { current: { unit, meta: { version: 4 } } } });
  };
  await ctx.submitEmissionObservation({ preventDefault() {}, currentTarget: form });
  assert.equal(contestedCalls, 1);
  assert.equal(input.value, 'Minha alteração concorrente');
  assert.equal(modal.hidden, false);
  assert.match(state.textContent, /Outro analista alterou a observação/);
  console.log('OK: observação direta, revisão preservada, novos acontecimentos, turnos e consultas concorrentes.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
