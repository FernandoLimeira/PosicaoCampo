// Painel: editor da posição da unidade (assistente em etapas do modal "Preencher").
let currentEditorStep = 0;
let editorInitialSnapshot = null;
let editorUnitVersion = null;
let editorObservationContext = null;
let editorObservationRequest = 0;
let emissionObservationContext = null;
const editorSteps = ['Campo', 'Produção', 'Apontamentos e Mudanças'];

function buildUnitSelect() {
  const input = document.querySelector('#unit-select');
  if (!input) return;
  const current = Number(input.value || 0);
  input.value = String(Number.isInteger(current) && units[current] ? current : 0);
}

// Estado local do formulário, usado somente para evitar perder alterações por engano.
function getEditorSnapshot() {
  const form = document.querySelector('#operation-form');
  if (!form) return null;
  return JSON.stringify([...form.querySelectorAll('input:not([type="hidden"]), select, textarea')]
    .map(field => [field.className, field.value]));
}

function editorHasUnsavedChanges() {
  return editorInitialSnapshot !== null && getEditorSnapshot() !== editorInitialSnapshot;
}

function refreshEditorSaveStatus() {
  const label = document.querySelector('#wizard-save-status');
  if (!label) return;
  const isDirty = editorHasUnsavedChanges();
  label.textContent = isDirty ? 'Alterações ainda não salvas' : 'Sem alterações nesta sessão';
  label.classList.toggle('is-dirty', isDirty);
}

function resetEditorObservations(unit) {
  editorObservationContext = { unitCode: unit.code, edited: false,
    savedPeriod: clone(unit.observation_period || null), appliedPeriod: clone(unit.observation_period || null) };
  editorObservationRequest += 1;
}

async function loadEditorObservations() {
  const context = editorObservationContext;
  if (!context) return;
  const input = document.querySelector('#observation-input');
  if (!input) return;
  const originalText = input.value;
  const request = ++editorObservationRequest;
  const query = new URLSearchParams({ unit: context.unitCode });
  if (context.savedPeriod?.last_note_id !== undefined) query.set('after_id', context.savedPeriod.last_note_id);
  try {
    const data = await apiRequest(`/api/front-notes/shift?${query}`, { cache: 'no-store' });
    if (editorObservationContext !== context || request !== editorObservationRequest || context.edited || input.value !== originalText || document.querySelector('#data-modal')?.hidden) return;
    const samePeriod = context.savedPeriod?.work_date === data.work_date && context.savedPeriod?.shift === data.shift;
    const suggestion = String(data.suggested_text || '').trim();
    // No mesmo turno, preserva a revisão salva e acrescenta somente registros posteriores.
    if (suggestion && !(samePeriod && context.savedPeriod.last_note_id === undefined && originalText.trim())) {
      input.value = samePeriod && originalText.trim() ? `${originalText.trim()}\n\n${suggestion}` : suggestion;
    }
    if (suggestion || samePeriod) context.appliedPeriod = {
      work_date: data.work_date, shift: data.shift, last_note_id: data.last_note_id ?? 0
    };
    context.savedPeriod = clone(context.appliedPeriod);
    autoResizeTextarea(input);
    refreshEditorSaveStatus();
    if (input.value.length > 10000) showToast('A observação excede 10.000 caracteres. Revise o texto antes de salvar.', true);
  } catch (error) {
    if (editorObservationContext === context && request === editorObservationRequest) {
      showToast('Não foi possível carregar os acontecimentos. A observação salva foi mantida.', true);
    }
  }
}

function emissionObservationText(value) {
  const text = String(value ?? '').trim();
  return text === '-' ? '' : text;
}

function openEmissionObservation() {
  if (!canEditModule('dashboard') || managementReportHistorical()) return;
  const unit = units[selectedUnitIndex];
  if (!serverStateReady || !unit || !Number.isInteger(unitMeta[unit.code]?.version)) return;
  const original = emissionObservationText(unit.observation);
  emissionObservationContext = { unitCode: unit.code, original };
  const input = document.querySelector('#field-emission-observation-input');
  input.value = original;
  document.querySelector('#field-emission-observation-unit').textContent = `${unit.code} · ${unit.name}`;
  document.querySelector('#field-emission-observation-state').textContent = '';
  document.querySelector('#field-emission-observation-form [type="submit"]').disabled = false;
  openModal('field-emission-observation-modal');
  requestAnimationFrame(() => input.focus());
}

function applyEmissionObservationUnit(index, code, result) {
  if (result?.unit?.code !== code || !Number.isInteger(result.meta?.version)) return false;
  if (result.meta.version >= (unitMeta[code]?.version ?? 0)) {
    units[index] = normalizeDashboardUnit(result.unit, index);
    unitMeta[code] = result.meta;
  }
  return true;
}

