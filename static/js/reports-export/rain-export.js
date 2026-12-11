// Emissão do "Informativo de Chuva" (Chuva CTT) no layout aprovado: cabeçalho azul-petróleo com a
// data de referência, uma ficha por unidade (PPT e NRD em cima, RBR e PST embaixo; ou só a unidade,
// na tela Chuva CTT) com os turnos A, B e C do dia e o acumulado dos 3 dias anteriores.
// Os números chegam prontos do servidor (GET /api/field-rain/report, models/field_rain.py).
// Depende de core/format.js, core/field-rain.js e reports-export/shared-drawing.js.
const RAIN_REPORT_SCALE = 2;
// Medidas de referência do modelo do CTT na escala base.
const RAIN_REPORT_WIDTH = 854;
const RAIN_REPORT_MIN_HEIGHT = 1080;
const RAIN_REPORT_HEADER = 79;
const RAIN_REPORT_HEADER_LINE = 4;
const RAIN_REPORT_MARGIN = 11;
const RAIN_REPORT_TOP = 95;
const RAIN_REPORT_GAP = 9;
const RAIN_REPORT_FOOTER = 45;
const RAIN_REPORT_CARD_HEAD = 82;
const RAIN_REPORT_TABLE_TOP = 53;
const RAIN_REPORT_ROW = 40;
const RAIN_REPORT_POINTS_HEADING = 22;
const RAIN_REPORT_BAR = 3.5;
const RAIN_REPORT_PAD = 7;
// Larguras das colunas da ficha: local, setor, turnos A, B e C e acumulado.
const RAIN_REPORT_COLUMNS = [0.433, 0.105, 0.109, 0.109, 0.109, 0.135];
const RAIN_REPORT_SHIFTS = ['A', 'B', 'C'];
const RAIN_REPORT_FONT = 'Inter, Arial, sans-serif';
const RAIN_REPORT_FONT_FACES = ['400 16px Inter', '500 16px Inter', '600 16px Inter', '700 16px Inter', '800 16px Inter',
  'italic 400 16px Inter'];
const RAIN_REPORT_COLORS = Object.freeze({
  header: '#305160',
  green: '#7cb82f',
  kicker: '#8dc63f',
  yellow: '#f7c21b',
  page: '#eef0f2',
  card: '#ffffff',
  barOff: '#b9bcbf',
  title: '#2e5262',
  text: '#3a3d40',
  muted: '#6f7275',
  rule: '#e3e6e8',
  badge: '#e3f0d6',
  badgeOff: '#dcdedf',
  badgeOffText: '#8a8d90',
  mill: '#e3efd6',
  accumulated: '#eef6e6',
  accumulatedMill: '#d7e9c6',
  rain: '#e07b1a',
  offBox: '#f1f2f3',
  offTitle: '#7a7d80',
  offText: '#8a8d90',
  footer: '#4a4d50'
});

function rainReportFont(size, weight = '700', style = '') {
  return `${style ? `${style} ` : ''}${weight} ${size}px ${RAIN_REPORT_FONT}`;
}

// O canvas não espera as fontes: carrega as do sistema (css/base.css) antes de medir e desenhar.
async function rainReportLoadFonts() {
  const fonts = typeof document !== 'undefined' ? document.fonts : null;
  if (!fonts?.load) return;
  await Promise.all(RAIN_REPORT_FONT_FACES.map(face => fonts.load(face).catch(() => null)));
}

function rainReportText(ctx, value, x, y, { font, color = RAIN_REPORT_COLORS.text, align = 'left', maxWidth, spacing = 0 } = {}) {
  ctx.save();
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  if (spacing && 'letterSpacing' in ctx) ctx.letterSpacing = `${spacing}px`;
  if (maxWidth) ctx.fillText(String(value ?? ''), x, y, maxWidth);
  else ctx.fillText(String(value ?? ''), x, y);
  ctx.restore();
}

