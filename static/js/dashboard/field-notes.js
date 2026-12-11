// Painel: observações e detalhes de cada frente (acompanhamento compartilhado entre analistas).
// Ocorrências independentes da posição oficial e da exportação.
let fieldFrontNotesSummary = {};
let fieldNotesRequest = 0;
let fieldCurrentPeriod = null;
let activeFieldFrontContext = null;

function fieldFrontNoteKey(front) {
  const raw = String(front ?? '').trim();
  return /^\d+$/.test(raw) ? String(Number(raw)) : raw.toLocaleLowerCase('pt-BR');
}

function fieldNotesPanelHtml(front, view) {
  const summaries = view?.notes ?? fieldFrontNotesSummary;
  const texts = summaries[fieldFrontNoteKey(front)]?.texts || [];
  if (!texts.length) return !view?.historical && canEditModule('dashboard')
    ? '<small class="field-observation-add">Adicionar observação</small>' : '';
  const paragraphs = texts.map(text => `<p class="field-observation-text">${escapeHtml(text)}</p>`).join('');
  return `<span class="ffc-notes-label">Observações</span>
    <div class="field-observation-copy">${paragraphs}</div>`;
}

async function refreshFieldFrontNotes(unitCode = units[selectedUnitIndex]?.code) {
  if (!unitCode) return;
  const request = ++fieldNotesRequest;
  let data;
  try {
    data = await apiRequest(`/api/front-notes?unit=${encodeURIComponent(unitCode)}`, { cache: 'no-store' });
  } catch (error) {
    if (request === fieldNotesRequest && units[selectedUnitIndex]?.code === unitCode) {
      fieldCurrentPeriod = null;
      const label = document.querySelector('#preview-unit-shift');
      if (label && !managementReportHistorical()) label.textContent = 'Turno indisponível';
    }
    throw error;
  }
  if (request !== fieldNotesRequest || units[selectedUnitIndex]?.code !== unitCode) return;
  if (data?.period) {
    fieldCurrentPeriod = data.period;
    renderUnitSelection();
  }
  const summaries = data?.summaries || {};
  if (JSON.stringify(summaries) === JSON.stringify(fieldFrontNotesSummary)) return;
  fieldFrontNotesSummary = summaries;
  if (managementReportHistorical()) return;
  // Atualiza apenas o texto dos cartões para preservar o foco e a posição da lista.
  const grid = document.querySelector('#units-grid');
  grid?.querySelectorAll('.field-front-row').forEach(row => {
    const cell = row.querySelector('.field-observation-cell');
    const front = units[selectedUnitIndex]?.rows[row.dataset.fieldFrontIndex]?.[0];
    if (cell && front !== undefined) cell.innerHTML = fieldNotesPanelHtml(front);
  });
  applyFieldViewFilters();
}

function fieldFrontNoteForm(editable) {
  const field = `<label class="sr-only" for="field-front-note-text">Observações da frente</label>
    <textarea id="field-front-note-text" name="text" rows="5" ${editable ? 'disabled' : 'readonly'}></textarea>`;
  const state = '<small id="field-front-note-state" role="status">Carregando observação…</small>';
  if (!editable) return `<div class="field-front-note-form">${field}${state}</div>`;
  return `<form id="field-front-note-form" class="field-front-note-form">${field}
    <div class="field-front-note-actions">
      ${state}
      <div class="field-front-note-buttons">
        <button class="modal-button save" type="submit" value="save" disabled>Salvar observação</button>
        <button class="modal-button secondary" type="submit" value="clear" disabled>Apagar observação</button>
      </div>
    </div>
  </form>`;
}

function fieldFrontDataForm(sector, status, atr, calculated, msSector = null) {
  // Polo MS: a 2ª coluna é a seção e o setor é obrigatório (msSector !== null).
  const sectionPole = msSector !== null;
  return `<form id="field-front-status-form" class="fd-data-form" autocomplete="off">
    <label class="fd-field"><span>${sectionPole ? 'Seção' : 'Setor'}</span><input name="sector" type="text" maxlength="24" value="${escapeHtml(sector)}" required /></label>
    ${sectionPole ? `<label class="fd-field"><span>Setor</span><input name="ms_sector" type="text" maxlength="24" value="${escapeHtml(msSector)}" placeholder="Ex.: 1" required /></label>` : ''}
    <label class="fd-field"><span>ATR</span><input name="atr" type="text" inputmode="decimal" maxlength="12" value="${escapeHtml(atr || calculated)}" placeholder="Ex.: 135,5" title="${escapeHtml(calculated ? `ATR da balança: ${calculated}` : 'ATR da frente')}" /></label>
    <label class="fd-field fd-field-wide"><span>Situação</span><select id="field-front-status" name="status">${statusOptionsHtml(status, true)}</select></label>
    <div class="fd-form-foot">
      <small id="field-front-status-state" role="status" aria-live="polite">${calculated ? `ATR da balança ${escapeHtml(calculated)}: mantido igual, segue as importações.` : ''}</small>
      <button class="modal-button save" type="submit">Salvar</button>
    </div>
  </form>`;
}

