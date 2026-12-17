// The saved views (the overview's tiles) as one YAML document: edit labels, queries, which
// are pinned and their order, then Check (the server's plan) and Apply. The same flow and
// look as the Schedules YAML on the Tasks page (POST /api/saved-queries/yaml).

let dialog;

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(text, className = 'secondary') {
  return Object.assign(el('button', className, text), { type: 'button' });
}

function planLines(plan = {}) {
  const lines = [];
  for (const item of plan.create || []) lines.push(`+ add     ${item.key}  "${item.label}"${item.pinned ? ' · pinned' : ''}`);
  for (const item of plan.update || []) {
    const detail = (item.changes || []).map((change) => (
      change.field === 'query' ? 'query edited' : `${change.field}: ${JSON.stringify(change.from)} -> ${JSON.stringify(change.to)}`
    )).join(', ');
    lines.push(`~ change  ${item.key}  (${detail})`);
  }
  for (const item of plan.prune || []) lines.push(`- remove  ${item.key}  "${item.label}"`);
  if (plan.order) lines.push(`↕ order   ${plan.order.to.join(' → ')}`);
  if (!lines.length) lines.push(`= no changes (${(plan.unchanged || []).length} unchanged)`);
  return lines.join('\n');
}

function changeCount(plan = {}) {
  return (plan.create?.length || 0) + (plan.update?.length || 0) + (plan.prune?.length || 0) + (plan.order ? 1 : 0);
}

// fetchJson(url, options) throws Error(payload.error); canWrite: the viewer may check and
// apply; onApplied: refresh the tiles after an apply.
export async function openSavedQueriesYaml({ fetchJson, canWrite = true, onApplied = async () => {} }) {
  dialog?.remove();
  dialog = el('dialog', 'task-details-dialog schedules-yaml-dialog saved-queries-yaml-dialog');
  dialog.setAttribute('aria-label', 'Saved views YAML');
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  dialog.append(el('p', 'process-meta', 'Loading saved views…'));
  document.body.append(dialog);
  dialog.showModal();

  let exported;
  try {
    exported = await fetchJson('/api/saved-queries/yaml');
  } catch (error) {
    const close = button('Close');
    close.addEventListener('click', () => dialog.close());
    dialog.replaceChildren(el('p', 'process-meta', `Could not load the saved views. ${error.message}`), close);
    return;
  }

  const check = button('Check');
  const apply = button('Apply', '');
  const close = button('Close');
  check.disabled = !canWrite;
  apply.disabled = true;
  close.addEventListener('click', () => dialog.close());
  const actions = el('div', 'task-details-head-actions');
  actions.append(check, apply, close);
  const head = el('div', 'task-details-head');
  head.append(el('h3', '', `Saved views YAML (${exported.count || 0})`), actions);

  const banner = el('div', 'view-progress-banner');
  banner.setAttribute('role', 'status');
  const say = (tone, text) => {
    banner.dataset.tone = tone;
    banner.textContent = text;
  };
  say('done', canWrite
    ? 'The list order is the tile order. Edit, then Check before applying.'
    : 'Read-only: you can copy the YAML but not apply it.');
  const sticky = el('div', 'modal-sticky-head');
  sticky.append(head, banner);

  const prune = Object.assign(document.createElement('input'), { type: 'checkbox', disabled: !canWrite });
  const pruneLabel = el('label', 'timetable-check');
  pruneLabel.append(prune, ' Delete saved views missing from the YAML');
  const copy = button('Copy');
  const reload = button('Reload');
  const toolbarRight = el('div', 'task-details-head-actions');
  toolbarRight.append(copy, reload);
  const toolbar = el('div', 'schedules-yaml-toolbar');
  toolbar.append(pruneLabel, toolbarRight);

  const editor = el('textarea', 'schedules-yaml-editor');
  Object.assign(editor, { spellcheck: false, readOnly: !canWrite, value: exported.yaml || '' });
  editor.setAttribute('aria-label', 'Saved views YAML');
  const diff = el('pre', 'schedules-yaml-diff');
  diff.hidden = true;

  // Apply sends exactly what was checked: any edit after a Check asks for a new one.
  let checked = '';
  const signature = () => `${prune.checked ? 1 : 0}:${editor.value}`;
  const invalidate = () => {
    if (!checked || checked === signature()) return;
    checked = '';
    apply.disabled = true;
    say('processing', 'Changed since the check: Check again before applying.');
  };
  editor.addEventListener('input', invalidate);
  prune.addEventListener('change', invalidate);

  const send = (dryRun) => fetchJson('/api/saved-queries/yaml', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ yaml: editor.value, prune: prune.checked, dryRun }),
  });

  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(editor.value);
      say('done', 'Copied the YAML.');
    } catch {
      say('error', 'Could not reach the clipboard.');
    }
  });
  reload.addEventListener('click', () => { void openSavedQueriesYaml({ fetchJson, canWrite, onApplied }); });

  check.addEventListener('click', async () => {
    check.disabled = true;
    apply.disabled = true;
    say('processing', 'Checking…');
    try {
      const { plan } = await send(true);
      const count = changeCount(plan);
      diff.textContent = planLines(plan);
      diff.hidden = false;
      say('done', count
        ? `Check passed: ${plan.create.length} to add · ${plan.update.length} to change · ${plan.prune.length} to delete${plan.order ? ' · new order' : ''}.`
        : 'Check passed: nothing to change.');
      checked = signature();
      apply.disabled = count === 0;
    } catch (error) {
      checked = '';
      const problems = String(error.message || 'The check failed.').split(' | ');
      say('error', problems.length > 1 ? `${problems.length} problems: fix them and Check again.` : problems[0]);
      diff.textContent = problems.join('\n');
      diff.hidden = false;
    } finally {
      check.disabled = !canWrite;
    }
  });

  apply.addEventListener('click', async () => {
    if (checked !== signature()) return;
    apply.disabled = true;
    check.disabled = true;
    say('processing', 'Applying…');
    let applied;
    try {
      ({ applied = {} } = await send(false));
    } catch (error) {
      say('error', error.message || 'The apply failed.');
      check.disabled = !canWrite;
      return;
    }
    checked = '';
    const done = `Applied: ${applied.created || 0} added · ${applied.updated || 0} changed · ${applied.pruned || 0} deleted${applied.reordered ? ' · reordered' : ''}.`;
    say('done', done);
    check.disabled = !canWrite;
    try {
      await onApplied();
    } catch {
      say('done', `${done} The tiles did not refresh: reload the page to see them.`);
    }
  });

  dialog.replaceChildren(sticky, toolbar, editor, diff);
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(0, 0);   // open at the first view, not the last
  editor.scrollTop = 0;
}
