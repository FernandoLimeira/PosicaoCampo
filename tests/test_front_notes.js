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
  vm.runInContext("fieldFrontNotesSummary = {'1': { texts }};", ctx);
  const panel = ctx.fieldNotesPanelHtml('01');
  for (const text of ['Manutenção', 'Aguardar transbordo', 'Retorno às 15h', 'Registro antigo', extensive]) assert(panel.includes(text));
  assert(!panel.includes('<script>'));
  assert(panel.includes('&lt;script&gt;'));
  assert(panel.includes('<div class="field-observation-copy"'));
  assert.equal((panel.match(/<p class="field-observation-text"/g) || []).length, 5);
  assert(!panel.includes('<li'));
  assert(!panel.includes('<details'));
  assert(!panel.includes('Ver todas'));
  assert(ctx.fieldObservationText('Manutenção\r\nRetorno previsto às 15h').includes('Manutenção\nRetorno previsto às 15h'));
  assert.doesNotMatch(ctx.fieldFrontNoteForm(), /required|Mostrar no painel|Tirar do painel/);
  assert(ctx.fieldNotesPanelHtml('02').includes('Adicionar observação'));
  vm.runInContext('moduleAccess.dashboard.edit = false;', ctx);
  assert(!ctx.fieldNotesPanelHtml('02').includes('Adicionar observação'));
  assert.equal(ctx.fieldNotesPanelHtml('02'), '', 'A célula sem observações permanece vazia');
  assert(!panel.includes('<button'), 'A coluna abre o resumo pelo clique na célula');
  const openModal = ctx.openModal;
  const loadNote = ctx.loadFieldFrontObservation;
  let openedContext;
  ctx.openModal = () => {};
  ctx.loadFieldFrontObservation = context => { openedContext = context; };
  ctx.openFieldFrontDetails(0, true);
  assert.equal(openedContext.summaryOnly, true);
  assert.equal(openedContext.noteEditable, false);
  assert(!elements.get('#field-front-detail-content').innerHTML.includes('<form'));
  assert(elements.get('#field-front-detail-content').innerHTML.includes('<h3>Observações</h3>'));
  vm.runInContext('moduleAccess.dashboard.edit = true;', ctx);
  ctx.openFieldFrontDetails(0, true);
  assert.match(elements.get('#field-front-detail-content').innerHTML, /id="field-front-note-form"[\s\S]*<textarea/);
  assert.equal(openedContext.noteEditable, true);
  ctx.openModal = openModal;
  ctx.loadFieldFrontObservation = loadNote;

  // Uma consulta atrasada não pode esconder os dados de uma consulta mais recente.
  vm.runInContext("units[0].rows = [['01', '101', 'green', 'EM ATIVIDADE']];", ctx);
  const cell = { innerHTML: '', textContent: '' };
  const row = { dataset: { fieldFrontIndex: '0', fieldGroup: 'active' },
    querySelector: selector => selector === '.field-observation-cell' ? cell : { textContent: 'Frente 01' } };
  const grid = elements.get('#units-grid');
  grid.innerHTML = 'Tabela preservada';
  grid.querySelectorAll = selector => selector === '.field-front-row' ? [row] : [];
  const pending = [];
  ctx.apiRequest = () => new Promise(resolve => pending.push(resolve));
  const first = ctx.refreshFieldFrontNotes('PPT');
  const second = ctx.refreshFieldFrontNotes('PPT');
  const summaries = { '1': { texts: ['Atual'] } };
  const period = { work_date: '2026-10-22', shift: 'B', start_at: Date.parse('2026-10-22T07:20:00-03:00') / 1000,
    end_at: Date.parse('2026-10-22T15:40:00-03:00') / 1000 };
  pending[1]({ period, summaries });
  await second;
  pending[0]({ summaries: { '1': { texts: ['Antigo'] } } });
  await first;
  assert(ctx.fieldNotesPanelHtml('1').includes('Atual'));
  assert(!ctx.fieldNotesPanelHtml('1').includes('Antigo'));
  assert(cell.innerHTML.includes('Atual'));
  assert.equal(grid.innerHTML, 'Tabela preservada');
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
  const summaryCell = { dataset: { fieldSummaryIndex: '1' }, parent: grid };
  await grid.listeners.click({ target: { closest(selector) { return selector === '[data-field-summary-index]' ? summaryCell : null; } } });
  assert.deepEqual(summarySelection, [1, true]);
  ctx.openFieldFrontDetails = openDetails;
  const requests = [];
  let savedText = ctx.texts.join('\n\n');
  let revision = 8;
  ctx.apiRequest = async (path, options) => {
    requests.push({ path, options });
    if (options?.method === 'PUT') {
      savedText = JSON.parse(options.body).text;
      revision += 1;
    }
    return path.startsWith('/api/front-notes/text') ? { text: savedText, revision }
      : { summaries: savedText ? { '1': { texts: [savedText] } } : {} };
  };
  ctx.showToast = () => {};
  const button = { disabled: true };
  const textarea = { value: '', disabled: true };
  const state = { textContent: '' };
  const form = { id: 'field-front-note-form', querySelector(selector) {
    return selector === '[type="submit"]' ? button : selector.includes('textarea') ? textarea : state;
  } };
  const querySelector = ctx.document.querySelector;
  ctx.document.querySelector = selector => selector === '#field-front-note-form' ? form : querySelector(selector);
  const submit = () => elements.get('#field-front-detail-modal').listeners.submit({ target: form, preventDefault() {} });
  await ctx.loadFieldFrontObservation(vm.runInContext('activeFieldFrontContext', ctx));
  assert.equal(requests[0].path, '/api/front-notes/text?unit=PPT&front=1');
  assert.equal(textarea.value, savedText);
  assert.equal(textarea.disabled, false);
  textarea.value = 'Aguardar liberação\nRetorno às 15h.';
  await submit();
  assert.equal(textarea.value, savedText);
  assert.match(cell.innerHTML, /Aguardar liberação\nRetorno às 15h/);
  assert(!cell.innerHTML.includes('Atual'));
  textarea.value = '';
  await submit();
  const writes = requests.filter(request => request.options?.method === 'PUT');
  assert.equal(writes.length, 2);
  assert.deepEqual(JSON.parse(writes[0].options.body), {
    unit: 'PPT', front: '1', sector: '101', text: 'Aguardar liberação\nRetorno às 15h.', revision: 8
  });
  assert.equal(JSON.parse(writes[1].options.body).revision, 9);
  assert.equal(JSON.parse(writes[1].options.body).text, '');
  assert.match(state.textContent, /Observação apagada/);
  assert.match(cell.innerHTML, /Adicionar observação/);
  assert.equal(textarea.value, '');
  assert.equal(button.disabled, false);

  // Um conflito mantém o rascunho no campo para permitir revisão.
  ctx.apiRequest = async () => { throw Object.assign(new Error('Conflito'), { status: 409, payload: { error: 'Outro analista alterou a observação.' } }); };
  textarea.value = 'Rascunho pendente';
  await submit();
  assert.equal(textarea.value, 'Rascunho pendente');
  assert.match(state.textContent, /Outro analista/);

  // O sucesso da gravação é independente da atualização do painel.
  ctx.apiRequest = async (_path, options) => {
    if (options?.method === 'PUT') return { text: textarea.value, revision: 11 };
    throw new Error('Sem rede');
  };
  await submit();
  assert.match(state.textContent, /Observação salva.*conferir o painel/);
  console.log('OK: observações por frente, permissões, texto seguro, consultas concorrentes e gravação do acompanhamento.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