// "FAZENDA CAPAO ALTO" → "Fazenda Capao Alto"; preposições em minúsculas e algarismos romanos mantidos.
function rainReportTitleCase(text) {
  const small = new Set(['de', 'da', 'do', 'das', 'dos', 'e']);
  return String(text || '').toLocaleLowerCase('pt-BR').split(/(\s+|-)/).map((word, index) => {
    if (!word.trim() || word === '-') return word;
    if (/^(i{1,3}|iv|v|vi{1,3}|ix|x)$/i.test(word)) return word.toUpperCase();
    if (index > 0 && small.has(word)) return word;
    return word.charAt(0).toLocaleUpperCase('pt-BR') + word.slice(1);
  }).join('');
}

// Horários de referência do modelo de emissão, por polo.
const RAIN_REPORT_SHIFT_TIMES = Object.freeze({
  SP: { A: '06h00', B: '15h00', C: '23h00' },
  MS: { A: '05h00', B: '14h00', C: '22h00' }
});
const RAIN_REPORT_MS_UNITS = ['RBR', 'PST'];

function rainReportUnitCaption(unit, report) {
  const { date, shift } = report.reference;
  const pole = RAIN_REPORT_MS_UNITS.includes(unit.code) ? 'MS' : 'SP';
  const end = RAIN_REPORT_SHIFT_TIMES[pole][shift];
  return `${rainWindowCaption(report.window)}  ·  Turnos de ${rainDayMonth(date)} até ${end} (turno ${shift})`;
}