async function submitEmissionObservation(event) {
  event.preventDefault();
  const context = emissionObservationContext;
  if (!context || !canEditModule('dashboard') || managementReportHistorical() || units[selectedUnitIndex]?.code !== context.unitCode) return;
  const form = event.currentTarget;
  const button = form.querySelector('[type="submit"]');
  if (button.disabled) return;
  const index = selectedUnitIndex;
  const code = context.unitCode;
  const state = form.querySelector('#field-emission-observation-state');
  const observation = emissionObservationText(form.elements.observation.value);
  if (observation === context.original) {
    closeModal('field-emission-observation-modal');
    return;
  }
  const modal = document.querySelector('#field-emission-observation-modal');
  const isEditing = () => emissionObservationContext === context && !modal.hidden && units[selectedUnitIndex]?.code === code;
  const save = () => {
    const unit = units[index];
    if (emissionObservationText(unit.observation) !== context.original) {
      throw new Error('Outro analista alterou a observação. Copie seu texto e reabra o editor para conferir a versão atual.');
    }
    return saveUnitToServer(index, { ...unit, observation: observation || '-' }, unitMeta[code]?.version);
  };
  button.disabled = true;
  state.textContent = 'Salvando…';
  try {
    let saved;
    try {
      saved = await save();
    } catch (error) {
      if (error.status !== 409 || !applyEmissionObservationUnit(index, code, error.payload?.current)) throw error;
      renderDashboard();
      if (!isEditing()) return;
      saved = await save();
    }
    if (!applyEmissionObservationUnit(index, code, saved)) throw new Error('Não foi possível confirmar a gravação da observação.');
    if (isEditing()) closeModal('field-emission-observation-modal');
    renderDashboard();
    showToast(`Observação para emissão salva em ${code}.`);
  } catch (error) {
    if (error.status === 409 && applyEmissionObservationUnit(index, code, error.payload?.current)) renderDashboard();
    if (isEditing()) state.textContent = error.status === 409
      ? 'A posição foi atualizada enquanto você editava. Confira os dados e tente novamente.'
      : error.message || 'Não foi possível salvar a observação.';
  } finally {
    if (emissionObservationContext === context) button.disabled = false;
  }
}

function setEditorStep(step) {
  const maxStep = editorSteps.length - 1;
  const safeStep = Math.max(0, Math.min(Number(step) || 0, maxStep));
  currentEditorStep = safeStep;

  document.querySelectorAll('[data-step-panel]').forEach(panel => {
    const isActive = Number(panel.dataset.stepPanel) === safeStep;
    panel.hidden = !isActive;
    panel.classList.toggle('is-active', isActive);
  });

  document.querySelectorAll('[data-step-indicator]').forEach(indicator => {
    const indicatorStep = Number(indicator.dataset.stepIndicator);
    const isActive = indicatorStep === safeStep;
    indicator.classList.toggle('is-active', isActive);
    indicator.classList.toggle('is-complete', indicatorStep < safeStep);
    if (isActive) indicator.setAttribute('aria-current', 'step');
    else indicator.removeAttribute('aria-current');
  });

  const prevButton = document.querySelector('#wizard-prev');
  const nextButton = document.querySelector('#wizard-next');
  const saveButton = document.querySelector('#wizard-save');
  const stepLabel = document.querySelector('#wizard-step-label');

  if (prevButton) prevButton.hidden = safeStep === 0;
  if (nextButton) nextButton.hidden = safeStep === maxStep;
  if (saveButton) saveButton.hidden = safeStep !== maxStep;
  if (stepLabel) stepLabel.textContent = `Etapa ${safeStep + 1} de ${editorSteps.length} · ${editorSteps[safeStep]}`;

  const activePanel = document.querySelector(`[data-step-panel="${safeStep}"]`);
  const focusTarget = activePanel?.querySelector('input:not([type="hidden"]), select, textarea, button');
  requestAnimationFrame(() => focusTarget?.focus());
}

// Importação e fechamento usados para montar os "Indicadores do turno" do formulário.
let editorWeighingClosing = null;

// A tela não se atualiza sozinha (botão "Atualizar dados"): ao salvar, confere se outra pessoa
// importou um SELECT novo enquanto o Preencher estava aberto.
async function refreshEditorWeighing() {
  const previous = weighingSummary;
  const importKey = data => data?.last_import?.batch_id ?? data?.last_import?.imported_at ?? null;
  const summary = await loadWeighingSummary();
  if (!summary) weighingSummary = previous;
  else if (importKey(summary) !== importKey(previous) && serverStateReady) renderDashboard();
  return summary;
}

