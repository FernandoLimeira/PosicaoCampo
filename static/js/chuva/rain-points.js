// Cadastro de pontos fixos por unidade. A tela de chuva é atualizada após a gravação.
const rainPointsForm = document.querySelector('#rain-points-form');
const rainPointsPicker = document.querySelector('#rain-points-picker');
const rainPointsFields = document.querySelector('#rain-points-fields');
const rainPointsSave = document.querySelector('#rain-points-save');
const rainPointsStatus = document.querySelector('#rain-points-state');
let rainPoints = [];
let rainPointsRequest = 0;

function setRainPointsBusy(busy) {
  rainPointsPicker.disabled = busy;
  rainPointsFields.disabled = busy;
  rainPointsSave.disabled = busy;
}

function fillRainPointFields() {
  const point = rainPoints.find(item => String(item.id) === rainPointsPicker.value);
  for (const field of ['name', 'kind', 'farm']) {
    rainPointsForm.elements.namedItem(field).value = point?.[field] ?? '';
  }
  rainPointsForm.elements.namedItem('active').checked = point?.is_active ?? true;
  rainPointsStatus.textContent = '';
}

async function openRainPoints() {
  const unit = getReportUnit();
  const request = ++rainPointsRequest;
  document.querySelector('#rain-points-unit').textContent = unit;
  openModal('rain-points-modal');
  setRainPointsBusy(true);
  rainPointsPicker.innerHTML = '<option value="">+ Novo ponto</option>';
  rainPoints = [];
  fillRainPointFields();
  rainPointsStatus.textContent = 'Carregando pontos…';
  try {
    const { points } = await apiRequest(`/api/production-rain/points?${new URLSearchParams({ unit })}`);
    if (request !== rainPointsRequest || unit !== getReportUnit()) return;
    rainPoints = points;
    rainPointsPicker.innerHTML += points.map(point =>
      `<option value="${point.id}">${escapeHtml(point.name)}${point.is_active ? '' : ' · Inativo'}</option>`).join('');
    fillRainPointFields();
    setRainPointsBusy(false);
  } catch (error) {
    if (request === rainPointsRequest) rainPointsStatus.textContent = error.message;
  }
}

async function saveRainPoint(event) {
  event.preventDefault();
  if (rainPointsSave.disabled) return;
  const unit = getReportUnit();
  const request = rainPointsRequest;
  const point = rainPoints.find(item => String(item.id) === rainPointsPicker.value);
  const fields = rainPointsForm.elements;
  const body = {
    unit,
    ...(point ? { id: point.id, version: point.version } : {}),
    name: fields.namedItem('name').value,
    kind: fields.namedItem('kind').value,
    farm: fields.namedItem('farm').value,
    is_active: fields.namedItem('active').checked
  };
  setRainPointsBusy(true);
  rainPointsStatus.textContent = 'Salvando o ponto…';
  try {
    await apiRequest('/api/production-rain/points', { method: 'PUT', body: JSON.stringify(body) });
    showToast(`Ponto de chuva de ${unit} salvo.`);
    if (request === rainPointsRequest && unit === getReportUnit()) {
      await loadRainBoard();
      if (request === rainPointsRequest && !document.querySelector('#rain-points-modal').hidden) await openRainPoints();
    }
  } catch (error) {
    if (request !== rainPointsRequest) return;
    rainPointsStatus.textContent = error.message;
    setRainPointsBusy(false);
  }
}

rainPointsPicker.addEventListener('change', fillRainPointFields);
rainPointsForm.addEventListener('submit', saveRainPoint);
document.querySelector('#rain-points-open').addEventListener('click', openRainPoints);
document.addEventListener('report-unit-change', () => {
  rainPointsRequest += 1;
  closeModal('rain-points-modal');
});
if (new URLSearchParams(window.location.search).get('cadastro') === 'pontos') openRainPoints();
