// Emissão global "Troca de Turno CTT" (quatro unidades), fiel ao modelo aprovado:
// cabeçalho, resumo geral (frentes, indústrias, moagem do turno, ATR), moagem do dia
// consolidada e um card por unidade com balança, frentes e anotações.
// Os números de cada unidade e os totais vêm de core/field-indicators.js (os mesmos do
// relatório gerencial da Posição de Campo).
// Depende de core/format.js, core/common.js, core/field-fronts.js, core/field-indicators.js,
// reports-export/shared-drawing.js e reports-export/field-report-data.js.
const GLOBAL_REPORT_SCALE = 2.5;
const GLOBAL_REFERENCE_WIDTH = 780;
const GLOBAL_HEADER_HEIGHT = 70;
const GLOBAL_CARD_TOP = 288;
const GLOBAL_FONT = 'Inter, Arial, sans-serif';
const GLOBAL_FONT_FACES = [400, 500, 600, 700, 800].map(weight => `${weight} 16px Inter`);
const GLOBAL_REPORT_LOGO = '/assets/rain-report-logo.png';

// Cores extraídas do modelo aprovado (print da "Troca de Turno CTT").
const GLOBAL_COLORS = Object.freeze({
  header: '#305160',
  headerRule: '#7cb82f',
  headerAccent: '#8dc63f',
  page: '#edf1f2',
  card: '#ffffff',
  cardBorder: '#e3e8ea',
  ink: '#1d2b2c',
  muted: '#606a6b',
  secondary: '#4d5759',
  footer: '#7a7f82',
  soft: '#f2f4f5',
  rule: '#e3e7ea',
  green: '#77b82a',
  greenText: '#6b9a34',
  greenBright: '#77b82a',
  yellow: '#fdcc05',
  yellowHeader: '#f7c21b',
  yellowText: '#b48c06',
  yellowSoft: '#fff7d6',
  pill: '#ffd302',
  atrBorder: '#e4c257',
  atrLabel: '#8f772d',
  orange: '#ec7f06',
  orangeText: '#d78225',
  gray: '#b2b2b0',
  white: '#ffffff'
});

// Cores de cada status da imagem (image_status do catálogo).
const GLOBAL_STATUS_STYLE = Object.freeze({
  green: { dot: GLOBAL_COLORS.green, text: GLOBAL_COLORS.greenText },
  yellow: { dot: GLOBAL_COLORS.yellow, text: GLOBAL_COLORS.yellowText, pill: true },
  red: { dot: GLOBAL_COLORS.orange, text: GLOBAL_COLORS.orangeText },
  gray: { dot: GLOBAL_COLORS.gray, text: GLOBAL_COLORS.muted }
});

function globalStatusStyle(color) {
  return GLOBAL_STATUS_STYLE[color] || GLOBAL_STATUS_STYLE.gray;
}

function globalFont(size, weight = '700') {
  return `${weight} ${size}px ${GLOBAL_FONT}`;
}

// O canvas não espera a fonte: carrega as do modelo antes de medir e desenhar.
async function globalLoadFonts() {
  const fonts = typeof document !== 'undefined' ? document.fonts : null;
  if (!fonts?.load) return;
  await Promise.all(GLOBAL_FONT_FACES.map(face => fonts.load(face).catch(() => null)));
}

// Rótulos do modelo (MOAGEM TURNO, FRENTE, OBSERVAÇÃO...): maiúsculas com letras espaçadas.
const GLOBAL_LABEL_SPACING = 0.7;

function globalDrawText(ctx, value, x, y, maxWidth, font, color = GLOBAL_COLORS.ink, align = 'left', spacing = 0) {
  ctx.save();
  ctx.fillStyle = color;
  ctx.font = font;
  if (spacing && 'letterSpacing' in ctx) ctx.letterSpacing = `${spacing}px`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = align;
  // fillText com largura máxima: não desloca a posição das colunas adjacentes.
  ctx.fillText(String(value ?? ''), x, y, maxWidth);
  ctx.restore();
}

