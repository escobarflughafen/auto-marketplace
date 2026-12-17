// One look and behaviour for every modal (styles.css, "Modals"):
//
//   <dialog class="modal [modal-sm | modal-lg]" aria-labelledby="…">
//     <div class="modal-head">                     stays at the top while the dialog scrolls
//       <div class="modal-head-main">
//         <div class="modal-titlebar">
//           <div class="modal-title"> <h2 id="…">Title</h2> [subtitle] [description + More] </div>
//           <button class="secondary modal-close" aria-label="Close">✕ <span class="modal-close-word">Close</span></button>
//         </div>
//         [<div class="modal-actions"> …buttons </div>]
//       </div>
//       [status banner]
//     </div>
//     …the body…
//   </dialog>
//
// The HTML dialogs in index.html carry the same markup by hand; the ones built in script use
// modalHead. Close sits beside the title (the word on a wide screen, ✕ on a phone).

let idSeq = 0;

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// A Close button for a modal head: closes the dialog it is in, unless onClose says otherwise.
export function modalCloseButton(onClose) {
  const close = Object.assign(el('button', 'secondary modal-close'), { type: 'button' });
  close.setAttribute('aria-label', 'Close');
  close.append(Object.assign(el('span', '', '✕'), { ariaHidden: 'true' }), el('span', 'modal-close-word', 'Close'));
  close.addEventListener('click', () => {
    if (onClose) onClose();
    else close.closest('dialog')?.close();
  });
  return close;
}

// -> the head element. title: text; fullTitle: shown on hover when the title is cut to two
// lines; subtitle: one muted line; description: nodes, folded to two lines with More / Less;
// actions: buttons on a row under the title; banner: a status element at the foot of the head.
// The dialog it goes into is named by its heading.
export function modalHead({ title, fullTitle = title, subtitle = '', description = [], actions = [], banner = null, onClose } = {}) {
  const heading = el('h2', '', title);
  heading.id = `modal-title-${(idSeq += 1)}`;
  if (fullTitle) heading.title = fullTitle;
  const titleBlock = el('div', 'modal-title');
  titleBlock.append(heading);
  if (subtitle) titleBlock.append(el('p', 'modal-subtitle', subtitle));
  if (description.length) {
    const text = el('p', 'modal-description');
    text.append(...description);
    const more = Object.assign(el('button', 'modal-more', 'More'), { type: 'button', hidden: true });
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', () => {
      const open = text.classList.toggle('is-expanded');
      more.textContent = open ? 'Less' : 'More';
      more.setAttribute('aria-expanded', String(open));
    });
    titleBlock.append(text, more);
    // More only when the two lines cut something off
    requestAnimationFrame(() => { more.hidden = text.scrollHeight <= text.clientHeight + 1; });
  }
  const titleBar = el('div', 'modal-titlebar');
  titleBar.append(titleBlock, modalCloseButton(onClose));
  const main = el('div', 'modal-head-main');
  main.append(titleBar);
  if (actions.length) {
    const row = el('div', 'modal-actions');
    row.append(...actions);
    main.append(row);
  }
  const head = el('div', 'modal-head');
  head.append(main, ...(banner ? [banner] : []));
  // name the dialog by the heading once the head is in it
  queueMicrotask(() => {
    const dialog = head.closest('dialog');
    if (dialog && !dialog.hasAttribute('aria-label')) dialog.setAttribute('aria-labelledby', heading.id);
  });
  return head;
}

// Scrolled down, a long dialog's head folds to one line (title, status, Close); back at the
// top it opens again. The gap between the two thresholds keeps it from flickering, and a dialog
// with too little to scroll never folds (folding would take away the scroll that folded it).
// -> a function that stops watching
export function watchCompactHead(dialog, head) {
  const onScroll = () => {
    if (!head.isConnected) return;
    const top = dialog.scrollTop;
    const room = dialog.scrollHeight - dialog.clientHeight;
    if (!head.classList.contains('is-compact')) {
      if (top > 72 && room > head.offsetHeight + 20) head.classList.add('is-compact');
    } else if (top < 8) {
      head.classList.remove('is-compact');
    }
  };
  dialog.addEventListener('scroll', onScroll, { passive: true });
  return () => dialog.removeEventListener('scroll', onScroll);
}

// Opening a modal puts the focus on its first field or control, not on the Close in its head
// (the browser's default, since Close comes first). A control marked autofocus still wins.
export function installModalFocus() {
  const proto = HTMLDialogElement.prototype;
  if (proto.showModal.modalFocus) return;
  const original = proto.showModal;
  const showModal = function showModal(...args) {
    const result = original.apply(this, args);
    if (this.classList.contains('modal') && !this.querySelector('[autofocus]')) {
      const first = [...this.querySelectorAll('input:not([type="hidden"]), select, textarea, button, [tabindex]:not([tabindex="-1"])')]
        .find((node) => !node.closest('.modal-head') && !node.disabled && node.offsetParent !== null);
      if (first) first.focus({ preventScroll: true });
    }
    return result;
  };
  showModal.modalFocus = true;
  proto.showModal = showModal;
}
