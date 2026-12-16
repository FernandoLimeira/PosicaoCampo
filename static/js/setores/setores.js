// Cadastro de setores: listagem paginada, edição manual e importação da planilha.
const SECTOR_BASE_PAGE_SIZE = 9;
let sectorBaseList = { items: [], count: 0, page: 1, filtered_total: 0 };
let sectorBaseRequest = 0;
let sectorBaseSearchTimer;

// Apagar/substituir a base inteira exige a permissão própria "Apagar base de setores".
function canPurgeSectorBase() {
  return currentUser?.role === 'admin' || Boolean(moduleAccess.sectors_purge?.view);
}

function sectorCountLabel(count) {
  return `${count} ${count === 1 ? 'setor' : 'setores'}`;
}

function formatSectorBaseUpdatedAt(timestamp) {
  const value = Number(timestamp || 0);
  if (!value) return '-';
  return new Date(value * 1000).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function sectorBaseSourceLabel(source) {
  return source === 'excel' ? 'Excel' : 'Manual';
}

function renderSectorBaseList() {
  const tbody = document.querySelector('#sector-base-list');
  const empty = document.querySelector('#sector-base-empty');
  const count = document.querySelector('#sector-base-count');
  const pagination = document.querySelector('#sector-base-pagination');
  const pageInfo = document.querySelector('#sector-base-page-info');
  const prevButton = document.querySelector('#sector-base-page-prev');
  const nextButton = document.querySelector('#sector-base-page-next');
  if (!tbody) return;

  const { items, count: total, page, filtered_total: filtered } = sectorBaseList;
  const totalPages = Math.max(1, Math.ceil(filtered / SECTOR_BASE_PAGE_SIZE));
  const startIndex = (page - 1) * SECTOR_BASE_PAGE_SIZE;
  if (count) count.textContent = String(total);
  const purgeButton = document.querySelector('#sector-base-purge');
  if (purgeButton) purgeButton.disabled = total === 0;
  tbody.innerHTML = items.map(item => `
    <tr data-sector="${escapeHtml(item.sector)}" data-section="${escapeHtml(item.section || '')}">
      <td><strong>${escapeHtml(item.sector)}</strong></td>
      <td>${escapeHtml(item.section || '-')}</td>
      <td>
        <span class="sector-base-description">${escapeHtml(item.description || '-')}</span>
        <small>${escapeHtml(formatSectorBaseUpdatedAt(item.updated_at))} · ${escapeHtml(item.updated_by || '-')}</small>
      </td>
      <td><span class="sector-base-source ${item.source === 'excel' ? 'is-excel' : 'is-manual'}">${escapeHtml(sectorBaseSourceLabel(item.source))}</span></td>
      <td class="sector-base-actions-cell">
        ${canEditModule('sectors') ? `<button class="sector-base-action icon-edit-button" type="button" data-sector-base-action="edit" data-sector="${escapeHtml(item.sector)}" data-section="${escapeHtml(item.section || '')}" title="Editar" aria-label="Editar setor ${escapeHtml(item.sector)}">${PENCIL_ICON}</button>
        <button class="sector-base-action danger icon-delete-button" type="button" data-sector-base-action="delete" data-sector="${escapeHtml(item.sector)}" data-section="${escapeHtml(item.section || '')}" title="Excluir" aria-label="Excluir setor ${escapeHtml(item.sector)}">${TRASH_ICON}</button>` : '<span aria-label="Somente consulta">—</span>'}
      </td>
    </tr>
  `).join('');

  if (empty) empty.hidden = filtered > 0;
  if (pagination) pagination.hidden = filtered === 0;
  if (pageInfo) pageInfo.textContent = `${startIndex + 1}–${startIndex + items.length} de ${filtered} · Página ${page} de ${totalPages}`;
  if (prevButton) prevButton.disabled = page <= 1;
  if (nextButton) nextButton.disabled = page >= totalPages;
}

async function loadSectorBase(page = sectorBaseList.page) {
  const id = ++sectorBaseRequest;
  const search = document.querySelector('#sector-base-search')?.value.trim() || '';
  const query = new URLSearchParams({ page, page_size: SECTOR_BASE_PAGE_SIZE, search });
  try {
    const result = await apiRequest(`/api/sector-base?${query}`);
    if (id !== sectorBaseRequest) return;
    sectorBaseList = result;
    renderSectorBaseList();
  } catch (error) {
    if (id === sectorBaseRequest) showToast(error.message || 'Não foi possível carregar a base de setores.', true);
  }
}

function visibleSector(sector, section) {
  return sectorBaseList.items.find(item => item.sector === sector && (item.section || '') === section);
}

function clearSectorBaseManualForm() {
  const form = document.querySelector('#sector-base-manual-form');
  if (form) form.reset();
  const title = document.querySelector('#sector-base-manual-title');
  if (title) title.textContent = 'Adicionar ou atualizar setor';
  const sectorInput = document.querySelector('#sector-base-sector');
  sectorInput?.removeAttribute('data-editing-sector');
  sectorInput?.removeAttribute('data-editing-section');
  if (sectorInput) sectorInput.readOnly = false;
}

function editSectorBaseItem(sector, section = '') {
  const item = visibleSector(sector, section);
  if (!item) return;
  const sectorInput = document.querySelector('#sector-base-sector');
  const sectionInput = document.querySelector('#sector-base-section');
  const descriptionInput = document.querySelector('#sector-base-description');
  if (sectorInput) {
    sectorInput.value = item.sector || '';
    sectorInput.dataset.editingSector = item.sector || '';
    sectorInput.dataset.editingSection = item.section || '';
    sectorInput.readOnly = true;
  }
  if (sectionInput) sectionInput.value = item.section || '';
  if (descriptionInput) descriptionInput.value = item.description || '';
  const title = document.querySelector('#sector-base-manual-title');
  if (title) title.textContent = `Editando setor ${item.sector}`;
  sectorInput?.focus();
}

async function saveSectorBaseManual(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const sector = document.querySelector('#sector-base-sector')?.value.trim() || '';
  const section = document.querySelector('#sector-base-section')?.value.trim() || '';
  const description = document.querySelector('#sector-base-description')?.value.trim() || '';
  const editingSection = document.querySelector('#sector-base-sector')?.dataset.editingSection;
  if (!sector) {
    showToast('Informe o setor.', true);
    return;
  }

  if (button) button.disabled = true;
  try {
    await apiRequest('/api/sector-base', {
      method: 'POST',
      body: JSON.stringify({
        sector,
        section,
        description,
        ...(editingSection !== undefined ? { original_section: editingSection } : {})
      })
    });
    await loadSectorBase();
    clearSectorBaseManualForm();
    showToast(`Setor ${sector} salvo na base.`);
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Não foi possível salvar o setor.', true);
  } finally {
    if (button) button.disabled = false;
  }
}

async function importSectorBaseExcel(event) {
  event.preventDefault();
  const fileInput = document.querySelector('#sector-base-file');
  const button = document.querySelector('#sector-base-import-button');
  const file = fileInput?.files?.[0];
  if (!file) {
    showToast('Selecione a planilha da base de setores.', true);
    return;
  }
  const lowerName = String(file.name || '').toLocaleLowerCase('pt-BR');
  if (!lowerName.endsWith('.xlsx') && !lowerName.endsWith('.xlsm')) {
    showToast('Use um arquivo Excel XLSX ou XLSM.', true);
    return;
  }

  // A importação só acrescenta e atualiza setores; apagar a base é o botão "Apagar base".
  if (button) button.disabled = true;
  try {
    const formData = new FormData();
    formData.append('file', file, file.name);
    let payload;
    try {
      payload = await apiRequest('/api/sector-base/import', { method: 'POST', body: formData });
    } catch (error) {
      // apiRequest já redireciona para o login quando a sessão expira.
      if (error.status === 401) return;
      if (error.status && !error.payload?.error) error.message = 'Não foi possível importar a planilha.';
      throw error;
    }
    await loadSectorBase();
    if (fileInput) fileInput.value = '';
    const fileName = document.querySelector('#sector-base-file-name');
    if (fileName) fileName.textContent = 'Nenhum arquivo selecionado';
    showToast(`${payload.total || 0} setores processados · ${payload.created || 0} novos · ${payload.updated || 0} atualizados.`);
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Não foi possível importar a base de setores.', true);
  } finally {
    if (button) button.disabled = false;
  }
}

async function deleteSectorBaseItemFromList(sector, section = '') {
  if (!sector) return;
  const sectionLabel = section || '(sem seção)';
  const item = visibleSector(sector, section);
  const accepted = await askConfirmation({
    kicker: 'Cadastro de setores',
    title: `Excluir o setor ${sector}?`,
    message: `O setor ${sector} da seção ${sectionLabel}${item?.description ? ` (${item.description})` : ''} será removido da base.`,
    confirmLabel: 'Excluir setor'
  });
  if (!accepted) return;
  try {
    const url = `/api/sector-base/${encodeURIComponent(sector)}?section=${encodeURIComponent(section)}`;
    await apiRequest(url, { method: 'DELETE' });
    await loadSectorBase();
    showToast(`Setor ${sector} da seção ${sectionLabel} removido da base.`);
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Não foi possível excluir o setor.', true);
  }
}

async function purgeSectorBase() {
  if (!canPurgeSectorBase()) return;
  const total = sectorBaseList.count;
  if (!total) {
    showToast('A base de setores já está vazia.');
    return;
  }
  const accepted = await askConfirmation({
    kicker: 'Cadastro de setores',
    title: 'Apagar toda a base de setores?',
    message: 'Esta ação não pode ser desfeita.',
    details: [
      `${sectorCountLabel(total)} serão removidos permanentemente.`,
      'Ao digitar um setor nas frentes, o sistema deixa de sugerir seção e fazenda até uma nova importação.'
    ],
    confirmLabel: 'Apagar base',
    requireText: 'APAGAR'
  });
  if (!accepted) return;
  const button = document.querySelector('#sector-base-purge');
  if (button) button.disabled = true;
  try {
    const payload = await apiRequest('/api/sector-base', { method: 'DELETE', body: JSON.stringify({ confirm: 'APAGAR' }) });
    clearSectorBaseManualForm();
    await loadSectorBase(1);
    showToast(`Base de setores apagada: ${sectorCountLabel(payload?.removed ?? total)} removidos.`);
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Não foi possível apagar a base de setores.', true);
    await loadSectorBase();
  }
}

  document.querySelector('#sector-base-purge')?.addEventListener('click', purgeSectorBase);
  document.querySelector('#sector-base-search')?.addEventListener('input', () => {
    sectorBaseRequest += 1;
    clearTimeout(sectorBaseSearchTimer);
    sectorBaseSearchTimer = setTimeout(() => loadSectorBase(1), 200);
  });
  document.querySelector('#sector-base-page-prev')?.addEventListener('click', () => {
    if (sectorBaseList.page > 1) loadSectorBase(sectorBaseList.page - 1);
  });
  document.querySelector('#sector-base-page-next')?.addEventListener('click', () => {
    loadSectorBase(sectorBaseList.page + 1);
  });
  document.querySelector('#sector-base-import-form')?.addEventListener('submit', importSectorBaseExcel);
  document.querySelector('#sector-base-manual-form')?.addEventListener('submit', saveSectorBaseManual);
  document.querySelector('#sector-base-manual-clear')?.addEventListener('click', clearSectorBaseManualForm);
  document.querySelector('#sector-base-file')?.addEventListener('change', event => {
    const name = event.target.files?.[0]?.name || 'Nenhum arquivo selecionado';
    const label = document.querySelector('#sector-base-file-name');
    if (label) label.textContent = name;
  });
  document.querySelector('#sector-base-list')?.addEventListener('click', event => {
    const button = event.target.closest('[data-sector-base-action]');
    if (!button) return;
    const sector = button.dataset.sector || '';
    const section = button.dataset.section || '';
    if (button.dataset.sectorBaseAction === 'edit') editSectorBaseItem(sector, section);
    if (button.dataset.sectorBaseAction === 'delete') deleteSectorBaseItemFromList(sector, section);
  });


loadSectorBase();