function globalTextWidth(ctx, text, font, spacing = 0) {
  ctx.save(); ctx.font = font;
  if (spacing && 'letterSpacing' in ctx) ctx.letterSpacing = `${spacing}px`;
  const width = ctx.measureText(String(text ?? '')).width;
  ctx.restore();
  return width;
}

function globalWrap(ctx, text, width, font) {
  ctx.save(); ctx.font = font;
  const lines = wrapTextLines(ctx, text, width);
  ctx.restore();
  return lines;
}

// Turno operacional do horário de Brasília: A até 07:20, B até 15:40, C depois.
function globalShiftAt(date = new Date()) {
  const { hour, minute } = saoPauloDateParts(date);
  const minutes = hour * 60 + minute;
  return minutes < 440 ? 'A' : minutes < 940 ? 'B' : 'C';
}

// ---------------------------------------------------------------------------
// Cabeçalho
// ---------------------------------------------------------------------------
function globalDrawReportHeader(ctx, generatedAt, logo) {
  const W = GLOBAL_REFERENCE_WIDTH;
  ctx.fillStyle = GLOBAL_COLORS.header;
  ctx.fillRect(0, 0, W, GLOBAL_HEADER_HEIGHT - 3.5);
  ctx.fillStyle = GLOBAL_COLORS.headerRule;
  ctx.fillRect(0, GLOBAL_HEADER_HEIGHT - 3.5, W, 3.5);

  globalDrawText(ctx, 'GRUPO COCAL  ·  COA / CTT – COLHEITA', 12, 14.5, 400, globalFont(8.3), GLOBAL_COLORS.headerAccent, 'left', .18);
  const title = 'Troca de Turno';
  const titleFont = globalFont(18.8);
  globalDrawText(ctx, title, 13, 35.5, 220, titleFont, GLOBAL_COLORS.white);
  globalDrawText(ctx, 'CTT', 13 + globalTextWidth(ctx, title, titleFont) + 2.3, 35.5, 60, titleFont, GLOBAL_COLORS.headerAccent);
  globalDrawText(ctx, 'Frentes, indústria, moagem, entrega, estoque e ATR', 12, 58.7, 425, globalFont(8.5, '400'), GLOBAL_COLORS.white, 'left', .25);

  const { date } = getHeaderDataForExport(generatedAt);
  const right = W - 94;
  globalDrawText(ctx, 'DATA DE REFERÊNCIA', right, 14, 180, globalFont(7.2), GLOBAL_COLORS.white, 'right');
  globalDrawText(ctx, date, right, 35.8, 180, globalFont(16, '800'), GLOBAL_COLORS.yellowHeader, 'right');
  globalDrawText(ctx, `Turno ${globalShiftAt(generatedAt)}`, right, 58.7, 180, globalFont(8.5, '400'), GLOBAL_COLORS.white, 'right', .4);
  if (logo) ctx.drawImage(logo, W - 68, 10.5, 44.5, 44.5);
}