function openUnitEditor(index) {
  const safeIndex = Number(index);
  if (!Number.isInteger(safeIndex) || !units[safeIndex]) return;
  if (!serverStateReady || !Number.isInteger(unitMeta[units[safeIndex].code]?.version)) {
    showToast('Aguarde o carregamento da posição oficial antes de preencher.', true);
    return;
  }
  loadUnitEditor(safeIndex);
  resetEditorObservations(units[safeIndex]);
  setEditorStep(0);
  editorInitialSnapshot = getEditorSnapshot();
  refreshEditorSaveStatus();
  openModal('data-modal');
  editorObservationContext.loadPromise = loadEditorObservations();
}

function primaryFieldStatus(status) {
  const classification = getFieldStatus(status);
  if (classification.custom) return classification.label;
  return classification.group === 'active' ? 'EM ATIVIDADE'
    : classification.group === 'wet' ? 'SOLO ÚMIDO' : '';
}

function statusOptionsHtml(selectedStatus, detailed = false) {
  const normalizedStatus = detailed ? normalizeStatus(selectedStatus) : primaryFieldStatus(selectedStatus);
  const options = detailed ? statusOptions
    : statusOptions.filter(option => option.custom || ['EM ATIVIDADE', 'SOLO ÚMIDO'].includes(option.label));
  const placeholder = !detailed && !normalizedStatus
    ? '<option value="" disabled selected hidden>Definido em Ver</option>' : '';
  return placeholder + options.map(({ label }) => `
    <option value="${escapeHtml(label)}" ${label === normalizedStatus ? 'selected' : ''}>${escapeHtml(label)}</option>
  `).join('');
}

// ATR das frentes calculado pela balança (pesagem importada) para a unidade aberta no
// Preencher: chave canônica da frente -> ATR formatado ("135,15").
let editorFrontAtr = new Map();

function editorFrontAtrValues(unit) {
  const weighing = fieldUnitIndicators(unit, weighingSummary);
  return new Map((weighing.fronts || [])
    .filter(front => front.atr !== null && front.atr !== undefined && Number.isFinite(Number(front.atr)))
    .map(front => [canonicalFieldFrontKey(front.front), fieldIndicatorNumber(front.atr, 2)]));
}

// Polo MS (RBR e PST): a 2ª coluna é a seção e entra o setor (obrigatório). Par novo de seção sem
// fazenda na Base de Setores: pede a fazenda, cadastrada junto ao salvar.
let editorSectionPole = false;

function msSectorCellHtml(msSector = '') {
  if (!editorSectionPole) return '';
  return `
      <td class="ms-sector-cell">
        <input class="ms-sector-input" type="text" maxlength="24" value="${escapeHtml(msSector)}" placeholder="Ex.: 1" aria-label="Setor" />
      </td>`;
}

// Linha logo abaixo da frente, só quando a seção é nova na Base de Setores: pede a fazenda sem
// alterar as colunas da tabela.
function msFarmRowHtml(section = '', msSector = '', farm = '') {
  if (!editorSectionPole || !sectionPoleNeedsFarm(section, msSector)) return '';
  return `
    <tr class="ms-farm-row">
      <td colspan="6">
        <label class="ms-farm-field"><span>Seção ${escapeHtml(section)} nova na Base de Setores · fazenda</span>
          <input class="ms-farm-input" type="text" maxlength="160" value="${escapeHtml(farm)}" placeholder="Nome da fazenda" aria-label="Fazenda da seção ${escapeHtml(section)}" />
        </label>
      </td>
    </tr>`;
}

function msFarmInputOf(row) {
  const next = row?.nextElementSibling;
  return next?.classList?.contains('ms-farm-row') ? next.querySelector('.ms-farm-input') : null;
}

// Mostra ou retira a linha da fazenda conforme a seção e o setor digitados.
function refreshMsFarmInput(row) {
  if (!row || !editorSectionPole) return;
  const section = row.querySelector('.sector-input').value.trim();
  const msSector = row.querySelector('.ms-sector-input')?.value.trim() || '';
  const current = msFarmInputOf(row);
  const needsFarm = sectionPoleNeedsFarm(section, msSector);
  if (current && !needsFarm) current.closest('.ms-farm-row').remove();
  if (!needsFarm) return;
  if (current) {
    current.closest('.ms-farm-row').querySelector('span').textContent = `Seção ${section} nova na Base de Setores · fazenda`;
    return;
  }
  row.insertAdjacentHTML('afterend', msFarmRowHtml(section, msSector));
}