async function saveFieldFrontStatus(context, status) {
  return saveFieldFrontRow(context, { status });
}

// Salva uma frente da posição (situação e, pelo "Editar" do cartão, setor e ATR) pelo mesmo
// caminho do Preencher: a unidade inteira com a versão conhecida (conflito = outro analista salvou).
async function saveFieldFrontRow(context, { status, sector, atr, msSector } = {}) {
  if (!canEditModule('dashboard')) throw new Error('Você não possui permissão para alterar a situação.');
  if (!statusOptions.some(option => option.label === status)) throw new Error('Situação inválida.');
  const index = units.findIndex(unit => unit.code === context.unit);
  const updatedUnit = clone(context.unitSnapshot);
  const row = updatedUnit.rows[context.index];
  if (index < 0 || !row || row[0] !== context.front || row[1] !== context.sector) {
    throw new Error('A frente foi alterada. Feche e abra os detalhes novamente.');
  }
  if (sector !== undefined) row[1] = String(sector).trim();
  if (atr !== undefined) row[4] = String(atr).trim();
  if (msSector !== undefined) {
    while (row.length < 5) row.push('');
    row[5] = String(msSector).trim();
  }
  row[2] = getStatusColor(status);
  row[3] = status;
  updatedUnit.border = calculateUnitBorder(updatedUnit.rows);
  const saved = await saveUnitToServer(index, updatedUnit, context.version);
  units[index] = normalizeUnitsCollection(units.map((unit, unitIndex) => unitIndex === index ? saved.unit : unit))[index];
  if (saved.meta) unitMeta[context.unit] = saved.meta;
  await refreshUnitsAfterSave();
  context.unitSnapshot = clone(units[index]);
  context.version = unitMeta[context.unit]?.version ?? null;
  if (sector !== undefined) context.sector = row[1];
  renderDashboard();
}

// Menu de situação da tabela: clique no status da frente → escolhe → salva (saveFieldFrontStatus,
// o mesmo do "Ver"). Fica no <body> com posição fixa porque a tabela recorta o que passa dela.
const FIELD_STATUS_MENU_GROUPS = [['active', 'Em operação'], ['wet', 'Solo úmido'], ['stopped', 'Parada']];
let fieldStatusMenuState = null;
let fieldStatusConfigTrigger = null;

function fieldStatusMenuElement() {
  let menu = document.querySelector('#field-status-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'field-status-menu';
    menu.className = 'field-status-menu';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    document.body.appendChild(menu);
    menu.addEventListener('click', event => {
      if (event.target.closest('[data-field-status-config]')) return openFieldStatusConfig();
      const option = event.target.closest('[data-field-status-option]');
      if (option && !option.disabled) chooseFieldStatus(option.dataset.fieldStatusOption);
    });
    menu.addEventListener('keydown', event => {
      const items = [...menu.querySelectorAll('[role^="menuitem"]:not([disabled])')];
      const current = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const next = (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      } else if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        closeFieldStatusMenu(event.key === 'Escape');
      }
    });
    document.addEventListener('click', event => {
      const state = fieldStatusMenuState;
      if (state && !state.saving && !menu.contains(event.target) && !event.target.closest('[data-field-status-index]')) closeFieldStatusMenu();
    });
    window.addEventListener('resize', () => closeFieldStatusMenu());
    window.addEventListener('scroll', () => { if (!fieldStatusMenuState?.saving) closeFieldStatusMenu(); }, true);
  }
  return menu;
}