// ---------------------------------------------------------------------------
// Resumo geral e moagem do dia consolidada
// ---------------------------------------------------------------------------
function globalDrawSummary(ctx, units, data) {
  const top = GLOBAL_HEADER_HEIGHT + 12;
  const gap = 10;
  const width = (GLOBAL_REFERENCE_WIDTH - 28 - gap * 3) / 4;
  const height = 104;
  const card = (index, fill, border) => {
    const x = 14 + index * (width + gap);
    fillRoundedRect(ctx, x, top, width, height, 10, fill);
    if (border) strokeRoundedRect(ctx, x + 1, top + 1, width - 2, height - 2, 10, border, 2);
    else strokeRoundedRect(ctx, x + .5, top + .5, width - 1, height - 1, 10, GLOBAL_COLORS.cardBorder, 1);
    return x + 14;
  };
  const label = (text, x, y, color = GLOBAL_COLORS.muted) =>
    globalDrawText(ctx, text, x, y + .4, width - 28, globalFont(10.5), color, 'left', .95);

  // 1. Frentes em atividade (verde).
  const totals = fieldIndicatorTotals(data);
  const totalFronts = totals.fronts;
  const activeFronts = totals.active;
  let x = card(0, GLOBAL_COLORS.green);
  label('FRENTES EM', x, top + 20, GLOBAL_COLORS.white);
  label('ATIVIDADE', x, top + 35, GLOBAL_COLORS.white);
  const bigFont = globalFont(30, '800');
  globalDrawText(ctx, String(activeFronts), x, top + 64, 60, bigFont, GLOBAL_COLORS.white);
  globalDrawText(ctx, `de ${totalFronts}`, x + Math.min(60, globalTextWidth(ctx, activeFronts, bigFont)) + 6, top + 67, 70,
    globalFont(18, '800'), GLOBAL_COLORS.white);
  globalDrawText(ctx, `${units.length} unidades`, x, top + 89, width - 28, globalFont(12, '500'), GLOBAL_COLORS.white);

  // 2. Indústrias em operação (Indústria digitada maior que zero).
  const running = totals.running;
  x = card(1, GLOBAL_COLORS.card);
  label('INDÚSTRIAS', x, top + 20);
  globalDrawText(ctx, String(running), x, top + 52, 50, bigFont);
  globalDrawText(ctx, `de ${units.length}`, x + Math.min(50, globalTextWidth(ctx, running, bigFont)) + 6, top + 55, 60, globalFont(18, '800'));
  const stopped = units.length - running;
  globalDrawText(ctx, stopped ? `${stopped} ${stopped === 1 ? 'parada' : 'paradas'}` : 'todas em operação', x, top + 84,
    width - 28, globalFont(12, '500'), stopped ? GLOBAL_COLORS.orangeText : GLOBAL_COLORS.muted);

  // 3. Moagem do turno somada (com entrega e estoque).
  const { milling, delivery, stock } = totals;
  x = card(2, GLOBAL_COLORS.card);
  label('MOAGEM TURNO', x, top + 20);
  const millingText = fieldIndicatorNumber(milling);
  globalDrawText(ctx, millingText, x, top + 50, width - 60, bigFont);
  globalDrawText(ctx, 't/h', x + Math.min(width - 60, globalTextWidth(ctx, millingText, bigFont)) + 5, top + 54, 42, globalFont(17, '800'));
  globalDrawText(ctx, `entrega ${fieldIndicatorNumber(delivery)} t/h`, x, top + 76, width - 28, globalFont(11.5, '500'), GLOBAL_COLORS.secondary);
  globalDrawText(ctx, `estoque ${fieldIndicatorNumber(stock)} cargas`, x, top + 93, width - 28, globalFont(11.5, '500'), GLOBAL_COLORS.secondary);

  // 4. ATR médio geral: ATR das unidades ponderado pela moagem do dia de cada uma.
  const atr = totals.atr;
  x = card(3, GLOBAL_COLORS.card, GLOBAL_COLORS.atrBorder);
  label('ATR MÉDIO GERAL', x, top + 20, GLOBAL_COLORS.atrLabel);
  const atrText = fieldIndicatorNumber(atr, 2);
  globalDrawText(ctx, atrText, x, top + 50, width - 68, bigFont);
  globalDrawText(ctx, 'kg/t', x + Math.min(width - 68, globalTextWidth(ctx, atrText, bigFont)) + 5, top + 54, 44, globalFont(17, '800'));
  const atrNote = totals.atrWeighted ? 'média das 4 unidades' : totals.atrWithoutMilling ? 'sem moagem para ponderar' : 'sem ATR informado';
  globalDrawText(ctx, atrNote, x, top + 82,
    width - 28, globalFont(10, '500'), GLOBAL_COLORS.secondary);

  // Moagem do dia consolidada: total processado e projeção (média do dia × 24) por unidade.
  const rowTop = top + height + 10;
  const rowHeight = 84;
  const rowWidth = GLOBAL_REFERENCE_WIDTH - 28;
  fillRoundedRect(ctx, 14, rowTop, rowWidth, rowHeight, 10, GLOBAL_COLORS.card);
  strokeRoundedRect(ctx, 14.5, rowTop + .5, rowWidth - 1, rowHeight - 1, 10, GLOBAL_COLORS.cardBorder, 1);
  ctx.save();
  roundedRectPath(ctx, 14.5, rowTop + .5, rowWidth - 1, rowHeight - 1, 10);
  ctx.clip();
  ctx.fillStyle = GLOBAL_COLORS.green;
  ctx.fillRect(14.5, rowTop, 4.3, rowHeight);
  ctx.restore();
  globalDrawText(ctx, 'MOAGEM DO DIA · CONSOLIDADO', 32, rowTop + 18, 300, globalFont(10.5, '700'), GLOBAL_COLORS.muted, 'left', GLOBAL_LABEL_SPACING);
  const { day, projection } = totals;
  const valueFont = globalFont(30, '800');
  globalDrawText(ctx, 'Total processado dia', 33, rowTop + 38, 140, globalFont(12, '400'), GLOBAL_COLORS.secondary);
  const dayText = fieldIndicatorNumber(day);
  globalDrawText(ctx, dayText, 32, rowTop + 64, 120, valueFont);
  globalDrawText(ctx, 't', 32 + Math.min(120, globalTextWidth(ctx, dayText, valueFont)) + 4, rowTop + 69, 14, globalFont(15, 'bold'));
  ctx.fillStyle = GLOBAL_COLORS.rule; ctx.fillRect(176, rowTop + 32, 1, 44);
  globalDrawText(ctx, 'Projeção de moagem dia', 190, rowTop + 38, 190, globalFont(12, '400'), GLOBAL_COLORS.secondary);
  const projectionText = fieldIndicatorNumber(projection);
  globalDrawText(ctx, projectionText, 190, rowTop + 64, 120, valueFont, GLOBAL_COLORS.greenBright);
  if (projection !== null) {
    globalDrawText(ctx, 't', 190 + Math.min(120, globalTextWidth(ctx, projectionText, valueFont)) + 4, rowTop + 69, 14,
      globalFont(15, 'bold'), GLOBAL_COLORS.greenBright);
  }
  const unitsLeft = 419;
  const unitWidth = (GLOBAL_REFERENCE_WIDTH - 16 - unitsLeft) / 4;
  units.forEach((unit, index) => {
    const ux = unitsLeft + index * unitWidth;
    fillRoundedRect(ctx, ux, rowTop + 8, unitWidth - 6, rowHeight - 16, 7, GLOBAL_COLORS.soft);
    globalDrawText(ctx, unit.code, ux + 9, rowTop + 22, unitWidth - 24, globalFont(13, 'bold'));
    globalDrawText(ctx, fieldIndicatorNumber(data[index].day), ux + 9, rowTop + 44, unitWidth - 24, globalFont(20, '800'));
    const unitProjection = data[index].projectionStopped ? 'Parada' : `proj. ${fieldIndicatorNumber(data[index].projection)}`;
    globalDrawText(ctx, unitProjection, ux + 9, rowTop + 64, unitWidth - 24,
      globalFont(12, 'bold'), GLOBAL_COLORS.greenBright);
  });
}