function frontRowHtml(front = '', sector = '', status = 'EM ATIVIDADE', atr = '', msSector = '') {
  const calculated = front ? editorFrontAtr.get(canonicalFieldFrontKey(front)) || '' : '';
  const typed = String(atr ?? '').trim();
  const value = typed || calculated;
  const title = calculated ? `ATR da balança: ${calculated}` : 'ATR da frente';
  return `
    <tr class="front-edit-row">
      <td><input class="front-input" type="text" maxlength="12" value="${escapeHtml(front)}" placeholder="Ex.: 402" /></td>
      <td class="sector-input-cell">
        <input class="sector-input" type="text" maxlength="24" value="${escapeHtml(sector)}" placeholder="Ex.: 67620" aria-label="${editorSectionPole ? 'Seção' : 'Setor'}" />
      </td>${msSectorCellHtml(msSector)}
      <td><select class="status-input" data-original-status="${escapeHtml(normalizeStatus(status))}">${statusOptionsHtml(status)}</select></td>
      <td><input class="atr-input${!typed && calculated ? ' is-calculated' : ''}" type="text" inputmode="decimal" maxlength="12" value="${escapeHtml(value)}" data-calculated="${escapeHtml(calculated)}" data-saved="${escapeHtml(typed)}" placeholder="Ex.: 135,5" title="${escapeHtml(title)}" aria-label="ATR da frente" /></td>
      <td><button class="row-remove remove-front-row" type="button" aria-label="Remover frente">×</button></td>
    </tr>${msFarmRowHtml(sector, msSector)}
  `;
}

function sortFrontRows(rows = []) {
  return [...rows].sort((a, b) => compareFrontLabels(a?.[0], b?.[0]));
}

function renderFrontRows(rows) {
  const tbody = document.querySelector('#front-rows');
  const sortedRows = sortFrontRows(rows);
  tbody.innerHTML = sortedRows.length
    ? sortedRows.map(([front, sector, , status, atr, msSector = '']) => frontRowHtml(front, sector, status, atr, msSector)).join('')
    : frontRowHtml();
}

function reorderFrontForm() {
  // Fazendas digitadas para seções novas (Polo MS) não fazem parte da linha: preserva ao reordenar.
  const farms = new Map(collectMsSectorFarms().map(item => [`${item.section}|${item.sector}`, item.farm]));
  renderFrontRows(collectFrontRows());
  document.querySelectorAll('.front-edit-row').forEach(row => {
    const farm = msFarmInputOf(row);
    const key = `${row.querySelector('.sector-input').value.trim()}|${row.querySelector('.ms-sector-input')?.value.trim() || ''}`;
    if (farm && farms.has(key)) farm.value = farms.get(key);
  });
}

// Indicadores do turno (etapa Produção). Sem pesagem, os valores são digitados. Com pesagem,
// vêm da balança (mesmo cálculo da imagem e do relatório, core/field-indicators.js) e podem ser
// corrigidos aqui se houver inconsistência: a correção vale só para o fechamento importado
// (some quando outro SELECT é importado). O ATR geral também pode ser lançado sem pesagem.
const METRIC_OVERRIDE_KEYS = { 1: 'millingShift', 2: 'deliveryShift', 3: 'stock', 4: 'milling3h', 5: 'delivery3h' };
const BALANCE_ONLY_FIELDS = [['day', 'PROCESSADO DIA', 'T', 0], ['projection', 'PROJEÇÃO', 'T', 0]];

// Valor do campo como o card mostra (inteiro; ATR com 2 casas), sem separador de milhar.
function metricInputValue(value, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
  return String(digits ? Number(Number(value).toFixed(digits)) : Math.round(Number(value)));
}

function metricFieldHtml({ label, unit, value, key = '', balance = '', corrected = false, index = null, digits = 0, atrRequired = false }) {
  const manualAtr = key === 'atr';
  const hint = manualAtr
    ? `<em>${value ? 'ATR salvo' : atrRequired ? 'Conferência obrigatória neste fechamento' : 'ATR preenchido manualmente'}</em>`
    : key ? `<em>Balança: ${escapeHtml(fieldIndicatorNumber(balance === '' ? null : Number(balance), digits))}${corrected ? ' · corrigido' : ''}</em>` : '';
  const inputType = manualAtr
    ? `type="text" inputmode="decimal" maxlength="6" placeholder="Ex.: 135,50"${atrRequired ? ' aria-required="true"' : ''}`
    : `type="number" step="${digits ? '0.01' : '1'}" min="0"`;
  return `
    <div class="metric-field${corrected ? ' is-corrected' : ''}">
      <label>
        <span>${escapeHtml(label)}</span>
        <div class="metric-input-wrap">
          <input class="metric-input" ${index === null ? '' : `data-metric-index="${index}" `}${key ? `data-override-key="${key}" data-balance="${escapeHtml(balance)}" ` : ''}${inputType} value="${escapeHtml(value)}" />
          <small>${escapeHtml(unit)}</small>
        </div>
        ${hint}
      </label>
    </div>`;
}

