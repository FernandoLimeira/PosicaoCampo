// Chuva CTT (/ctt/chuva): quadro dos últimos 3 dias da unidade selecionada e lançamento do
// volume por turno (A, B e C). Frentes e setores vêm da Posição de Campo e a fazenda, da Base
// de Setores (servidor); na tela só se digita o volume.
// Depende do núcleo (core/format.js, core/api.js, core/common.js) e de core/field-rain.js.
const RAIN_REFRESH_MS = 60000;
// Mesma tela para a Chuva CTT e a Chuva da Produção Agrícola: a página informa API, nome e imagem.
const RAIN_PAGE_CONFIG = document.querySelector('#rain-page')?.dataset || {};
const RAIN_API = RAIN_PAGE_CONFIG.rainApi || '/api/field-rain';
let rainBoardData = null;
let rainBoardRequest = 0;
// Turno de referência escolhido ({ date, shift }); null = último turno lançado (padrão).
let rainSelectedReference = null;
let rainLaunchData = null;
let rainLaunchRequest = 0;

function rainBoardUrl(unit) {
  const query = new URLSearchParams({ unit });
  if (rainSelectedReference) {
    query.set('date', rainSelectedReference.date);
    query.set('shift', rainSelectedReference.shift);
  }
  return `${RAIN_API}?${query.toString()}`;
}

async function loadRainBoard({ quiet = false } = {}) {
  const board = document.querySelector('#rain-board');
  if (!board) return;
  const unit = getReportUnit();
  const request = ++rainBoardRequest;
  if (!quiet) board.innerHTML = '<div class="rain-empty">Carregando a chuva da unidade…</div>';
  try {
    const data = await apiRequest(rainBoardUrl(unit));
    if (request !== rainBoardRequest || getReportUnit() !== unit) return;
    rainBoardData = data;
    renderRainPage(data);
  } catch (error) {
    if (request !== rainBoardRequest || getReportUnit() !== unit || quiet) return;
    rainBoardData = null;
    board.innerHTML = `<div class="rain-empty">${escapeHtml(error.message || 'Não foi possível carregar a chuva.')}</div>`;
    const summary = document.querySelector('#rain-summary');
    if (summary) summary.innerHTML = '';
  }
}

// Setor da Posição de Campo sem fazenda na Base de Setores: aviso para cadastrar (tela e popup).
function rainMissingSectors(locations) {
  const missing = new Map();
  (locations || []).forEach(location => {
    if (location.is_mill || !location.sector || location.farm) return;
    if (!missing.has(location.sector)) missing.set(location.sector, []);
    missing.get(location.sector).push(location.label);
  });
  return [...missing].map(([sector, labels]) => ({ sector, labels }));
}

function renderRainSectorAlert(selector, locations) {
  const alert = document.querySelector(selector);
  if (!alert) return;
  const missing = rainMissingSectors(locations);
  alert.hidden = !missing.length;
  if (!missing.length) { alert.innerHTML = ''; return; }
  const list = missing.map(item => `<strong>${escapeHtml(rainAreaText(item.sector))}</strong> (${escapeHtml(item.labels.join(', '))})`).join(', ');
  const canOpen = currentUser?.role === 'admin' || Boolean(moduleAccess.sectors?.view);
  alert.innerHTML = `
    <span class="rain-alert-icon" aria-hidden="true">!</span>
    <p>${missing.length === 1 ? `${rainAreaLabel()} sem cadastro` : `${rainAreaLabel()} sem cadastro (${missing.length})`} na Base de Setores: ${list}. Cadastre o nome da fazenda para ele aparecer na tela e no informativo.</p>
    ${canOpen ? '<a class="modal-button secondary" href="/setores">Cadastrar setor</a>' : ''}`;
}

