// Chuva CTT (/ctt/chuva): quadro dos últimos 3 dias da unidade selecionada e lançamento do
// volume por turno (A, B e C). Frentes e setores vêm da Posição de Campo e a fazenda, da Base
// de Setores (servidor); na tela só se digita o volume.
// Depende do núcleo (core/format.js, core/api.js, core/common.js) e de core/field-rain.js.
const RAIN_REFRESH_MS = 60000;
// Mesma tela para a Chuva CTT e a Chuva da Produção Agrícola: a página informa API, nome e imagem.
const RAIN_PAGE_CONFIG = document.querySelector('#rain-page')?.dataset || {};
const RAIN_API = RAIN_PAGE_CONFIG.rainApi || '/api/field-rain';
const IS_PRODUCTION_RAIN = RAIN_API === '/api/production-rain';
const RAIN_LAUNCH_COLUMNS = IS_PRODUCTION_RAIN ? 5 : 4;
let rainBoardData = null;
let rainBoardRequest = 0;
// Turno de referência escolhido ({ date, shift }); null = último turno lançado (padrão).
let rainSelectedReference = null;
let rainLaunchData = null;
let rainLaunchRequest = 0;
let rainLaunchGroup = '';
const rainLaunchDraft = new Map();
// Produção: grupo escolhido no filtro ('' = todos). Cada analista lança o seu grupo; fica lembrado
// neste navegador.
const RAIN_GROUP_STORAGE = 'rain-production-group';
let rainSelectedGroup = '';
try { rainSelectedGroup = (document.querySelector('#rain-group-filter') && localStorage.getItem(RAIN_GROUP_STORAGE)) || ''; } catch { rainSelectedGroup = ''; }

function rainGroupName(groups, selected = rainSelectedGroup) {
  return (groups || []).find(group => String(group.id) === selected)?.name || '';
}

// Opções do filtro a partir dos grupos do servidor; grupo lembrado que não existe mais volta a "Todos".
function fillRainGroupOptions(groups) {
  const select = document.querySelector('#rain-group-filter');
  if (!select || !Array.isArray(groups)) return;
  if (rainSelectedGroup && !groups.some(group => String(group.id) === rainSelectedGroup)) rainSelectedGroup = '';
  select.innerHTML = rainGroupOptionsHtml(groups);
  select.value = rainSelectedGroup;
}

// Locais do grupo escolhido (a Usina, só no CTT, nunca é filtrada). Sem locais no grupo: vazio.
function rainGroupOptionsHtml(groups) {
  return '<option value="">Todos os grupos</option>'
    + groups.map(group => `<option value="${escapeHtml(group.id)}">${escapeHtml(group.name)}</option>`).join('');
}

function rainGroupLocations(locations, selected = rainSelectedGroup) {
  if (!selected) return locations || [];
  return (locations || []).filter(location => location.is_mill || location.point_type || String(location.group ?? '') === selected);
}

function rainBoardForGroup(data) {
  if (!rainSelectedGroup || data.unit.off_season) return data;
  const locations = rainGroupLocations(data.unit.locations);
  const name = rainGroupName(data.unit.groups);
  const searched = data.unit.position_date_only ? 'com posição registrada na data selecionada' : 'nos lançamentos dos últimos 3 dias';
  return {
    ...data,
    unit: {
      ...data.unit,
      locations,
      ...(locations.length ? {} : {
        off_season: true, empty_title: 'SEM FRENTES DO GRUPO',
        empty_text: `Nenhuma frente de ${name || 'este grupo'} ${searched}.`, empty_caption: name || 'Grupo'
      })
    }
  };
}