function fieldStatusMenuHtml(front, status) {
  const current = normalizeStatus(status);
  const groups = FIELD_STATUS_MENU_GROUPS.map(([group, label]) => {
    const options = statusOptions.filter(option => option.group === group);
    if (!options.length) return '';
    return `<div class="field-status-menu-group" role="group" aria-label="${escapeHtml(label)}">
      <small>${escapeHtml(label)}</small>
      ${options.map(option => {
        const selected = option.label === current;
        return `<button type="button" role="menuitemradio" aria-checked="${selected}" class="field-status-option ${fieldDashboardStatusClass(option.label)}${selected ? ' is-current' : ''}" data-field-status-option="${escapeHtml(option.label)}">
          <span>${escapeHtml(option.label)}</span>${selected ? '<b>atual</b>' : ''}</button>`;
      }).join('')}
    </div>`;
  }).join('');
  return `<header class="field-status-menu-head"><strong>Frente ${escapeHtml(front)}</strong><small>Escolha a nova situação</small></header>
    ${groups}<p class="field-status-menu-state" role="status" aria-live="polite"></p>
    ${canEditModule('dashboard') ? '<button type="button" role="menuitem" class="field-status-option" data-field-status-config>Configurar situações</button>' : ''}`;
}

function positionFieldStatusMenu(menu, trigger) {
  const anchor = trigger.getBoundingClientRect();
  const panel = menu.getBoundingClientRect();
  const gap = 6;
  const below = anchor.bottom + gap + panel.height <= window.innerHeight - 12;
  const top = below ? anchor.bottom + gap : Math.max(12, anchor.top - gap - panel.height);
  const left = Math.max(12, Math.min(anchor.left, window.innerWidth - panel.width - 12));
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
}

function closeFieldStatusMenu(restoreFocus = false) {
  const state = fieldStatusMenuState;
  if (!state || state.saving) return;
  fieldStatusMenuState = null;
  const menu = document.querySelector('#field-status-menu');
  if (menu) menu.hidden = true;
  state.trigger?.setAttribute('aria-expanded', 'false');
  if (restoreFocus && state.trigger?.isConnected) state.trigger.focus();
}

function toggleFieldStatusMenu(trigger) {
  const index = Number(trigger.dataset.fieldStatusIndex);
  if (fieldStatusMenuState?.trigger === trigger) { closeFieldStatusMenu(); return; }
  if (fieldStatusMenuState?.saving) return;
  closeFieldStatusMenu();
  const view = managementReportView();
  const unit = view.unit;
  const row = unit?.rows?.[index];
  if (!Array.isArray(row) || view.historical || !canEditModule('dashboard')) return;
  const [front = '', sector = '', , status = ''] = row;
  const menu = fieldStatusMenuElement();
  menu.innerHTML = fieldStatusMenuHtml(front, status);
  menu.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  fieldStatusMenuState = {
    trigger, status: normalizeStatus(status), saving: false,
    context: { unit: unit.code, front, sector, index, unitSnapshot: clone(unit), version: view.meta?.version ?? null }
  };
  positionFieldStatusMenu(menu, trigger);
  (menu.querySelector('.field-status-option.is-current') || menu.querySelector('.field-status-option'))?.focus();
}

async function chooseFieldStatus(status) {
  const state = fieldStatusMenuState;
  if (!state || state.saving) return;
  if (status === state.status) { closeFieldStatusMenu(true); return; }
  const menu = document.querySelector('#field-status-menu');
  const note = menu?.querySelector('.field-status-menu-state');
  state.saving = true;
  menu?.querySelectorAll('[data-field-status-option]').forEach(option => { option.disabled = true; });
  if (note) note.textContent = 'Salvando situação…';
  try {
    await saveFieldFrontStatus(state.context, status);
    state.saving = false;
    closeFieldStatusMenu();
    showToast(`Frente ${state.context.front}: ${status}.`);
  } catch (error) {
    state.saving = false;
    menu?.querySelectorAll('[data-field-status-option]').forEach(option => { option.disabled = false; });
    if (note) note.textContent = error.status === 409
      ? 'A unidade foi atualizada por outro analista. Atualize a página e tente de novo.'
      : error.message || 'Não foi possível salvar a situação.';
  }
}

function openFieldStatusConfig() {
  const form = document.querySelector('#field-status-config-form');
  if (!form || !canEditModule('dashboard') || !fieldStatusMenuState || fieldStatusMenuState.saving) return;
  fieldStatusConfigTrigger = fieldStatusMenuState.trigger;
  closeFieldStatusMenu();
  form.reset();
  document.querySelector('#field-status-config-state').textContent = '';
  openModal('field-status-config-modal');
  requestAnimationFrame(() => form.elements.label.focus());
}