function rainReportFooter(report) {
  const days = [];
  const range = report.window?.accumulation;
  if (range?.start && range?.end) {
    for (let date = new Date(`${range.start.date}T12:00:00Z`); date <= new Date(`${range.end.date}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + 1)) {
      days.push(rainDayMonth(date.toISOString().slice(0, 10)));
    }
  }
  const shifts = report.window.columns.map(column => column.shift);
  const turns = new Intl.ListFormat('pt-BR').format(shifts);
  return `${shifts.length === 1 ? 'Turno' : 'Turnos'} ${turns} do dia ${formatIsoDateBr(report.reference.date)}  ·  ACUM. 3 DIAS = ${days.join(' + ')}  ·  Os lançamentos do dia entram no acumulado apenas do dia seguinte.`;
}

function rainReportColumnEdges(x, width) {
  const total = RAIN_REPORT_COLUMNS.reduce((sum, fraction) => sum + fraction, 0);
  const edges = [x];
  RAIN_REPORT_COLUMNS.forEach(fraction => edges.push(edges.at(-1) + width * fraction / total));
  return edges;
}

// Volume de cada turno do dia (A, B e C): turno depois da referência fica em branco; sem lançamento, "–".
function rainReportShiftValues(location, report) {
  const columns = report.window.columns || [];
  return RAIN_REPORT_SHIFTS.map(shift => {
    const index = columns.findIndex(column => column.shift === shift);
    return index < 0 ? { blank: true } : { value: location.values?.[index] ?? null };
  });
}

function rainReportCardHeight(unit, compact) {
  if (unit.off_season || !unit.locations?.length) {
    return compact ? RAIN_REPORT_TABLE_TOP + 94 : RAIN_REPORT_CARD_HEAD + 260;
  }
  return RAIN_REPORT_CARD_HEAD + unit.locations.length * RAIN_REPORT_ROW + 6
    + (unit.locations.some(location => location.point_type) ? RAIN_REPORT_POINTS_HEADING : 0);
}

// Logo do cabeçalho: recorte do modelo aprovado (static/assets/rain-report-logo.png, com a
// margem dos cantos arredondados). Sem o arquivo, desenha um símbolo aproximado.
const RAIN_REPORT_LOGO = '/assets/rain-report-logo.png';

async function rainReportLoadLogo() {
  try {
    return await loadImageAsset(RAIN_REPORT_LOGO, 'Logo do informativo indisponível.');
  } catch (_) {
    return null;
  }
}

function rainReportDrawLogo(ctx, x, y, size, logo) {
  if (logo) {
    // O arquivo tem 8 px de folga em volta da caixa branca (274 px para 257 px da caixa).
    const margin = size * 8 / 257;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(logo, x - margin, y - margin, size + margin * 2, size + margin * 2);
    ctx.restore();
    return;
  }
  fillRoundedRect(ctx, x, y, size, size, 8, '#ffffff');
  ctx.save();
  ctx.strokeStyle = RAIN_REPORT_COLORS.header;
  ctx.lineWidth = 4.5;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x + size * 0.2, y + size * 0.58);
  ctx.quadraticCurveTo(x + size * 0.55, y + size * 0.86, x + size * 0.76, y + size * 0.36);
  ctx.stroke();
  ctx.restore();
}

function rainReportDrawHeader(ctx, report, width, logo, kicker = 'GRUPO COCAL  ·  COA / CTT – COLHEITA') {
  ctx.fillStyle = RAIN_REPORT_COLORS.header;
  ctx.fillRect(0, 0, width, RAIN_REPORT_HEADER);
  ctx.fillStyle = RAIN_REPORT_COLORS.green;
  ctx.fillRect(0, RAIN_REPORT_HEADER, width, RAIN_REPORT_HEADER_LINE);
  rainReportText(ctx, kicker, 14, 17, { font: rainReportFont(10, '700'), color: RAIN_REPORT_COLORS.kicker });
  rainReportText(ctx, 'Informativo de Chuva', 15, 43, { font: rainReportFont(22.5, '700'), color: '#ffffff', maxWidth: width - 320 });
  rainReportText(ctx, 'Turnos do dia e acumulado dos 3 dias anteriores  ·  Volumes em mm', 14, 69.5, {
    font: rainReportFont(10, '400'), color: '#ffffff', spacing: 0.6, maxWidth: width - 320
  });
  const right = width - 111;
  rainReportText(ctx, 'DATA DE REFERÊNCIA', right, 17, { font: rainReportFont(8.6, '700'), color: '#ffffff', align: 'right' });
  rainReportText(ctx, formatIsoDateBr(report.reference.date), right, 43, { font: rainReportFont(20, '800'), color: RAIN_REPORT_COLORS.yellow, align: 'right' });
  rainReportText(ctx, `Referência até o turno ${report.reference.shift}`, right, 69.5, { font: rainReportFont(10, '400'), color: '#ffffff', align: 'right', spacing: 0.4 });
  rainReportDrawLogo(ctx, width - 79, 13.9, 49.6, logo);
}

function rainReportDrawCardFrame(ctx, unit, report, x, y, width, height) {
  const off = unit.off_season || !unit.locations?.length;
  ctx.fillStyle = RAIN_REPORT_COLORS.card;
  ctx.fillRect(x, y, width, height);
  ctx.fillStyle = off ? RAIN_REPORT_COLORS.barOff : RAIN_REPORT_COLORS.green;
  ctx.fillRect(x, y, RAIN_REPORT_BAR, height);
  const badgeWidth = 37;
  rainReportText(ctx, unit.name, x + RAIN_REPORT_PAD + 1.5, y + 17.5, {
    font: rainReportFont(15.5, '800'), color: RAIN_REPORT_COLORS.title, maxWidth: width - badgeWidth - 40
  });
  fillRoundedRect(ctx, x + width - badgeWidth - 8, y + 16.5, badgeWidth, 17.5, 4, off ? RAIN_REPORT_COLORS.badgeOff : RAIN_REPORT_COLORS.badge);
  rainReportText(ctx, unit.code, x + width - badgeWidth / 2 - 8, y + 25.5, {
    font: rainReportFont(8.6, '800'), color: off ? RAIN_REPORT_COLORS.badgeOffText : RAIN_REPORT_COLORS.title, align: 'center'
  });
  rainReportText(ctx, off ? (unit.empty_caption || 'Safra encerrada') : rainReportUnitCaption(unit, report), x + RAIN_REPORT_PAD, y + 41, {
    font: rainReportFont(8.6, '400'), color: RAIN_REPORT_COLORS.muted, spacing: 0.3, maxWidth: width - RAIN_REPORT_PAD * 2
  });
  ctx.fillStyle = RAIN_REPORT_COLORS.green;
  ctx.fillRect(x + RAIN_REPORT_BAR, y + 51, width - RAIN_REPORT_BAR, 1.5);
}

function rainReportDrawOffSeason(ctx, x, y, width, height, unit = {}) {
  const top = y + 53;
  ctx.fillStyle = RAIN_REPORT_COLORS.offBox;
  ctx.fillRect(x + RAIN_REPORT_BAR, top, width - RAIN_REPORT_BAR, height - 53);
  const centerX = x + RAIN_REPORT_BAR + (width - RAIN_REPORT_BAR) / 2;
  const centerY = top + (height - 53) / 2;
  rainReportText(ctx, unit.empty_title || 'ENTRESSAFRA', centerX, centerY - 25, { font: rainReportFont(20, '800'), color: RAIN_REPORT_COLORS.offTitle, align: 'center', spacing: 0.5 });
  // Texto da ficha vazia em duas linhas (CTT: "Frentes recolhidas." / "Chuva volta a ser ...").
  const [first, ...rest] = String(unit.empty_text || 'Frentes recolhidas. Chuva volta a ser informada na retomada da safra.').split(/(?<=\.)\s+/);
  rainReportText(ctx, first, centerX, centerY + 18, { font: rainReportFont(13, '700'), color: RAIN_REPORT_COLORS.offText, align: 'center', maxWidth: width - 30 });
  rainReportText(ctx, rest.join(' '), centerX, centerY + 37, {
    font: rainReportFont(13, '700'), color: RAIN_REPORT_COLORS.offText, align: 'center', maxWidth: width - 30
  });
}

function rainReportDrawTableHead(ctx, x, y, width, edges, areaLabel = 'Setor') {
  const top = y + RAIN_REPORT_TABLE_TOP;
  const height = RAIN_REPORT_CARD_HEAD - RAIN_REPORT_TABLE_TOP;
  ctx.fillStyle = RAIN_REPORT_COLORS.header;
  ctx.fillRect(edges[0], top, x + width - edges[0], height);
  const font = rainReportFont(8.4, '700');
  const middle = top + height / 2;
  rainReportText(ctx, 'FRENTE / LOCAL', edges[0] + 3, middle, { font, color: '#ffffff' });
  // Polo MS: a imagem mostra só a seção (o setor serve apenas para comparar os acumulados).
  rainReportText(ctx, String(areaLabel).split(' / ')[0].toLocaleUpperCase('pt-BR'), (edges[1] + edges[2]) / 2, middle, {
    font, color: '#ffffff', align: 'center', maxWidth: edges[2] - edges[1] - 2
  });
  RAIN_REPORT_SHIFTS.forEach((shift, index) => rainReportText(ctx, `TURNO ${shift}`, (edges[2 + index] + edges[3 + index]) / 2, middle, {
    font, color: '#ffffff', align: 'center', maxWidth: edges[3 + index] - edges[2 + index] - 2
  }));
  const accCenter = (edges[5] + edges[6]) / 2;
  rainReportText(ctx, 'ACUM. 3', accCenter, middle - 6.5, { font, color: '#ffffff', align: 'center' });
  rainReportText(ctx, 'DIAS', accCenter, middle + 6.5, { font, color: '#ffffff', align: 'center' });
}

function rainReportDrawRow(ctx, location, report, y, edges) {
  const height = RAIN_REPORT_ROW;
  const middle = y + height / 2;
  if (location.is_mill) {
    ctx.fillStyle = RAIN_REPORT_COLORS.mill;
    ctx.fillRect(edges[0], y, edges[5] - edges[0], height);
    ctx.fillStyle = RAIN_REPORT_COLORS.accumulatedMill;
    ctx.fillRect(edges[5], y, edges[6] - edges[5], height);
  }
  const labelX = edges[0] + 3;
  rainReportText(ctx, location.label, labelX, y + 11.5, { font: rainReportFont(13, '700'), color: RAIN_REPORT_COLORS.title, maxWidth: edges[1] - labelX - 4 });
  const details = [location.point_type, rainReportTitleCase(location.farm)].filter(Boolean).join(' · ');
  rainReportText(ctx, details || '–', labelX, y + 28, {
    font: rainReportFont(9, location.is_mill ? '700' : '400'), color: RAIN_REPORT_COLORS.text, spacing: 0.3, maxWidth: edges[1] - labelX - 2
  });
  const sector = location.point_type ? '–' : String(location.sector || '–').split('/')[0];
  rainReportText(ctx, sector, (edges[1] + edges[2]) / 2, middle, {
    font: rainReportFont(12, location.is_mill ? '700' : '400'), color: RAIN_REPORT_COLORS.text, align: 'center', maxWidth: edges[2] - edges[1] - 4
  });
  rainReportShiftValues(location, report).forEach((cell, index) => {
    if (cell.blank) return;
    const rain = Number(cell.value) > 0;
    rainReportText(ctx, formatRainVolume(cell.value), (edges[2 + index] + edges[3 + index]) / 2, middle, {
      font: rainReportFont(12, rain ? '700' : '400'), color: rain ? RAIN_REPORT_COLORS.rain : RAIN_REPORT_COLORS.text, align: 'center'
    });
  });
  const accCenter = (edges[5] + edges[6]) / 2;
  if (location.since) {
    rainReportText(ctx, formatRainVolume(location.accumulated), accCenter, middle - 3, { font: rainReportFont(13, '800'), color: RAIN_REPORT_COLORS.title, align: 'center' });
    rainReportText(ctx, `desde ${location.since.label}`, accCenter, middle + 11, { font: rainReportFont(6.5, '600'), color: RAIN_REPORT_COLORS.muted, align: 'center' });
  } else {
    rainReportText(ctx, formatRainVolume(location.accumulated), accCenter, middle, { font: rainReportFont(13, '800'), color: RAIN_REPORT_COLORS.title, align: 'center' });
  }
}

function rainReportDrawCard(ctx, unit, report, x, y, width, height) {
  rainReportDrawCardFrame(ctx, unit, report, x, y, width, height);
  if (unit.off_season || !unit.locations?.length) {
    rainReportDrawOffSeason(ctx, x, y, width, height, unit);
    return;
  }
  const edges = rainReportColumnEdges(x + RAIN_REPORT_BAR + 0.5, width - RAIN_REPORT_BAR - 0.5);
  const bodyTop = y + RAIN_REPORT_CARD_HEAD;
  // Coluna do acumulado em verde até o fim da ficha.
  ctx.fillStyle = RAIN_REPORT_COLORS.accumulated;
  ctx.fillRect(edges[5], bodyTop, edges[6] - edges[5], y + height - bodyTop);
  rainReportDrawTableHead(ctx, x, y, width, edges, unit.area_label);
  let rowY = bodyTop;
  const points = unit.locations.filter(location => location.point_type);
  if (points.length) {
    ctx.fillStyle = RAIN_REPORT_COLORS.mill;
    ctx.fillRect(edges[0], rowY, edges[6] - edges[0], RAIN_REPORT_POINTS_HEADING);
    rainReportText(ctx, 'Pontos fixos', edges[0] + 5, rowY + RAIN_REPORT_POINTS_HEADING / 2, {
      font: rainReportFont(10, '700'), color: RAIN_REPORT_COLORS.title
    });
    rowY += RAIN_REPORT_POINTS_HEADING;
  }
  for (const location of [...points, ...unit.locations.filter(location => !location.point_type)]) {
    rainReportDrawRow(ctx, location, report, rowY, edges);
    rowY += RAIN_REPORT_ROW;
    ctx.fillStyle = RAIN_REPORT_COLORS.rule;
    ctx.fillRect(edges[0], rowY - 0.6, edges[6] - edges[0], 0.8);
  }
  ctx.fillStyle = RAIN_REPORT_COLORS.rule;
  for (let line = rowY + RAIN_REPORT_ROW; line <= y + height - 1; line += RAIN_REPORT_ROW) {
    ctx.fillRect(edges[0], line - 0.6, edges[6] - edges[0], 0.8);
  }
}

async function generateRainReportImageBlob(report, options = {}) {
  // Uma a quatro unidades: grade de 2 colunas (emissão global) ou uma ficha só (emissão da unidade).
  // Na Produção, entram só as unidades liberadas para a conta.
  const units = Array.isArray(report?.units) ? report.units : [];
  if (!units.length || units.length > 4 || !report.reference || !report.window) throw new Error('Informativo de chuva incompleto.');
  const single = units.length === 1;
  const [, logo] = await Promise.all([rainReportLoadFonts(), rainReportLoadLogo()]);

  const scaleOption = Number(options.scale);
  const scale = Number.isFinite(scaleOption) && scaleOption > 0 ? scaleOption : RAIN_REPORT_SCALE;
  const width = RAIN_REPORT_WIDTH;
  const columns = single ? 1 : 2;
  const rows = Math.ceil(units.length / columns);
  const cardWidth = (width - RAIN_REPORT_MARGIN * 2 - RAIN_REPORT_GAP * (columns - 1)) / columns;
  const compact = options.compact === true;
  const cardHeights = units.map(unit => rainReportCardHeight(unit, compact));
  if (!compact) {
    const tallest = Math.max(...cardHeights);
    const minimum = rows === 2
      ? (RAIN_REPORT_MIN_HEIGHT - RAIN_REPORT_TOP - RAIN_REPORT_GAP - RAIN_REPORT_FOOTER) / 2
      : tallest + RAIN_REPORT_ROW * 2;
    cardHeights.fill(Math.max(tallest, minimum));
  }
  const rowHeights = Array.from({ length: rows }, (_, row) =>
    Math.max(...cardHeights.slice(row * columns, (row + 1) * columns)));
  const height = RAIN_REPORT_TOP + rowHeights.reduce((total, rowHeight) => total + rowHeight, 0)
    + RAIN_REPORT_GAP * (rows - 1) + RAIN_REPORT_FOOTER;

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Canvas não suportado neste navegador.');
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = RAIN_REPORT_COLORS.page;
  ctx.fillRect(0, 0, width, height);

  rainReportDrawHeader(ctx, report, width, logo, options.kicker || undefined);
  if (typeof logo?.close === 'function') logo.close();
  let y = RAIN_REPORT_TOP;
  units.forEach((unit, index) => {
    const column = index % columns;
    const x = RAIN_REPORT_MARGIN + column * (cardWidth + RAIN_REPORT_GAP);
    rainReportDrawCard(ctx, unit, report, x, y, cardWidth, cardHeights[index]);
    if (column === columns - 1) y += rowHeights[Math.floor(index / columns)] + RAIN_REPORT_GAP;
  });
  rainReportText(ctx, rainReportFooter(report), RAIN_REPORT_MARGIN + 6, height - 21.5, {
    font: rainReportFont(9, '400', 'italic'), color: RAIN_REPORT_COLORS.footer, maxWidth: width - RAIN_REPORT_MARGIN * 2 - 6
  });
  ctx.fillStyle = RAIN_REPORT_COLORS.green;
  ctx.fillRect(0, height - 14, width, 2);
  ctx.fillStyle = RAIN_REPORT_COLORS.header;
  ctx.fillRect(0, height - 12, width, 12);

  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('Não foi possível converter o informativo de chuva para PNG.'));
    }, 'image/png');
  });
}
