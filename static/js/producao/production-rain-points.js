const rainPointsPanel = document.querySelector('#rain-points-panel');
const rainPointsTable = document.querySelector('#rain-points-table');
const rainPointsList = document.querySelector('#rain-points-list');
const rainPointsTableStatus = document.querySelector('#rain-points-table-state');
const rainPointsModal = document.querySelector('#rain-points-modal');
const rainPointsForm = document.querySelector('#rain-points-form');
const rainPointsUnit = document.querySelector('#rain-points-unit');
const rainPointsName = document.querySelector('#rain-points-name');
const rainPointsSave = document.querySelector('#rain-points-save');
const rainPointsToggle = document.querySelector('#rain-points-toggle');
const rainPointsStatus = document.querySelector('#rain-points-state');
const rainPointsEndpoint = '/api/production-rain/points';
let listedRainPoints = [];
let rainPointsListRequest = 0;
let rainPointsEditorSession = 0;
let editedRainPoint = null;

function rainPointUnitButtons() {
  return [...document.querySelectorAll('[data-report-unit]')];
}

async function loadRainPointsTable() {
  if (rainPointsPanel?.hidden !== false) return;
  const request = ++rainPointsListRequest;
  const unit = getReportUnit();
  listedRainPoints = [];
  rainPointsList.innerHTML = '';
  rainPointsTable.hidden = true;
  rainPointsTableStatus.hidden = false;
  if (!rainPointUnitButtons().some(button => button.dataset.reportUnit === unit)) {
    rainPointsTableStatus.textContent = 'Selecione uma unidade disponível.';
    return;
  }

  rainPointsTableStatus.textContent = 'Carregando pontos…';
  try {
    const { points } = await apiRequest(`${rainPointsEndpoint}?${new URLSearchParams({ unit })}`);
    if (request !== rainPointsListRequest || unit !== getReportUnit()) return;
    listedRainPoints = points;
    rainPointsList.innerHTML = points.map(point => `
      <tr>
        <td>${escapeHtml(point.name)}</td>
        <td>${escapeHtml(point.unit_code)}</td>
        <td>${point.is_active ? 'Ativo' : 'Inativo'}</td>
        <td><button class="icon-edit-button" type="button" data-rain-point-edit="${point.id}"
          aria-haspopup="dialog" title="Editar" aria-label="Editar ${escapeHtml(point.name)}">${PENCIL_ICON}</button></td>
      </tr>`).join('');
    rainPointsTable.hidden = !points.length;
    rainPointsTableStatus.hidden = Boolean(points.length);
    rainPointsTableStatus.textContent = points.length ? '' : 'Nenhum ponto fixo cadastrado nesta unidade.';
  } catch (error) {
    if (request === rainPointsListRequest && unit === getReportUnit()) rainPointsTableStatus.textContent = error.message;
  }
}

function setRainPointFormBusy(busy) {
  rainPointsUnit.disabled = busy || Boolean(editedRainPoint) || !rainPointsUnit.value;
  rainPointsName.disabled = busy || !rainPointsUnit.value;
  rainPointsSave.disabled = busy || !rainPointsUnit.value;
  rainPointsToggle.disabled = busy;
}

function openRainPointEditor(point = null) {
  rainPointsEditorSession += 1;
  editedRainPoint = point;
  const units = rainPointUnitButtons();
  rainPointsUnit.innerHTML = units.map(button => {
    const unit = button.dataset.reportUnit;
    const label = button.title ? `${unit} — ${button.title}` : unit;
    return `<option value="${escapeHtml(unit)}">${escapeHtml(label)}</option>`;
  }).join('');
  const unit = point?.unit_code ?? getReportUnit();
  rainPointsUnit.value = units.some(button => button.dataset.reportUnit === unit)
    ? unit : units[0]?.dataset.reportUnit ?? '';
  document.querySelector('#rain-points-title').textContent = point ? 'Editar ponto fixo de chuva' : 'Novo ponto fixo de chuva';
  rainPointsName.value = point?.name ?? '';
  rainPointsStatus.textContent = '';
  rainPointsToggle.hidden = !point;
  rainPointsToggle.textContent = point?.is_active ? 'Desativar' : 'Ativar';
  setRainPointFormBusy(false);
  openModal('rain-points-modal');
}

async function saveRainPoint(changes) {
  if (rainPointsSave.disabled) return;
  const session = rainPointsEditorSession;
  const point = editedRainPoint;
  const unit = point?.unit_code ?? rainPointsUnit.value;
  const body = {
    unit,
    ...(point ? { id: point.id, version: point.version } : {}),
    ...changes
  };
  setRainPointFormBusy(true);
  rainPointsStatus.textContent = 'Salvando o ponto…';
  try {
    await apiRequest(rainPointsEndpoint, { method: 'PUT', body: JSON.stringify(body) });
  } catch (error) {
    if (session === rainPointsEditorSession) {
      rainPointsStatus.textContent = error.message;
      setRainPointFormBusy(false);
    }
    return;
  }
  if (session === rainPointsEditorSession && !rainPointsModal.hidden) closeModal('rain-points-modal');
  showToast(`Ponto de chuva de ${unit} salvo.`);
  if (unit === getReportUnit()) await loadRainPointsTable();
}

document.querySelector('#rain-points-open')?.addEventListener('click', () => openRainPointEditor());
rainPointsList?.addEventListener('click', event => {
  const button = event.target.closest('[data-rain-point-edit]');
  const point = listedRainPoints.find(item => String(item.id) === button?.dataset.rainPointEdit);
  if (point) openRainPointEditor(point);
});
rainPointsForm?.addEventListener('submit', event => {
  event.preventDefault();
  return saveRainPoint({ name: rainPointsName.value });
});
rainPointsToggle?.addEventListener('click', () => {
  if (editedRainPoint) return saveRainPoint({ name: editedRainPoint.name, is_active: !editedRainPoint.is_active });
});
if (rainPointsPanel) {
  document.addEventListener('report-unit-change', () => {
    if (!rainPointsModal.hidden) closeModal('rain-points-modal');
    return loadRainPointsTable();
  });
}