// Polo MS (CTT): a chuva é por seção + setor; frente sem setor na Posição de Campo bloqueia o lançamento.
function renderRainSectionAlert(selector, items) {
  const alert = document.querySelector(selector);
  if (!alert) return;
  const list = Array.isArray(items) ? items : [];
  alert.hidden = !list.length;
  if (!list.length) { alert.innerHTML = ''; return; }
  const names = list.map(item => `<strong>${escapeHtml(item.label)}</strong> (seção ${escapeHtml(item.sector)})`).join(', ');
  const canOpen = currentUser?.role === 'admin' || Boolean(moduleAccess.dashboard?.edit);
  alert.innerHTML = `
    <span class="rain-alert-icon" aria-hidden="true">!</span>
    <p>Setor não preenchido na Posição de Campo: ${names}. A chuva é por seção + setor: preencha o setor para liberar o lançamento.</p>
    ${canOpen ? '<a class="modal-button secondary" href="/">Preencher setor</a>' : ''}`;
}

// Rótulo da área de medição da unidade: "Setor" ou, no Polo MS, "Seção / Setor".
function rainAreaLabel() {
  return rainLaunchData?.area_label || rainRenderedBoard?.unit?.area_label || rainBoardData?.unit?.area_label || 'Setor';
}

// Local de medição para exibição: no Polo MS "67614/1" aparece "67614 / 1".
function rainAreaText(value) {
  return String(value || '').replace('/', ' / ');
}

// Área no texto corrido: "setor" ou, no Polo MS, "par seção/setor".
function rainAreaPhrase() {
  return rainAreaLabel() === 'Setor' ? 'setor' : 'par seção/setor';
}

// Mesmo setor e turno com volumes diferentes (a chuva é do setor): alerta na tela e no popup.
function rainInconsistencyText(item) {
  const values = item.items.map(entry => `${entry.label} ${formatRainVolume(entry.volume)} mm`).join(', ');
  return `${rainAreaLabel()} ${rainAreaText(item.sector)}${item.label ? ` · ${item.label}` : ''}: ${values}`;
}

function renderRainInconsistencyAlert(selector, items) {
  const alert = document.querySelector(selector);
  if (!alert) return;
  alert.hidden = !items?.length;
  alert.innerHTML = items?.length ? `
    <span class="rain-alert-icon" aria-hidden="true">!</span>
    <p><strong>Inconsistência:</strong> volumes diferentes no mesmo ${escapeHtml(rainAreaPhrase())} e turno. A chuva é do ${escapeHtml(rainAreaPhrase())}, os valores deveriam ser iguais.
      ${items.map(item => `<br />${escapeHtml(rainInconsistencyText(item))}`).join('')}</p>` : '';
}

// Volumes digitados no popup agrupados por setor: setores com mais de um valor.
function rainLaunchInconsistencies(volumes) {
  const bySector = new Map();
  document.querySelectorAll('[data-rain-volume]').forEach(input => {
    const sector = input.dataset.rainSector;
    if (!sector) return;
    if (!bySector.has(sector)) bySector.set(sector, []);
    bySector.get(sector).push({ label: input.dataset.rainLabel, volume: volumes[input.dataset.rainVolume] });
  });
  return [...bySector].filter(([, items]) => new Set(items.map(item => item.volume)).size > 1)
    .map(([sector, items]) => ({ sector, items }));
}

// Frentes do mesmo setor ficam ligadas: o volume digitado em uma vai para as outras do setor.
function onRainLaunchInput(event) {
  const input = event?.target?.closest?.('[data-rain-volume]');
  const sector = input?.dataset.rainSector;
  if (sector) {
    document.querySelectorAll('[data-rain-volume]').forEach(other => {
      if (other !== input && other.dataset.rainSector === sector) other.value = input.value;
    });
  }
  checkRainLaunchInconsistency();
}

function checkRainLaunchInconsistency() {
  try {
    renderRainInconsistencyAlert('#rain-launch-inconsistency', rainLaunchInconsistencies(collectRainLaunchVolumes()));
  } catch (_) { /* Volume inválido: o erro aparece ao salvar. */ }
}