document.querySelector('#field-status-config-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('[type="submit"]');
  if (button.disabled || !canEditModule('dashboard')) return;
  const modal = document.querySelector('#field-status-config-modal');
  const state = document.querySelector('#field-status-config-state');
  const trigger = fieldStatusConfigTrigger;
  button.disabled = true;
  state.textContent = 'Cadastrando…';
  try {
    const { status } = await apiRequest('/api/field-harvest-statuses', { method: 'POST', body: JSON.stringify({
      label: form.elements.label.value, group: form.elements.group.value,
    }) });
    addFieldStatusOptions([status]);
    if (!modal.hidden && trigger === fieldStatusConfigTrigger) {
      closeModal(modal.id);
      if (trigger?.isConnected) toggleFieldStatusMenu(trigger);
    }
    showToast('Situação cadastrada. Selecione-a no menu da frente para aplicá-la.');
  } catch (error) {
    state.textContent = error.message || 'Não foi possível cadastrar a situação.';
  } finally {
    button.disabled = false;
  }
});

async function loadFieldFrontObservation(context) {
  const input = document.querySelector('#field-front-note-text');
  const state = document.querySelector('#field-front-note-state');
  const query = new URLSearchParams({ unit: context.unit, front: context.front });
  if (context.historical) query.set('cutoff', context.cutoff);
  try {
    const data = await apiRequest(`/api/front-notes/text?${query}`, { cache: 'no-store' });
    if (activeFieldFrontContext !== context) return;
    input.value = data.text;
    input.placeholder = context.noteEditable ? 'Digite a observação da frente' : 'Nenhuma observação registrada';
    state.textContent = '';
    if (context.noteEditable) {
      const form = document.querySelector('#field-front-note-form');
      input.disabled = false;
      form.querySelector('[value="save"]').disabled = false;
      form.querySelector('[value="clear"]').disabled = !data.text;
      context.noteRevision = data.revision;
      if (context.summaryOnly && !document.querySelector('#field-front-detail-modal').hidden) input.focus();
    }
  } catch (error) {
    if (activeFieldFrontContext === context) {
      state.textContent = 'Não foi possível carregar a observação. Reabra a frente para tentar novamente.';
      console.error(error);
    }
  }
}

function openFieldFrontDetails(index, summaryOnly = false) {
  const view = managementReportView();
  const unit = view.unit;
  const row = unit?.rows?.[index];
  const modal = document.querySelector('#field-front-detail-modal');
  const content = document.querySelector('#field-front-detail-content');
  if (!Array.isArray(row) || !modal || !content) return;
  const [front = '', sector = '', , status = '', atr = '', msSector = ''] = row;
  const sectionPole = isSectionPoleUnit(unit.code);
  const farm = fieldFarmFromRow(unit.code, row);
  const statusClass = fieldStatusClass(status);
  const calculated = weighingFrontAtr(unit.code, front, view.summary);
  const noteEditable = !view.historical && canEditModule('dashboard');
  const editable = !summaryOnly && noteEditable;
  const data = editable ? fieldFrontDataForm(sector, status, atr, calculated, sectionPole ? msSector : null)
    : `<dl class="fd-data-list">
        <div><dt>${sectionPole ? 'Seção' : 'Setor'}</dt><dd>${escapeHtml(sector || '—')}</dd></div>
        ${sectionPole ? `<div><dt>Setor</dt><dd>${escapeHtml(msSector || '—')}</dd></div>` : ''}
        <div><dt>ATR</dt><dd>${escapeHtml(atr || calculated || '—')}</dd></div>
      </dl>`;
  const notes = `<section class="fd-section fd-notes" aria-label="Observações">
      <h3>Observações</h3>
      ${fieldFrontNoteForm(noteEditable)}
    </section>`;
  content.innerHTML = `
    <header class="fd-hero">
      <div class="fd-hero-text">
        <span class="fd-kicker">${escapeHtml(unit.code)} · ${escapeHtml(unit.name)}</span>
        <span class="fd-farm"><span id="field-front-farm">${escapeHtml(farm.name)}</span>${farm.note ? ` <small title="${escapeHtml(farm.note)}">· ${escapeHtml(farm.note)}</small>` : ''}</span>
      </div>
      <span id="field-front-current-status" class="field-status-chip ${statusClass}">${escapeHtml(status)}</span>
    </header>
    ${summaryOnly ? notes : `<div class="fd-cols">
      <div class="fd-col">
        <section class="fd-section"><h3>Dados da frente</h3>${data}</section>
        ${fieldFrontEquipmentSection(unit.code, front)}
      </div>
      ${notes}
    </div>`}`;
  const context = { unit: unit.code, front, sector, index, summaryOnly, noteEditable, unitSnapshot: clone(unit),
    historical: view.historical, cutoff: view.cutoff, version: view.meta?.version ?? null, calculatedAtr: calculated };
  activeFieldFrontContext = context;
  const title = document.querySelector('#field-front-detail-title');
  if (title) title.textContent = summaryOnly ? `Observações da Frente ${front}` : `Frente ${front}`;
  openModal('field-front-detail-modal');
  loadFieldFrontObservation(context);
}