function onRainGroupChange(event) {
  rainSelectedGroup = event.target.value || '';
  try { localStorage.setItem(RAIN_GROUP_STORAGE, rainSelectedGroup); } catch { /* sem armazenamento */ }
  if (rainBoardData) renderRainPage(rainBoardData);
}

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
  if (!quiet) {
    board.innerHTML = '<div class="rain-empty">Carregando a chuva da unidade…</div>';
    if (IS_PRODUCTION_RAIN) {
      rainBoardData = null;
      rainRenderedBoard = null;
      renderRainInconsistencyAlert('#rain-inconsistency-alert', []);
    }
  }
  try {
    const data = await apiRequest(rainBoardUrl(unit));
    if (request !== rainBoardRequest || getReportUnit() !== unit) return;
    if (data.unit?.code !== unit) throw new Error('O quadro recebido não corresponde à unidade selecionada.');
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
    if (location.is_mill || location.point_type || !location.sector || location.farm) return;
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
  // Com edição da Base de Setores: cadastro rápido em popup; só consulta: link para a página.
  const canRegister = Boolean(document.querySelector('#rain-sector-modal'));
  const canOpen = currentUser?.role === 'admin' || Boolean(moduleAccess.sectors?.view);
  const action = canRegister
    ? '<button type="button" class="modal-button secondary" data-rain-register-sectors>Cadastrar setor</button>'
    : canOpen ? '<a class="modal-button secondary" href="/setores">Cadastrar setor</a>' : '';
  alert.innerHTML = `
    <span class="rain-alert-icon" aria-hidden="true">!</span>
    <p>${missing.length === 1 ? `${rainAreaLabel()} sem cadastro` : `${rainAreaLabel()} sem cadastro (${missing.length})`} na Base de Setores: ${list}. Cadastre o nome da fazenda para ele aparecer na tela e no informativo.</p>
    ${action}`;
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

// Cadastro rápido dos setores sem fazenda. Polo MS: o par vem pronto (Base: sector=<seção>,
// section=<setor>); Polo SP: setor pronto e seção opcional. Só a fazenda é obrigatória.
let rainSectorPending = [];

function rainSectorRowHtml(item, index) {
  const [first, second = ''] = String(item.sector).split('/');
  const pair = item.sector.includes('/');
  const fields = pair
    ? `<div class="rain-sector-code"><span>Seção</span><strong>${escapeHtml(first)}</strong></div>
       <div class="rain-sector-code"><span>Setor</span><strong>${escapeHtml(second)}</strong></div>`
    : `<div class="rain-sector-code"><span>Setor</span><strong>${escapeHtml(first)}</strong></div>
       <label class="field"><span>Seção</span><input data-rain-sector-section="${index}" maxlength="24" placeholder="Opcional" /></label>`;
  return `
    <fieldset class="rain-sector-item">
      <legend>${escapeHtml(item.labels.join(', '))}</legend>
      <div class="rain-sector-fields">
        ${fields}
        <label class="field rain-sector-farm"><span>Fazenda</span><input data-rain-sector-farm="${index}" maxlength="160" placeholder="Nome da fazenda" required /></label>
      </div>
    </fieldset>`;
}

function openRainSectorModal(missing) {
  const rows = document.querySelector('#rain-sector-rows');
  if (!rows || !missing.length) return;
  rainSectorPending = missing;
  rows.innerHTML = missing.map(rainSectorRowHtml).join('');
  document.querySelector('#rain-sector-state').textContent = '';
  document.querySelector('#rain-sector-save').disabled = false;
  openModal('rain-sector-modal');
  requestAnimationFrame(() => rows.querySelector('[data-rain-sector-farm]')?.focus());
}

function onRainRegisterSectorsClick(event) {
  const button = event.target.closest?.('[data-rain-register-sectors]');
  if (!button) return;
  const inLaunch = Boolean(button.closest('#rain-launch-sector-alert'));
  const locations = inLaunch && rainLaunchData
    ? visibleRainLaunchPositions(rainLaunchData) : rainRenderedBoard?.unit?.locations || rainBoardData?.unit?.locations;
  openRainSectorModal(rainMissingSectors(locations));
}

async function saveRainSectors(event) {
  event.preventDefault();
  const save = document.querySelector('#rain-sector-save');
  const state = document.querySelector('#rain-sector-state');
  if (save.disabled) return;
  const items = rainSectorPending.map((item, index) => {
    const [first, second = ''] = String(item.sector).split('/');
    const pair = item.sector.includes('/');
    return {
      sector: first,
      section: pair ? second : document.querySelector(`[data-rain-sector-section="${index}"]`)?.value.trim() || '',
      description: document.querySelector(`[data-rain-sector-farm="${index}"]`)?.value.trim() || ''
    };
  });
  const empty = items.findIndex(item => !item.description);
  if (empty >= 0) {
    state.textContent = 'Informe a fazenda de todos os setores.';
    document.querySelector(`[data-rain-sector-farm="${empty}"]`)?.focus();
    return;
  }
  save.disabled = true;
  state.textContent = 'Cadastrando na Base de Setores…';
  try {
    for (const item of items) {
      await apiRequest('/api/sector-base', { method: 'POST', body: JSON.stringify(item) });
    }
    closeModal('rain-sector-modal');
    showToast(items.length === 1 ? 'Setor cadastrado na Base de Setores.' : `${items.length} setores cadastrados na Base de Setores.`);
    await refreshRainAfterSectors();
  } catch (error) {
    state.textContent = error.message || 'Não foi possível cadastrar o setor.';
    save.disabled = false;
  }
}

// Atualiza a tela e, se o lançamento estiver aberto, as fazendas do popup sem perder os volumes digitados.
async function refreshRainAfterSectors() {
  const modal = document.querySelector('#rain-launch-modal');
  const launch = modal?.hidden === false ? rainLaunchData : null;
  if (launch) rememberRainLaunchVolumes();
  const draft = new Map(rainLaunchDraft);
  await loadRainBoard({ quiet: true });
  if (!launch || modal.hidden || rainLaunchData !== launch) return;
  const expectedRequest = rainLaunchRequest + 1;
  await loadRainLaunchForm();
  if (modal.hidden || rainLaunchRequest !== expectedRequest || !rainLaunchData) return;
  if (rainLaunchData.revision !== launch.revision) {
    setRainLaunchState('O lançamento mudou durante o cadastro. Confira os volumes atualizados antes de salvar.', true);
    return;
  }
  draft.forEach((value, key) => rainLaunchDraft.set(key, value));
  renderRainLaunchForm(rainLaunchData, { focus: false });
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

// Mesmo setor e turno com volumes diferentes: aviso na tela e no popup.
function rainInconsistencyText(item) {
  const values = item.items.map(entry => `${entry.label} ${formatRainVolume(entry.volume)} mm`).join(', ');
  return `${rainAreaLabel()} ${rainAreaText(item.sector)}${item.label ? ` · ${item.label}` : ''}: ${values}`;
}

function renderRainInconsistencyAlert(selector, items, { launch = false } = {}) {
  const alert = document.querySelector(selector);
  if (!alert) return;
  alert.hidden = !items?.length;
  alert.innerHTML = items?.length ? `
    <span class="rain-alert-icon" aria-hidden="true">!</span>
    <p><strong>Volumes diferentes</strong> no mesmo ${escapeHtml(rainAreaPhrase())} e turno.
      ${launch ? 'Você pode salvar os volumes informados.' : ''}
      ${items.map(item => `<br />${escapeHtml(rainInconsistencyText(item))}`).join('')}</p>` : '';
}

// Volumes digitados no popup agrupados por setor: setores com mais de um valor.
function rainLaunchInconsistencies(volumes) {
  const bySector = new Map();
  const inputs = [...document.querySelectorAll('[data-rain-volume]')];
  inputs.forEach(input => {
    if (input.closest?.('tbody[hidden]')) return;
    const { rainSector: sector, rainSectionLock, rainVolume, rainOriginalVolume, rainLabel } = input.dataset;
    const volume = volumes[rainVolume] ?? (rainOriginalVolume ? Number(rainOriginalVolume) : undefined);
    if (!sector || rainSectionLock || volume === undefined) return;
    const key = sector.toLocaleLowerCase('pt-BR');
    if (!bySector.has(key)) bySector.set(key, { sector, items: [] });
    bySector.get(key).items.push({ label: rainLabel, volume });
  });
  if (rainLaunchGroup) {
    const visibleKeys = new Set(inputs.map(input => input.dataset.rainVolume));
    const activeFronts = rainLaunchData?.current_fronts
      ? new Set(rainLaunchData.current_fronts.map(front => front.key.split('@', 1)[0])) : null;
    for (const location of rainLaunchData?.locations || []) {
      if (location.volume == null || !location.sector || location.point_type || visibleKeys.has(location.key)) continue;
      if (activeFronts && !activeFronts.has(location.key.split('@', 1)[0])) continue;
      bySector.get(location.sector.toLocaleLowerCase('pt-BR'))?.items.push({ label: location.label, volume: location.volume });
    }
  }
  return [...bySector.values()].filter(({ items }) => new Set(items.map(item => item.volume)).size > 1);
}

function checkRainLaunchInconsistency() {
  try {
    renderRainInconsistencyAlert('#rain-launch-inconsistency', rainLaunchInconsistencies(collectRainLaunchVolumes()), { launch: true });
  } catch (_) { /* Volume inválido: o erro aparece ao salvar. */ }
}

function onRainLaunchVolumeInput(event) {
  const input = event.target;
  const { rainVolume, rainSectionLock: section } = input.dataset || {};
  if (rainVolume) rainLaunchDraft.set(rainLaunchDraftKey(rainVolume, section), input.value);
  if (section) {
    for (const field of document.querySelectorAll('[data-rain-volume]')) {
      if (field !== input && field.dataset.rainSectionLock === section) field.value = input.value;
    }
  }
  checkRainLaunchInconsistency();
}

function renderRainPage(fullData) {
  fillRainGroupOptions(fullData.unit.groups);
  const data = rainBoardForGroup(fullData);
  const context = document.querySelector('#rain-context');
  if (context) {
    const caption = data.unit.off_season ? (data.unit.empty_caption || 'Entressafra') : rainWindowCaption(data.window);
    context.textContent = `${data.unit.title} · referência ${data.reference.label} · ${caption}`;
  }
  renderRainSectorAlert('#rain-sector-alert', data.unit.off_season ? [] : data.unit.locations);
  renderRainSectionAlert('#rain-section-alert', data.unit.off_season ? [] : data.unit.missing_sections);
  const warnings = data.unit.inconsistencies || [];
  const visibleKeys = new Set(data.unit.locations.map(location => location.key));
  const referenceWarnings = warnings.filter(item => item.date === data.reference.date && item.shift === data.reference.shift
    && (!item.location_keys || item.location_keys.some(key => visibleKeys.has(key))));
  renderRainInconsistencyAlert('#rain-inconsistency-alert', data.unit.off_season ? [] : referenceWarnings);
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

function rainDayGroups(shifts, referenceDate) {
  const groups = [];
  shifts.forEach((shift, index) => {
    const last = groups.at(-1);
    if (last && last.date === shift.date) last.indexes.push(index);
    else {
      const tint = shift.date === referenceDate ? 'rain-day-reference' : `rain-day-tone-${groups.length % 3}`;
      groups.push({ date: shift.date, indexes: [index], tint });
    }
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

// Divergências gravadas por setor, data e turno, para marcar as células.
let rainInconsistencyIndex = new Map();

function rainIssueKey(sector, { date, shift }) {
  return `${String(sector).toLowerCase()}|${date}|${shift}`;
}

function rainCellIssues(location, shifts) {
  if (!location.sector || location.point_type) return [];
  const issues = shifts.flatMap(shift => rainInconsistencyIndex.get(rainIssueKey(location.sector, shift)) || []);
  return IS_PRODUCTION_RAIN
    ? issues.filter(issue => !issue.location_keys || issue.location_keys.includes(location.key))
    : issues;
}

// Bolinha com a situação da frente na Posição de Campo (mesmas cores do painel).
function rainStatusDot(location) {
  if (location.is_mill) return '<span class="rain-status is-mill" title="Usina" aria-hidden="true"></span>';
  if (!location.status) return '<span class="rain-status is-none" aria-hidden="true"></span>';
  const label = escapeHtml(location.status.label);
  return `<span class="rain-status is-${escapeHtml(location.status.group)}" title="${label}" aria-label="Situação: ${label}" role="img"></span>`;
}

function rainDayShiftClass(group, shift) {
  return `${group.tint} rain-turn-${shift.shift.toLowerCase()}`;
}

function rainLocationRowHtml(location, groups, referenceColumn) {
  const classes = ['rain-row', location.is_mill ? 'rain-row-mill' : '', location.in_position ? '' : 'rain-row-removed']
    .filter(Boolean).join(' ');
  const removedTag = IS_PRODUCTION_RAIN ? 'Chuva registrada fora da posição do dia' : RAIN_PAGE_CONFIG.rainRemovedTag || 'Fora da Posição de Campo';
  const values = location.window_values || [];
  const shifts = rainRenderedBoard?.window?.shifts || [];
  const cells = groups.map(group => (rainExpandedDays.has(group.date)
    ? group.indexes.map(index => rainValueCell(values[index], index === referenceColumn, rainDayShiftClass(group, shifts[index]), 'shift',
      rainCellIssues(location, [shifts[index]]))).join('')
    : rainValueCell(rainDayTotal(values, group.indexes), group.indexes.includes(referenceColumn), ['rain-day-total', group.tint].filter(Boolean).join(' '), 'day',
      IS_PRODUCTION_RAIN ? [] : rainCellIssues(location, group.indexes.map(index => shifts[index]))))).join('');
  return `
    <tr class="${classes}">
      <th scope="row" class="rain-location">
        <div class="rain-location-name">${rainStatusDot(location)}<strong>${escapeHtml(location.label)}</strong></div>
        ${location.farm || location.is_mill || location.point_type || !location.sector ? `<small>${escapeHtml([location.point_type, location.farm].filter(Boolean).join(' · ') || '–')}</small>` : '<small class="rain-no-farm">Sem cadastro na Base de Setores</small>'}
        ${location.in_position ? '' : `<em class="rain-tag">${escapeHtml(removedTag)}</em>`}
      </th>
      <td class="rain-sector">${escapeHtml(rainAreaText(location.sector) || '–')}</td>
      ${cells}
      <td class="rain-acc">
        ${rainPill(location.accumulated, 'accumulated', 'rain-pill-acc')}
        ${location.since ? `<small class="rain-since">desde ${escapeHtml(location.since.label)}</small>` : ''}
      </td>
    </tr>`;
}

function rainRowsWithPoints(locations, renderRow, headingColumns = 0) {
  const fronts = locations.filter(location => !location.point_type);
  const points = locations.filter(location => location.point_type);
  const divider = points.length && headingColumns
    ? `<tr class="rain-point-divider"><th colspan="${headingColumns}">Pontos fixos</th></tr>` : '';
  return divider + points.map(renderRow).join('') + fronts.map(renderRow).join('');
}

function rainDayHeaderHtml(group) {
  const open = rainExpandedDays.has(group.date);
  const label = rainDayMonth(group.date);
  const button = `<button type="button" class="rain-day-toggle" data-rain-day="${escapeHtml(group.date)}" aria-expanded="${open}"
    title="${open ? 'Mostrar só o total do dia' : 'Mostrar os turnos do dia'}">${escapeHtml(label)}<span aria-hidden="true">${open ? '▾' : '▸'}</span></button>`;
  const classes = ['rain-day', open ? '' : 'rain-day-collapsed', group.tint].filter(Boolean).join(' ');
  return open
    ? `<th colspan="${group.indexes.length}" scope="colgroup" class="${classes}">${button}</th>`
    : `<th rowspan="2" scope="col" class="${classes}">${button}<small>Dia</small></th>`;
}

// Cabeçalho do turno: turno ainda sem lançamento ganha o selo "não lançado" ("–" ≠ "0").
function rainShiftHeaderHtml(shift, reference, launched, tint) {
  const classes = [reference ? 'rain-col-reference' : '', launched ? '' : 'is-missing', tint].filter(Boolean).join(' ');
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
    const key = rainIssueKey(item.sector, item);
    rainInconsistencyIndex.set(key, [...(rainInconsistencyIndex.get(key) || []), item]);
  });
  const groups = rainDayGroups(shifts, data.reference.date);
  const shiftHeaders = groups.filter(group => rainExpandedDays.has(group.date))
    .flatMap(group => group.indexes.map(index => rainShiftHeaderHtml(shifts[index],
      index === referenceColumn, launched.has(shifts[index].label), rainDayShiftClass(group, shifts[index]))));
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
        ${rainRowsWithPoints(unit.locations || [], location => rainLocationRowHtml(location, groups, referenceColumn))}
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
  const dateInput = document.querySelector('#rain-launch-date');
  const shiftSelect = document.querySelector('#rain-launch-shift');
  if (!dateInput || !shiftSelect) return;
  rainLaunchGroup = rainSelectedGroup;
  openModal('rain-launch-modal');
  const reference = rainSelectedReference;
  if (reference) {
    dateInput.max = rainBoardData?.current?.date || dateInput.max || '';
    dateInput.value = reference.date;
    shiftSelect.value = reference.shift;
    await loadRainLaunchForm();
    return;
  }
  await loadRainLaunchForm({ current: true });
}

async function loadRainLaunchForm({ current = false } = {}) {
  const rows = document.querySelector('#rain-launch-rows');
  const save = document.querySelector('#rain-launch-save');
  const group = document.querySelector('#rain-launch-group');
  const date = document.querySelector('#rain-launch-date')?.value;
  const shift = document.querySelector('#rain-launch-shift')?.value;
  if (!rows || !save) return;
  const unit = getReportUnit();
  const request = ++rainLaunchRequest;
  rainLaunchData = null;
  rainLaunchDraft.clear();
  setRainLaunchHistory([]);
  if (group) group.disabled = true;
  save.disabled = true;
  setRainLaunchState('');
  clearRainLaunchAlerts();
  if (!current && !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    rows.innerHTML = `<tr><td colspan="${RAIN_LAUNCH_COLUMNS}" class="rain-empty">Informe a data do turno.</td></tr>`;
    return;
  }
  rows.innerHTML = `<tr><td colspan="${RAIN_LAUNCH_COLUMNS}" class="rain-empty">Carregando os locais de medição…</td></tr>`;
  try {
    const query = new URLSearchParams(current ? { unit } : { unit, date, shift });
    const data = await apiRequest(`${RAIN_API}/shift?${query}`);
    if (request !== rainLaunchRequest || getReportUnit() !== unit) return;
    if (data.unit !== unit) throw new Error('O lançamento recebido não corresponde à unidade selecionada.');
    if (current) {
      const dateInput = document.querySelector('#rain-launch-date');
      dateInput.value = data.date;
      dateInput.max = data.date;
      document.querySelector('#rain-launch-shift').value = data.shift;
    }
    rainLaunchData = data;
    renderRainLaunchForm(data);
  } catch (error) {
    if (request !== rainLaunchRequest || getReportUnit() !== unit) return;
    rows.innerHTML = `<tr><td colspan="${RAIN_LAUNCH_COLUMNS}" class="rain-empty">${escapeHtml(error.message || 'Não foi possível carregar o turno.')}</td></tr>`;
  }
}

function rainLaunchDraftKey(location, section) {
  return section ? `section:${section}` : location;
}

function rainLaunchRowHtml(location, omitted = false) {
  // Sem volume próprio, mas o setor já tem volume lançado por outra frente (outro grupo): já vem preenchido.
  const own = location.volume !== null && location.volume !== undefined;
  const suggested = !own && location.sector_volume !== null && location.sector_volume !== undefined;
  const section = location.section_lock?.toLocaleLowerCase('pt-BR') || '';
  const volume = rainLaunchDraft.get(rainLaunchDraftKey(location.key, section))
    ?? (own ? formatRainVolume(location.volume) : suggested ? formatRainVolume(location.sector_volume) : '');
  const volumeTitle = section ? `Volume compartilhado pela seção ${location.section_lock} neste turno`
    : suggested ? 'Volume já lançado neste setor por outra frente' : '';
  // Usina sem setor: ponto fixo da unidade.
  const sector = location.is_mill || location.point_type ? '–' : escapeHtml(rainAreaText(location.sector) || '–');
  const omitLabel = location.point_type ? escapeHtml(location.label) : `${escapeHtml(location.label)}, ${escapeHtml(rainAreaLabel())} ${sector},`;
  const omitCheckbox = IS_PRODUCTION_RAIN && !location.unavailable ? `<input type="checkbox" data-rain-omit-location="${escapeHtml(location.key)}"
    aria-label="Omitir ${omitLabel} da emissão" ${omitted ? 'checked' : ''} />` : '';
  const volumeField = location.unavailable ? '<span class="rain-no-farm">Sem posição no dia</span>' : `
    <input class="rain-volume-input" data-rain-volume="${escapeHtml(location.key)}" data-rain-label="${escapeHtml(location.label)}" data-rain-sector="${escapeHtml(location.is_mill || location.point_type ? '' : location.sector || '')}"
      data-rain-original-volume="${escapeHtml(location.volume ?? '')}"
      ${section ? `data-rain-section-lock="${escapeHtml(section)}"` : ''}
      ${location.point_type ? `data-rain-point-value="${escapeHtml(location.volume ?? '')}"` : ''}
      inputmode="decimal" value="${escapeHtml(volume)}" placeholder="0" aria-label="Chuva em ${escapeHtml(location.label)} (mm)"${volumeTitle ? ` title="${escapeHtml(volumeTitle)}"` : ''} />`;
  return `
    <tr class="${location.is_mill ? 'rain-row-mill' : ''}">
      <th scope="row">
        <strong>${escapeHtml(location.label)}</strong>
        ${location.point_type ? `<small class="rain-tag">${escapeHtml(location.point_type)}</small>` : ''}
        ${location.recorded_position && !IS_PRODUCTION_RAIN ? '<em class="rain-tag">Setor do lançamento</em>'
          : location.in_position ? '' : `<em class="rain-tag">${escapeHtml(RAIN_PAGE_CONFIG.rainRemovedTag || 'Fora da Posição de Campo')}</em>`}
      </th>
      <td>${sector}</td>
      <td>${location.farm || location.is_mill || location.point_type || location.unavailable || !location.sector ? escapeHtml(location.farm || '–') : '<span class="rain-no-farm">Sem cadastro</span>'}</td>
      <td>${volumeField}</td>
      ${IS_PRODUCTION_RAIN ? `<td class="rain-emission-column">${omitCheckbox}</td>` : ''}
    </tr>`;
}

function rememberRainLaunchVolumes() {
  if (rainLaunchData?.partial_entries) return; // O rascunho parcial contém somente os campos editados.
  for (const input of document.querySelectorAll('#rain-launch-rows [data-rain-volume]')) {
    rainLaunchDraft.set(input.dataset.rainVolume, input.value);
  }
}

function onRainLaunchGroupChange(event) {
  if (!rainLaunchData || rainLaunchData.unit !== getReportUnit()) return;
  rememberRainLaunchVolumes();
  rainLaunchGroup = event.target.value;
  renderRainLaunchForm(rainLaunchData, { focus: false });
  const list = document.querySelector('.rain-launch-table-wrap');
  if (list) list.scrollTop = 0;
}

function onRainLaunchOmissionChange(event) {
  const input = event.target;
  const locationKey = input.dataset.rainOmitLocation;
  if (!IS_PRODUCTION_RAIN || !locationKey || rainLaunchData?.unit !== getReportUnit()) return;
  setProductionRainLocationOmitted(rainLaunchData.unit, locationKey, input.checked);
}

function rainLaunchPositions(data) {
  const locations = rainGroupLocations(data.locations, rainLaunchGroup);
  if (!data.current_fronts) return { primary: locations, additional: [] };

  const primary = locations.filter(location => location.point_type);
  const additional = [];
  const byFront = new Map();
  for (const location of locations) {
    if (location.point_type) continue;
    const frontId = location.key.split('@', 1)[0];
    if (!byFront.has(frontId)) byFront.set(frontId, []);
    byFront.get(frontId).push(location);
  }
  const today = new Map();
  for (const front of rainGroupLocations(data.current_fronts, rainLaunchGroup)) {
    const frontId = front.key.split('@', 1)[0];
    if (!today.has(frontId)) today.set(frontId, []);
    today.get(frontId).push(front);
  }
  for (const [frontId, positions] of today) {
    const options = byFront.get(frontId) || [];
    if (data.use_current_sectors) {
      const currentKeys = new Set(positions.map(position => position.key));
      for (const position of positions) {
        primary.push(options.find(option => option.key === position.key)
          || { ...position, unavailable: true, in_position: true });
      }
      additional.push(...options.filter(option => !currentKeys.has(option.key)));
      continue;
    }
    const dayPosition = options.find(option => positions.some(position => position.key === option.key))
      || options.find(option => !option.recorded_position) || options[0];
    primary.push(dayPosition || { ...positions[0], unavailable: true, in_position: true });
    additional.push(...options.filter(option => option !== dayPosition));
  }
  return { primary, additional };
}

function visibleRainLaunchPositions(data) {
  const { primary, additional } = rainLaunchPositions(data);
  const history = document.querySelector('#rain-launch-history-rows');
  return (history?.hidden === false ? [...primary, ...additional] : primary)
    .filter(location => !location.unavailable);
}

function setRainLaunchHistory(locations, renderRow) {
  if (!IS_PRODUCTION_RAIN) return;
  const toggle = document.querySelector('#rain-launch-history-toggle');
  const rows = document.querySelector('#rain-launch-history-rows');
  if (!toggle || !rows) return;
  toggle.hidden = !locations.length;
  toggle.setAttribute('aria-expanded', 'false');
  rows.hidden = true;
  rows.innerHTML = locations.length ? locations.map(renderRow).join('') : '';
}

function toggleRainLaunchHistory() {
  const toggle = document.querySelector('#rain-launch-history-toggle');
  const rows = document.querySelector('#rain-launch-history-rows');
  if (!toggle || toggle.hidden || !rows) return;
  rows.hidden = !rows.hidden;
  toggle.setAttribute('aria-expanded', String(!rows.hidden));
  if (rainLaunchData) renderRainSectorAlert('#rain-launch-sector-alert', visibleRainLaunchPositions(rainLaunchData));
  checkRainLaunchInconsistency();
}

function clearRainLaunchAlerts() {
  renderRainSectorAlert('#rain-launch-sector-alert', []);
  renderRainSectionAlert('#rain-launch-section-alert', []);
  renderRainInconsistencyAlert('#rain-launch-inconsistency', []);
}

function renderRainLaunchForm(fullData, { focus = true } = {}) {
  // Produção com grupo escolhido: só as frentes do grupo (o salvamento grava só elas).
  const groupSelect = document.querySelector('#rain-launch-group');
  const groups = fullData.groups || [];
  const groupName = rainGroupName(groups, rainLaunchGroup);
  if (rainLaunchGroup && !groupName) rainLaunchGroup = '';
  if (groupSelect) {
    groupSelect.innerHTML = rainGroupOptionsHtml(groups);
    groupSelect.value = rainLaunchGroup;
    groupSelect.disabled = !groups.length;
  }
  const { primary: locations, additional } = rainLaunchPositions(fullData);
  const data = locations.length ? { ...fullData, off_season: false }
    : { ...fullData, off_season: true, empty_text: rainLaunchGroup
      ? `Nenhuma frente de ${groupName || 'este grupo'} neste turno.`
      : fullData.current_fronts ? 'Nenhuma frente na posição atual da unidade.' : fullData.empty_text };
  const rows = document.querySelector('#rain-launch-rows');
  const save = document.querySelector('#rain-launch-save');
  const kicker = document.querySelector('#rain-launch-unit');
  const areaHeader = document.querySelector('#rain-launch-area');
  if (areaHeader) areaHeader.textContent = data.area_label || 'Setor';
  if (kicker) kicker.textContent = [RAIN_PAGE_CONFIG.rainName || 'Chuva CTT', data.unit, groupName, data.label].filter(Boolean).join(' · ');
  if (data.off_season) {
    setRainLaunchHistory([]);
    clearRainLaunchAlerts();
    rows.innerHTML = `<tr><td colspan="${RAIN_LAUNCH_COLUMNS}" class="rain-empty">${escapeHtml(data.empty_text || 'Unidade em entressafra: não há frentes na Posição de Campo.')}</td></tr>`;
    save.disabled = true;
    return;
  }
  const omitted = IS_PRODUCTION_RAIN ? productionRainOmittedLocations(data.unit) : null;
  const renderRow = location => rainLaunchRowHtml(location, omitted?.has(location.key));
  rows.innerHTML = rainRowsWithPoints(locations, renderRow, RAIN_LAUNCH_COLUMNS);
  setRainLaunchHistory(additional, renderRow);
  checkRainLaunchInconsistency();
  renderRainSectorAlert('#rain-launch-sector-alert', locations.filter(location => !location.unavailable));
  const missingSections = data.missing_sections || [];
  renderRainSectionAlert('#rain-launch-section-alert', missingSections);
  save.disabled = missingSections.length > 0 || locations.every(location => location.unavailable);
  const first = rows.querySelector?.('[data-rain-volume]');
  if (first && focus) { first.focus(); first.select?.(); }
  const saveHint = data.partial_entries ? 'Salvar atualiza apenas os volumes alterados.' : 'Salvar substitui o lançamento.';
  setRainLaunchState(data.launched
    ? `Turno lançado por ${data.updated_by} em ${formatServerTimestamp(data.updated_at, 'America/Sao_Paulo')}. ${saveHint}`
    : data.is_current ? 'Turno atual, ainda sem lançamento.' : 'Turno sem lançamento.');
}

function collectRainLaunchVolumes() {
  const volumes = {};
  for (const input of document.querySelectorAll('[data-rain-volume]')) {
    const text = input.value.trim();
    const { rainPointValue: pointValue, rainSectionLock, rainVolume, rainOriginalVolume } = input.dataset;
    const partial = rainLaunchData?.partial_entries;
    if (!text && (partial || pointValue !== undefined)) continue;
    if (partial && !rainLaunchDraft.has(rainLaunchDraftKey(rainVolume, rainSectionLock))) continue;
    const value = text ? parseBrNumber(text) : 0;
    const label = input.dataset.rainLabel || 'local';
    if (!Number.isFinite(value) || value < 0) {
      throw Object.assign(new Error(`Volume inválido em ${label}.`), { input });
    }
    if (value > RAIN_MAX_VOLUME) {
      throw Object.assign(new Error(`Volume de ${label} acima de ${RAIN_MAX_VOLUME} mm: confira o valor.`), { input });
    }
    const volume = Math.round(value * 10) / 10;
    if (pointValue !== undefined && pointValue !== '' && Number(pointValue) === volume) continue;
    if (partial && !rainSectionLock && rainOriginalVolume !== '' && Number(rainOriginalVolume) === volume) continue;
    volumes[rainVolume] = volume;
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
    renderRainBoard(rainBoardForGroup(rainBoardData));
  }
}

async function saveRainLaunch(event) {
  event.preventDefault();
  const save = document.querySelector('#rain-launch-save');
  if (!rainLaunchData || rainLaunchData.unit !== getReportUnit() || rainLaunchData.off_season || !save || save.disabled) return;
  const launch = rainLaunchData;
  const groupSelect = document.querySelector('#rain-launch-group');
  let volumes;
  try {
    volumes = collectRainLaunchVolumes();
    if (!launch.partial_entries && !Object.keys(volumes).length) {
      setRainLaunchState('Informe um volume de chuva para salvar.', true);
      return;
    }
  } catch (error) {
    setRainLaunchState(error.message, true);
    error.input?.focus();
    return;
  }
  save.disabled = true;
  if (groupSelect) groupSelect.disabled = true;
  setRainLaunchState('Salvando o lançamento…');
  try {
    const result = await apiRequest(`${RAIN_API}/shift`, {
      method: 'PUT',
      body: JSON.stringify({
        unit: launch.unit,
        date: launch.date,
        shift: launch.shift,
        revision: launch.revision,
        ...(rainLaunchGroup ? { group: rainLaunchGroup } : {}),
        volumes
      })
    });
    if (rainLaunchData === launch) closeModal('rain-launch-modal');
    if (result.saved) {
      showToast(`Chuva de ${result.unit} · ${result.label} salva (${result.saved} ${result.saved === 1 ? "local" : "locais"}).`);
      if (getReportUnit() === launch.unit) await showSavedRainShift(result);
    } else {
      showToast('Nenhuma alteração no lançamento de chuva.');
    }
  } catch (error) {
    if (rainLaunchData === launch) setRainLaunchState(error.message || 'Não foi possível salvar a chuva.', true);
  } finally {
    if (rainLaunchData === launch) {
      save.disabled = false;
      if (groupSelect) groupSelect.disabled = !launch.groups?.length;
    }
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
  if (rainBoardData?.unit?.code !== unit || rainBoardData.reference.date !== date || rainBoardData.reference.shift !== shift) {
    showToast('Aguarde a confirmação da data e do turno da unidade na tela.', true);
    return;
  }
  const reference = { date, shift, label: `${rainDayMonth(date)} T${shift}` };
  button.disabled = true;
  try {
    const query = new URLSearchParams({ date: reference.date, shift: reference.shift });
    const report = await apiRequest(`${RAIN_API}/report?${query.toString()}`);
    const selected = (report.units || []).filter(item => item.code === unit);
    if (!selected.length) throw new Error('Unidade não encontrada no informativo.');
    const unitReport = { ...report, units: selected };
    const blob = await generateRainReportImageBlob(IS_PRODUCTION_RAIN ? productionRainEmissionReport(unitReport) : unitReport, {
      kicker: RAIN_PAGE_CONFIG.rainKicker,
      compact: IS_PRODUCTION_RAIN
    });
    downloadBlobFile(blob, `${RAIN_PAGE_CONFIG.rainFile || 'Chuva-CTT'}-${unit}-${reference.date.split('-').reverse().join('-')}-Turno-${reference.shift}.png`);
    showToast(`Imagem de ${unit} · ${reference.label} emitida.`);
  } catch (error) {
    showToast(error.message || 'Não foi possível emitir a imagem da unidade.', true);
  } finally {
    button.disabled = false;
  }
}

// No popup, Enter não salva: passa para o próximo volume, na ordem.
// No último volume, vai para o botão "Salvar lançamento".
function onRainLaunchKeydown(event) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  const field = event.target?.closest?.('[data-rain-volume]');
  if (!field) return;
  event.preventDefault();
  const fields = [...document.querySelectorAll('#rain-launch-rows [data-rain-volume]')];
  if (IS_PRODUCTION_RAIN) {
    fields.push(...document.querySelectorAll('#rain-launch-history-rows:not([hidden]) [data-rain-volume]'));
  }
  const next = fields[fields.indexOf(field) + 1];
  const target = next || document.querySelector('#rain-launch-save');
  target?.focus();
  if (next && typeof next.select === 'function') next.select();
}

function initializeRainPage() {
  document.querySelector('#rain-reference-form')?.addEventListener('submit', event => event.preventDefault());
  document.querySelector('#rain-reference-date')?.addEventListener('change', onRainReferenceChange);
  document.querySelector('#rain-reference-shift')?.addEventListener('change', onRainReferenceChange);
  document.querySelector('#rain-group-filter')?.addEventListener('change', onRainGroupChange);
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
  document.querySelector('#rain-launch-group')?.addEventListener('change', onRainLaunchGroupChange);
  document.querySelector('#rain-launch-history-toggle')?.addEventListener('click', toggleRainLaunchHistory);
  document.querySelector('#rain-launch-form')?.addEventListener('submit', saveRainLaunch);
  document.querySelector('#rain-launch-form')?.addEventListener('keydown', onRainLaunchKeydown);
  document.querySelector('#rain-launch-form')?.addEventListener('input', onRainLaunchVolumeInput);
  document.querySelector('#rain-launch-form')?.addEventListener('change', onRainLaunchOmissionChange);
  document.addEventListener('click', onRainRegisterSectorsClick);
  document.querySelector('#rain-sector-form')?.addEventListener('submit', saveRainSectors);
  document.addEventListener('report-unit-change', () => {
    rainLaunchRequest += 1;
    rainLaunchData = null;
    rainLaunchDraft.clear();
    rainBoardData = null;
    rainRenderedBoard = null;
    const context = document.querySelector('#rain-context');
    if (context) context.textContent = `Consultando chuva de ${getReportUnit()}…`;
    const summary = document.querySelector('#rain-summary');
    if (summary) summary.innerHTML = '';
    for (const selector of ['#rain-sector-alert', '#rain-section-alert', '#rain-inconsistency-alert']) {
      const alert = document.querySelector(selector);
      if (alert) alert.hidden = true;
    }
    closeModal('rain-sector-modal');
    closeModal('rain-launch-modal');
    loadRainBoard();
  });
  // Lançamentos de outros analistas aparecem sem recarregar (pausa com a aba oculta ou o popup aberto).
  startVisiblePolling(() => {
    if (document.body.classList.contains('modal-open')) return undefined;
    return loadRainBoard({ quiet: true });
  }, RAIN_REFRESH_MS);
  const availableUnits = IS_PRODUCTION_RAIN
    ? [...document.querySelectorAll('[data-report-unit]')].map(button => button.dataset.reportUnit)
    : [];
  if (availableUnits.length && !availableUnits.includes(getReportUnit())) setReportUnit(availableUnits[0]);
  else loadRainBoard();
}

initializeRainPage();
