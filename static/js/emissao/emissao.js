function getSacarosePole(unitCode = getReportUnit()) {
  if (['RBR', 'PST'].includes(unitCode)) {
    return { code: 'MS', label: 'Polo MS', units: ['RBR', 'PST'] };
  }
  return { code: 'SP', label: 'Polo SP', units: ['NRD', 'PPT'] };
}

function updateSacaroseEmissionContext() {
  const pole = getSacarosePole();
  const button = document.querySelector('#emit-global-sacarose');
  if (button) button.textContent = `Emitir Sacarose · ${pole.label}`;
}

document.querySelector('#emit-global-position')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  const status = document.querySelector('#position-emission-status');
  button.disabled = true;
  status.textContent = 'Carregando a posição atual de todas as unidades…';
  try {
    // Pesagem importada (o dia e as horas do último SELECT, como na Posição de Campo).
    const [payload, weighing] = await Promise.all([
      apiRequest('/api/units'),
      apiRequest('/api/weighings/summary').catch(error => {
        console.warn('Pesagem indisponível; a imagem usa os indicadores digitados.', error);
        return null;
      })
    ]);
    const ordered = ['NRD', 'PPT', 'RBR', 'PST'].map(code => payload.units?.find(unit => unit.code === code));
    if (ordered.some(unit => !unit)) throw new Error('Cadastre as quatro unidades antes de emitir a Posição de Campo.');
    addFieldStatusOptions(payload.field_statuses);
    status.textContent = 'Gerando imagem em alta definição…';
    const blob = await generateReportImageBlob(ordered, weighing);
    downloadBlobFile(blob, `Posicao-de-Campo-Global-${saoPauloDateParts().isoDate.split('-').reverse().join('-')}.png`);
    status.textContent = 'Posição de Campo emitida com sucesso.';
  } catch (error) {
    status.textContent = error.message || 'Não foi possível emitir a Posição de Campo.';
    showToast(status.textContent, true);
  } finally {
    button.disabled = false;
  }
});

document.querySelector('#emit-global-sacarose')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  const status = document.querySelector('#sacarose-emission-status');
  const pole = getSacarosePole();
  button.disabled = true;
  status.textContent = `Carregando a Sacarose do ${pole.label}…`;
  try {
    const [sacarosePayload, sectorPayload] = await Promise.all([
      apiRequest('/api/sacarose'),
      apiRequest('/api/sector-base')
    ]);
    const positions = sacarosePayload.units || {};
    const sectors = Array.isArray(sectorPayload.items) ? sectorPayload.items : [];
    status.textContent = 'Gerando imagem em alta definição…';
    const blob = await generateSacaroseReportImageBlob(pole.units, positions, sectors);
    downloadBlobFile(blob, `Sacarose-${pole.code}-${saoPauloDateParts().isoDate.split('-').reverse().join('-')}.png`);
    status.textContent = `Sacarose do ${pole.label} emitida com sucesso.`;
  } catch (error) {
    status.textContent = error.message || 'Não foi possível emitir a Sacarose.';
    showToast(status.textContent, true);
  } finally {
    button.disabled = false;
  }
});

// Chuva CTT: as quatro unidades no último turno lançado (regra do servidor, models/field_rain.py).
document.querySelector('#emit-global-rain')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  const status = document.querySelector('#rain-emission-status');
  button.disabled = true;
  status.textContent = 'Carregando a chuva das quatro unidades…';
  try {
    const report = await apiRequest('/api/field-rain/report');
    status.textContent = 'Gerando imagem em alta definição…';
    const blob = await generateRainReportImageBlob(report);
    const { date, shift, label } = report.reference;
    downloadBlobFile(blob, `Chuva-CTT-${date.split('-').reverse().join('-')}-Turno-${shift}.png`);
    status.textContent = `Informativo de chuva (${label}) emitido com sucesso.`;
  } catch (error) {
    status.textContent = error.message || 'Não foi possível emitir a Chuva CTT.';
    showToast(status.textContent, true);
  } finally {
    button.disabled = false;
  }
});

// Chuva da Produção Agrícola: as unidades liberadas para a conta, no último turno lançado.
document.querySelector('#emit-global-production-rain')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  const status = document.querySelector('#production-rain-emission-status');
  button.disabled = true;
  status.textContent = 'Carregando a chuva da Produção Agrícola…';
  try {
    const report = await apiRequest('/api/production-rain/report');
    status.textContent = 'Gerando imagem em alta definição…';
    const blob = await generateRainReportImageBlob(productionRainEmissionReport(report), {
      kicker: 'GRUPO COCAL  ·  PRODUÇÃO AGRÍCOLA', compact: true
    });
    const { date, shift, label } = report.reference;
    downloadBlobFile(blob, `Chuva-Producao-${date.split('-').reverse().join('-')}-Turno-${shift}.png`);
    status.textContent = `Chuva da Produção (${label}) emitida com sucesso.`;
  } catch (error) {
    status.textContent = error.message || 'Não foi possível emitir a Chuva da Produção.';
    showToast(status.textContent, true);
  } finally {
    button.disabled = false;
  }
});

document.querySelector('#emit-global-production')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  const status = document.querySelector('#production-emission-status');
  button.disabled = true;
  status.textContent = 'Carregando os lançamentos da Produção Agrícola…';
  try {
    const { access } = await apiRequest('/api/production/access');
    const units = ['PPT', 'NRD', 'RBR', 'PST'].filter(code => access?.enabled && access.units?.includes(code));
    if (!units.length) throw new Error('Nenhuma unidade está liberada para a Produção Agrícola.');

    const workDate = saoPauloIsoDate();
    const [statusPayload, ...unitPayloads] = await Promise.all([
      apiRequest('/api/production/statuses?include_inactive=1'),
      ...units.map(async code => {
        const [itemsPayload, summaryPayload] = await Promise.all([
          apiRequest(`/api/production/my-items?unit=${code}&date=${workDate}&scope=all`),
          apiRequest(`/api/production/daily-summary?unit=${code}&date=${workDate}`)
        ]);
        return { items: itemsPayload.items || [], summary: summaryPayload.summary || null };
      })
    ]);
    const byUnit = new Map(units.map((code, index) => [code, unitPayloads[index]]));
    // Regra da imagem: só entram as frentes atualizadas no dia; lançamento de dias
    // anteriores não é considerado na emissão.
    const reports = ['PPT', 'NRD', 'RBR', 'PST'].map(code => ({
      code, restricted: !byUnit.has(code), items: (byUnit.get(code)?.items || []).filter(item => item.is_current_day),
      summary: byUnit.get(code)?.summary || null
    }));
    status.textContent = 'Gerando imagem no formato da troca de turno…';
    const images = await generateProductionReportImages(reports,
      [...(statusPayload.statuses || []), ...(statusPayload.archived_statuses || [])], workDate);
    const suffix = workDate.split('-').reverse().join('-');
    images.forEach((blob, index) => {
      const page = images.length > 1 ? `-Pagina-${index + 1}` : '';
      downloadBlobFile(blob, `Producao-Agricola-Global-${suffix}${page}.png`);
    });
    status.textContent = `${images.length} ${images.length === 1 ? 'imagem emitida' : 'imagens emitidas'} com sucesso.`;
  } catch (error) {
    status.textContent = error.message || 'Não foi possível emitir a Produção Agrícola.';
    showToast(status.textContent, true);
  } finally {
    button.disabled = false;
  }
});

document.addEventListener('report-unit-change', () => {
  updateSacaroseEmissionContext();
  const status = document.querySelector('#sacarose-emission-status');
  if (status) status.textContent = '';
});

updateSacaroseEmissionContext();
