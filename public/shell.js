/* Sage shell — the platform layer.
   Navigation, command palette, theme, keyboard shortcuts and connection state.
   app.js owns capture and reasoning; this file owns the frame around it, so the
   two never fight over the same element. */

const $ = (id) => document.getElementById(id);
const SHELL_KEY = 'sage.shell.v1';
const TABS = [
  { id: 'live', label: 'Live' },
  { id: 'answer', label: 'Answer' },
  { id: 'quiz', label: 'Quiz' },
  { id: 'exam', label: 'Practice Exam' },
  { id: 'essay', label: 'Essay' },
  { id: 'read', label: 'Read' },
  { id: 'foundation', label: 'Foundation' },
  { id: 'memory', label: 'Memory' },
  { id: 'search', label: 'Search' },
  { id: 'review', label: 'Review' },
];
const THEME_ICON = { auto: '◐', dark: '☾', light: '☀' };

const shell = (() => {
  try {
    return { theme: 'auto', ...(JSON.parse(localStorage.getItem(SHELL_KEY) || '{}') || {}) };
  } catch {
    return { theme: 'auto' };
  }
})();

function saveShell() {
  try {
    localStorage.setItem(SHELL_KEY, JSON.stringify(shell));
  } catch {
    /* private mode: the choice just does not persist */
  }
}

/* ── theme ─────────────────────────────────────────────────────── */
function resolvedTheme() {
  if (shell.theme === 'auto') {
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return shell.theme;
}

function applyTheme() {
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.remove();
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  meta.content = theme === 'dark' ? '#080b12' : '#f6f7fb';
  document.head.append(meta);
  const button = $('btnTheme');
  if (button) {
    button.textContent = THEME_ICON[shell.theme] || '◐';
    button.setAttribute('aria-label', `Theme: ${shell.theme}. Switch theme`);
    button.title = `Theme: ${shell.theme}`;
  }
}

function cycleTheme() {
  // Every click has to change something: leaving "auto" goes to the colour the
  // user is *not* looking at, rather than to a fixed next state that may match.
  if (shell.theme === 'auto') shell.theme = resolvedTheme() === 'dark' ? 'light' : 'dark';
  else if (shell.theme === 'dark') shell.theme = 'light';
  else shell.theme = 'auto';
  saveShell();
  applyTheme();
  notify(`Theme: ${shell.theme}`);
}

/* ── tab navigation ────────────────────────────────────────────── */
function activeTabButton() {
  return document.querySelector('.tab.active') || document.querySelector('.tab');
}

function syncTabUi() {
  const active = activeTabButton();
  if (!active) return;
  const name = active.dataset.tab;
  for (const tab of document.querySelectorAll('.tab')) {
    const on = tab === active;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
  }
  const crumb = $('crumbHere');
  if (crumb) crumb.textContent = TABS.find((t) => t.id === name)?.label || name;
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
}

function openTab(name) {
  const button = document.querySelector(`.tab[data-tab="${name}"]`);
  if (!button) return;
  if (button.classList.contains('active')) {
    syncTabUi();
  } else {
    button.click();
  }
  closeDrawer();
  const panel = document.getElementById(`tab-${name}`);
  panel?.focus({ preventScroll: true });
}

/* ── mobile drawer ─────────────────────────────────────────────── */
function setDrawer(open) {
  document.body.classList.toggle('nav-open', open);
  $('scrim')?.toggleAttribute('hidden', !open);
  $('btnSidebar')?.setAttribute('aria-expanded', String(open));
  // The drawer opens on the tab that is already open: a keyboard or screen-reader
  // user is moving from where they are, not from the top of the rail.
  if (open) activeTabButton()?.focus({ preventScroll: true });
}

function closeDrawer() {
  if (document.body.classList.contains('nav-open')) setDrawer(false);
}

/* ── the keyboard is part of the viewport ────────────────────────
   The shell is locked to the viewport so the header and the drawer stay put.
   That lock used the layout viewport, which iOS keeps at full height while the
   keyboard is up, so the bottom of every panel — the composer, the fields at
   the end of a form — sat underneath the keyboard. The height now comes from
   the visual viewport, and whatever is focused is scrolled clear of the
   keyboard's top edge. */
const viewport = window.visualViewport;
/** A gap this big between the two viewports is a keyboard, not a collapsing URL bar. */
const KEYBOARD_MIN = 140;
const FIELD = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';

/** Pinch-zoom shrinks the visual viewport too, and must not resize the app. */
function zoomed() {
  return Boolean(viewport && Math.abs(viewport.scale - 1) > 0.01);
}

function syncViewport() {
  const root = document.documentElement;
  const layout = root.clientHeight || window.innerHeight;
  const pinch = zoomed();
  const height = viewport && !pinch ? viewport.height : layout;
  const top = viewport && !pinch ? viewport.offsetTop : 0;
  root.style.setProperty('--sage-vh', `${Math.round(height)}px`);
  root.style.setProperty('--sage-vt', `${Math.round(top)}px`);
  // Dialogs move to the top of what is left when the keyboard is up, rather
  // than centring themselves on space nothing can see.
  document.body.classList.toggle('sage-kb', layout - height > KEYBOARD_MIN);
}

/** The nearest ancestor that can actually scroll: the content column, a dialog. */
function nearestScroller(el) {
  for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1) {
      return node;
    }
  }
  return null;
}