function renderRainPage(data) {
  const context = document.querySelector('#rain-context');
  if (context) {
    const caption = data.unit.off_season ? (data.unit.empty_caption || 'Entressafra') : rainWindowCaption(data.window);
    context.textContent = `${data.unit.title} · referência ${data.reference.label} · ${caption}`;
  }
  renderRainSectorAlert('#rain-sector-alert', data.unit.off_season ? [] : data.unit.locations);
  renderRainSectionAlert('#rain-section-alert', data.unit.off_season ? [] : data.unit.missing_sections);
  renderRainInconsistencyAlert('#rain-inconsistency-alert', data.unit.off_season ? [] : data.unit.inconsistencies);
  renderRainSummary(data);
  renderRainBoard(data);
  syncRainReferenceInputs(data);
}

function rainSummaryTile(label, value, detail) {
  return `<article class="rain-tile"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(detail)}</small></article>`;
}

function renderRainSummary(data) {
  const summary = document.querySelector('#rain-summary');
  if (!summary) return;
  const { unit, reference } = data;
  const locations = unit.locations || [];
  const last = unit.last_update;
  const lastText = last
    ? `Último lançamento: ${last.label} por ${last.by} em ${formatServerTimestamp(last.at, 'America/Sao_Paulo')}`
    : 'Nenhum lançamento nos últimos 3 dias.';
  const highest = locations.filter(item => item.accumulated !== null)
    .reduce((best, item) => (!best || item.accumulated > best.accumulated ? item : best), null);
  // Volume do turno de referência (coluna A, B ou C do dia).
  const column = rainReferenceColumn(data.window);
  const volume = item => item.values?.[column];
  const measured = locations.filter(item => volume(item) !== null && volume(item) !== undefined);
  const raining = measured.filter(item => volume(item) > 0);
  const wettest = raining.reduce((best, item) => (!best || volume(item) > volume(best) ? item : best), null);
  summary.innerHTML = [
    rainSummaryTile('Turno de referência', `${formatIsoDateBr(reference.date)} · Turno ${reference.shift}`, lastText),
    rainSummaryTile('Maior acumulado · 3 dias', highest ? `${formatRainVolume(highest.accumulated)} mm` : '–',
      highest ? [highest.label, highest.farm].filter(Boolean).join(' · ') : 'Sem lançamentos na janela.'),
    rainSummaryTile(`Chuva no turno ${reference.label}`, measured.length ? `${raining.length} de ${measured.length} locais` : '–',
      !measured.length ? 'Turno ainda não lançado.'
        : wettest ? `Maior volume: ${formatRainVolume(volume(wettest))} mm (${wettest.label})` : 'Sem chuva no turno.')
  ].join('');
}

// Dias anteriores ao de referência mostram só o total do dia; clicar no dia abre os turnos.
// O dia de referência começa aberto. A escolha vale até mudar o turno de referência.
let rainExpandedDays = new Set();
let rainExpandedReference = '';
let rainRenderedBoard = null;

function rainDayGroups(shifts) {
  const groups = [];
  shifts.forEach((shift, index) => {
    const last = groups.at(-1);
    if (last && last.date === shift.date) last.indexes.push(index);
    else groups.push({ date: shift.date, indexes: [index] });
  });
  return groups;
}

function rainDayTotal(values, indexes) {
  const measured = indexes.map(index => values[index]).filter(value => value !== null && value !== undefined);
  return measured.length ? Math.round(measured.reduce((sum, value) => sum + Number(value), 0) * 10) / 10 : null;
}

// Intensidade da chuva (cor da pílula): limites em mm por turno, por dia e no acumulado de 3 dias.
const RAIN_HEAT_STEPS = { shift: [5, 15, 30, 50], day: [10, 30, 60, 90], accumulated: [20, 50, 90, 130] };

function rainHeatLevel(value, scale = 'shift') {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isFinite(number) || number <= 0) return 0;
  return 1 + RAIN_HEAT_STEPS[scale].filter(step => number >= step).length;
}

function rainPill(value, scale, extraClass = '') {
  const classes = ['rain-pill', `rain-heat-${rainHeatLevel(value, scale)}`, extraClass].filter(Boolean).join(' ');
  return `<span class="${classes}">${escapeHtml(formatRainVolume(value))}</span>`;
}