// Formulários de situação e observações da frente.
function setupFieldNotesEvents() {
  document.querySelector('#field-front-detail-modal')?.addEventListener('submit', async event => {
    if (event.target?.id === 'field-front-status-form') {
      event.preventDefault();
      const context = activeFieldFrontContext;
      const form = event.target;
      const button = form.querySelector('[type="submit"]');
      const state = form.querySelector('#field-front-status-state');
      const status = form.querySelector('[name="status"]').value;
      const sector = form.querySelector('[name="sector"]').value.trim();
      const atr = form.querySelector('[name="atr"]').value.trim();
      if (!context || button.disabled) return;
      const msInput = isSectionPoleUnit(context.unit) ? form.querySelector('[name="ms_sector"]') : null;
      const msSector = msInput ? msInput.value.trim() : undefined;
      if (!sector) { state.textContent = msInput ? 'Informe a seção da frente.' : 'Informe o setor da frente.'; return; }
      if (msInput && !msSector) { state.textContent = 'Informe o setor da frente (Polo MS).'; return; }
      if (msInput && sectionPoleNeedsFarm(sector, msSector)) {
        state.textContent = `Seção ${sector} sem cadastro na Base de Setores: use Preencher para informar a fazenda.`;
        return;
      }
      button.disabled = true;
      state.textContent = 'Salvando…';
      try {
        // ATR igual ao da balança não é gravado (segue as próximas importações), como no Preencher.
        await saveFieldFrontRow(context, { status, sector, msSector, atr: atr && atr === context.calculatedAtr ? '' : atr });
        if (msInput) await loadSectorBase().catch(console.error);
        if (activeFieldFrontContext !== context) return;
        const chip = document.querySelector('#field-front-current-status');
        chip.textContent = status;
        chip.className = `field-status-chip ${fieldStatusClass(status)}`;
        const farm = document.querySelector('#field-front-farm');
        if (farm) farm.textContent = msInput ? fieldFarmFromRow(context.unit, [context.front, sector, '', status, '', msSector]).name
          : fieldFarmFromSector(sector).name;
        state.textContent = 'Salvo e atualizado para a emissão da imagem.';
        showToast(`Frente ${context.front} atualizada.`);
      } catch (error) {
        state.textContent = error.status === 409
          ? 'A unidade foi atualizada por outro analista. Atualize a página e revise a situação antes de salvar novamente.'
          : error.message || 'Não foi possível salvar a situação.';
      } finally {
        button.disabled = false;
      }
      return;
    }
    if (event.target?.id !== 'field-front-note-form') return;
    event.preventDefault();
    const context = activeFieldFrontContext;
    if (!context?.noteEditable || !Number.isInteger(context.noteRevision) || !canEditModule('dashboard')) return;
    const form = event.target;
    const save = form.querySelector('[value="save"]');
    const clear = form.querySelector('[value="clear"]');
    const state = form.querySelector('#field-front-note-state');
    const input = form.querySelector('textarea[name="text"]');
    const clearing = event.submitter === clear;
    if (save.disabled || (clearing && clear.disabled)) return;
    let hasSavedText = !clear.disabled;
    save.disabled = true;
    clear.disabled = true;
    input.readOnly = true;
    state.textContent = clearing ? 'Apagando observação…' : 'Salvando observação…';
    try {
      const saved = await apiRequest('/api/front-notes/text', {
        method: 'PUT',
        body: JSON.stringify({ unit: context.unit, front: context.front, sector: context.sector,
          text: clearing ? '' : input.value, revision: context.noteRevision })
      });
      context.noteRevision = saved.revision;
      input.value = saved.text;
      hasSavedText = Boolean(saved.text);
      state.textContent = saved.text ? 'Observação salva.' : 'Observação apagada.';
      if (clearing && activeFieldFrontContext === context && !document.querySelector('#field-front-detail-modal').hidden) input.focus();
      if (units[selectedUnitIndex]?.code === context.unit && !managementReportHistorical()) {
        await refreshFieldFrontNotes(context.unit).catch(error => {
          console.warn('Não foi possível atualizar as observações do painel.', error);
          state.textContent += ' Atualize a tela para conferir o painel.';
        });
      }
    } catch (error) {
      state.textContent = error?.payload?.error || error.message || 'Falha ao salvar a observação.';
    } finally {
      save.disabled = false;
      clear.disabled = !hasSavedText;
      input.readOnly = false;
    }
  });
}
