// Workers page: can each browser do each kind of task? One row per browser, one cell per
// kind of task it runs (ok, trouble, blocked, not run lately), from what its recent tasks
// did (scripts/marketplace-host-health.js). "Check now" queues one small real task of each
// kind on that browser only; the cells update as they finish.

import { t } from './i18n.js';
import { patchKeyedHtml } from './stable-table.js?v=stable-refresh-20261210';

const h = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function ago(iso) {
  const ms = Date.now() - Date.parse(iso || '');
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return t('browserHealth.justNow');
  if (minutes < 60) return t('browserHealth.minutesAgo', { n: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t('browserHealth.hoursAgo', { n: hours });
  return t('browserHealth.daysAgo', { n: Math.round(hours / 24) });
}

function cellHtml(cell) {
  const status = ['ok', 'degraded', 'blocked'].includes(cell.status) ? cell.status : 'unknown';
  const word = t(`browserHealth.status.${status}`);
  const when = cell.lastAt ? ago(cell.lastAt) : '';
  const okNote = status !== 'ok' && cell.lastOkAt ? t('browserHealth.lastWorked', { when: ago(cell.lastOkAt) }) : '';
  const detail = [cell.reason, okNote].filter(Boolean).join(' · ');
  return `<li class="browser-health-cell is-${status}${cell.stale ? ' is-stale' : ''}" title="${h(detail)}">`
    + `<span class="label">${h(cell.label)}</span>`
    + `<span class="value">${h(word)}</span>`
    + `<span class="browser-health-note">${h([when, status === 'ok' ? '' : cell.reason].filter(Boolean).join(' · '))}</span>`
    + '</li>';
}

export function bindBrowserHealth({ root, fetchJson }) {
  root.className = 'browser-health';
  let timer;
  let data = { browsers: [], canWrite: false };
  const notes = new Map();   // profileId -> what the last "Check now" queued

  // the heading is drawn once; each browser's row is replaced only when what it shows changes,
  // so a poll does not redraw the list (or take focus off a Check now button)
  root.innerHTML = '<div class="process-header"><div>'
    + `<div class="label">${h(t('browserHealth.title'))}</div>`
    + `<div class="process-meta">${h(t('browserHealth.intro'))}</div></div></div>`
    + '<div class="browser-health-list"></div>';
  const list = root.querySelector('.browser-health-list');

  function rowHtml(browser) {
    const siteNames = { goofish: t('browserHealth.siteGoofish'), facebook: t('browserHealth.siteFacebook'), ebay: t('browserHealth.siteEbay') };
    const site = (browser.sites || []).map((entry) => siteNames[entry] || entry).join(' + ');
    const name = browser.profileName || t('browserHealth.profileShort', { id: String(browser.profileId).slice(0, 8) });
    const state = browser.online ? (browser.browserState || t('browserHealth.online')) : t('browserHealth.offline', { when: ago(browser.reportedAt) });
    const check = data.canWrite && browser.online
      ? `<button type="button" class="secondary" data-health-check="${h(browser.profileId)}" data-worker="${h(browser.workerId)}" data-focus-key="check">${h(t('browserHealth.checkNow'))}</button>`
      : '';
    const note = notes.get(browser.profileId);
    return '<section class="browser-health-row">'
      + '<div class="browser-health-head">'
      + `<div><strong title="${h(browser.profileId)}">${h(name)}</strong> <span class="process-meta">${h(site)} · ${h(browser.workerId)} · ${h(state)}</span></div>`
      + check
      + '</div>'
      + (browser.cells.length
        ? `<ul class="browser-health-cells" aria-label="${h(t('browserHealth.cellsLabel', { profile: name }))}">${browser.cells.map(cellHtml).join('')}</ul>`
        : `<p class="process-meta">${h(t('browserHealth.noKinds'))}</p>`)
      + (note ? `<p class="process-meta" role="status">${h(note)}</p>` : '')
      + '</section>';
  }

  function render() {
    const browsers = data.browsers || [];
    if (!browsers.length) {
      list.innerHTML = `<p class="process-meta">${h(t('browserHealth.none'))}</p>`;
      return;
    }
    if (list.querySelector(':scope > :not([data-key])')) list.replaceChildren();
    patchKeyedHtml(list, browsers.map((browser) => ({ key: `${browser.workerId}\u0000${browser.profileId}`, html: rowHtml(browser) })));
  }

  async function refresh() {
    try {
      data = await fetchJson('/api/browser-health');
      render();
    } catch {
      // the Workers table says when the dashboard cannot be reached
    }
  }

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-health-check]');
    if (!button) return;
    const profileId = button.dataset.healthCheck;
    button.disabled = true;
    try {
      const result = await fetchJson('/api/browser-health/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId, workerId: button.dataset.worker }),
      });
      const kinds = result.queued.map((entry) => entry.ref).join(', ');
      notes.set(profileId, result.queued.length
        ? t('browserHealth.queued', { tasks: kinds })
        : t('browserHealth.nothingQueued'));
    } catch (error) {
      notes.set(profileId, error.message);
    }
    render();
    void refresh();
  });

  return {
    refresh,
    setActive(active) {
      clearInterval(timer);
      if (!active) return;
      void refresh();
      timer = setInterval(() => { if (!document.hidden) void refresh(); }, 30_000);
    },
  };
}
