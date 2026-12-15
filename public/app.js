'use strict';

const $ = selector => document.querySelector(selector);
const state = { calendars: [], timer: null, health: null };
const folderState = { path: '/share', parent: null };
// QTS kann das Desktop-Fenster unter einem anderen Dokumentpfad öffnen.
// API-Aufrufe gehen immer über den registrierten QPKG-Proxy-Pfad.
const API_ROOT = '/GoogleCalendarBackup/';

function showNotice(message, error = false) {
  const el = $('#notice');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.remove('hidden');
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => el.classList.add('hidden'), 6000);
}

async function request(url, options = {}) {
  const response = await fetch(`${API_ROOT}${String(url).replace(/^\//, '')}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function makeId() {
  return self.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
}

function formatDateTime(value) {
  const date = new Date(value);
  const pad = number => String(number).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}, ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function renderCalendars() {
  const root = $('#calendars');
  root.innerHTML = '';
  state.calendars.forEach((calendar, index) => {
    const row = document.createElement('div');
    row.className = 'calendar';
    row.dataset.id = calendar.id;
    row.innerHTML = `
      <span class="calendar-number">${String(index + 1).padStart(2, '0')}</span>
      <strong class="calendar-name"></strong>
      <span class="calendar-health health-detail"></span>
      <button class="secondary" type="button">Bearbeiten</button>`;
    row.querySelector('.calendar-name').textContent = calendar.name;
    const edit = row.querySelector('button');
    edit.setAttribute('aria-label', 'Bearbeiten – ' + calendar.name);
    edit.addEventListener('click', () => openCalendar(calendar));
    root.appendChild(row);
  });
  renderHealth();
}

function renderHealth() {
  const byId = new Map((state.health?.calendars || []).map(calendar => [calendar.id, calendar]));
  for (const row of document.querySelectorAll('.calendar')) {
    const item = byId.get(row.dataset.id);
    const label = row.querySelector('.calendar-health');
    label.classList.toggle('warning', Boolean(item && item.state !== 'fresh'));
    if (!item) { label.textContent = 'Noch keine Sicherung'; continue; }
    if (!item.lastBackupAt) {
      label.textContent = item.error || 'Noch keine gültige Sicherung gefunden';
    } else {
      const age = Math.max(0, (Date.now() - Date.parse(item.lastBackupAt)) / 3600000);
      const ageText = age < 1 ? `${Math.floor(age * 60)} Min.` : `${age.toLocaleString('de-DE', { maximumFractionDigits: 1 })} Std.`;
      label.textContent = `${item.state === 'fresh' ? 'Aktuell' : 'Warnung'} · ${formatDateTime(item.lastBackupAt)} · ${ageText} alt${item.error ? ` · ${item.error}` : ''}`;
    }
  }
}

function renderHistory(current) {
  const entries = current.errors || [];
  $('#errorCount').textContent = entries.length ? `(${entries.length})` : '';
  const root = $('#errorHistory');
  root.replaceChildren();
  if (!entries.length) root.textContent = current.historyError || 'Noch keine Fehler protokolliert.';
  for (const item of [...entries].reverse()) {
    const entry = document.createElement('div');
    entry.className = 'history-entry';
    entry.textContent = `${formatDateTime(item.at)} · ${item.source}${item.name ? ` · ${item.name}` : ''}: ${item.error}`;
    root.appendChild(entry);
  }
}

function formatDuration(startedAt, finishedAt) {
  const seconds = Math.max(0, Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000));
  if (!Number.isFinite(seconds)) return '';
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function renderRuns(current) {
  const runs = current.runs || [];
  const signature = runs.map(run => run.startedAt).join('|');
  if (signature === renderRuns.signature) return; // Geöffnete Einträge beim Abfragen nicht zuklappen.
  renderRuns.signature = signature;
  const open = new Set([...document.querySelectorAll('.run[open]')].map(item => item.dataset.key));
  const root = $('#runHistory');
  root.replaceChildren();
  $('#runCount').textContent = `Letzte 14 Tage · ${runs.length} ${runs.length === 1 ? 'Lauf' : 'Läufe'}`;
  if (!runs.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Keine Sicherung in den letzten 14 Tagen protokolliert.';
    root.appendChild(empty);
    return;
  }
  for (const run of runs) {
    const results = run.results || [];
    const ok = results.filter(result => result.ok).length;
    const kind = results.length && ok === results.length ? 'ok' : ok ? 'partial' : 'failed';
    const item = document.createElement('details');
    item.className = `run ${kind}`;
    item.dataset.key = run.startedAt;
    item.open = open.has(run.startedAt);
    const summary = document.createElement('summary');
    const dot = document.createElement('span');
    dot.className = 'run-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'run-text';
    const when = document.createElement('strong');
    when.textContent = formatDateTime(run.finishedAt || run.startedAt);
    const meta = document.createElement('span');
    const duration = run.finishedAt ? formatDuration(run.startedAt, run.finishedAt) : '';
    meta.textContent = [run.trigger === 'schedule' ? 'Zeitplan' : 'Manuell', `${ok}/${results.length} erfolgreich`, duration].filter(Boolean).join(' · ');
    text.append(when, meta);
    summary.append(dot, text);
    item.appendChild(summary);
    const list = document.createElement('ul');
    for (const result of results) {
      const line = document.createElement('li');
      line.className = result.ok ? 'ok' : 'failed';
      const name = document.createElement('strong');
      name.textContent = `${result.ok ? '✓' : '✗'} ${result.name}`;
      const detail = document.createElement('span');
      detail.textContent = result.ok ? (result.file || 'gesichert') : (result.error || 'Fehler');
      line.append(name, detail);
      for (const warning of result.warnings || []) {
        const note = document.createElement('span');
        note.className = 'run-warning';
        note.textContent = `Warnung: ${warning}`;
        line.appendChild(note);
      }
      list.appendChild(line);
    }
    item.appendChild(list);
    root.appendChild(item);
  }
}

const editor = $('#calendarEditor');
const calendarForm = $('#calendarForm');

function openCalendar(calendar) {
  calendarForm.reset();
  editor.dataset.id = calendar?.id || makeId();
  $('#editorTitle').textContent = calendar ? 'Kalender bearbeiten' : 'Kalender hinzufügen';
  $('#calendarName').value = calendar?.name || '';
  $('#calendarUrl').required = !calendar?.hasUrl;
  $('#calendarUrl').placeholder = calendar?.hasUrl ? 'Leer lassen, um die gespeicherte Adresse zu behalten' : 'https://calendar.google.com/calendar/ical/…';
  $('#calendarError').textContent = '';
  $('#removeCalendar').hidden = !calendar;
  editor.showModal();
}

$('#cancelCalendar').addEventListener('click', () => editor.close());
editor.addEventListener('close', () => calendarForm.reset());
editor.addEventListener('cancel', event => {
  if (editor.hasAttribute('aria-busy')) event.preventDefault();
});
$('#removeCalendar').addEventListener('click', () => {
  if (!window.confirm('Kalender aus der Liste entfernen?')) return;
  state.calendars = state.calendars.filter(item => item.id !== editor.dataset.id);
  editor.close();
  renderCalendars();
  showNotice('Entfernung unter „Sicherung“ → „Bearbeiten“ → „Einstellungen speichern“ bestätigen.');
});

calendarForm.addEventListener('submit', async event => {
  event.preventDefault();
  const id = editor.dataset.id;
  const name = $('#calendarName').value.trim();
  const url = $('#calendarUrl').value.trim();
  editor.setAttribute('aria-busy', 'true');
  for (const field of calendarForm.elements) field.disabled = true;
  try {
    const cfg = await request('/api/calendar', {
      method: 'POST', body: JSON.stringify({ id, name, url })
    });
    const saved = cfg.calendars.find(item => item.id === id);
    const index = state.calendars.findIndex(item => item.id === id);
    if (index < 0) state.calendars.push(saved);
    else state.calendars[index] = saved;
    editor.close();
    renderCalendars();
    showNotice(`Kalender „${saved.name}“ gespeichert.`);
    await updateStatus();
  } catch (error) {
    $('#calendarError').textContent = error.message;
  } finally {
    editor.removeAttribute('aria-busy');
    for (const field of calendarForm.elements) field.disabled = false;
  }
});

function folderIcon() {
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h7l2 2h9v10H3V6Z"/></svg>';
}

async function loadFolders(folder = '/share') {
  $('#chooseFolder').disabled = true;
  const root = $('#folderList');
  root.innerHTML = '<div class="folder-empty">Ordner werden geladen …</div>';
  try {
    // POST vermeidet QTS-Proxy-Probleme mit kodierten /share-Pfaden in der Query.
    const result = await request('/api/folders', {
      method: 'POST',
      body: JSON.stringify({ path: folder })
    });
    folderState.path = result.path;
    folderState.parent = result.parent;
    $('#folderCurrent').textContent = result.path;
    $('#folderUp').disabled = !result.parent;
    $('#chooseFolder').disabled = result.path === '/share';
    root.innerHTML = '';

    if (!result.folders.length) {
      root.innerHTML = '<div class="folder-empty">Keine Unterordner vorhanden.</div>';
      return;
    }

    for (const folderItem of result.folders) {
      const button = document.createElement('button');
      button.className = 'folder-row';
      button.type = 'button';
      button.innerHTML = `${folderIcon()}<span></span>`;
      button.querySelector('span').textContent = folderItem.name;
      button.addEventListener('click', () => loadFolders(folderItem.path));
      root.appendChild(button);
    }
  } catch (error) {
    if (folder !== '/share') return loadFolders('/share');
    root.innerHTML = '';
    const message = document.createElement('div');
    message.className = 'folder-empty';
    message.textContent = error.message;
    root.appendChild(message);
  }
}

function formatStorage(bytes) {
  const [scale, unit] = bytes >= 1e12 ? [1e12, 'TB'] : bytes >= 1e9 ? [1e9, 'GB'] : [1e6, 'MB'];
  return (bytes / scale).toLocaleString('de-DE', { maximumFractionDigits: 2 }) + ' ' + unit;
}

function renderSettings(cfg) {
  state.settings = cfg;
  $('#targetValue').textContent = cfg.targetDir;
  $('#scheduleValue').textContent = cfg.schedule + ' Uhr';
  $('#retentionValue').textContent = cfg.retentionDays + (cfg.retentionDays === 1 ? ' Tag' : ' Tage');
  $('#editSettings').disabled = false;
}

async function updateStatus() {
  try {
    const current = await request('/api/status');
    state.health = current.health;
    const good = current.health?.calendars.filter(item => item.state === 'fresh').length || 0;
    const total = current.health?.calendars.length || 0;
    $('#runState').textContent = current.running ? 'Sicherung läuft …' : total && !current.health.complete ? `Prüfen · ${good}/${total} aktuell` : 'Bereit';
    const storage = current.health?.storage;
    $('#storageStatus').textContent = storage?.ok ? `Zielordner verfügbar · ${formatStorage(storage.freeBytes)} frei` : storage?.error || 'Zielordner wird geprüft …';
    $('#storageStatus').classList.toggle('warning', storage?.ok === false);
    renderHealth();
    renderHistory(current);
    renderRuns(current);
    $('#runNow').disabled = current.running;
    document.querySelector('.stat-icon.ready')?.classList.toggle('running', current.running);
    if (current.lastRun?.finishedAt) {
      const ok = current.lastRun.results.filter(result => result.ok).length;
      $('#lastRun').textContent = `${formatDateTime(current.lastRun.finishedAt)} · ${ok}/${current.lastRun.results.length} erfolgreich`;
    }
  } catch (error) {
    showNotice(error.message, true);
  }
}

async function loadApp() {
  try {
    const cfg = await request('/api/config');
    state.calendars = cfg.calendars;
    renderSettings(cfg);
    renderCalendars();
    await updateStatus();
    clearInterval(state.timer);
    state.timer = setInterval(updateStatus, 5000);
  } catch (error) {
    showNotice(error.message, true);
  }
}

$('#addCalendar').addEventListener('click', () => openCalendar());

const settingsEditor = $('#settingsEditor');
const settingsForm = $('#settingsForm');
$('#editSettings').addEventListener('click', () => {
  const cfg = state.settings;
  $('#targetDir').value = cfg.targetDir;
  $('#schedule').value = cfg.schedule;
  $('#retentionDays').value = cfg.retentionDays;
  $('#settingsError').textContent = '';
  settingsEditor.showModal();
});
$('#cancelSettings').addEventListener('click', () => settingsEditor.close());
settingsEditor.addEventListener('cancel', event => {
  if ($('#save').disabled) event.preventDefault();
});
settingsForm.addEventListener('submit', async event => {
  event.preventDefault();
  for (const field of settingsForm.elements) field.disabled = true;
  try {
    const cfg = await request('/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        targetDir: $('#targetDir').value,
        schedule: $('#schedule').value,
        retentionDays: Number($('#retentionDays').value),
        calendars: state.calendars.map(({ id, name }) => ({ id, name, url: '' }))
      })
    });
    state.calendars = cfg.calendars;
    renderSettings(cfg);
    renderCalendars();
    settingsEditor.close();
    await updateStatus();
    showNotice('Einstellungen gespeichert.');
  } catch (error) {
    $('#settingsError').textContent = error.message;
  } finally {
    for (const field of settingsForm.elements) field.disabled = false;
  }
});

$('#runNow').addEventListener('click', async () => {
  try {
    await request('/api/run', { method: 'POST', body: '{}' });
    // QTS may stop polling after an empty task list.
    try {
      if (window.parent !== window) window.parent.os?.getExtraTaskStore?.('GoogleCalendarBackup')?.load();
    } catch {
      // The desktop API may be unavailable across origins.
    }
    showNotice('Sicherung wurde gestartet.');
    await updateStatus();
  } catch (error) {
    $('#settingsError').textContent = error.message;
  }
});

$('#testWarning').addEventListener('click', async () => {
  const button = $('#testWarning');
  button.disabled = true;
  try {
    const result = await request('/api/test-warning', { method: 'POST', body: '{}' });
    showNotice(result.message, result.historySaved === false);
    await updateStatus();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('#browseTarget').addEventListener('click', () => {
  const current = $('#targetDir').value.trim();
  $('#folderDialog').showModal();
  loadFolders(current === '/share' || current.startsWith('/share/') ? current : '/share');
});

$('#folderUp').addEventListener('click', () => {
  if (folderState.parent) loadFolders(folderState.parent);
});

$('#chooseFolder').addEventListener('click', () => {
  $('#targetDir').value = folderState.path;
  $('#folderDialog').close();
});

for (const selector of ['#closeFolders', '#cancelFolder']) {
  $(selector).addEventListener('click', () => $('#folderDialog').close());
}

$('#folderDialog').addEventListener('click', event => {
  if (event.target === $('#folderDialog')) $('#folderDialog').close();
});

loadApp();
