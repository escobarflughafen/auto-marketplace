// A search for the same item, or an explore from it, started from one listing's pane, as
// Resolve is (POST /api/listings/tasks). The keywords start as the server's short form of the
// listing's title and can be changed before queueing; the task records the listing it came from.

const OPERATIONS = {
  search: { kind: 'facebook_search', title: 'Search for this item', button: 'Queue search', hint: 'One Facebook search for these keywords.' },
  explore: { kind: 'facebook_explore', title: 'Explore from this item', button: 'Queue explore', hint: 'Searches these keywords, then follows related titles from the results.' },
};

let dialog;
let areasLoaded;

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function field(labelText, control) {
  const label = el('label', 'settings-field', labelText);
  label.append(control);
  return label;
}

function loadAreas(fetchJson, select) {
  areasLoaded ||= fetchJson('/api/facebook-areas').catch(() => ({ areas: [] }));
  return areasLoaded.then(({ defaultArea = 'vancouver', areas = [] }) => {
    if (select.options.length) return;
    for (const { area, label } of areas) select.append(new Option(label, area));
    if (!areas.length) select.append(new Option('Vancouver, British Columbia', 'vancouver'));
    select.value = defaultArea;
  });
}

// listing: { listing_id, title }; operation: 'search' | 'explore'
export async function openItemTaskDialog({ fetchJson, listing, operation }) {
  const spec = OPERATIONS[operation];
  if (!spec || !listing?.listing_id) return;
  dialog?.remove();
  dialog = el('dialog', 'history-edit-dialog item-task-dialog');
  dialog.setAttribute('aria-label', spec.title);
  const form = el('form', 'item-task-form');
  form.method = 'dialog';
  const head = el('div', 'item-task-head');
  head.append(el('h3', '', spec.title), el('p', 'item-task-from', listing.title || `Listing ${listing.listing_id}`));
  const query = Object.assign(el('input'), { type: 'text', name: 'query', required: true, maxLength: 300, autocomplete: 'off', placeholder: 'Keywords' });
  const area = Object.assign(el('select'), { name: 'area' });
  const maxItems = Object.assign(el('input'), { type: 'number', name: 'maxItems', min: 1, max: 500, placeholder: 'default', inputMode: 'numeric' });
  const walks = Object.assign(el('input'), { type: 'number', name: 'walks', min: 0, max: 20, placeholder: '1 (default)', inputMode: 'numeric' });
  const status = el('p', 'item-task-status');
  status.setAttribute('role', 'status');
  const actions = el('div', 'item-task-actions');
  const submit = Object.assign(el('button', '', spec.button), { type: 'submit' });
  const cancel = Object.assign(el('button', 'secondary', 'Close'), { type: 'button' });
  actions.append(submit, cancel);
  const limits = el('div', 'item-task-row');
  limits.append(field('Max listings', maxItems), ...(operation === 'explore' ? [field('Related-title walks per seed', walks)] : []));
  form.append(
    head,
    field('Keywords', query),
    el('p', 'item-task-hint', spec.hint),
    field('Area', area),
    limits,
    status,
    actions,
  );
  dialog.append(form);
  document.body.append(dialog);
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();

  submit.disabled = true;
  query.value = '';
  query.placeholder = 'Reading the title…';
  await Promise.all([
    loadAreas(fetchJson, area),
    fetchJson('/api/listings/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ listingId: listing.listing_id, kind: spec.kind, preview: true }),
    }).then((payload) => { query.value = payload.query || ''; })
      .catch((error) => { status.textContent = error.message; }),
  ]);
  query.placeholder = 'Keywords';
  submit.disabled = false;
  query.focus();
  query.select();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = 'Queueing…';
    try {
      const payload = await fetchJson('/api/listings/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId: listing.listing_id,
          kind: spec.kind,
          query: query.value.trim(),
          area: area.value,
          ...(maxItems.value ? { maxItems: Number(maxItems.value) } : {}),
          ...(operation === 'explore' && walks.value !== '' ? { randomWalksBetweenSeeds: Number(walks.value) } : {}),
        }),
      });
      const ref = payload.task?.ref || '';
      status.replaceChildren(`Queued ${ref}. `);
      if (ref) {
        const open = Object.assign(el('a', '', 'Open task'), { href: `#/tasks/${encodeURIComponent(ref)}` });
        open.addEventListener('click', () => dialog.close());
        status.append(open);
      }
      submit.textContent = 'Queue another';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}