// ---------------------------------------------------------------------------
// Card da unidade
// ---------------------------------------------------------------------------
const GLOBAL_CARD = Object.freeze({
  metricsY: 80,
  processedY: 144,
  tableHeaderY: 193,
  firstRow: 220,
  rowStep: 22,
  noteTextX: 106,
  noteLine: 16
});

// Observação, mudanças e apoio: rótulo à esquerda, texto quebrado à direita.
function globalNoteBlocks(ctx, unit, width) {
  const textWidth = width - GLOBAL_CARD.noteTextX - 14;
  const font = globalFont(12.5, '400');
  const lines = (value, empty) => {
    const text = String(value ?? '').trim();
    const content = !text || text === '-' ? empty : text.split(/\r?\n/).map(line => line.trim().replace(/^[•*-]\s*/, '')).filter(Boolean).join('\n');
    return globalWrap(ctx, content, textWidth, font);
  };
  const blocks = [{ label: ['OBSERVAÇÃO'], color: GLOBAL_COLORS.orangeText, lines: lines(unit.observation, 'Sem observação.') }];
  const support = String(unit.support ?? '').trim();
  if (support && support !== '-') {
    blocks.push({ label: ['APOIO ENTRE', 'UNIDADES'], color: GLOBAL_COLORS.greenText, lines: lines(support, '') });
  }
  blocks.push({ label: ['MUDANÇAS'], color: GLOBAL_COLORS.ink, lines: lines(unit.changes, 'Sem mudança prevista.') });
  return blocks.map((block, index) => ({ ...block,
    height: Math.max(block.lines.length, block.label.length) * GLOBAL_CARD.noteLine + (index < blocks.length - 1 ? 14 : 0)
  }));
}