/** Scroll the focused field out from under the keyboard — and no further. */
function revealFocused() {
  const el = document.activeElement;
  if (!el || typeof el.matches !== 'function' || !el.matches(FIELD)) return;
  const box = el.getBoundingClientRect();
  const vTop = (viewport ? viewport.offsetTop : 0) + 8;
  const vBottom = (viewport ? viewport.offsetTop + viewport.height : window.innerHeight) - 8;
  if (box.bottom <= vBottom && box.top >= vTop) return;
  const scroller = nearestScroller(el);
  if (!scroller) return;
  const frame = scroller.getBoundingClientRect();
  const limit = Math.min(vBottom, frame.bottom - 8);
  if (box.bottom > limit) scroller.scrollTop += box.bottom - limit;
  else if (box.top < vTop) scroller.scrollTop -= vTop - box.top;
}

let revealTimer = 0;
function scheduleReveal() {
  // iOS animates the keyboard in, so measure now and again once it has settled:
  // the first frames still report the old viewport.
  clearTimeout(revealTimer);
  requestAnimationFrame(revealFocused);
  revealTimer = setTimeout(revealFocused, 320);
}

function wireViewport() {
  syncViewport();
  if (viewport) {
    viewport.addEventListener('resize', () => {
      syncViewport();
      scheduleReveal();
    });
    viewport.addEventListener('scroll', syncViewport, { passive: true });
  }
  window.addEventListener('resize', syncViewport);
  window.addEventListener('orientationchange', () => setTimeout(syncViewport, 200));
  window.addEventListener('pageshow', syncViewport);
  // focusin, not focus: this bubbles from the field that was actually tapped.
  document.addEventListener('focusin', scheduleReveal);
}

/* ── command palette ───────────────────────────────────────────── */
const COMMANDS = [
  ...TABS.map((tab, i) => ({
    id: `tab-${tab.id}`,
    title: `Go to ${tab.label}`,
    hint: String(i + 1),
    run: () => openTab(tab.id),
  })),
  { id: 'study', title: 'Start or stop study mode', hint: 's', run: () => $('btnStudy')?.click() },
  { id: 'stop', title: 'Stop all capture', hint: '.', run: () => $('btnStopAll')?.click() },
  { id: 'ask', title: 'Ask about the session', run: () => { openTab('live'); $('liveAskInput')?.focus(); } },
  { id: 'answer', title: 'Answer a typed question', run: () => { openTab('answer'); $('answerText')?.focus(); } },
  { id: 'sync', title: 'Sync the workspace now', run: () => { openTab('memory'); $('btnSyncNow')?.click(); } },
  { id: 'evolve', title: 'Evolve the persona', run: () => { openTab('memory'); $('btnEvolve')?.click(); } },
  { id: 'pack', title: 'Export a study pack', run: () => { openTab('memory'); $('btnPackExport')?.click(); } },
  { id: 'revision', title: 'Build the revision sheet', run: () => { openTab('memory'); $('btnRevision')?.click(); } },
  { id: 'profile', title: 'Open your profile', hint: 'p', run: () => window.openProfile?.() },
  { id: 'settings', title: 'Open settings', run: () => $('btnSettings')?.click() },
  { id: 'theme', title: 'Switch theme', hint: 't', run: cycleTheme },
  { id: 'shortcuts', title: 'Keyboard shortcuts', hint: '?', run: openShortcuts },
];

let matches = COMMANDS;
let cursor = 0;

