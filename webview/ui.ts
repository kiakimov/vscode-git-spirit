export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

// Made once: the rows format two dates each, on every frame of a scroll.
const TIME = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const MONTH_DAY = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const MONTH_DAY_YEAR = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const FULL = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Compact date with the time: 16:13 today, Yesterday 16:13, Mon 16:13, Oct 9 16:13, Oct 9, 2024 16:13. */
export function formatDate(sec: number): string {
  const d = new Date(sec * 1000);
  const now = new Date();
  const time = TIME.format(d);
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  const date = () => (d.getFullYear() !== now.getFullYear() ? MONTH_DAY_YEAR : MONTH_DAY).format(d);
  if (t > now.getTime()) return `${date()} ${time}`;
  if (t >= startOfDay) return time;
  if (t >= startOfDay - 86400000) return `Yesterday ${time}`;
  if (t >= startOfDay - 6 * 86400000) return `${WEEKDAY.format(d)} ${time}`;
  return `${date()} ${time}`;
}

export function fullDate(sec: number): string {
  return FULL.format(new Date(sec * 1000));
}

// ------------------------------------------------------------------ menus

/** `checked` set on any item gives the menu a check column, for menus of on/off options. */
export type MenuItem = { label: string; run: () => void; disabled?: boolean; key?: string; checked?: boolean } | 'sep';

let openPopup: HTMLElement | null = null;
// Where the keyboard was before a popup took it: it goes back there when the popup closes.
let returnFocus: Element | null = null;