function rainValueCell(value, reference, extraClass = '', scale = 'shift', issues = []) {
  const classes = ['rain-value', extraClass, value > 0 ? 'has-rain' : '', reference ? 'rain-col-reference' : '',
    issues.length ? 'is-inconsistent' : ''].filter(Boolean).join(' ');
  const title = issues.length ? ` title="${escapeHtml(`Volumes diferentes no ${rainAreaPhrase()}: ${issues.map(rainInconsistencyText).join(' · ')}`)}"` : '';
  return `<td class="${classes}"${title}>${rainPill(value, scale)}</td>`;
}

// Divergências gravadas por setor e turno (rótulo "10/12 TC"), para marcar as células.
let rainInconsistencyIndex = new Map();

function rainCellIssues(sector, labels) {
  if (!sector) return [];
  return labels.flatMap(label => rainInconsistencyIndex.get(`${String(sector).toLowerCase()}|${label}`) || []);
}

// Bolinha com a situação da frente na Posição de Campo (mesmas cores do painel).
function rainStatusDot(location) {
  if (location.is_mill) return '<span class="rain-status is-mill" title="Usina" aria-hidden="true"></span>';
  if (!location.status) return '<span class="rain-status is-none" aria-hidden="true"></span>';
  const label = escapeHtml(location.status.label);
  return `<span class="rain-status is-${escapeHtml(location.status.group)}" title="${label}" aria-label="Situação: ${label}" role="img"></span>`;
}

function rainLocationRowHtml(location, groups, referenceColumn) {
  const classes = ['rain-row', location.is_mill ? 'rain-row-mill' : '', location.in_position ? '' : 'rain-row-removed']
    .filter(Boolean).join(' ');
  const values = location.window_values || [];
  const shifts = rainRenderedBoard?.window?.shifts || [];
  const cells = groups.map(group => (rainExpandedDays.has(group.date)
    ? group.indexes.map(index => rainValueCell(values[index], index === referenceColumn, '', 'shift',
      rainCellIssues(location.sector, [shifts[index]?.label]))).join('')
    : rainValueCell(rainDayTotal(values, group.indexes), group.indexes.includes(referenceColumn), 'rain-day-total', 'day',
      rainCellIssues(location.sector, group.indexes.map(index => shifts[index]?.label))))).join('');
  return `
    <tr class="${classes}">
      <th scope="row" class="rain-location">
        <div class="rain-location-name">${rainStatusDot(location)}<strong>${escapeHtml(location.label)}</strong></div>
        ${location.farm || location.is_mill || !location.sector ? `<small>${escapeHtml(location.farm || '–')}</small>` : '<small class="rain-no-farm">Sem cadastro na Base de Setores</small>'}
        ${location.in_position ? '' : '<em class="rain-tag">Fora da Posição de Campo</em>'}
      </th>
      <td class="rain-sector">${escapeHtml(rainAreaText(location.sector) || '–')}</td>
      ${cells}
      <td class="rain-acc">
        ${rainPill(location.accumulated, 'accumulated', 'rain-pill-acc')}
        ${location.since ? `<small class="rain-since">desde ${escapeHtml(location.since.label)}</small>` : ''}
      </td>
    </tr>`;
}

function rainDayHeaderHtml(group) {
  const open = rainExpandedDays.has(group.date);
  const label = rainDayMonth(group.date);
  const button = `<button type="button" class="rain-day-toggle" data-rain-day="${escapeHtml(group.date)}" aria-expanded="${open}"
    title="${open ? 'Mostrar só o total do dia' : 'Mostrar os turnos do dia'}">${escapeHtml(label)}<span aria-hidden="true">${open ? '▾' : '▸'}</span></button>`;
  return open
    ? `<th colspan="${group.indexes.length}" scope="colgroup" class="rain-day">${button}</th>`
    : `<th rowspan="2" scope="col" class="rain-day rain-day-collapsed">${button}<small>Dia</small></th>`;
}