function globalUnitPlacement(ctx, unit, item, width) {
  const rows = Math.max(1, item.rows.length);
  const rowsEnd = GLOBAL_CARD.firstRow + (rows - 1) * GLOBAL_CARD.rowStep;
  const notesY = rowsEnd + 16;
  const notes = globalNoteBlocks(ctx, unit, width);
  const height = Math.ceil(notesY + notes.reduce((sum, block) => sum + block.height, 0) + 10);
  return { rowsEnd, notes, notesY, height };
}

function globalDrawCardBase(ctx, layout, unit, item) {
  const { x, y, w, h } = layout;
  fillRoundedRect(ctx, x, y, w, h, 10, GLOBAL_COLORS.card);
  strokeRoundedRect(ctx, x + .5, y + .5, w - 1, h - 1, 10, GLOBAL_COLORS.cardBorder, 1);
  globalDrawText(ctx, unit.code, x + 14, y + 27, 120, globalFont(30, '800'));
  const name = String(unit.name || '').toLocaleLowerCase('pt-BR').replace(/(^|\s)\p{L}/gu, char => char.toUpperCase());
  globalDrawText(ctx, name, x + 14, y + 56, w / 2 - 20, globalFont(13.2, '400'), GLOBAL_COLORS.secondary);
  const allActive = item.rows.length > 0 && item.active === item.rows.length;
  globalDrawText(ctx, `${item.active}/${item.rows.length}`, x + w - 14, y + 27, 90, globalFont(30, '800'),
    allActive ? GLOBAL_COLORS.green : GLOBAL_COLORS.yellowText, 'right');
  globalDrawText(ctx, 'frentes em atividade', x + w - 14, y + 56, w / 2 - 20, globalFont(13.2, '400'), GLOBAL_COLORS.secondary, 'right');
  ctx.fillStyle = GLOBAL_COLORS.rule; ctx.fillRect(x + 14, y + 68, w - 28, 1);
}

// Barra da moagem (fieldIndustryShare): verde ≥ 100%, amarelo 90–99%, laranja < 90%.
function globalIndustryShare(item) {
  const share = fieldIndustryShare(item);
  if (!share) return null;
  const colors = { good: [GLOBAL_COLORS.green, GLOBAL_COLORS.greenText], warning: [GLOBAL_COLORS.yellow, GLOBAL_COLORS.yellowText],
    low: [GLOBAL_COLORS.orange, GLOBAL_COLORS.orangeText] }[share.level];
  return { ...share, color: colors[0], text: colors[1] };
}