function renderMetricsForm(unit) {
  const container = document.querySelector('#metrics-form');
  const item = fieldUnitIndicators(unit, weighingSummary);
  editorWeighingClosing = item.closingRef ? { ref: item.closingRef, batch_id: item.closingBatchId, atrRequired: item.atrRequired } : null;
  const atrField = metricFieldHtml({
    key: 'atr', label: 'ATR GERAL DA UNIDADE', unit: 'KG/T', value: metricInputValue(item.atr, 2),
    corrected: item.atr !== null, atrRequired: item.atrRequired
  });
  if (!item.closingRef) {
    container.innerHTML = metricDefinitions.map((definition, index) => metricFieldHtml({
      label: definition.label, unit: definition.unit, value: metricNumber(unit.metrics[index]?.[2]), index })).join('') + atrField;
    return;
  }
  const reference = weighingReferenceTime(unit.code, weighingSummary, true);
  const note = `<div class="metrics-weighing-note">
      <span>Fechamento até ${escapeHtml(reference)}</span>
      <button id="metrics-balance-reset" class="modal-button secondary" type="button">Usar valores da balança</button>
    </div>`;
  const typed = metricDefinitions.map((definition, index) => {
    const key = METRIC_OVERRIDE_KEYS[index];
    if (!key) return metricFieldHtml({ label: definition.label, unit: definition.unit, value: metricNumber(unit.metrics[index]?.[2]), index });
    return metricFieldHtml({ label: definition.label, unit: definition.unit, value: metricInputValue(item[key]), index, key,
      balance: metricInputValue(item.balance[key]), corrected: item.corrected.includes(key) });
  });
  const balanceOnly = BALANCE_ONLY_FIELDS.map(([key, label, suffix, digits]) => metricFieldHtml({ label, unit: suffix,
    value: metricInputValue(item[key], digits), key,
    balance: metricInputValue(item.balance[key], digits), corrected: item.corrected.includes(key), digits }));
  container.innerHTML = note + typed.join('') + atrField + balanceOnly.join('');
}

function editorManualAtr(text) {
  return /^\d{1,3}(?:[.,]\d{1,2})?$/.test(text) ? validFieldManualAtr(text.replace(',', '.')) : null;
}

function checkEditorManualAtr(closing) {
  const input = document.querySelector('#metrics-form [data-override-key="atr"]');
  const text = input?.value.trim() || '';
  if ((!closing?.atrRequired && !text) || editorManualAtr(text) !== null) return true;
  setEditorStep(1);
  requestAnimationFrame(() => input?.focus());
  showToast('Informe o ATR geral conferido, de 0 a 999,99 e com até duas casas decimais.', true);
  return false;
}

// A confirmação acompanha o fechamento. O ATR manual também fica na posição da unidade.
function collectImageOverrides(closing) {
  if (!closing) return null;
  const values = {};
  document.querySelectorAll('#metrics-form [data-override-key]').forEach(input => {
    const text = input.value.trim();
    if (!text) return;
    if (input.dataset.overrideKey === 'atr') {
      const atr = editorManualAtr(text);
      if (atr !== null) values.atr = atr;
      return;
    }
    const value = Number(text);
    const balance = input.dataset.balance === '' ? null : Number(input.dataset.balance);
    if (Number.isFinite(value) && value >= 0 && (balance === null || Math.abs(value - balance) > 1e-9)) {
      values[input.dataset.overrideKey] = value;
    }
  });
  return Object.keys(values).length ? { ref: closing.ref, batch_id: closing.batch_id, values } : null;
}

function autoResizeTextarea(textarea) {
  if (!textarea) return;
  // O CSS usa field-sizing: content. Ajustar rows mantém um fallback sem
  // criar style inline, que é bloqueado pela Content Security Policy.
  const value = String(textarea.value || '');
  const explicitLines = Math.max(1, value.split(/\r?\n/).length);
  textarea.rows = Math.max(3, explicitLines);
}

function resizeEditorTextareas() {
  autoResizeTextarea(document.querySelector('#observation-input'));
  autoResizeTextarea(document.querySelector('#changes-input'));
  autoResizeTextarea(document.querySelector('#support-input'));
}

function loadUnitEditor(index) {
  const unit = units[index];
  if (!unit) return;
  editorUnitVersion = unitMeta[unit.code]?.version ?? null;

  const unitSelect = document.querySelector('#unit-select');
  const formUnitName = document.querySelector('#form-unit-name');
  const observationInput = document.querySelector('#observation-input');
  const changesInput = document.querySelector('#changes-input');
  const supportInput = document.querySelector('#support-input');

  if (unitSelect) unitSelect.value = String(index);
  unit.border = calculateUnitBorder(unit.rows);
  if (formUnitName) formUnitName.textContent = `${unit.code} — ${unit.name}`;
  if (observationInput) observationInput.value = unit.observation === '-' ? '' : unit.observation || '';
  if (changesInput) changesInput.value = unit.changes === '-' ? '' : unit.changes || '';
  if (supportInput) supportInput.value = unit.support === '-' ? '' : unit.support || '';
  resizeEditorTextareas();

  editorFrontAtr = editorFrontAtrValues(unit);
  editorSectionPole = isSectionPoleUnit(unit.code);
  const sectorHead = document.querySelector('#front-sector-head');
  if (sectorHead) {
    sectorHead.textContent = editorSectionPole ? 'Seção' : 'Setor';
    // Polo MS: coluna Setor logo após a Seção (fora do MS a tabela fica como sempre foi).
    const msSectorHead = sectorHead.nextElementSibling?.id === 'front-ms-sector-head' ? sectorHead.nextElementSibling : null;
    if (msSectorHead && !editorSectionPole) msSectorHead.remove();
    if (editorSectionPole && !msSectorHead) sectorHead.insertAdjacentHTML('afterend', '<th id="front-ms-sector-head">Setor</th>');
  }
  document.querySelector('#front-edit-table')?.classList.toggle('is-section-pole', editorSectionPole);
  renderFrontRows(unit.rows);
  renderMetricsForm(unit);
}

