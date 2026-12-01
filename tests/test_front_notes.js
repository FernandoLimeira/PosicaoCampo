const assert = require('node:assert/strict');
const vm = require('node:vm');
const { context } = require('./test_reports.js');
const { loadScripts, pageScripts, withoutInitializeApp } = require('./page_scripts.js');
const { loadDemoUnits } = require('./fixtures_units.js');

function dashboard() {
  const fixture = context('?unit=PPT');
  loadScripts(fixture.ctx, pageScripts('/'), withoutInitializeApp);
  vm.runInContext("moduleAccess.dashboard = { view: true, edit: true };", fixture.ctx);
  loadDemoUnits(vm, fixture.ctx);
  fixture.ctx.requestAnimationFrame = callback => callback();
  fixture.ctx.document.querySelector('#units-grid').querySelectorAll = () => [];
  return fixture;
}

async function main() {
  const { ctx, elements } = dashboard();
  const extensive = 'Acompanhar manutenção. '.repeat(35) + '\nRetorno após liberação da equipe.';
  ctx.texts = ['Manutenção <script>alert(1)</script>', 'Aguardar transbordo', 'Retorno às 15h', 'Registro antigo', extensive];
  const panel = vm.runInContext("unitCard(units[0], { notes: { '2': { texts } } })", ctx);
  assert.match(panel, /class="field-observation-cell ffc-notes"[^>]*><span class="ffc-notes-label">Observações<\/span>/);
  assert.equal((panel.match(/class="field-observation-text"/g) || []).length, ctx.texts.length);
  for (const text of [...ctx.texts.slice(1), '&lt;script&gt;']) assert(panel.includes(text));
  assert.doesNotMatch(panel, /<script>/);
  assert.match(ctx.fieldFrontNoteForm(true), /value="clear" disabled>Apagar observação/);
  assert.doesNotMatch(ctx.fieldFrontNoteForm(true), /required|Mostrar no painel|Tirar do painel/);
  vm.runInContext('moduleAccess.dashboard.edit = false;', ctx);
  const openModal = ctx.openModal;
  const loadNote = ctx.loadFieldFrontObservation;
  let openedContext;
  ctx.openModal = () => {};
  ctx.loadFieldFrontObservation = context => { openedContext = context; };
  ctx.openFieldFrontDetails(0, true);
  assert.equal(openedContext.summaryOnly, true);
  assert.equal(openedContext.noteEditable, false);
  assert(!elements.get('#field-front-detail-content').innerHTML.includes('<form'));
  assert.match(elements.get('#field-front-detail-content').innerHTML, /<textarea[^>]*readonly/);
  assert(elements.get('#field-front-detail-content').innerHTML.includes('<h3>Observações</h3>'));
  vm.runInContext('moduleAccess.dashboard.edit = true;', ctx);
  ctx.openFieldFrontDetails(0, true);
  assert.match(elements.get('#field-front-detail-content').innerHTML, /id="field-front-note-form"[\s\S]*<textarea/);
  assert.equal(openedContext.noteEditable, true);
  ctx.openModal = openModal;
  ctx.loadFieldFrontObservation = loadNote;

  // Um retorno atrasado não pode sobrescrever as observações ou o turno mais recentes.
  vm.runInContext("units[0].rows = [['01', '101', 'green', 'EM ATIVIDADE']];", ctx);
  const cell = { innerHTML: '' };
  const row = { dataset: { fieldFrontIndex: '0', fieldGroup: 'active' },
    querySelector: selector => selector === '.field-observation-cell' ? cell : null };
  const grid = elements.get('#units-grid');
  grid.innerHTML = 'Tabela preservada';
  grid.querySelectorAll = selector => selector === '.field-front-row' ? [row] : [];
  const pending = [];
  ctx.apiRequest = () => new Promise(resolve => pending.push(resolve));
  const first = ctx.refreshFieldFrontNotes('PPT');
  const second = ctx.refreshFieldFrontNotes('PPT');
  const summaries = { '1': { texts: ['Observação atual'] } };
  const period = { work_date: '2026-10-22', shift: 'B', start_at: Date.parse('2026-10-22T07:20:00-03:00') / 1000,
    end_at: Date.parse('2026-10-22T15:40:00-03:00') / 1000 };
  pending[1]({ period, summaries });
  await second;
  pending[0]({ period: { ...period, shift: 'A' }, summaries: { '1': { texts: ['Antiga'] } } });
  await first;
  assert.equal(grid.innerHTML, 'Tabela preservada');
  assert.match(cell.innerHTML, /Observação atual/);
  assert.doesNotMatch(cell.innerHTML, /Antiga/);
  assert.equal(elements.get('#preview-unit-shift').textContent, 'Turno B · 22/10/2026');
  const nextShift = ctx.refreshFieldFrontNotes('PPT');
  pending[2]({ period: { ...period, shift: 'C', start_at: period.end_at, end_at: period.end_at + 30000 }, summaries });
  await nextShift;
  assert.equal(elements.get('#preview-unit-shift').textContent, 'Turno C · 22/10/2026', 'O cabeçalho atualiza o turno mesmo sem novos apontamentos');

  // Abrir pelo painel carrega o texto vigente, inclusive todo o conteúdo legado.
  vm.runInContext("moduleAccess.dashboard.edit = true; activeFieldFrontContext = {unit: 'PPT', front: '1', sector: '101', noteEditable: true};", ctx);
  ctx.setupEvents();
  const openDetails = ctx.openFieldFrontDetails;
  let summarySelection;
  ctx.openFieldFrontDetails = (...args) => { summarySelection = args; };
  const notesButton = { dataset: { fieldSummaryIndex: '1' }, parent: grid };
  await grid.listeners.click({ target: { closest(selector) { return selector === '[data-field-summary-index]' ? notesButton : null; } } });
  assert.deepEqual(summarySelection, [1, true]);
  ctx.openFieldFrontDetails = openDetails;
  const requests = [];
  let savedText = ctx.texts.join('\n\n');
  let revision = 8;
  ctx.apiRequest = async (path, options) => {
    requests.push({ path, options });
    if (path === '/api/front-notes?unit=PPT') return { summaries: savedText ? { '1': { texts: [savedText] } } : {} };
    if (options?.method === 'PUT') {
      savedText = JSON.parse(options.body).text;
      revision += 1;
    }
    assert(path.startsWith('/api/front-notes/text'));
    return { text: savedText, revision };
  };
  const save = { disabled: true };
  const clear = { disabled: true };
  const textarea = { value: '', disabled: true, focus() {} };
  const state = { textContent: '' };
  const form = { id: 'field-front-note-form', querySelector(selector) {
    return { '[value="save"]': save, '[value="clear"]': clear, 'textarea[name="text"]': textarea, '#field-front-note-state': state }[selector];
  } };
  const querySelector = ctx.document.querySelector;
  const noteElements = { '#field-front-note-form': form, '#field-front-note-text': textarea, '#field-front-note-state': state };
  ctx.document.querySelector = selector => noteElements[selector] || querySelector(selector);
  const submit = (submitter = save) => elements.get('#field-front-detail-modal').listeners.submit({ target: form, submitter, preventDefault() {} });
  await ctx.loadFieldFrontObservation(vm.runInContext('activeFieldFrontContext', ctx));
  assert.equal(requests[0].path, '/api/front-notes/text?unit=PPT&front=1');
  assert.equal(textarea.value, savedText);
  assert.equal(textarea.disabled, false);
  assert.equal(clear.disabled, false);
  textarea.value = 'Aguardar liberação\nRetorno às 15h.';
  await submit();
  assert.equal(textarea.value, savedText);
  assert(cell.innerHTML.includes(savedText));
  assert.doesNotMatch(cell.innerHTML, /Observação atual/);
  await submit(clear);
  const writes = requests.filter(request => request.options?.method === 'PUT');
  assert.equal(writes.length, 2);
  assert.deepEqual(JSON.parse(writes[0].options.body), {
    unit: 'PPT', front: '1', sector: '101', text: 'Aguardar liberação\nRetorno às 15h.', revision: 8
  });
  assert.equal(JSON.parse(writes[1].options.body).revision, 9);
  assert.equal(JSON.parse(writes[1].options.body).text, '');
  assert.match(state.textContent, /Observação apagada/);
  assert.equal(textarea.value, '');
  assert.equal(save.disabled, false);
  assert.equal(clear.disabled, true);
  assert.equal(grid.innerHTML, 'Tabela preservada');
  assert.match(cell.innerHTML, /Adicionar observação/);
  assert.doesNotMatch(cell.innerHTML, /Aguardar liberação/);
  await ctx.loadFieldFrontObservation(vm.runInContext('activeFieldFrontContext', ctx));
  assert.equal(textarea.value, '');
  assert.equal(clear.disabled, true);

  // Um conflito mantém o rascunho no campo para permitir revisão.
  ctx.apiRequest = async () => { throw Object.assign(new Error('Conflito'), { status: 409, payload: { error: 'Outro analista alterou a observação.' } }); };
  textarea.value = 'Rascunho pendente';
  await submit();
  assert.equal(textarea.value, 'Rascunho pendente');
  assert.match(state.textContent, /Outro analista/);

  console.log('OK: observações por frente, permissões, texto seguro, consultas concorrentes e gravação do acompanhamento.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
