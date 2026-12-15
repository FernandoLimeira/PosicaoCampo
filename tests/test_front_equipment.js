const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadScripts, pageScripts, withoutInitializeApp } = require('./page_scripts');
const { context: dashboardContext } = require('./test_reports');
const { loadDemoUnits } = require('./fixtures_units');

const editableModules = new Set(['equipment']);
const context = vm.createContext({
  document: { body: { dataset: {} } }, getReportUnit: () => 'NRD',
  canEditModule: key => editableModules.has(key)
});
loadScripts(context, ['core/format.js', 'dashboard/front-equipment.js']);
context.document.body.dataset.page = 'equipment';
vm.runInContext(`frontEquipmentData.NRD = {
  kinds: ['COLHEDORA', 'TRATOR TRANSBORDO', 'CAMINHÃO', 'OUTRO'],
  kind_prefixes: {'43': 'COLHEDORA', '42': 'TRATOR TRANSBORDO', '41': 'CAMINHÃO'},
  statuses: [{ label: 'EM ATIVIDADE', group: 'active' }],
  fronts: [{ key: '13', label: '13' }, { key: '15', label: '15' }],
  equipment: [{ fleet: '4301', front: '13', front_key: '13', kind: 'COLHEDORA', group: 'active', front_in_position: true },
              { fleet: '4201', front: '13', front_key: '13', kind: 'TRATOR TRANSBORDO', group: 'active', front_in_position: true },
              { fleet: '4101', front: '15', front_key: '15', kind: 'CAMINHÃO', group: 'active', front_in_position: true }]
};`, context);

const page = () => vm.runInContext("frontEquipmentPageHtml('NRD')", context);
assert.match(page(), /data-eq-front-group="13"[\s\S]*data-eq-kind-group="COLHEDORA"[\s\S]*data-eq-transfer="4301"[\s\S]*data-eq-kind-group="TRATOR TRANSBORDO"[\s\S]*data-eq-transfer="4201"/);
assert.doesNotMatch(page().match(/data-eq-kind-group="COLHEDORA"[\s\S]*?<\/section>/)[0], /Implemento/);
assert.doesNotMatch(page(), /data-eq-front-group="15"|data-eq-transfer="4101"|Todas as frentes/);
assert.match(page(), /data-eq-status-config/);
assert.match(page(), /class="eq-page-actions"[\s\S]*?data-eq-reload[\s\S]*?data-eq-new/);
assert.doesNotMatch(page(), /data-eq-import|data-eq-delete/);
context.moduleAccess = { equipment_delete: { view: true } };
vm.runInContext("equipmentFilter.front = '15'", context);
assert.match(page(), /data-eq-front-group="15"[\s\S]*data-eq-kind-group="CAMINHÃO"[\s\S]*data-eq-delete="4101"/);
assert.doesNotMatch(page(), /data-eq-front-group="13"/);
editableModules.clear();
assert.doesNotMatch(page(), /data-eq-transfer|data-eq-status|data-eq-new|data-eq-delete/);
assert.match(page(), /data-eq-reload/);
assert.equal(context.equipmentFrontKey('FT 013'), '13');

const transfer = vm.runInContext(`equipmentTransferFormHtml(frontEquipmentData.NRD, { fleet: '4301', frontKey: '13', front: '13' })`, context);
assert.match(transfer, /<option value="15">Frente 15<\/option>/);
assert.doesNotMatch(transfer, /<option value="13"/);

vm.runInContext("equipmentFormState = { fleet: '', newFleet: '4302' }", context);
assert.match(context.equipmentFormHtml('NRD'), /data-eq-form-implement hidden/);
const implementLabel = {};
const form = {
  elements: { fleet: { value: '4202' }, kind: { dataset: {}, value: 'OUTRO' }, implement: {} },
  querySelector: () => implementLabel
};
context.updateEquipmentKindFields(form);
assert.equal(form.elements.kind.value, 'TRATOR TRANSBORDO');
assert.equal(form.elements.implement.disabled, false);
form.elements.fleet.value = '4302';
context.updateEquipmentKindFields(form);
assert.equal(form.elements.kind.value, 'COLHEDORA');
assert.equal(form.elements.implement.disabled, true);
assert.equal(implementLabel.hidden, true);

const editor = {};
const elements = {
  '#front-equipment-editor': { replaceChildren() {} },
  '#front-equipment-edit-content': editor,
  '#front-equipment-edit-title': {}
};
context.document.querySelector = selector => elements[selector];
let openedModal;
context.openModal = id => { openedModal = id; };
vm.runInContext("equipmentFormState = {fleet: '4301', frontKey: '13', modal: true}; renderEquipmentEditor();", context);
assert.equal(openedModal, 'front-equipment-edit-modal');
assert.match(editor.innerHTML, /name="fleet"[^>]*value="4301"/);

