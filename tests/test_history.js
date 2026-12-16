const assert = require('node:assert/strict');
const { context } = require('./test_reports.js');
const { loadScripts, pageScripts } = require('./page_scripts.js');

async function main() {
  const { ctx, elements } = context('?unit=PPT');
  loadScripts(ctx, pageScripts('/historico'), source => source.replace(/loadHistory\(\);\s*$/, ''));
  const sample = { kind: 'front_note', unit_code: 'PPT', unit_name: 'Paraguaçu Paulista', front: '01',
    sector: '101', user_name: 'Analista <Teste>', text: 'Parada para manutenção.\nRetorno às 15h. <script>',
    created_at: 1700000000, highlighted: true, resolved_at: null };
  const html = ctx.historyItemHtml(sample);
  assert(html.includes('Frente 01 · Setor 101'));
  assert(html.includes('class="history-analyst">Analista &lt;Teste&gt;'));
  assert(html.includes('Parada para manutenção.\nRetorno às 15h. &lt;script&gt;'));
  assert(!html.includes('versão'));
  assert(ctx.historyItemHtml({ ...sample, resolved_at: 1 }).includes('Concluído'));
  const cleared = ctx.historyItemHtml({ ...sample, action: 'Observação da frente apagada', text: '' });
  assert.match(cleared, /Observação da frente apagada/);
  assert.doesNotMatch(cleared, /Em destaque no painel|<p>/);
  assert(ctx.historyItemHtml({ kind: 'position', version: 3 }).includes('versão 3'));
  assert(ctx.historyItemHtml({ ...sample, shift: 'B' }).includes('Turno B'));
  const entries = Array.from({ length: 7 }, (_, index) => ({ ...sample, id: index }));
  ctx.apiRequest = async url => {
    const params = new URL(url, 'http://localhost').searchParams;
    const page = Number(params.get('page'));
    assert.equal(params.get('page_size'), '6');
    return { history: entries.slice((page - 1) * 6, page * 6), page, filtered_total: entries.length };
  };
  await ctx.loadHistory();
  assert.equal((elements.get('#history-list').innerHTML.match(/history-item-occurrence/g) || []).length, 6);
  assert.equal((elements.get('#history-list').innerHTML.match(/history-day-heading/g) || []).length, 1);
  elements.get('#history-page-next').listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((elements.get('#history-list').innerHTML.match(/history-item-occurrence/g) || []).length, 1);
  assert(elements.get('#history-page-info').textContent.includes('Página 2 de 2'));

  const pending = [];
  ctx.apiRequest = () => new Promise(resolve => pending.push(resolve));
  const old = ctx.loadHistory();
  const recent = ctx.loadHistory();
  pending[1]({ page: 1, filtered_total: 1, history: [{ ...sample, text: 'Acontecimento atual' }] });
  await recent;
  pending[0]({ page: 1, filtered_total: 1, history: [{ ...sample, text: 'Resposta antiga' }] });
  await old;
  assert(elements.get('#history-list').innerHTML.includes('Acontecimento atual'));
  assert(!elements.get('#history-list').innerHTML.includes('Resposta antiga'));
  console.log('OK: acontecimentos no histórico, destaque do analista, datas, texto seguro e paginação.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
