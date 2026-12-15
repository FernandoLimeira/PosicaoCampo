(() => {
  if (typeof HTMLElement === 'undefined' || !HTMLElement.prototype.showPopover) return;

  const dateSelector = 'input:is([type="date"], [type="datetime-local"])';
  const calendarIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="6" width="16" height="14" rx="3"/><path d="M8 4v4m8-4v4M4 11h16"/></svg>';
  const chevron = points => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${points}"/></svg>`;
  const monthFormat = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const dayFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'full', timeZone: 'UTC' });
  const weekdays = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
  const panel = document.createElement('div');
  panel.id = 'date-calendar';
  panel.className = 'date-calendar';
  panel.setAttribute('popover', 'manual');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Calendário');
  document.body.appendChild(panel);

  let input;
  let trigger;
  let month;
  let cursor;
  let draftDate;
  let draftTime;

  const fromISO = value => new Date(`${value}T00:00:00Z`);
  const toISO = date => date.toISOString().slice(0, 10);
  const monthOf = date => fromISO(`${toISO(date).slice(0, 7)}-01`);
  function addDays(date, days) {
    const next = new Date(date);
    next.setUTCDate(next.getUTCDate() + days);
    return next;
  }

  function addMonths(date, months) {
    const next = monthOf(date);
    next.setUTCMonth(next.getUTCMonth() + months);
    return next;
  }

  function limits() {
    const valid = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(fromISO(value).getTime());
    const min = input.min.slice(0, 10);
    const max = input.max.slice(0, 10);
    return [valid(min) ? min : '0001-01-01', valid(max) ? max : '9999-12-31'];
  }

  function validatedValue(value, probe = input.cloneNode()) {
    probe.value = value;
    return (!value || probe.value) && probe.validity.valid ? probe.value : null;
  }

  function draftDateTime() {
    return draftDate && draftTime ? validatedValue(`${draftDate}T${draftTime}`) : null;
  }

  function position() {
    if (!input) return;
    if (!input.isConnected || !input.getClientRects().length) { close(); return; }
    const rect = input.getBoundingClientRect();
    const gap = 8;
    const { offsetWidth: width, offsetHeight: height } = panel;
    const above = rect.top - height - gap;
    const below = rect.bottom + gap;
    const y = below + height > window.innerHeight - gap && above >= gap ? above : below;
    panel.style.left = `${Math.max(gap, Math.min(rect.left, window.innerWidth - width - gap))}px`;
    panel.style.top = `${Math.max(gap, Math.min(y, window.innerHeight - height - gap))}px`;
  }

  function close(restoreFocus = false) {
    if (!input) return;
    const opener = trigger;
    input = trigger = null;
    panel.hidePopover();
    opener.setAttribute('aria-expanded', 'false');
    if (restoreFocus && opener.isConnected) opener.focus();
  }

  function render() {
    const today = saoPauloIsoDate();
    const hasTime = input.type === 'datetime-local';
    const selected = hasTime ? draftDate : input.value;
    const [min, max] = limits();
    const monthKey = toISO(month).slice(0, 7);
    const probe = input.cloneNode();
    const allowed = value => value >= min && value <= max && (hasTime || validatedValue(value, probe) !== null);
    const start = addDays(month, -month.getUTCDay());
    const days = Array.from({ length: 42 }, (_, index) => {
      const date = addDays(start, index);
      const value = toISO(date);
      return { date, value, enabled: date.getUTCFullYear() > 0 && date.getUTCFullYear() < 10000 && allowed(value) };
    });
    if (!days.some(day => day.value === cursor && day.enabled)) {
      cursor = days.find(day => day.enabled && day.value.startsWith(monthKey))?.value
        || days.find(day => day.enabled)?.value || '';
    }
    panel.innerHTML = `
      <div class="date-calendar-heading">
        <button type="button" data-calendar-action="prev" aria-label="Mês anterior"${monthKey <= min.slice(0, 7) ? ' disabled' : ''}>${chevron('m15 6-6 6 6 6')}</button>
        <strong aria-live="polite">${monthFormat.format(month)}</strong>
        <button type="button" data-calendar-action="next" aria-label="Próximo mês"${monthKey >= max.slice(0, 7) ? ' disabled' : ''}>${chevron('m9 6 6 6-6 6')}</button>
      </div>
      <div class="date-calendar-week" aria-hidden="true">${weekdays.map(day => `<span title="${day}">${day.slice(0, 3)}</span>`).join('')}</div>
      <div class="date-calendar-days" role="group" aria-label="Dias do mês">${days.map(({ date, value, enabled }) =>
        `<button type="button" data-calendar-day="${value}" tabindex="${cursor === value ? '0' : '-1'}" aria-label="${dayFormat.format(date)}" aria-pressed="${selected === value}"${today === value ? ' aria-current="date"' : ''}${value.startsWith(monthKey) ? '' : ' class="is-other-month"'}${enabled ? '' : ' disabled'}>${date.getUTCDate()}</button>`
      ).join('')}</div>
      ${hasTime ? `<label class="date-calendar-time"><span>Horário</span>
        <input type="time" data-calendar-time value="${escapeHtml(draftTime)}" step="${escapeHtml(input.step || '60')}" required>
      </label>` : ''}
      <div class="date-calendar-actions">
        ${input.required ? '' : `<button type="button" data-calendar-action="clear"${input.value ? '' : ' disabled'}>Limpar</button>`}
        <button type="button" data-calendar-action="today"${allowed(today) ? '' : ' disabled'}>Hoje</button>
        ${hasTime ? `<button type="button" data-calendar-action="apply"${draftDateTime() ? '' : ' disabled'}>Aplicar</button>` : ''}
      </div>`;
  }

  function focusDay() {
    (panel.querySelector('[data-calendar-day][tabindex="0"]') || panel.querySelector('button:not(:disabled)'))?.focus();
  }

  function open(field, opener) {
    if (field.matches(':disabled, [readonly]')) return;
    if (input === field) { close(true); return; }
    close();
    input = field;
    trigger = opener;
    [draftDate, draftTime = ''] = field.value.split('T');
    const [min, max] = limits();
    cursor = draftDate || saoPauloIsoDate();
    cursor = cursor < min ? min : cursor > max ? max : cursor;
    month = monthOf(fromISO(cursor));
    render();
    panel.showPopover();
    trigger.setAttribute('aria-expanded', 'true');
    position();
    focusDay();
  }

  function select(value) {
    const field = input;
    if (field.matches(':disabled, [readonly]')) return;
    const selected = validatedValue(value);
    if (selected === null) return;
    close(true);
    if (field.value === selected) return;
    field.value = selected;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }

  panel.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!input || !button || button.disabled) return;
    const { calendarDay, calendarAction } = button.dataset;
    if (calendarAction === 'clear') { select(''); return; }
    if (calendarAction === 'apply') {
      const value = draftDateTime();
      if (value) select(value);
      return;
    }
    if (calendarDay || calendarAction === 'today') {
      const value = calendarDay || saoPauloIsoDate();
      if (input.type === 'date') select(value);
      else {
        draftDate = cursor = value;
        month = monthOf(fromISO(value));
        render();
        focusDay();
      }
      return;
    }
    month = addMonths(month, calendarAction === 'prev' ? -1 : 1);
    cursor = '';
    render();
    const navigation = panel.querySelector(`[data-calendar-action="${calendarAction}"]:not(:disabled)`);
    if (navigation) navigation.focus();
    else focusDay();
  });

  panel.addEventListener('input', event => {
    if (!event.target.matches('[data-calendar-time]')) return;
    draftTime = event.target.value;
    panel.querySelector('[data-calendar-action="apply"]').disabled = !draftDateTime();
  });

  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const value = event.target.dataset.calendarDay;
    if (!value) return;
    const date = fromISO(value);
    const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -date.getUTCDay(), End: 6 - date.getUTCDay() };
    const offset = offsets[event.key];
    const monthDelta = (event.key === 'PageUp' ? -1 : event.key === 'PageDown' ? 1 : 0) * (event.shiftKey ? 12 : 1);
    if (offset == null && !monthDelta) return;
    event.preventDefault();
    const target = monthDelta ? addMonths(date, monthDelta) : addDays(date, offset);
    if (monthDelta) target.setUTCDate(Math.min(date.getUTCDate(), addDays(addMonths(target, 1), -1).getUTCDate()));
    const [min, max] = limits();
    const next = toISO(target);
    if (target.getUTCFullYear() < 1 || target.getUTCFullYear() > 9999 || next < min || next > max) return;
    cursor = next;
    month = monthOf(target);
    render();
    focusDay();
  });

  function enhance(field) {
    const label = field.parentElement;
    if (!label?.matches('label.field') || label.parentElement?.matches('.date-calendar-field')) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'date-calendar-field';
    label.before(wrapper);
    wrapper.appendChild(label);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'date-calendar-trigger';
    button.innerHTML = calendarIcon;
    button.setAttribute('aria-label', `Abrir calendário de ${label.textContent.trim().toLowerCase()}`);
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', panel.id);
    button.setAttribute('aria-expanded', 'false');
    button.disabled = field.matches(':disabled, [readonly]');
    wrapper.appendChild(button);
    button.addEventListener('click', () => open(field, button));
    field.addEventListener('keydown', event => {
      if (event.altKey && event.key === 'ArrowDown') {
        event.preventDefault();
        open(field, button);
      }
    });
  }

  function enhanceDates(root) {
    if (root.matches?.(dateSelector)) enhance(root);
    root.querySelectorAll?.(dateSelector).forEach(enhance);
  }

  enhanceDates(document);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'childList') record.addedNodes.forEach(enhanceDates);
      else if (record.target.matches(dateSelector)) {
        const field = record.target;
        const button = field.closest('.date-calendar-field')?.querySelector('.date-calendar-trigger');
        if (button) button.disabled = field.matches(':disabled, [readonly]');
      }
    }
    if (input && (!input.isConnected || input.matches(':disabled, [readonly]') || !input.getClientRects().length)) close();
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled', 'readonly'] });

  function dismissOutside(event) {
    if (input && !panel.contains(event.target) && !trigger.contains(event.target)) close();
  }
  document.addEventListener('pointerdown', dismissOutside, true);
  document.addEventListener('focusin', dismissOutside);
  window.addEventListener('resize', position);
  window.addEventListener('scroll', event => {
    if (!(event.target instanceof Node) || !panel.contains(event.target)) position();
  }, true);
})();
