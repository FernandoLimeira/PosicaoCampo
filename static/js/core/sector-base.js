// Base de setores (Setor + Seção → descrição da fazenda) compartilhada pelo
// painel e pelo cadastro de setores. Cada página define o próprio loadSectorBase,
// que usa fetchSectorBase e depois redesenha a sua tela.
let sectorBaseItems = [];
let sectorBaseMap = new Map();
let sectorBaseLoaded = false;

function normalizeSectorLookupKey(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return /^-?\d+\.0+$/.test(text) ? text.split('.', 1)[0].toLocaleLowerCase('pt-BR') : text.toLocaleLowerCase('pt-BR');
}

function normalizeSectionLookupKey(value) {
  return String(value ?? '').trim().toLocaleLowerCase('pt-BR');
}

function rebuildSectorBaseMap() {
  sectorBaseMap = new Map();
  sectorBaseItems.forEach(item => {
    const key = normalizeSectorLookupKey(item?.sector);
    if (!key) return;
    if (!sectorBaseMap.has(key)) sectorBaseMap.set(key, []);
    sectorBaseMap.get(key).push(item);
  });

  sectorBaseMap.forEach(items => {
    items.sort((a, b) => compareFrontLabels(a?.section || '', b?.section || ''));
  });
}

function getSectorBaseItems(value) {
  return sectorBaseMap.get(normalizeSectorLookupKey(value)) || [];
}

function getSectorBaseItem(value, section = '') {
  const items = getSectorBaseItems(value);
  if (!items.length) return null;
  const sectionKey = normalizeSectionLookupKey(section);
  if (sectionKey) {
    return items.find(item => normalizeSectionLookupKey(item?.section) === sectionKey) || null;
  }
  return items[0] || null;
}

// Polo MS: a seção agrupa vários setores. Na Posição de Campo a 2ª coluna é a seção e o setor
// vai na 6ª posição da linha; na Base de Setores o par fica como sector=<seção>, section=<setor>.
const SECTION_POLE_UNITS = ['RBR', 'PST'];

function isSectionPoleUnit(code) {
  return SECTION_POLE_UNITS.includes(String(code || '').toUpperCase());
}

// Fazenda do par seção/setor (Polo MS) na base; '' quando o par não está cadastrado.
function sectionPoleFarm(section, sector) {
  const item = section && sector ? getSectorBaseItem(section, sector) : null;
  return String(item?.description || '').trim();
}

// Par novo de uma seção sem nenhuma fazenda cadastrada: a fazenda precisa ser informada.
function sectionPoleNeedsFarm(section, sector) {
  if (!sectorBaseLoaded || !section || !sector || sectionPoleFarm(section, sector)) return false;
  return !getSectorBaseItems(section).some(item => String(item?.description || '').trim());
}

// Consulta /api/sector-base e reconstrói o índice por setor.
async function fetchSectorBase() {
  const data = await apiRequest('/api/sector-base');
  sectorBaseItems = Array.isArray(data?.items) ? data.items : [];
  sectorBaseLoaded = true;
  rebuildSectorBaseMap();
  return sectorBaseItems;
}