export function closePopup(): void {
  const hadFocus = !!openPopup?.contains(document.activeElement);
  openPopup?.remove();
  openPopup = null;
  if (hadFocus && returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus({ preventScroll: true });
  returnFocus = null;
}

function place(node: HTMLElement, x: number, y: number): void {
  document.body.appendChild(node);
  const r = node.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  node.style.left = `${Math.max(2, Math.min(x, vw - r.width - 2))}px`;
  node.style.top = `${y + r.height > vh ? Math.max(2, vh - r.height - 2) : y}px`;
}

export function showMenu(x: number, y: number, items: MenuItem[]): void {
  closePopup();
  returnFocus = document.activeElement;
  const menu = el('div', 'menu');
  // A real menu for screen readers: it takes the focus, and the arrow keys move it between the items.
  menu.setAttribute('role', 'menu');
  menu.tabIndex = -1;
  const live = items.filter((i, n) => !(i === 'sep' && (n === 0 || items[n - 1] === 'sep' || n === items.length - 1)));
  const checks = live.some((i) => i !== 'sep' && i.checked !== undefined);
  for (const it of live) {
    if (it === 'sep') {
      const sep = el('div', 'sep');
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
      continue;
    }
    const check = checks ? `<span class="check" aria-hidden="true">${it.checked ? '✓' : ''}</span>` : '';
    const row = el('div', 'item' + (it.disabled ? ' disabled' : ''), `${check}<span>${esc(it.label)}</span>${it.key ? `<span class="key">${esc(it.key)}</span>` : ''}`);
    // An action (Clear All Filters) in a menu of options stays a plain item.
    row.setAttribute('role', it.checked !== undefined ? 'menuitemcheckbox' : 'menuitem');
    row.tabIndex = -1;
    if (it.checked !== undefined) row.setAttribute('aria-checked', String(it.checked));
    if (it.disabled) row.setAttribute('aria-disabled', 'true');
    row.addEventListener('mousedown', (e) => e.preventDefault());
    row.addEventListener('click', () => {
      closePopup();
      it.run();
    });
    menu.appendChild(row);
  }
  openPopup = menu;
  place(menu, x, y);
  menu.focus({ preventScroll: true });
  keyNav(menu, '.item:not(.disabled)');
}

function keyNav(container: HTMLElement, selector: string, input?: HTMLInputElement): void {
  let hot = -1;
  const handler = (e: KeyboardEvent) => {
    if (openPopup !== container) {
      document.removeEventListener('keydown', handler, true);
      return;
    }
    const items = [...container.querySelectorAll<HTMLElement>(selector)];
    if (e.key === 'Tab') {
      // The focus leaves: so does the popup, or a later Enter would still pick its item.
      closePopup();
      return;
    }
    if (e.key === 'Escape') {
      closePopup();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      // The first ↑ goes to the last item.
      hot = hot < 0 && e.key === 'ArrowUp' ? items.length - 1 : (hot + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    } else if (e.key === 'Enter') {
      if (hot < 0 && input && items.length) hot = 0;
      items[hot]?.click();
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    items.forEach((it, i) => it.classList.toggle('hot', i === hot));
    items[hot]?.scrollIntoView({ block: 'nearest' });
    // A picker keeps the focus in its search box; a menu moves it to the item, for screen readers.
    if (!input) items[hot]?.focus({ preventScroll: true });
  };
  document.addEventListener('keydown', handler, true);
  if (input) input.addEventListener('input', () => (hot = -1));
}

export interface PickItem {
  id: string;
  label: string;
  checked?: boolean;
  head?: boolean; // section header
}

/** A searchable list of checkable items. Ctrl/Cmd+click picks several. */
export function showPicker(anchor: HTMLElement, items: PickItem[], onPick: (id: string, multi: boolean) => void, placeholder = 'Search'): void {
  closePopup();
  returnFocus = document.activeElement;
  const popup = el('div', 'popup');
  const search = el('div', 'search', `<input placeholder="${esc(placeholder)}">`);
  const input = search.querySelector('input')!;
  const list = el('div', 'items');
  popup.append(search, list);
  const render = () => {
    const q = input.value.trim().toLowerCase();
    const shown = items.filter((i) => i.head || !q || i.label.toLowerCase().includes(q));
    // Drop headers with nothing under them.
    const visible = shown.filter((i, n) => !i.head || (shown[n + 1] && !shown[n + 1].head));
    list.innerHTML = visible
      .map((i) =>
        i.head
          ? `<div class="head">${esc(i.label)}</div>`
          : `<div class="item" data-id="${esc(i.id)}"><span class="check">${i.checked ? '✓' : ''}</span><span>${esc(i.label)}</span></div>`,
      )
      .join('');
  };
  render();
  input.addEventListener('input', render);
  list.addEventListener('mousedown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.item');
    if (!row) return;
    const multi = (e as MouseEvent).ctrlKey || (e as MouseEvent).metaKey;
    if (!multi) closePopup();
    onPick(row.dataset.id!, multi);
    if (multi) {
      const it = items.find((i) => i.id === row.dataset.id);
      if (it) it.checked = !it.checked;
      render();
    }
  });
  openPopup = popup;
  const r = anchor.getBoundingClientRect();
  place(popup, r.left, r.bottom + 2);
  input.focus();
  keyNav(popup, '.item', input);
}

document.addEventListener('mousedown', (e) => {
  if (openPopup && !openPopup.contains(e.target as Node)) closePopup();
});
window.addEventListener('blur', closePopup);
window.addEventListener('resize', closePopup);

// ---------------------------------------------------------------- tooltips

// Electron on macOS rarely shows native title tooltips (electron/electron#49843), so controls get
// hints drawn here. On first hover a control's title moves to data-tip, so only one hint shows.
const TIP_TARGET = 'button[title], select[title], a[title], .chip .x[title], [data-tip]';
const TIP_DELAY = 500;
let tip: HTMLElement | null = null;
let tipFor: HTMLElement | null = null;
let tipTimer: number | undefined;

function hideTip(): void {
  clearTimeout(tipTimer);
  tip?.remove();
  tip = null;
  tipFor = null;
}

function showTip(target: HTMLElement): void {
  const text = target.dataset.tip;
  if (!text || !target.isConnected) return;
  tip = el('div', 'tip');
  tip.textContent = text;
  document.body.appendChild(tip);
  const r = target.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  const below = r.bottom + 4 + t.height <= window.innerHeight;
  tip.style.left = `${Math.max(2, Math.min(r.left + r.width / 2 - t.width / 2, window.innerWidth - t.width - 2))}px`;
  tip.style.top = `${below ? r.bottom + 4 : Math.max(2, r.top - t.height - 4)}px`;
}

document.addEventListener('mouseover', (e) => {
  const target = (e.target as Element).closest<HTMLElement>(TIP_TARGET);
  if (target === tipFor) return;
  const shown = !!tip;
  hideTip();
  if (!target) return;
  const title = target.getAttribute('title');
  if (title !== null) {
    // An icon-only control keeps its hint as its accessible name; any other control, as its description.
    // A control whose text can be hidden (by width) needs its own aria-label in the markup.
    if (!target.hasAttribute('aria-label') && !target.textContent?.trim()) target.setAttribute('aria-label', title);
    else if (target.getAttribute('aria-label') !== title) target.setAttribute('aria-description', title);
    target.dataset.tip = title;
    target.removeAttribute('title');
  }
  tipFor = target;
  // Moving straight from one hint to the next shows it at once, as VS Code does.
  if (shown) showTip(target);
  else tipTimer = window.setTimeout(() => showTip(target), TIP_DELAY);
});
for (const type of ['mousedown', 'keydown', 'wheel'] as const) document.addEventListener(type, hideTip, true);
document.documentElement.addEventListener('mouseleave', hideTip);
window.addEventListener('blur', hideTip);

// --------------------------------------------------------------- splitters

/** A vertical splitter: dragging it right by d pixels makes the width `get()` was d larger. */
export function splitter(node: HTMLElement, get: () => number, set: (v: number) => void): void {
  node.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const start = e.clientX;
    const initial = get();
    node.classList.add('drag');
    const move = (ev: MouseEvent) => set(initial + ev.clientX - start);
    const up = () => {
      node.classList.remove('drag');
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
}