function globalDrawCardMetrics(ctx, layout, item) {
  const { x, y, w } = layout;
  const top = y + GLOBAL_CARD.metricsY;
  const widths = [.267, .267, .226, .24].map(part => (w - 28) * part);
  const columns = widths.map((_, index) => x + 14 + widths.slice(0, index).reduce((sum, value) => sum + value, 0));
  const labelFont = globalFont(9, '700');
  const valueFont = globalFont(21, '800');
  const unitFont = globalFont(10.5, '700');
  // Valor e unidade dentro da própria coluna (a unidade nunca invade a coluna seguinte).
  const value = (index, number, unitLabel, digits = 0) => {
    const text = fieldIndicatorNumber(number, digits);
    const unitWidth = text === '—' ? 0 : globalTextWidth(ctx, unitLabel, unitFont) + 3;
    const valueWidth = Math.min(widths[index] - 8 - unitWidth, globalTextWidth(ctx, text, valueFont));
    globalDrawText(ctx, text, columns[index], top + 22, valueWidth, valueFont);
    if (unitWidth) globalDrawText(ctx, unitLabel, columns[index] + valueWidth + 3, top + 25, unitWidth, unitFont);
  };
  const small = (index, text, row, color = GLOBAL_COLORS.footer) =>
    globalDrawText(ctx, text, columns[index], top + row, widths[index] - 6, globalFont(9.5, '400'), color);
  ['MOAGEM TURNO', 'ENTREGA TURNO', 'ESTOQUE', 'ATR GERAL'].forEach((label, index) =>
    globalDrawText(ctx, label, columns[index], top + 2, widths[index] - 4, labelFont, GLOBAL_COLORS.muted, 'left', .5));

  value(0, item.millingShift, 't/h');
  const share = globalIndustryShare(item);
  const barWidth = widths[0] - 26;
  fillRoundedRect(ctx, columns[0], top + 38, barWidth, 4, 2, GLOBAL_COLORS.rule);
  if (share) {
    fillRoundedRect(ctx, columns[0], top + 38, barWidth * Math.min(1, share.share), 4, 2, share.color);
    small(0, `${share.percent}% da ind. ${fieldIndicatorNumber(item.industry)}`, 50, share.text);
  }
  if (!share && item.industry > 0) small(0, `ind. ${fieldIndicatorNumber(item.industry)}`, 50);
  const showIndustry = share || item.industry > 0;
  small(0, `últ. 3 h · ${fieldIndicatorNumber(item.milling3h)}`, showIndustry ? 61 : 52);

  value(1, item.deliveryShift, 't/h');
  small(1, `últ. 3 h · ${fieldIndicatorNumber(item.delivery3h)}`, 52);

  value(2, item.stock, 'cargas');
  value(3, item.atr, 'kg/t', 2);
  if (item.atrRequired && item.atr === null) small(3, 'Aguardando conferência', 50);
}

function globalDrawProcessed(ctx, layout, item) {
  const { x, y, w } = layout;
  const top = y + GLOBAL_CARD.processedY;
  fillRoundedRect(ctx, x + 14, top, w - 28, 32, 7, GLOBAL_COLORS.soft);
  globalDrawText(ctx, 'PROCESSADO DIA', x + 24, top + 16.7, w / 2, globalFont(9.3), GLOBAL_COLORS.muted, 'left', .4);
  const valueFont = globalFont(17, '800');
  const unitFont = globalFont(10, '700');
  const right = x + w - 23;
  const unitWidth = globalTextWidth(ctx, 't', unitFont);
  globalDrawText(ctx, 't', right, top + 16, unitWidth, unitFont, GLOBAL_COLORS.ink, 'right');
  globalDrawText(ctx, fieldIndicatorNumber(item.day), right - unitWidth - 4, top + 16, w / 2 - 30, valueFont, GLOBAL_COLORS.ink, 'right');
}