function collectFrontRows() {
  const rows = [...document.querySelectorAll('.front-edit-row')]
    .map(row => {
      const front = row.querySelector('.front-input').value.trim();
      const sector = row.querySelector('.sector-input').value.trim();
      const input = row.querySelector('.status-input');
      const status = collectPrimaryFieldStatus(input);
      const atrInput = row.querySelector('.atr-input');
      const atr = fieldFrontAtrOverride(atrInput.value, atrInput.dataset.calculated, atrInput.dataset.saved);
      const collected = [front, sector, getStatusColor(status), status, atr];
      return editorSectionPole ? [...collected, row.querySelector('.ms-sector-input')?.value.trim() || ''] : collected;
    })
    .filter(([front, sector]) => front || sector);

  return sortFrontRows(rows);
}

// Polo MS: setor obrigatório e fazenda das seções novas. Retorna a mensagem de erro ou ''.
function checkMsSectorRows() {
  if (!editorSectionPole) return '';
  const missing = [];
  const noFarm = [];
  document.querySelectorAll('.front-edit-row').forEach(row => {
    const front = row.querySelector('.front-input').value.trim();
    const section = row.querySelector('.sector-input').value.trim();
    const msSector = row.querySelector('.ms-sector-input')?.value.trim() || '';
    if (!section) return;
    if (!msSector) missing.push(`Frente ${front || '?'} (seção ${section})`);
    else if (sectionPoleNeedsFarm(section, msSector) && !msFarmInputOf(row)?.value.trim()) {
      noFarm.push(`seção ${section} setor ${msSector}`);
    }
  });
  if (missing.length) return `Informe o setor de: ${missing.join(', ')}.`;
  if (noFarm.length) return `Seção sem cadastro na Base de Setores: informe a fazenda de ${noFarm.join(', ')}.`;
  return '';
}

// Fazendas das seções novas informadas no popup (cadastradas na Base de Setores ao salvar).
function collectMsSectorFarms() {
  if (!editorSectionPole) return [];
  return [...document.querySelectorAll('.front-edit-row')].map(row => ({
    section: row.querySelector('.sector-input').value.trim(),
    sector: row.querySelector('.ms-sector-input')?.value.trim() || '',
    farm: msFarmInputOf(row)?.value.trim() || ''
  })).filter(item => item.section && item.sector && item.farm);
}

function collectPrimaryFieldStatus(input) {
  const original = input.dataset.originalStatus;
  // Salvar outros campos ou reordenar frentes não pode apagar uma situação detalhada.
  return original && input.value === primaryFieldStatus(original)
    ? normalizeStatus(original) : normalizeStatus(input.value);
}

function collectMetrics(unit) {
  return metricDefinitions.map((definition, index) => {
    const input = document.querySelector(`.metric-input[data-metric-index="${index}"]`);
    // Salvar apenas o ATR não deve copiar a leitura arredondada da balança para a moagem manual.
    if (input?.dataset.overrideKey && input.value === input.defaultValue) return unit.metrics[index];
    const value = normalizeNumber(input?.value);
    return [definition.icon, definition.label, `${value} ${definition.unit}`, definition.extra || ''];
  });
}

