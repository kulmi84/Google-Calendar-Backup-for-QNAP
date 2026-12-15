'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { runBackup, validateCalendarUrl, safeName } = require('./backup');
const { desktopTasks } = require('./qts-tasks');
const { monitor } = require('./monitor');
const { loadHistory } = require('./history');
const { loadRuns, recordRun, recentRuns } = require('./runs');
const { sendTestWarning } = require('./notifications');
const { loadConfig, saveConfig } = require('./config');
const { assertSharePath, listFolders } = require('./folders');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(process.env.GCB_DATA_DIR || path.join(ROOT, 'data'));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.GCB_PORT || 19884);
const HOST = process.env.GCB_HOST || '127.0.0.1';
const QNAP_MODE = process.env.GCB_QNAP_MODE === '1';
const PROXY_PATH = String(process.env.GCB_PROXY_PATH || '/GoogleCalendarBackup').replace(/\/$/, '');
const { version: APP_VERSION, build: APP_BUILD } = require('../package.json');
// The installed asset is copied from the same PNG used by QTS App Center.
// Keep a source-tree fallback for development without staging a QPKG.
const packagedIcon = path.join(PUBLIC_DIR, 'app-icon.png');
const iconBase64 = fs.existsSync(packagedIcon)
  ? fs.readFileSync(packagedIcon).toString('base64')
  : fs.readFileSync(path.join(ROOT, 'qpkg/icons/GoogleCalendarBackup.png.b64'), 'utf8').replace(/\s/g, '');
const APP_ICON = `data:image/png;base64,${iconBase64}`;

let config = loadConfig(DATA_DIR);
let runs = [];
try { runs = loadRuns(DATA_DIR); } catch (error) { console.error(`Sicherungsverlauf kann nicht gelesen werden: ${error.message}`); }
// Die letzte Sicherung bleibt so auch nach einem Neustart oder Update sichtbar.
let status = { running: false, lastRun: runs.length ? runs[runs.length - 1] : null };
let activeProgress = null;
let lastScheduledDate = '';
let healthCache = null;

function publicStatus() {
  if (!healthCache || Date.now() - Date.parse(healthCache.checkedAt) > 60000) healthCache = monitor(config, Date.now(), { qnapMode: QNAP_MODE });
  let errors;
  let historyError = '';
  try { errors = loadHistory(DATA_DIR); } catch { errors = []; historyError = 'Fehlerhistorie kann nicht gelesen werden.'; }
  return { ...status, health: healthCache, errors, historyError, runs: recentRuns(runs) };
}

function json(res, code, value, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 1024) req.destroy(new Error('Anfrage zu groß'));
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('Ungültiges JSON')); }
    });
    req.on('error', reject);
  });
}

function publicConfig() {
  return {
    targetDir: config.targetDir,
    schedule: config.schedule,
    retentionDays: config.retentionDays,
    calendars: config.calendars.map(({ id, name, url }) => ({ id, name, hasUrl: Boolean(url) }))
  };
}

function validateSettings(input) {
  const targetDir = path.resolve(String(input.targetDir || ''));
  if (!path.isAbsolute(targetDir) || targetDir.includes('\0')) throw new Error('Ungültiger Zielordner');
  if (QNAP_MODE) assertSharePath(targetDir, '/share', '/etc/config/smb.conf', true);
  const schedule = String(input.schedule || '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule)) throw new Error('Ungültige Uhrzeit');
  const retentionDays = Number(input.retentionDays);
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) throw new Error('Aufbewahrung muss zwischen 1 und 3650 Tagen liegen');
  if (!Array.isArray(input.calendars) || input.calendars.length < 1 || input.calendars.length > 50) throw new Error('Mindestens ein Kalender ist erforderlich');

  const old = new Map(config.calendars.map(calendar => [calendar.id, calendar]));
  const names = new Set();
  const calendars = input.calendars.map(item => {
    const id = String(item.id || crypto.randomUUID());
    const name = String(item.name || '').trim();
    if (!name || name.length > 80) throw new Error('Jeder Kalender benötigt einen gültigen Namen');
    if (names.has(safeName(name).toLowerCase())) throw new Error(`Kalendername doppelt oder gleicher Dateiname: ${name}`);
    names.add(safeName(name).toLowerCase());
    const url = String(item.url || old.get(id)?.url || '').trim();
    validateCalendarUrl(url);
    return { id, name, url };
  });
  return { targetDir, schedule, retentionDays, calendars };
}

async function executeBackup(trigger = 'manual') {
  if (status.running) throw new Error('Eine Sicherung läuft bereits');
  status.running = true;
  activeProgress = null;
  try {
    status.lastRun = await runBackup(config, {
      dataDir: DATA_DIR,
      qnapMode: QNAP_MODE,
      onProgress(completed, total) { activeProgress = { completed, total }; }
    });
    status.lastRun.finishedAt = new Date().toISOString();
    status.lastRun.trigger = trigger;
    try {
      recordRun(DATA_DIR, status.lastRun, trigger);
      runs = loadRuns(DATA_DIR);
    } catch (error) {
      console.error(`Sicherungsverlauf konnte nicht gespeichert werden: ${error.message}`);
    }
    return status.lastRun;
  } finally {
    status.running = false;
    activeProgress = null;
    healthCache = null;
  }
}