function globalDrawCardTable(ctx, layout, unit, item) {
  const { x, y, w } = layout;
  const col = { front: x + 30, sector: x + 96, status: x + 160, atr: x + w - 18 };
  const size = { title: 10, spacing: GLOBAL_LABEL_SPACING, front: 13.5, sector: 12.5, status: 13, atr: 12.5, gap: 46 };
  const headerY = y + GLOBAL_CARD.tableHeaderY;
  const titleFont = globalFont(size.title, '700');
  globalDrawText(ctx, 'FRENTE', col.front, headerY, col.sector - col.front - 4, titleFont, GLOBAL_COLORS.muted, 'left', size.spacing);
  // Polo MS (RBR e PST): o código da 2ª coluna é a seção.
  const sectorTitle = ['RBR', 'PST'].includes(String(unit?.code || '').toUpperCase()) ? 'SEÇÃO' : 'SETOR';
  globalDrawText(ctx, sectorTitle, col.sector + 16, headerY, col.status - col.sector - 20, titleFont, GLOBAL_COLORS.muted, 'left', size.spacing);
  globalDrawText(ctx, 'STATUS', col.status + 14, headerY, 80, titleFont, GLOBAL_COLORS.muted, 'left', size.spacing);
  globalDrawText(ctx, 'ATR', col.atr, headerY - 6, 40, titleFont, GLOBAL_COLORS.muted, 'right');
  globalDrawText(ctx, 'kg/t', col.atr, headerY + 7, 40, globalFont(9, '400'), GLOBAL_COLORS.muted, 'right');
  ctx.fillStyle = GLOBAL_COLORS.rule; ctx.fillRect(x + 14, headerY + 15, w - 28, 1);

  const rowFont = globalFont(size.front, '800');
  item.rows.forEach((row, index) => {
    const [front = '', sector = '', , status = ''] = row;
    const style = globalStatusStyle(getFieldStatus(status).color);
    const cy = y + GLOBAL_CARD.firstRow + GLOBAL_CARD.rowStep * index;
    if (style.pill) {
      ctx.fillStyle = GLOBAL_COLORS.yellowSoft;
      ctx.fillRect(x + 10, cy - 10, w - 20, 20);
    }
    ctx.save(); ctx.fillStyle = style.dot;
    ctx.beginPath(); ctx.arc(col.front - 12, cy, 2.8, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    globalDrawText(ctx, fieldFrontNumber(front), col.front, cy, col.sector - col.front - 4, rowFont);
    globalDrawText(ctx, sector, col.sector, cy, col.status - col.sector - 6, globalFont(size.sector, '400'));
    const statusWidth = col.atr - size.gap - col.status;
    const label = String(getFieldStatus(status).image_status || status);
    if (style.pill) {
      const pillFont = globalFont(10.5, '800');
      const pillWidth = Math.min(statusWidth, globalTextWidth(ctx, label, pillFont) + 14);
      fillRoundedRect(ctx, col.status - 2, cy - 8, pillWidth, 16, 8, GLOBAL_COLORS.pill);
      globalDrawText(ctx, label, col.status + 5, cy + .5, pillWidth - 10, pillFont, GLOBAL_COLORS.ink);
    } else {
      const display = label.charAt(0) + label.slice(1).toLocaleLowerCase('pt-BR');
      globalDrawText(ctx, display, col.status, cy, statusWidth, globalFont(size.status, '700'), style.text);
    }
    globalDrawText(ctx, item.frontAtr(row) || '-', col.atr, cy, size.gap - 4, globalFont(size.atr, '400'), GLOBAL_COLORS.ink, 'right');
  });
  if (!item.rows.length) {
    globalDrawText(ctx, 'Aguardando preenchimento do turno', col.front, y + GLOBAL_CARD.firstRow, w - 44, globalFont(12.5, '400'), GLOBAL_COLORS.secondary);
  }
}

function globalDrawCardNotes(ctx, layout, placing) {
  const { x, y, w } = layout;
  let top = y + placing.notesY;
  placing.notes.forEach((block, index) => {
    if (index) { ctx.fillStyle = GLOBAL_COLORS.rule; ctx.fillRect(x + 14, top - 6, w - 28, 1); }
    block.label.forEach((part, line) => globalDrawText(ctx, part, x + 16, top + 6 + line * GLOBAL_CARD.noteLine, 86,
      globalFont(10.5, '800'), block.color, 'left', GLOBAL_LABEL_SPACING));
    block.lines.forEach((line, row) => globalDrawText(ctx, line, x + GLOBAL_CARD.noteTextX, top + 7 + row * GLOBAL_CARD.noteLine,
      w - GLOBAL_CARD.noteTextX - 14, globalFont(12.5, '400'), GLOBAL_COLORS.ink));
    top += block.height;
  });
}

function globalDrawCard(ctx, layout, unit, placing, item) {
  globalDrawCardBase(ctx, layout, unit, item);
  globalDrawCardMetrics(ctx, layout, item);
  globalDrawProcessed(ctx, layout, item);
  globalDrawCardTable(ctx, layout, unit, item);
  globalDrawCardNotes(ctx, layout, placing);
}

function globalDrawFooter(ctx, top, generatedAt) {
  const W = GLOBAL_REFERENCE_WIDTH;
  const sloganFont = globalFont(13.35, '600');
  globalDrawText(ctx, 'Segurança sempre · Operação com qualidade · Pessoas que fazem a diferença · Resultados sustentáveis',
    W / 2, top + 14.7, W - 36, sloganFont, GLOBAL_COLORS.ink, 'center');
  const prefix = `COA · Safra ${saoPauloDateParts(generatedAt).year} · `;
  const slogan = 'Juntos fazemos mais!';
  const total = globalTextWidth(ctx, prefix, sloganFont) + globalTextWidth(ctx, slogan, sloganFont);
  const start = (W - total) / 2;
  globalDrawText(ctx, prefix, start, top + 34, W, sloganFont, GLOBAL_COLORS.ink);
  globalDrawText(ctx, slogan, start + globalTextWidth(ctx, prefix, sloganFont), top + 34, W, sloganFont, GLOBAL_COLORS.greenBright);
}

// sourceUnits: as quatro unidades de /api/units. weighingSummary: resumo da balança do dia
// (opcional; sem ele valem os indicadores digitados).
async function globalGenerateApprovedImage(sourceUnits, weighingSummary = null, generatedAt = new Date()) {
  if (!Array.isArray(sourceUnits) || sourceUnits.length !== 4) {
    throw new Error('A posição global precisa das quatro unidades.');
  }
  const normalized = sourceUnits.map((unit, index) => normalizeReportUnit(unit, index));
  const unitByCode = new Map(normalized.map(unit => [unit.code, unit]));
  const ordered = ['PPT', 'NRD', 'RBR', 'PST'].map((code, index) => unitByCode.get(code) || normalized[index]);
  const data = ordered.map(unit => fieldUnitIndicators(unit, weighingSummary));

  const [, logo] = await Promise.all([
    globalLoadFonts(),
    loadImageAsset(GLOBAL_REPORT_LOGO, 'Logo do CTT indisponível.').catch(() => null)
  ]);
  const measure = document.createElement('canvas').getContext('2d');
  const cardWidth = (GLOBAL_REFERENCE_WIDTH - 28 - 12) / 2;
  const placements = ordered.map((unit, index) => globalUnitPlacement(measure, unit, data[index], cardWidth));
  const topHeight = Math.max(placements[0].height, placements[1].height);
  const bottomHeight = Math.max(placements[2].height, placements[3].height);
  const bottomY = GLOBAL_CARD_TOP + topHeight + 13;
  const footerY = bottomY + bottomHeight + 8;
  const height = footerY + 49;

  const canvas = document.createElement('canvas');
  canvas.width = GLOBAL_REFERENCE_WIDTH * GLOBAL_REPORT_SCALE;
  canvas.height = Math.round(height * GLOBAL_REPORT_SCALE);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Canvas não suportado neste navegador.');
  ctx.scale(GLOBAL_REPORT_SCALE, GLOBAL_REPORT_SCALE);
  ctx.fillStyle = GLOBAL_COLORS.page;
  ctx.fillRect(0, 0, GLOBAL_REFERENCE_WIDTH, height);

  globalDrawReportHeader(ctx, generatedAt, logo);
  logo?.close?.();
  globalDrawSummary(ctx, ordered, data);
  const layouts = [
    { x: 14, y: GLOBAL_CARD_TOP, w: cardWidth, h: topHeight },
    { x: 26 + cardWidth, y: GLOBAL_CARD_TOP, w: cardWidth, h: topHeight },
    { x: 14, y: bottomY, w: cardWidth, h: bottomHeight },
    { x: 26 + cardWidth, y: bottomY, w: cardWidth, h: bottomHeight }
  ];
  layouts.forEach((layout, index) => globalDrawCard(ctx, layout, ordered[index], placements[index], data[index]));
  globalDrawFooter(ctx, footerY, generatedAt);
  return new Promise((resolve, reject) => canvas.toBlob(blob => (blob ? resolve(blob)
    : reject(new Error('Não foi possível gerar a imagem da Posição de Campo.'))), 'image/png'));
}

async function generateReportImageBlob(sourceUnits, weighingSummary = null) {
  return globalGenerateApprovedImage(sourceUnits, weighingSummary);
}