function renderPalette(query = '') {
  const q = query.trim().toLowerCase();
  matches = COMMANDS.filter((c) => !q || c.title.toLowerCase().includes(q));
  cursor = 0;
  const list = $('paletteList');
  if (!list) return;
  list.textContent = '';
  if (!matches.length) {
    const empty = document.createElement('li');
    empty.className = 'palette-empty';
    empty.textContent = 'Nothing matches that.';
    list.append(empty);
    return;
  }
  matches.forEach((command, index) => {
    const item = document.createElement('li');
    item.className = 'palette-item' + (index === 0 ? ' current' : '');
    item.id = `palette-${command.id}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(index === 0));
    const name = document.createElement('span');
    name.textContent = command.title;
    item.append(name);
    if (command.hint) {
      const kbd = document.createElement('kbd');
      kbd.textContent = command.hint;
      item.append(kbd);
    }
    item.addEventListener('click', () => runCommand(index));
    list.append(item);
  });
}

function highlight(next) {
  if (!matches.length) return;
  cursor = (next + matches.length) % matches.length;
  for (const [index, item] of [...document.querySelectorAll('.palette-item')].entries()) {
    item.classList.toggle('current', index === cursor);
    item.setAttribute('aria-selected', String(index === cursor));
    if (index === cursor) item.scrollIntoView({ block: 'nearest' });
  }
}

function runCommand(index) {
  const command = matches[index];
  closePalette();
  if (command) command.run();
}

function openPalette() {
  const dialog = $('palette');
  if (!dialog) return;
  if (!dialog.open) dialog.showModal();
  const input = $('paletteInput');
  input.value = '';
  renderPalette('');
  input.focus();
}

function closePalette() {
  const dialog = $('palette');
  if (dialog?.open) dialog.close();
}

/* ── shortcuts ─────────────────────────────────────────────────── */
function openShortcuts() {
  const dialog = $('shortcutsDialog');
  if (dialog && !dialog.open) dialog.showModal();
}

function focusCurrentField() {
  const active = activeTabButton()?.dataset.tab || 'live';
  const box =
    document.querySelector(`#tab-${active} textarea`) || document.querySelector(`#tab-${active} input[type="text"]`);
  box?.focus();
}

const typingIn = (el) =>
  !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));

/* The digits follow the rail, except that the reader takes 7 — that is the key people
   reach for — and the reader is also R, the letter it is named for. Review is left to
   V, which is the next letter in the word. The rail has more tabs than digits, so
   Search takes the 0 and Review has only its letter. */
const NUMBERED_TABS = ['live', 'answer', 'quiz', 'exam', 'essay', 'read', 'reader', 'foundation', 'memory', 'search'];

document.addEventListener('keydown', (event) => {
  const key = event.key;

  // Palette: the one shortcut that also works mid-typing.
  if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'k') {
    event.preventDefault();
    return openPalette();
  }
  if (event.key === 'Escape') {
    closePalette();
    closeDrawer();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (typingIn(event.target) || document.querySelector('dialog[open]:not(#palette)')) return;

  const index = Number(key);
  if (index >= 1 && index <= 9) {
    event.preventDefault();
    return openTab(NUMBERED_TABS[index - 1]);
  }
  if (key === '0') {
    event.preventDefault();
    return openTab(NUMBERED_TABS[9]);
  }
  if (key === '/') {
    event.preventDefault();
    return focusCurrentField();
  }
  if (key === 's') { event.preventDefault(); return $('btnStudy')?.click(); }
  if (key === '.') { event.preventDefault(); return $('btnStopAll')?.click(); }
  if (key === 't') { event.preventDefault(); return cycleTheme(); }
  if (key === 'p') { event.preventDefault(); return window.openProfile?.(); }
  if (key === '?') { event.preventDefault(); return openShortcuts(); }
});

/* ── connection state ──────────────────────────────────────────── */
function notify(message) {
  const toast = $('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.className = 'toast';
  toast.hidden = false;
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => {
    toast.hidden = true;
  }, 2200);
}

function showNet(show, text) {
  const banner = $('netBanner');
  if (!banner) return;
  if (text) {
    const label = $('netText');
    if (label) label.textContent = text;
  }
  banner.hidden = !show;
}

async function probe() {
  try {
    // A bundled build has no server on its own origin, so the probe asks the
    // deployed host as well: without this the banner showed on every launch of
    // the app, saying the server was unreachable while it was answering.
    const res = await fetch((window.__SAGE_API__ || '') + '/api/health', { cache: 'no-store' });
    showNet(!res.ok, res.ok ? '' : 'The Sage server answered oddly. Retry in a moment.');
    return res.ok;
  } catch {
    showNet(true, 'Cannot reach the Sage server. Retrying when the network returns.');
    return false;
  }
}