function serveStatic(req, res, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
  const file = path.resolve(PUBLIC_DIR, requested);
  if (!file.startsWith(`${PUBLIC_DIR}${path.sep}`) || !fs.existsSync(file)) return false;
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

  // QTS kann den Proxy-Pfad je nach Aufrufart verändern. Die Oberfläche wird
  // deshalb als ein einziges HTML-Dokument ausgeliefert und benötigt keine
  // separaten CSS-/JS-Anfragen durch den QTS-Proxy.
  if (requested === 'index.html') {
    const css = fs.readFileSync(path.join(PUBLIC_DIR, 'styles.css'), 'utf8');
    const script = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    const html = fs.readFileSync(file, 'utf8')
      .replace('<link rel="stylesheet" href="/GoogleCalendarBackup/styles.css">', `<style>${css}</style>`)
      .replace('<script src="/GoogleCalendarBackup/app.js"></script>', `<script>${script}</script>`)
      .replaceAll('__GCB_APP_ICON__', APP_ICON)
      .replaceAll('__GCB_VERSION__', APP_VERSION)
      .replaceAll('__GCB_BUILD__', APP_BUILD);
    res.writeHead(200, { 'Content-Type': types['.html'], 'Cache-Control': 'no-cache' });
    res.end(html);
    return true;
  }

  res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
  return true;
}

async function api(req, res, pathname, searchParams) {
  try {
    if (pathname === '/api/config' && req.method === 'GET') return json(res, 200, publicConfig());
    if (pathname === '/api/status' && req.method === 'GET') return json(res, 200, publicStatus());
    if (pathname === '/api/qts-tasks') {
      if (!['GET', 'POST'].includes(req.method)) return json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
      if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: 'reload' });
      return json(res, 200, desktopTasks(status.running, activeProgress?.completed, activeProgress?.total));
    }
    if (pathname === '/api/folders' && req.method === 'GET') {
      return json(res, 200, listFolders(searchParams.get('path')));
    }
    if (pathname === '/api/folders' && req.method === 'POST') {
      const input = await readBody(req);
      return json(res, 200, listFolders(input.path));
    }

    if (pathname === '/api/calendar' && req.method === 'POST') {
      const item = await readBody(req);
      const id = String(item.id || crypto.randomUUID());
      const name = String(item.name || '').trim();
      if (id.length > 128 || !name || name.length > 80) throw new Error('Kalender benötigt einen gültigen Namen und eine ID');
      if (config.calendars.some(calendar => calendar.id !== id && safeName(calendar.name).toLowerCase() === safeName(name).toLowerCase())) {
        throw new Error(`Kalendername doppelt: ${name}`);
      }
      const index = config.calendars.findIndex(calendar => calendar.id === id);
      if (index < 0 && config.calendars.length >= 50) throw new Error('Maximal 50 Kalender sind erlaubt');
      const url = String(item.url || (index >= 0 ? config.calendars[index].url : '')).trim();
      validateCalendarUrl(url);
      const calendars = [...config.calendars];
      if (index < 0) calendars.push({ id, name, url });
      else calendars[index] = { id, name, url };
      config = { ...config, calendars };
      saveConfig(DATA_DIR, config);
      healthCache = null;
      return json(res, 200, publicConfig());
    }

    if (pathname === '/api/config' && req.method === 'PUT') {
      const settings = validateSettings(await readBody(req));
      config = { ...config, ...settings };
      saveConfig(DATA_DIR, config);
      healthCache = null;
      return json(res, 200, publicConfig());
    }

    if (pathname === '/api/test-warning' && req.method === 'POST') {
      try { return json(res, 200, await sendTestWarning(DATA_DIR)); }
      catch (error) { return json(res, 503, { error: error.message }); }
    }

    if (pathname === '/api/run' && req.method === 'POST') {
      json(res, 202, { accepted: true });
      executeBackup().catch(error => console.error(error));
      return;
    }

    console.warn(`Unbekannte API-Route: ${req.method} ${pathname}`);
    return json(res, 404, { error: 'Nicht gefunden' });
  } catch (error) {
    return json(res, 400, { error: error.message });
  }
}

const server = http.createServer((req, res) => {
  const requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname = requestUrl.pathname;
  if (pathname === PROXY_PATH) {
    res.writeHead(302, { Location: `${PROXY_PATH}/`, 'Cache-Control': 'no-store' });
    return res.end();
  }
  // QTS-Proxy-Versionen reichen den Präfix teils erneut an den Dienst weiter.
  while (pathname.startsWith(`${PROXY_PATH}/`)) pathname = pathname.slice(PROXY_PATH.length) || '/';
  // Einige QTS-Proxy-Versionen haengen bei API-Aufrufen einen Slash an.
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
  // Der QTS-Proxy auf dem TS-673A entfernt auch das Segment /api.
  if (['/config', '/status', '/folders', '/calendar', '/run', '/test-warning', '/qts-tasks'].includes(pathname)) {
    pathname = `/api${pathname}`;
  }
  if (pathname === '/health' && req.method === 'GET') return json(res, 200, { ok: true, version: APP_VERSION, build: APP_BUILD });
  if (pathname.startsWith('/api/')) return void api(req, res, pathname, requestUrl.searchParams);
  if (!serveStatic(req, res, pathname)) {
    console.warn(`Unbekannte Route: ${req.method} ${pathname}`);
    json(res, 404, { error: 'Nicht gefunden' });
  }
});

function scheduleTick() {
  if (!config.calendars.length || status.running) return;
  const now = new Date();
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  if (time === config.schedule && day !== lastScheduledDate) {
    lastScheduledDate = day;
    executeBackup('schedule').catch(error => console.error(error));
  }
}

server.listen(PORT, HOST, () => console.log(`Google Calendar Backup for QNAP läuft auf http://${HOST}:${PORT}`));
setInterval(scheduleTick, 30000).unref();
scheduleTick();