// Cabeçalho do turno: turno ainda sem lançamento ganha o selo "não lançado" ("–" ≠ "0").
function rainShiftHeaderHtml(shift, reference, launched) {
  const classes = [reference ? 'rain-col-reference' : '', launched ? '' : 'is-missing'].filter(Boolean).join(' ');
  return `<th scope="col"${classes ? ` class="${classes}"` : ''}${launched ? '' : ' title="Turno ainda não lançado"'}>T${escapeHtml(shift.shift)}${launched ? '' : '<small class="rain-missing">não lançado</small>'}</th>`;
}

function renderRainBoard(data) {
  const board = document.querySelector('#rain-board');
  if (!board) return;
  rainRenderedBoard = data;
  const { unit, window: period } = data;
  if (unit.off_season) {
    board.innerHTML = `
      <div class="rain-off-season">
        <strong>${escapeHtml(unit.empty_title || 'Entressafra')}</strong>
        <span>${escapeHtml(unit.empty_text || 'Frentes recolhidas. Chuva volta a ser informada na retomada da safra.')}</span>
      </div>`;
    return;
  }
  const shifts = period.shifts || [];
  const referenceColumn = Math.max(0, shifts.findIndex(item => item.is_reference));
  if (rainExpandedReference !== data.reference.label) {
    rainExpandedReference = data.reference.label;
    rainExpandedDays = new Set([data.reference.date]);
  }
  const launched = new Set((unit.launched || []).map(item => item.label));
  rainInconsistencyIndex = new Map();
  (unit.inconsistencies || []).forEach(item => {
    const key = `${String(item.sector).toLowerCase()}|${item.label}`;
    rainInconsistencyIndex.set(key, [...(rainInconsistencyIndex.get(key) || []), item]);
  });
  const groups = rainDayGroups(shifts);
  const shiftHeaders = groups.filter(group => rainExpandedDays.has(group.date))
    .flatMap(group => group.indexes.map(index => rainShiftHeaderHtml(shifts[index], index === referenceColumn, launched.has(shifts[index].label))));
  board.innerHTML = `
    <table class="rain-table">
      <thead>
        <tr class="rain-day-row">
          <th rowspan="2" scope="col" class="rain-col-location">Frente / local</th>
          <th rowspan="2" scope="col" class="rain-col-sector">${escapeHtml(unit.area_label || 'Setor')}</th>
          ${groups.map(rainDayHeaderHtml).join('')}
          <th rowspan="2" scope="col" class="rain-col-acc">Acum.<br />3 dias</th>
        </tr>
        <tr class="rain-shift-row">${shiftHeaders.join('')}</tr>
      </thead>
      <tbody>
        ${(unit.locations || []).map(location => rainLocationRowHtml(location, groups, referenceColumn)).join('')}
      </tbody>
    </table>`;
}

function toggleRainDay(date) {
  if (rainExpandedDays.has(date)) rainExpandedDays.delete(date);
  else rainExpandedDays.add(date);
  if (rainRenderedBoard) renderRainBoard(rainRenderedBoard);
}

function syncRainReferenceInputs(data) {
  const dateInput = document.querySelector('#rain-reference-date');
  const shiftSelect = document.querySelector('#rain-reference-shift');
  const latest = document.querySelector('#rain-reference-latest');
  if (dateInput) {
    dateInput.value = data.reference.date;
    dateInput.max = data.current.date;
  }
  if (shiftSelect) shiftSelect.value = data.reference.shift;
  if (latest) latest.disabled = !rainSelectedReference;
}

function onRainReferenceChange() {
  const date = document.querySelector('#rain-reference-date')?.value;
  const shift = document.querySelector('#rain-reference-shift')?.value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !shift) return;
  rainSelectedReference = { date, shift };
  loadRainBoard();
}

// ---------------------------------------------------------------------------
// Lançamento do turno (popup): somente o volume de cada local.
// ---------------------------------------------------------------------------
function setRainLaunchState(message, error = false) {
  const state = document.querySelector('#rain-launch-state');
  if (!state) return;
  state.textContent = message;
  state.classList.toggle('is-error', Boolean(error));
}

