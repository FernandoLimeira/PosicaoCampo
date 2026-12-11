// Chuva CTT: formatação compartilhada pela tela (chuva/chuva.js) e pela imagem da emissão
// global (reports-export/rain-export.js). Os turnos e as janelas de 3 dias vêm do servidor
// (backend/models/field_rain.py).
const RAIN_MAX_VOLUME = 500;
const rainEmissionPreferenceFallback = new Map();

function productionRainFrontId(location) {
  return location.key.split('@', 1)[0];
}

function productionRainOmittedFronts(unit) {
  if (rainEmissionPreferenceFallback.has(unit)) return new Set(rainEmissionPreferenceFallback.get(unit));
  try {
    const saved = JSON.parse(localStorage.getItem(`rain-emission-omitted-fronts:${unit}`) || '[]');
    if (Array.isArray(saved)) return new Set(saved.filter(key => typeof key === 'string'));
  } catch { /* armazenamento opcional */ }
  return new Set();
}

function setProductionRainFrontOmitted(unit, frontId, omitted) {
  const fronts = productionRainOmittedFronts(unit);
  if (omitted) fronts.add(frontId);
  else fronts.delete(frontId);
  try {
    localStorage.setItem(`rain-emission-omitted-fronts:${unit}`, JSON.stringify([...fronts]));
    rainEmissionPreferenceFallback.delete(unit);
  } catch {
    rainEmissionPreferenceFallback.set(unit, fronts);
  }
}

function productionRainEmissionReport(report) {
  const units = report.units.map(unit => {
    if (unit.off_season || !unit.locations?.length) return unit;
    const omitted = productionRainOmittedFronts(unit.code);
    const locations = unit.locations.filter(location => !omitted.has(productionRainFrontId(location)));
    if (locations.length) return { ...unit, locations };
    return {
      ...unit, locations, off_season: true, empty_title: 'SEM FRENTES SELECIONADAS',
      empty_caption: 'Seleção da emissão', empty_text: 'Todas as frentes desta unidade foram omitidas da imagem.'
    };
  });
  return { ...report, units };
}

// Volume em mm no padrão brasileiro ("6", "6,5"); sem lançamento: "–".
function formatRainVolume(value) {
  if (value === null || value === undefined || value === '') return '–';
  const number = Number(value);
  if (!Number.isFinite(number)) return '–';
  return number.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
}

// "AAAA-MM-DD" → "DD/MM".
function rainDayMonth(isoDate) {
  const match = String(isoDate || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
  return match ? `${match[2]}/${match[1]}` : '';
}

// Acumulado = 3 dias completos anteriores ao dia de referência (o dia atual não entra).
function rainAccumulationRange(period) {
  const range = period?.accumulation;
  return range?.start && range?.end ? `${rainDayMonth(range.start.date)} a ${rainDayMonth(range.end.date)}` : '';
}

// Texto do modelo, com as datas da regra: "Acumulado 07/12 a 09/12".
function rainWindowCaption(period) {
  const range = rainAccumulationRange(period);
  return range ? `Acumulado ${range}` : '';
}

// "Volume dos turnos 10/12 TA, 10/12 TB e acumulado de 07/12 a 09/12 (últimos 3 dias)." (até o turno de referência)
function rainColumnsCaption(period) {
  const columns = (period?.columns || []).map(column => column.label);
  const range = rainAccumulationRange(period);
  if (!columns.length || !range) return '';
  return `Volume dos turnos ${columns.join(', ')} e acumulado de ${range} (últimos 3 dias).`;
}

// Posição da coluna do turno de referência entre os turnos do dia (A, B ou C).
function rainReferenceColumn(period) {
  const index = (period?.columns || []).findIndex(column => column.is_reference);
  return index >= 0 ? index : (period?.columns || []).length - 1;
}