window.addEventListener('offline', () => showNet(true, 'This device is offline. Sage keeps what it has until the network returns.'));
window.addEventListener('online', () => probe());

/* ── capture pill: mirror app.js's own state ───────────────────── */
function syncCapturePill() {
  const pill = $('capturePill');
  if (!pill) return;
  const live = Boolean(document.querySelector('#btnListen.on, #btnScreen.on, #btnCamera.on'));
  pill.hidden = !live;
  document.title = live ? '● Sage · capturing' : 'Sage · course agent';
}

function syncStudyLabel() {
  const source = $('btnStudy');
  const mirror = $('btnQuickStudy');
  if (!source || !mirror) return;
  mirror.textContent = source.textContent.trim() || 'Study mode';
  mirror.classList.toggle('primary', source.classList.contains('primary'));
}

/* ── wire ──────────────────────────────────────────────────────── */
function bindShell() {
  $('btnTheme')?.addEventListener('click', cycleTheme);
  $('btnShortcuts')?.addEventListener('click', openShortcuts);
  $('btnCloseShortcuts')?.addEventListener('click', () => $('shortcutsDialog')?.close());
  $('btnPalette')?.addEventListener('click', openPalette);
  $('btnSidebar')?.addEventListener('click', () =>
    setDrawer(!document.body.classList.contains('nav-open'))
  );
  $('btnSidebarClose')?.addEventListener('click', () => setDrawer(false));
  $('scrim')?.addEventListener('click', () => setDrawer(false));
  $('netRetry')?.addEventListener('click', () => probe());
  $('btnQuickStudy')?.addEventListener('click', () => $('btnStudy')?.click());

  // Arrow keys walk the rail, which is what a tablist is expected to do. Focus moves
  // and the section opens on Enter or Space, so browsing the rail in the drawer does
  // not close it on the way to the tab the person actually wants.
  $('tabs')?.addEventListener('keydown', (event) => {
    const walk = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'];
    if (!walk.includes(event.key)) return;
    const items = [...$('tabs').querySelectorAll('.tab')];
    const current = items.indexOf(document.activeElement);
    if (current === -1 || !items.length) return;
    event.preventDefault();
    let next = current;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    else {
      const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
      next = (current + step + items.length) % items.length;
    }
    items[next].focus({ preventScroll: true });
  });

  $('tabs')?.addEventListener('click', (event) => {
    // Picking a task from the drawer is a request to be taken to it. Leaving the
    // drawer and its scrim over the panel it just opened hides the thing that was
    // asked for, which is what it did on a phone until now.
    setDrawer(false);
    const tab = event.target.closest?.('.tab');
    // Focus follows the section, not the rail that is no longer on screen.
    if (tab) document.getElementById(`tab-${tab.dataset.tab}`)?.focus({ preventScroll: true });
    setTimeout(syncTabUi, 0);
  });
  window.addEventListener('hashchange', () => {
    const name = location.hash.replace('#', '');
    if (TABS.some((t) => t.id === name) && activeTabButton()?.dataset.tab !== name) openTab(name);
  });

  const input = $('paletteInput');
  input?.addEventListener('input', () => renderPalette(input.value));
  input?.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); highlight(cursor + 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); highlight(cursor - 1); }
    else if (event.key === 'Enter') { event.preventDefault(); runCommand(cursor); }
  });
  $('palette')?.addEventListener('click', (event) => {
    if (event.target === $('palette')) closePalette();
  });

  // PWA install, offered only when the browser says it is available.
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    shell.install = event;
    $('btnInstall')?.removeAttribute('hidden');
  });
  $('btnInstall')?.addEventListener('click', async () => {
    if (!shell.install) return;
    shell.install.prompt();
    await shell.install.userChoice;
    shell.install = null;
    $('btnInstall')?.setAttribute('hidden', '');
  });

  // app.js owns the .on classes; mirror them rather than guess.
  const observer = new MutationObserver(() => {
    syncCapturePill();
    syncStudyLabel();
  });
  for (const id of ['btnListen', 'btnScreen', 'btnCamera', 'btnStudy']) {
    const el = $(id);
    if (el) observer.observe(el, { attributes: true, attributeFilter: ['class', 'disabled'] });
  }
  $('btnStudy') && observer.observe($('btnStudy'), { childList: true, characterData: true, subtree: true });
}

applyTheme();
bindShell();
wireViewport();
syncTabUi();
syncCapturePill();
syncStudyLabel();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (shell.theme === 'auto') applyTheme();
});