async function openRainLaunch() {
  const current = rainBoardData?.current || { date: saoPauloIsoDate(), shift: 'A' };
  const dateInput = document.querySelector('#rain-launch-date');
  const shiftSelect = document.querySelector('#rain-launch-shift');
  if (!dateInput || !shiftSelect) return;
  dateInput.value = current.date;
  dateInput.max = current.date;
  shiftSelect.value = current.shift;
  openModal('rain-launch-modal');
  await loadRainLaunchForm();
}

async function loadRainLaunchForm() {
  const rows = document.querySelector('#rain-launch-rows');
  const save = document.querySelector('#rain-launch-save');
  const date = document.querySelector('#rain-launch-date')?.value;
  const shift = document.querySelector('#rain-launch-shift')?.value;
  if (!rows || !save) return;
  const unit = getReportUnit();
  const request = ++rainLaunchRequest;
  rainLaunchData = null;
  save.disabled = true;
  setRainLaunchState('');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    rows.innerHTML = '<tr><td colspan="4" class="rain-empty">Informe a data do turno.</td></tr>';
    return;
  }
  rows.innerHTML = '<tr><td colspan="4" class="rain-empty">Carregando os locais de medição…</td></tr>';
  try {
    const data = await apiRequest(`${RAIN_API}/shift?${new URLSearchParams({ unit, date, shift }).toString()}`);
    if (request !== rainLaunchRequest) return;
    rainLaunchData = data;
    renderRainLaunchForm(data);
  } catch (error) {
    if (request !== rainLaunchRequest) return;
    rows.innerHTML = `<tr><td colspan="4" class="rain-empty">${escapeHtml(error.message || 'Não foi possível carregar o turno.')}</td></tr>`;
  }
}

function rainLaunchRowHtml(location) {
  const volume = location.volume === null || location.volume === undefined ? '' : formatRainVolume(location.volume);
  const sector = location.is_mill
    ? `<input class="rain-sector-input" data-rain-mill-sector maxlength="24" value="${escapeHtml(location.sector)}" placeholder="Setor" aria-label="Setor da usina" />`
    : escapeHtml(rainAreaText(location.sector) || '–');
  return `
    <tr class="${location.is_mill ? 'rain-row-mill' : ''}">
      <th scope="row">
        <strong>${escapeHtml(location.label)}</strong>
        ${location.in_position ? '' : '<em class="rain-tag">Fora da Posição de Campo</em>'}
      </th>
      <td>${sector}</td>
      <td>${location.farm || location.is_mill || !location.sector ? escapeHtml(location.farm || '–') : '<span class="rain-no-farm">Sem cadastro</span>'}</td>
      <td><input class="rain-volume-input" data-rain-volume="${escapeHtml(location.key)}" data-rain-label="${escapeHtml(location.label)}" data-rain-sector="${escapeHtml(location.is_mill ? '' : location.sector || '')}"
        inputmode="decimal" value="${escapeHtml(volume)}" placeholder="0" aria-label="Chuva em ${escapeHtml(location.label)} (mm)" /></td>
    </tr>`;
}

function renderRainLaunchForm(data) {
  const rows = document.querySelector('#rain-launch-rows');
  const save = document.querySelector('#rain-launch-save');
  const kicker = document.querySelector('#rain-launch-unit');
  const areaHeader = document.querySelector('#rain-launch-area');
  if (areaHeader) areaHeader.textContent = data.area_label || 'Setor';
  if (kicker) kicker.textContent = `Chuva CTT · ${data.unit} · ${data.label}`;
  if (data.off_season) {
    renderRainSectorAlert('#rain-launch-sector-alert', []);
    renderRainSectionAlert('#rain-launch-section-alert', []);
    rows.innerHTML = `<tr><td colspan="4" class="rain-empty">${escapeHtml(data.empty_text || 'Unidade em entressafra: não há frentes na Posição de Campo.')}</td></tr>`;
    save.disabled = true;
    return;
  }
  rows.innerHTML = data.locations.map(rainLaunchRowHtml).join('');
  checkRainLaunchInconsistency();
  renderRainSectorAlert('#rain-launch-sector-alert', data.locations);
  const missingSections = data.missing_sections || [];
  renderRainSectionAlert('#rain-launch-section-alert', missingSections);
  save.disabled = missingSections.length > 0;
  const first = rows.querySelector?.('[data-rain-volume]');
  if (first) { first.focus(); first.select?.(); }
  setRainLaunchState(data.launched
    ? `Turno lançado por ${data.updated_by} em ${formatServerTimestamp(data.updated_at, 'America/Sao_Paulo')}. Salvar substitui o lançamento.`
    : data.is_current ? 'Turno atual, ainda sem lançamento.' : 'Turno sem lançamento.');
}