async function testDashboardFleetSearch() {
  const { ctx } = dashboardContext();
  loadScripts(ctx, pageScripts('/'), withoutInitializeApp);
  loadDemoUnits(vm, ctx);
  const grid = ctx.document.querySelector('#units-grid');
  const results = { hidden: true, innerHTML: '' };
  const noResults = { hidden: true };
  const front = { dataset: { fieldGroup: 'active' }, querySelector: selector => ({ textContent: selector === '.front-cell' ? 'Frente 13' : '' }) };
  grid.querySelectorAll = selector => selector === '.field-front-row' ? [front] : [];
  grid.querySelector = selector => ({ '.field-fleet-results': results, '.field-filter-empty': noResults })[selector];
  vm.runInContext(`
    moduleAccess.equipment = { view: true, edit: true };
    frontEquipmentData.PPT = {
      statuses: [{label: 'EM ATIVIDADE', group: 'active'}, {label: 'PARADO', group: 'stopped'}],
      equipment: [{fleet: '43010', kind: 'COLHEDORA', status: 'MANUTENÇÃO', group: 'maintenance', orders: [{}]},
                  {fleet: '4301', front: '13', kind: 'COLHEDORA', status: 'EM ATIVIDADE', group: 'active'}]
    };
    frontEquipmentData.NRD = { equipment: [{fleet: '43019'}] };
  `, ctx);
  ctx.setupFieldViewEvents();
  ctx.setupFrontEquipmentEvents();
  ctx.showToast = () => {};
  assert.match(vm.runInContext('unitCard(units[0], { historical: false })', ctx), /placeholder="Buscar frente, frota, setor ou fazenda"/);
  assert.doesNotMatch(vm.runInContext('unitCard(units[0], { historical: true, unit: units[0] })', ctx), /field-fleet-results|Buscar frente, frota/);
  const search = value => grid.listeners.input({ target: { id: 'field-front-search', value } });
  search('Frota 4301');
  assert.equal(results.hidden, false);
  assert.equal(noResults.hidden, true);
  assert.match(results.innerHTML, /data-eq-detail="4301"[\s\S]*Frente 13[\s\S]*data-eq-status="4301" data-eq-unit="PPT"/);
  assert(results.innerHTML.indexOf('data-eq-detail="4301"') < results.innerHTML.indexOf('data-eq-detail="43010"'));
  assert.match(results.innerHTML, /data-eq-detail="43010"[\s\S]*Reserva[\s\S]*O.S. aberta no SELECT/);
  assert.doesNotMatch(results.innerHTML, /data-eq-status="43010"|43019/);

  const writes = [];
  ctx.apiRequest = async (endpoint, options) => {
    writes.push({ endpoint, method: options.method, body: JSON.parse(options.body) });
    return vm.runInContext(`({
      ...frontEquipmentData.PPT, equipment: frontEquipmentData.PPT.equipment.map(item =>
        item.fleet === '4301' ? {...item, status: 'PARADO', group: 'stopped'} : item)
    })`, ctx);
  };
  const select = { value: 'PARADO', dataset: { eqUnit: 'PPT', eqStatus: '4301' }, closest: () => select };
  ctx.document.dispatchEvent({ type: 'change', target: select });
  await new Promise(setImmediate);
  assert.deepEqual(writes, [{ endpoint: '/api/front-equipment/status', method: 'PUT', body: { unit: 'PPT', fleet: '4301', status: 'PARADO' } }]);
  assert.match(results.innerHTML, /value="PARADO" selected/);
  assert.equal(select.disabled, false);
  await ctx.saveEquipmentStatus({ ...select, dataset: { eqUnit: 'NRD', eqStatus: '4301' } });
  assert.equal(writes.length, 1);

  vm.runInContext('moduleAccess.equipment.edit = false', ctx);
  search('4301');
  assert.doesNotMatch(results.innerHTML, /<select/);
  search('Frente 13');
  assert.equal(front.hidden, false);
  assert.equal(results.hidden, true);
  search('4301');
  vm.runInContext("moduleAccess.equipment.edit = true; managementReportTime = '15:00';", ctx);
  ctx.applyFieldViewFilters();
  assert.equal(results.hidden, true);
  await ctx.saveEquipmentStatus(select);
  assert.equal(writes.length, 1);
}

testDashboardFleetSearch().catch(error => { console.error(error); process.exitCode = 1; });
