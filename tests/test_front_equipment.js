const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadScripts } = require('./page_scripts');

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
assert.doesNotMatch(page(), /data-eq-import|data-eq-delete/);
context.moduleAccess = { equipment_delete: { view: true } };
vm.runInContext("equipmentFilter.front = '15'", context);
assert.match(page(), /data-eq-front-group="15"[\s\S]*data-eq-kind-group="CAMINHÃO"[\s\S]*data-eq-delete="4101"/);
assert.doesNotMatch(page(), /data-eq-front-group="13"/);
editableModules.clear();
assert.doesNotMatch(page(), /data-eq-transfer|data-eq-status|data-eq-new|data-eq-delete/);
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