function collectRainLaunchVolumes() {
  const volumes = {};
  for (const input of document.querySelectorAll('[data-rain-volume]')) {
    const text = input.value.trim();
    const value = text ? parseBrNumber(text) : 0;
    const label = input.dataset.rainLabel || 'local';
    if (!Number.isFinite(value) || value < 0) {
      throw Object.assign(new Error(`Volume inválido em ${label}.`), { input });
    }
    if (value > RAIN_MAX_VOLUME) {
      throw Object.assign(new Error(`Volume de ${label} acima de ${RAIN_MAX_VOLUME} mm: confira o valor.`), { input });
    }
    volumes[input.dataset.rainVolume] = Math.round(value * 10) / 10;
  }
  return volumes;
}

// Depois de salvar, o quadro recarrega e sempre mostra o turno lançado: se ele estiver fora
// dos dias exibidos (ou depois da referência escolhida), a referência passa a ser o último
// lançado ou o próprio turno; o dia dele fica aberto nos turnos A, B e C.
async function showSavedRainShift(saved) {
  const shifts = rainBoardData?.window?.shifts || [];
  const reference = rainBoardData?.reference;
  const visible = shifts.some(item => item.date === saved.date && item.shift === saved.shift);
  const afterReference = reference && `${saved.date}${saved.shift}` > `${reference.date}${reference.shift}`;
  if (afterReference) rainSelectedReference = null;
  else if (!visible) rainSelectedReference = { date: saved.date, shift: saved.shift };
  await loadRainBoard();
  if (rainBoardData && rainBoardData.window?.shifts?.some(item => item.date === saved.date)) {
    rainExpandedDays.add(saved.date);
    renderRainBoard(rainBoardData);
  }
}

async function saveRainLaunch(event) {
  event.preventDefault();
  const save = document.querySelector('#rain-launch-save');
  if (!rainLaunchData || rainLaunchData.off_season || !save) return;
  let volumes;
  try {
    volumes = collectRainLaunchVolumes();
  } catch (error) {
    setRainLaunchState(error.message, true);
    error.input?.focus();
    return;
  }
  save.disabled = true;
  setRainLaunchState('Salvando o lançamento…');
  try {
    const inconsistent = rainLaunchInconsistencies(volumes);
    if (inconsistent.length) {
      setRainLaunchState(`A chuva é do ${rainAreaPhrase()}: informe o mesmo volume. ${inconsistent.map(rainInconsistencyText).join(' · ')}`, true);
      return;
    }
    const result = await apiRequest(`${RAIN_API}/shift`, {
      method: 'PUT',
      body: JSON.stringify({
        unit: rainLaunchData.unit,
        date: rainLaunchData.date,
        shift: rainLaunchData.shift,
        mill_sector: document.querySelector('[data-rain-mill-sector]')?.value.trim() || '',
        volumes
      })
    });
    closeModal('rain-launch-modal');
    showToast(`Chuva de ${result.unit} · ${result.label} salva (${result.saved} locais).`);
    await showSavedRainShift(result);
  } catch (error) {
    setRainLaunchState(error.message || 'Não foi possível salvar a chuva.', true);
  } finally {
    save.disabled = false;
  }
}