// Assistente de preenchimento: etapas, linhas dinâmicas, proteção contra descarte e gravação.
function setupEditorEvents() {
  document.querySelector('#field-emission-observation-form')?.addEventListener('submit', submitEmissionObservation);
  const editorModal = document.querySelector('#data-modal');
  // O fechamento comum acontece em common.js; a captura evita descartes acidentais:
  // o fechamento é interrompido e só acontece se o usuário confirmar o descarte.
  const confirmDiscard = async event => {
    event.preventDefault();
    event.stopImmediatePropagation();
    const discard = await askConfirmation({
      kicker: 'Alterações não salvas',
      title: 'Sair sem salvar?',
      message: 'As alterações feitas nesta unidade ainda não foram salvas e serão perdidas.',
      confirmLabel: 'Sair sem salvar',
      cancelLabel: 'Continuar editando',
      tone: 'warning'
    });
    if (discard) closeModal('data-modal');
  };
  document.addEventListener('click', event => {
    const closeButton = event.target.closest('[data-close-modal="data-modal"]');
    if (!closeButton || editorModal?.hidden || !editorHasUnsavedChanges()) return;
    confirmDiscard(event);
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || isConfirmationOpen() || editorModal?.hidden || !editorHasUnsavedChanges()) return;
    confirmDiscard(event);
  }, true);
  editorModal?.addEventListener('click', event => {
    const indicator = event.target.closest('[data-step-indicator]');
    if (indicator) setEditorStep(Number(indicator.dataset.stepIndicator));
    if (event.target.closest('button')) refreshEditorSaveStatus();
  });
  document.querySelector('#operation-form')?.addEventListener('input', refreshEditorSaveStatus);
  document.querySelector('#operation-form')?.addEventListener('change', refreshEditorSaveStatus);

  document.querySelector('#wizard-prev')?.addEventListener('click', () => {
    setEditorStep(currentEditorStep - 1);
  });

  document.querySelector('#wizard-next')?.addEventListener('click', () => {
    const msError = currentEditorStep === 0 ? checkMsSectorRows() : '';
    if (msError) { showToast(msError, true); return; }
    if (currentEditorStep === 1 && !checkEditorManualAtr(editorWeighingClosing)) return;
    setEditorStep(currentEditorStep + 1);
  });

  document.querySelector('#metrics-form')?.addEventListener('click', event => {
    if (!event.target.closest('#metrics-balance-reset')) return;
    document.querySelectorAll('#metrics-form [data-override-key]:not([data-override-key="atr"])')
      .forEach(input => { input.value = input.dataset.balance; });
    refreshEditorSaveStatus();
  });

  document.querySelector('#add-front-row').addEventListener('click', () => {
    document.querySelector('#front-rows').insertAdjacentHTML('beforeend', frontRowHtml());
    document.querySelector('#front-rows tr:last-child .front-input')?.focus();
    refreshEditorSaveStatus();
  });

  document.querySelector('#front-rows').addEventListener('click', event => {
    const button = event.target.closest('.remove-front-row');
    if (!button) return;
    const row = button.closest('.front-edit-row');
    msFarmInputOf(row)?.closest('.ms-farm-row').remove();
    row?.remove();
    reorderFrontForm();
    refreshEditorSaveStatus();
  });

  document.querySelector('#front-rows').addEventListener('input', event => {
    if (event.target.closest('.sector-input, .ms-sector-input')) refreshMsFarmInput(event.target.closest('.front-edit-row'));
    const input = event.target.closest('.atr-input');
    if (input) input.classList.toggle('is-calculated', Boolean(input.dataset.calculated)
      && input.value.trim() === input.dataset.calculated
      && !fieldFrontAtrOverride(input.value, input.dataset.calculated, input.dataset.saved));
  });

  document.querySelector('#front-rows').addEventListener('change', event => {
    if (!event.target.closest('.front-input')) return;
    reorderFrontForm();
    refreshEditorSaveStatus();
  });

  ['#observation-input', '#changes-input', '#support-input'].forEach(selector => {
    const textarea = document.querySelector(selector);
    textarea?.addEventListener('input', () => {
      if (selector === '#observation-input' && editorObservationContext) editorObservationContext.edited = true;
      autoResizeTextarea(textarea);
    });
  });

  document.querySelector('#operation-form').addEventListener('submit', async event => {
    event.preventDefault();

    if (currentEditorStep < editorSteps.length - 1) {
      const msError = currentEditorStep === 0 ? checkMsSectorRows() : '';
      if (msError) { showToast(msError, true); return; }
      if (currentEditorStep === 1 && !checkEditorManualAtr(editorWeighingClosing)) return;
      setEditorStep(currentEditorStep + 1);
      return;
    }

    const saveButton = document.querySelector('#wizard-save');
    if (saveButton?.disabled) return;
    if (saveButton) saveButton.disabled = true;
    const observationContext = editorObservationContext;
    await observationContext?.loadPromise;
    if (editorObservationContext !== observationContext) {
      if (saveButton) saveButton.disabled = false;
      return;
    }

    const index = Number(document.querySelector('#unit-select').value);
    const currentUnit = units[index];
    const expectedVersion = editorUnitVersion;
    if (!currentUnit) {
      if (saveButton) saveButton.disabled = false;
      return;
    }
    const closing = editorWeighingClosing;
    const draftOverrides = collectImageOverrides(closing);
    const summary = await refreshEditorWeighing();
    if (!summary && (draftOverrides || closing?.atrRequired)) {
      showToast('Não foi possível conferir a importação da balança. Tente salvar novamente.', true);
      if (saveButton) saveButton.disabled = false;
      return;
    }
    const current = fieldUnitIndicators(currentUnit, summary ?? weighingSummary);
    if (current.closingRef !== (closing?.ref ?? null) || current.closingBatchId !== (closing?.batch_id ?? null)) {
      const draftAtr = document.querySelector('#metrics-form [data-override-key="atr"]').value;
      const corrections = { ...draftOverrides?.values };
      delete corrections.atr;
      const keep = Object.keys(corrections).length && current.closingRef ? await askConfirmation({
        kicker: 'Nova pesagem importada',
        title: 'Manter as correções no novo fechamento?',
        message: `Outra pessoa importou um SELECT novo (dados até ${weighingReferenceTime(currentUnit.code)}). Revise o ATR geral para esse fechamento.`,
        confirmLabel: 'Manter correções',
        cancelLabel: 'Revisar valores',
        tone: 'warning'
      }) : false;
      if (editorObservationContext === observationContext) {
        renderMetricsForm(currentUnit);
        document.querySelector('#metrics-form [data-override-key="atr"]').value = draftAtr;
        if (keep) document.querySelectorAll('#metrics-form [data-override-key]').forEach(input => {
          if (input.dataset.overrideKey in corrections) input.value = corrections[input.dataset.overrideKey];
        });
        setEditorStep(1);
        refreshEditorSaveStatus();
        showToast('Nova pesagem importada. Confira os indicadores e o ATR deste fechamento.', true);
      }
      if (saveButton) saveButton.disabled = false;
      return;
    }
    if (editorObservationContext !== observationContext || !checkEditorManualAtr(closing)) {
      if (saveButton) saveButton.disabled = false;
      return;
    }

    const msError = checkMsSectorRows();
    if (msError) {
      setEditorStep(0);
      showToast(msError, true);
      if (saveButton) saveButton.disabled = false;
      return;
    }
    const imageOverrides = collectImageOverrides(closing);
    const updatedUnit = clone(currentUnit);
    updatedUnit.rows = collectFrontRows();
    const sectorFarms = collectMsSectorFarms();
    if (sectorFarms.length) updatedUnit.sector_farms = sectorFarms;
    updatedUnit.border = calculateUnitBorder(updatedUnit.rows);
    updatedUnit.metrics = collectMetrics(currentUnit);
    updatedUnit.observation = document.querySelector('#observation-input').value.trim() || '-';
    updatedUnit.observation_period = editorObservationContext?.appliedPeriod || currentUnit.observation_period || null;
    updatedUnit.changes = document.querySelector('#changes-input').value.trim() || '-';
    updatedUnit.support = document.querySelector('#support-input')?.value.trim() || '-';
    const atrInput = document.querySelector('#metrics-form [data-override-key="atr"]');
    updatedUnit.manual_atr = editorManualAtr(atrInput.value.trim());
    if (imageOverrides) updatedUnit.image_overrides = imageOverrides;
    else if (closing) delete updatedUnit.image_overrides;
    selectedUnitIndex = index;

    try {
      const atrBatchId = imageOverrides?.values.atr != null ? imageOverrides.batch_id : null;
      const saved = await saveUnitToServer(index, updatedUnit, expectedVersion, atrBatchId);
      units[index] = normalizeUnitsCollection(units.map((unit, unitIndex) => unitIndex === index ? saved.unit : unit))[index];
      if (saved.meta) unitMeta[updatedUnit.code] = saved.meta;
      // Polo MS: pares seção/setor novos foram cadastrados na Base de Setores.
      if (isSectionPoleUnit(updatedUnit.code)) await loadSectorBase().catch(console.error);
      renderDashboard();
      editorInitialSnapshot = getEditorSnapshot();
      closeModal('data-modal');
      showToast(`${updatedUnit.code} atualizado e salvo no servidor.`);
      await refreshUnitsAfterSave();
    } catch (error) {
      console.error(error);
      if (error.status === 409 && error.payload?.current) {
        const current = error.payload.current;
        if (current.unit) units[index] = normalizeUnitsCollection(units.map((unit, unitIndex) => unitIndex === index ? current.unit : unit))[index];
        if (current.meta) unitMeta[updatedUnit.code] = current.meta;
        renderDashboard();
        // Recarrega o formulário com a versão atual: salvar de novo nunca
        // pode reaplicar silenciosamente os dados antigos sobre os do colega.
        loadUnitEditor(index);
        editorInitialSnapshot = getEditorSnapshot();
        refreshEditorSaveStatus();
        showToast(`${updatedUnit.code} foi alterado por outro usuário. O formulário foi atualizado; refaça suas alterações.`, true);
      } else {
        showToast(error.message || 'Não foi possível salvar no servidor. Tente novamente.', true);
      }
    } finally {
      if (saveButton) saveButton.disabled = false;
    }
  });
}
