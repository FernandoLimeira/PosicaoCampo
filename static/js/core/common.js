// Comportamento do layout base: sessão, unidade selecionada, menu, diálogos e notificações.
// Depende de core/format.js e core/api.js (carregados antes em base.html).
let currentUser = document.body.dataset.userId ? {
  id: Number(document.body.dataset.userId),
  name: document.body.dataset.userName,
  role: document.body.dataset.userRole,
  base_unit: document.body.dataset.userBaseUnit || 'PPT'
} : null;

try { localStorage.removeItem('posicao-campo-v1-state'); } catch (_) { /* Cache legado indisponível. */ }

const moduleAccess = JSON.parse(document.body.dataset.moduleAccess || '{}');

function canEditModule(key) { return currentUser?.role === 'admin' || Boolean(moduleAccess[key]?.edit); }

let toastTimer;
// As situações padrão e adicionais vêm do servidor.
const fieldStatusOptions = JSON.parse(document.body.dataset.fieldStatuses || '[]');

function fieldStatusKey(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, ' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

const fieldStatusesByKey = new Map(fieldStatusOptions.flatMap(option =>
  [option.label, ...option.aliases].map(label => [fieldStatusKey(label), option])));

function addFieldStatusOptions(options = []) {
  for (const option of options) {
    const key = fieldStatusKey(option.label);
    if (fieldStatusesByKey.has(key)) continue;
    fieldStatusesByKey.set(key, option);
    fieldStatusOptions.push(option);
  }
}

function getFieldStatus(value) {
  const key = fieldStatusKey(value);
  return fieldStatusesByKey.get(key) || fieldStatusesByKey.get(key.includes('SOLO UMIDO') ? 'SOLO UMIDO' : 'MUDANCA');
}

function fieldUnitBorder(statuses) {
  const groups = statuses.map(status => getFieldStatus(status).group);
  if (!groups.length || groups.every(group => group === 'active')) return 'active';
  return groups.every(group => group !== 'active') ? 'critical' : 'attention';
}

function fieldStatusClass(status) {
  return `is-${getFieldStatus(status).group}`;
}

async function logout() {
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch (error) {
    console.warn('Não foi possível encerrar a sessão no servidor.', error);
  } finally {
    window.location.href = '/login';
  }
}

let sessionCheckInProgress = false;

async function checkSessionStatus() {
  if (!currentUser || sessionCheckInProgress || document.visibilityState === 'hidden') return;
  sessionCheckInProgress = true;
  try {
    await apiRequest('/api/auth/me', { cache: 'no-store' });
  } catch (_) {
    // apiRequest redireciona sessões revogadas; falhas de rede são verificadas novamente depois.
  } finally {
    sessionCheckInProgress = false;
  }
}

function updateDateAndGreeting() {
  const now = new Date();
  const hour = now.getHours();
  const greeting = greetingForHour(hour);
  const date = now.toLocaleDateString('pt-BR');

  const username = currentUser?.name || document.body.dataset.userName || '';
  document.querySelector('#greeting').textContent = username ? `${greeting.slice(0, -1)}, ${username}!` : greeting;
  document.querySelector('#today').textContent = date;
  const clock = document.querySelector('#current-time');
  if (clock) clock.textContent = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

const REPORT_UNIT_NAMES = { PPT: 'Paraguaçu Paulista', NRD: 'Narandiba', RBR: 'Rio Brilhante', PST: 'Passa Tempo' };
const REPORT_UNIT_KEY = `posicao-campo-report-unit:${currentUser?.id || 'anonymous'}`;
const baseUnit = REPORT_UNIT_NAMES[currentUser?.base_unit] ? currentUser.base_unit : 'PPT';
let reportUnit = baseUnit;

try { reportUnit = sessionStorage.getItem(REPORT_UNIT_KEY) || reportUnit; } catch (_) { /* Armazenamento opcional. */ }

const requestedUnit = new URLSearchParams(window.location.search).get('unit')?.toUpperCase();

// Abrir o sistema sem escolher uma unidade começa sempre na base da conta.
// Links internos incluem a unidade atual e mantêm a navegação entre relatórios.
if (new URL(window.location.href).pathname === '/' && !requestedUnit) reportUnit = baseUnit;

if (REPORT_UNIT_NAMES[requestedUnit]) reportUnit = requestedUnit;

if (!REPORT_UNIT_NAMES[reportUnit]) reportUnit = 'PPT';

function getReportUnit() { return reportUnit; }

function syncReportUnitContext() {
  document.querySelectorAll('[data-report-unit]').forEach(button => {
    const selected = button.dataset.reportUnit === reportUnit;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  try { sessionStorage.setItem(REPORT_UNIT_KEY, reportUnit); } catch (_) { /* Sem armazenamento, usa a URL. */ }
  const url = new URL(window.location.href);
  url.searchParams.set('unit', reportUnit);
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  document.querySelectorAll('[data-unit-context]').forEach(link => {
    const target = new URL(link.href, window.location.origin);
    target.searchParams.set('unit', reportUnit);
    link.href = `${target.pathname}${target.search}${target.hash}`;
  });
}

function setReportUnit(code) {
  if (!REPORT_UNIT_NAMES[code] || code === reportUnit) return;
  reportUnit = code;
  syncReportUnitContext();
  document.dispatchEvent(new CustomEvent('report-unit-change', { detail: { unit: code } }));
}

function matchesReportUnit(value, code = getReportUnit()) {
  const normalized = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  const name = REPORT_UNIT_NAMES[code].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  return normalized.split(' ').includes(code) || normalized.includes(name);
}

syncReportUnitContext();

document.querySelectorAll('[data-report-unit]').forEach(button => {
  button.addEventListener('click', () => setReportUnit(button.dataset.reportUnit));
});

const sidebarFlyouts = [];

function setupSidebarFlyout(toggleSelector, panelSelector) {
  const toggle = document.querySelector(toggleSelector);
  const panelElement = document.querySelector(panelSelector);
  if (!toggle || !panelElement) return null;

  function position() {
    if (panelElement.hidden) return;
    const trigger = toggle.getBoundingClientRect();
    const sidebar = document.querySelector('.app-navbar').getBoundingClientRect();
    const panel = panelElement.getBoundingClientRect();
    const gap = 10;
    const right = sidebar.right + gap;
    const fitsRight = right + panel.width <= window.innerWidth - 12;
    const left = fitsRight ? right : Math.max(12, Math.min(trigger.left, window.innerWidth - panel.width - 12));
    const top = Math.max(12, Math.min(fitsRight ? trigger.top : trigger.bottom + gap, window.innerHeight - panel.height - 12));
    panelElement.style.left = `${left}px`;
    panelElement.style.top = `${top}px`;
  }

  function close(restoreFocus = false) {
    panelElement.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    if (restoreFocus) toggle.focus();
  }

  const flyout = { position, close };
  sidebarFlyouts.push(flyout);
  toggle.addEventListener('click', () => {
    if (!panelElement.hidden) { close(); return; }
    sidebarFlyouts.forEach(other => { if (other !== flyout) other.close(); });
    panelElement.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    position();
    panelElement.querySelector('a')?.focus();
  });
  document.addEventListener('click', event => {
    if (!panelElement.hidden && !panelElement.contains(event.target) && !toggle.contains(event.target)) close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panelElement.hidden) {
      event.preventDefault();
      close(true);
    }
  });
  document.addEventListener('focusin', event => {
    if (!panelElement.hidden && !panelElement.contains(event.target) && !toggle.contains(event.target)) close();
  });
  panelElement.addEventListener('click', event => {
    if (event.target.closest('a')) close();
  });
  close();
  return flyout;
}

setupSidebarFlyout('#reports-toggle', '#reports-flyout');

setupSidebarFlyout('#ctt-toggle', '#ctt-flyout');

setupSidebarFlyout('#production-toggle', '#production-flyout');

document.querySelector('.nav-actions')?.addEventListener('scroll', () => sidebarFlyouts.forEach(menu => menu.close()));

window.addEventListener('resize', () => sidebarFlyouts.forEach(menu => menu.position()));

window.addEventListener('scroll', () => sidebarFlyouts.forEach(menu => menu.close()));

function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.hidden = false;
  document.body.classList.add('modal-open');
  const focusTarget = modal.querySelector('select, input, textarea, button');
  requestAnimationFrame(() => focusTarget?.focus());
}

function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.hidden = true;
  const anyOpen = [...document.querySelectorAll('.modal-backdrop')].some(item => !item.hidden);
  if (!anyOpen) document.body.classList.remove('modal-open');
}

function closeAllModals() {
  document.querySelectorAll('.modal-backdrop').forEach(modal => { modal.hidden = true; });
  document.body.classList.remove('modal-open');
}

function showToast(message, error = false) {
  const toast = document.querySelector('#toast');
  toast.textContent = message;
  toast.classList.toggle('is-error', error);
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 3000);
}

document.querySelector('#logout-button')?.addEventListener('click', logout);
  document.querySelectorAll('[data-close-modal]').forEach(button => {
    button.addEventListener('click', () => closeModal(button.dataset.closeModal));
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const openModalElement = [...document.querySelectorAll('.modal-backdrop')].find(modal => !modal.hidden);
    if (openModalElement) closeModal(openModalElement.id);
  });

updateDateAndGreeting();

// Detecta sessões revogadas; a verificação pausa enquanto a aba está oculta.
if (currentUser) startVisiblePolling(checkSessionStatus, 30000);

setInterval(updateDateAndGreeting, 1000);
