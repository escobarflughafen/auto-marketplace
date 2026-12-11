// Workers page, the part that starts workers on this machine: the "Add a worker here" form,
// starting, ending and removing the workers started from here, and reading their output.
// The list itself is the page's one Workers table (workers-roster.js): a worker started here
// registers like any other and shows there with the rest; this module hands it the records.

import { t } from './i18n.js';

const h = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

export function bindLocalWorkers({ root, fetchJson, onChange = () => {} }) {
  root.className = 'local-workers';
  root.innerHTML = '<details class="local-worker-add" data-local-add>'
    + `<summary>${h(t('localWorkers.addHere'))}</summary>`
    + `<p class="process-meta">${h(t('localWorkers.intro'))}</p>`
    + '<form class="local-worker-form" data-local-form>'
    + `<label class="settings-field">${h(t('localWorkers.name'))}<input type="text" name="workerId" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}" placeholder="${h(t('localWorkers.namePlaceholder'))}" autocomplete="off"></label>`
    + `<label class="settings-field">${h(t('localWorkers.goofishProfile'))}<select name="goofishProfile"></select></label>`
    + `<label class="settings-field">${h(t('localWorkers.facebookProfile'))}<select name="facebookProfile"></select></label>`
    + `<button type="submit">${h(t('localWorkers.start'))}</button>`
    + '</form>'
    + `<p class="process-meta">${h(t('localWorkers.elsewhere'))}</p>`
    + '</details>'
    + '<p class="process-meta" data-local-status role="status"></p>'
    + '<div data-local-log hidden><div class="process-header"><strong data-local-log-title></strong>'
    + `<button type="button" class="secondary" data-local-log-close>${h(t('localWorkers.close'))}</button></div><pre class="local-worker-log" data-local-log-text></pre></div>`;

  const add = root.querySelector('[data-local-add]');
  const form = root.querySelector('[data-local-form]');
  const status = root.querySelector('[data-local-status]');
  const logBox = root.querySelector('[data-local-log]');
  const logText = root.querySelector('[data-local-log-text]');
  const logTitle = root.querySelector('[data-local-log-title]');
  let data = { canWrite: false, enabled: false, profiles: [], workers: [] };
  let lastSig = '';
  let lastProfiles = '';
  let timer;
  let logFor = '';
  let busy = false;

  function say(text) { status.textContent = text || ''; }

  async function act(url, body, done) {
    say('');
    try {
      await fetchJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      await refresh({ notify: true });
      if (done) say(done);
      return true;
    } catch (error) {
      say(error.message);
      return false;
    }
  }

  function render(payload) {
    data = { canWrite: payload.canWrite === true, enabled: payload.enabled === true, profiles: payload.profiles || [], workers: payload.workers || [] };
    const profileSig = JSON.stringify(data.profiles);
    if (profileSig !== lastProfiles) {
      lastProfiles = profileSig;
      for (const name of ['goofishProfile', 'facebookProfile']) {
        const select = form.elements.namedItem(name);
        const kept = select.value;
        select.replaceChildren(new Option(t('localWorkers.autoPool'), ''));
        for (const profile of data.profiles) select.append(new Option(profile, profile));
        select.value = data.profiles.includes(kept) ? kept : '';
      }
    }
    add.hidden = !data.canWrite;
    for (const control of form.elements) control.disabled = !data.enabled || busy;
    if (data.canWrite && !data.enabled && !status.textContent) say(t('localWorkers.needsToken'));
    const sig = JSON.stringify(data);
    if (sig === lastSig) return false;
    lastSig = sig;
    return true;
  }

  async function showLog(id) {
    logFor = id;
    logTitle.textContent = t('localWorkers.outputOf', { id });
    logBox.hidden = false;
    try {
      const { log } = await fetchJson(`/api/local-workers/${encodeURIComponent(id)}/log`);
      if (logFor !== id) return;
      const next = log || t('localWorkers.nothingYet');
      if (logText.textContent === next) return;
      // follow new output only when the reader is at the end; leave them where they scrolled to
      const following = logText.scrollHeight - logText.scrollTop - logText.clientHeight < 24 || logText.dataset.for !== id;
      const top = logText.scrollTop;
      logText.textContent = next;
      logText.dataset.for = id;
      logText.scrollTop = following ? logText.scrollHeight : top;
    } catch (error) {
      logText.textContent = error.message;
    }
  }
  root.querySelector('[data-local-log-close]').addEventListener('click', () => { logFor = ''; logBox.hidden = true; });

  async function refresh({ notify = false } = {}) {
    try {
      const changed = render(await fetchJson('/api/local-workers'));
      if (logFor && !logBox.hidden) void showLog(logFor);
      if (changed || notify) onChange(data);
    } catch (error) {
      say(t('localWorkers.loadFailed', { error: error.message }));
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const body = {
      workerId: form.elements.namedItem('workerId').value.trim(),
      goofishProfile: form.elements.namedItem('goofishProfile').value,
      facebookProfile: form.elements.namedItem('facebookProfile').value,
    };
    busy = true;
    for (const control of form.elements) control.disabled = true;
    try {
      const started = await act('/api/local-workers', body, t('localWorkers.startedNew', { id: body.workerId || t('localWorkers.theWorker') }));
      if (started) form.elements.namedItem('workerId').value = '';
    } finally {
      busy = false;
      for (const control of form.elements) control.disabled = !data.enabled;
    }
  });

  return {
    data: () => data,
    say,
    showLog,
    stop: (id) => act(`/api/local-workers/${encodeURIComponent(id)}/stop`, {}, t('localWorkers.isEnding', { id })),
    start: (worker) => act('/api/local-workers', { workerId: worker.id, goofishProfile: worker.goofishProfile, facebookProfile: worker.facebookProfile }, t('localWorkers.started', { id: worker.id })),
    remove: (id) => act(`/api/local-workers/${encodeURIComponent(id)}/remove`, {}, t('localWorkers.removed', { id })),
    setActive(active) {
      clearInterval(timer);
      if (!active) return;
      void refresh({ notify: true });
      timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    },
  };
}
