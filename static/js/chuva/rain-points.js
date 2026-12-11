// Cadastro de pontos fixos por unidade. A tela de chuva é atualizada após a gravação.
const rainPointsForm = document.querySelector('#rain-points-form');
const rainPointsUnit = document.querySelector('#rain-points-unit');
const rainPointsPicker = document.querySelector('#rain-points-picker');
const rainPointsName = document.querySelector('#rain-points-name');
const rainPointsSave = document.querySelector('#rain-points-save');
const rainPointsToggle = document.querySelector('#rain-points-toggle');
const rainPointsStatus = document.querySelector('#rain-points-state');
let rainPoints = [];
let rainPointsRequest = 0;

function setRainPointsBusy(busy) {
  rainPointsPicker.disabled = busy;
  rainPointsName.disabled = busy;
  rainPointsSave.disabled = busy;
  rainPointsToggle.disabled = busy;
}

function selectedRainPoint() {
  return rainPoints.find(item => String(item.id) === rainPointsPicker.value);
}

function fillRainPointFields() {
  const point = selectedRainPoint();
  rainPointsName.value = point?.name ?? '';
  rainPointsToggle.hidden = !point;
  rainPointsToggle.textContent = point?.is_active ? 'Desativar' : 'Ativar';
  rainPointsStatus.textContent = '';
}

async function loadRainPoints(unit, selectedId = '') {
  const request = ++rainPointsRequest;
  setRainPointsBusy(true);
  rainPointsPicker.innerHTML = '<option value="">+ Novo ponto</option>';
  rainPoints = [];
  fillRainPointFields();
  if (!unit) {
    rainPointsStatus.textContent = 'Nenhuma unidade disponível.';
    return;
  }
  rainPointsStatus.textContent = 'Carregando pontos…';
  try {
    const { points } = await apiRequest(`/api/production-rain/points?${new URLSearchParams({ unit })}`);
    if (request !== rainPointsRequest || unit !== rainPointsUnit.value) return;
    rainPoints = points;
    rainPointsPicker.innerHTML += points.map(point =>
      `<option value="${point.id}">${escapeHtml(point.name)}${point.is_active ? '' : ' · Inativo'}</option>`).join('');
    rainPointsPicker.value = points.some(point => String(point.id) === selectedId) ? selectedId : '';
    fillRainPointFields();
    setRainPointsBusy(false);
  } catch (error) {
    if (request === rainPointsRequest) rainPointsStatus.textContent = error.message;
  }
}

function openRainPoints() {
  const units = [...document.querySelectorAll('[data-report-unit]')];
  rainPointsUnit.innerHTML = units.map(button => {
    const unit = button.dataset.reportUnit;
    const label = button.title ? `${unit} — ${button.title}` : unit;
    return `<option value="${escapeHtml(unit)}">${escapeHtml(label)}</option>`;
  }).join('');
  const current = getReportUnit();
  rainPointsUnit.value = units.some(button => button.dataset.reportUnit === current)
    ? current : units[0]?.dataset.reportUnit ?? '';
  rainPointsUnit.disabled = !units.length;
  openModal('rain-points-modal');
  return loadRainPoints(rainPointsUnit.value);
}

async function saveRainPoint(changes) {
  if (rainPointsSave.disabled) return;
  const unit = rainPointsUnit.value;
  const request = rainPointsRequest;
  const point = selectedRainPoint();
  const body = {
    unit,
    ...(point ? { id: point.id, version: point.version } : {}),
    ...changes
  };
  setRainPointsBusy(true);
  rainPointsUnit.disabled = true;
  rainPointsStatus.textContent = 'Salvando o ponto…';
  try {
    await apiRequest('/api/production-rain/points', { method: 'PUT', body: JSON.stringify(body) });
    showToast(`Ponto de chuva de ${unit} salvo.`);
    if (request === rainPointsRequest) {
      if (unit === getReportUnit()) await loadRainBoard();
      if (request === rainPointsRequest && !document.querySelector('#rain-points-modal').hidden) {
        rainPointsUnit.disabled = false;
        await loadRainPoints(unit, String(point?.id ?? ''));
      }
    }
  } catch (error) {
    if (request !== rainPointsRequest) return;
    rainPointsStatus.textContent = error.message;
    rainPointsUnit.disabled = false;
    setRainPointsBusy(false);
  }
}

rainPointsUnit.addEventListener('change', () => loadRainPoints(rainPointsUnit.value));
rainPointsPicker.addEventListener('change', fillRainPointFields);
rainPointsForm.addEventListener('submit', event => {
  event.preventDefault();
  return saveRainPoint({ name: rainPointsName.value });
});
rainPointsToggle.addEventListener('click', () => {
  const point = selectedRainPoint();
  if (point) return saveRainPoint({ name: point.name, is_active: !point.is_active });
});
document.querySelector('#rain-points-open').addEventListener('click', openRainPoints);
document.addEventListener('report-unit-change', () => {
  rainPointsRequest += 1;
  closeModal('rain-points-modal');
});
if (new URLSearchParams(window.location.search).get('cadastro') === 'pontos') openRainPoints();