// Informativo só da unidade selecionada, no dia e turno do filtro da tela (Referência e Turno).
async function exportRainUnitImage() {
  const button = document.querySelector('#rain-export-unit');
  const date = document.querySelector('#rain-reference-date')?.value || rainBoardData?.reference?.date;
  const shift = document.querySelector('#rain-reference-shift')?.value || rainBoardData?.reference?.shift;
  const unit = getReportUnit();
  if (!button) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !shift) {
    showToast('Escolha o dia e o turno no filtro para emitir a imagem.', true);
    return;
  }
  const reference = { date, shift, label: `${rainDayMonth(date)} T${shift}` };
  button.disabled = true;
  try {
    const query = new URLSearchParams({ date: reference.date, shift: reference.shift });
    const report = await apiRequest(`${RAIN_API}/report?${query.toString()}`);
    const selected = (report.units || []).filter(item => item.code === unit);
    if (!selected.length) throw new Error('Unidade não encontrada no informativo.');
    const blob = await generateRainReportImageBlob({ ...report, units: selected }, { kicker: RAIN_PAGE_CONFIG.rainKicker });
    downloadBlobFile(blob, `${RAIN_PAGE_CONFIG.rainFile || 'Chuva-CTT'}-${unit}-${reference.date.split('-').reverse().join('-')}-Turno-${reference.shift}.png`);
    showToast(`Imagem de ${unit} · ${reference.label} emitida.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível emitir a imagem da unidade.', true);
  } finally {
    button.disabled = false;
  }
}

// No popup, Enter não salva: passa para o próximo campo (setor da usina e volumes, na ordem).
// No último volume, vai para o botão "Salvar lançamento".
function onRainLaunchKeydown(event) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  const field = event.target?.closest?.('[data-rain-volume], [data-rain-mill-sector]');
  if (!field) return;
  event.preventDefault();
  const fields = [...document.querySelectorAll('#rain-launch-rows [data-rain-mill-sector], #rain-launch-rows [data-rain-volume]')];
  const next = fields[fields.indexOf(field) + 1];
  const target = next || document.querySelector('#rain-launch-save');
  target?.focus();
  if (next && typeof next.select === 'function') next.select();
}

function initializeRainPage() {
  document.querySelector('#rain-reference-form')?.addEventListener('submit', event => event.preventDefault());
  document.querySelector('#rain-reference-date')?.addEventListener('change', onRainReferenceChange);
  document.querySelector('#rain-reference-shift')?.addEventListener('change', onRainReferenceChange);
  document.querySelector('#rain-reference-latest')?.addEventListener('click', () => {
    rainSelectedReference = null;
    loadRainBoard();
  });
  document.querySelector('#rain-board')?.addEventListener('click', event => {
    const toggle = event.target.closest?.('[data-rain-day]');
    if (toggle) toggleRainDay(toggle.dataset.rainDay);
  });
  document.querySelector('#rain-export-unit')?.addEventListener('click', exportRainUnitImage);
  document.querySelector('#rain-launch-open')?.addEventListener('click', openRainLaunch);
  document.querySelector('#rain-launch-date')?.addEventListener('change', loadRainLaunchForm);
  document.querySelector('#rain-launch-shift')?.addEventListener('change', loadRainLaunchForm);
  document.querySelector('#rain-launch-form')?.addEventListener('submit', saveRainLaunch);
  document.querySelector('#rain-launch-form')?.addEventListener('keydown', onRainLaunchKeydown);
  document.querySelector('#rain-launch-form')?.addEventListener('input', onRainLaunchInput);
  document.addEventListener('report-unit-change', () => {
    closeModal('rain-launch-modal');
    loadRainBoard();
  });
  // Lançamentos de outros analistas aparecem sem recarregar (pausa com a aba oculta ou o popup aberto).
  startVisiblePolling(() => {
    if (document.body.classList.contains('modal-open')) return undefined;
    return loadRainBoard({ quiet: true });
  }, RAIN_REFRESH_MS);
  loadRainBoard();
}

initializeRainPage();
