'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { desktopTasks } = require('../src/qts-tasks');
const { saveConfig } = require('../src/config');
const ROOT = path.join(__dirname, '..');

const empty = { datas: { tasks: [] } };

test('QTS task output contains only public fields and omits unknown progress', () => {
  assert.deepEqual(desktopTasks(false, 1, 3), empty);
  const expected = { task_id: 1, task_name: 'Kalendersicherung', type_name: 'Google Calendar Backup', status: 3, status_msg: 'Sicherung läuft' };
  for (const [done, total] of [[undefined, undefined], [0, 0], [NaN, 3], [4, 3], [0, -1]]) {
    assert.deepEqual(desktopTasks(true, done, total), { datas: { tasks: [expected] } });
  }
  assert.equal(desktopTasks(true, 1, 3).datas.tasks[0].progress, 33);
});

test('QPKG registers the same /api/ proxy route as the native reference', () => {
  const cfg = fs.readFileSync(path.join(ROOT, 'qpkg/qpkg.cfg'), 'utf8');
  const prefix = cfg.match(/^QPKG_PROXY_PATH="([^"]+)"/m)[1];
  const sh = fs.readFileSync(path.join(ROOT, 'qpkg/shared/GoogleCalendarBackup.sh'), 'utf8');
  assert.ok(sh.includes(`Task_Info '${prefix}/api/qts-tasks?view=qts'`));
  assert.match(sh, /Task_Method GET -f "\$CONF"/);
  assert.equal((sh.match(/register_desktop_tasks \|\|/g) || []).length, 2);
});

async function freePort() {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function eventually(fn) {
  for (let i = 0; i < 100; i++) {
    try { if (await fn()) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail('Timed out waiting for backup state');
}

test('actual service task lifecycle: idle, active, partial progress after failure, completed', async t => {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-tasks-'));
  const targetDir = path.join(dir, 'secret-target');
  const dataDir = path.join(dir, 'config');
  const calendar = id => ({ id: `private-id-${id}`, name: `secret-account-${id}`, url: `https://calendar.google.com/calendar/ical/user-${id}/private-token/basic.ics` });
  // Avoid a coincidental scheduled run during this deterministic manual test.
  const now = new Date();
  const schedule = `${String((now.getHours() + 12) % 24).padStart(2, '0')}:00`;
  saveConfig(dataDir, { targetDir, schedule, retentionDays: 365, calendars: [calendar(1), calendar(2)] });
  // Test-only fake Google response, controlled by IPC; the actual production
  // download, backup, HTTP routing and history logic still execute unchanged.
  const preload = path.join(dir, 'fake-google.cjs');
  fs.writeFileSync(preload, `const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
https.get = (_url, _opts, callback) => {
  const request = new EventEmitter();
  const response = new PassThrough();
  response.headers = {};
  response.statusCode = 200;
  process.nextTick(() => {
    callback(response);
    process.once('message', command => {
      if (command === 'fail') response.destroy(new Error('secret-account private-token secret-target'));
      else response.end('BEGIN:VCALENDAR\\r\\nVERSION:2.0\\r\\nEND:VCALENDAR\\r\\n');
    });
    process.send('pending');
  });
  return request;
};`);
  const child = fork(path.join(ROOT, 'src/server.js'), [], {
    cwd: ROOT, execArgv: ['--require', preload],
    env: { ...process.env, GCB_DATA_DIR: dataDir, GCB_PORT: String(port), GCB_HOST: '127.0.0.1', GCB_QNAP_MODE: '0' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let pending = 0;
  child.on('message', message => { if (message === 'pending') pending++; });
  const base = `http://127.0.0.1:${port}`;
  const route = '/GoogleCalendarBackup/api/qts-tasks?view=qts';
  const read = async (url = route, method = "GET") => {
    const res = await fetch(base + url, { method });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = await res.json();
    assert.doesNotMatch(JSON.stringify(data), /secret-|private-|\/share\/|\.ics|calendar\.google\.com/);
    return data;
  };
  await eventually(async () => (await fetch(base + '/health')).ok);
  assert.deepEqual(await read(), empty);
  assert.deepEqual(await read(route, 'POST'), empty);
  assert.equal((await fetch(base + route, { method: 'PUT' })).status, 405);
  assert.equal((await fetch(base + route, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.deepEqual(await read(), empty);
  assert.equal((await fetch(base + '/GoogleCalendarBackup/api/run', { method: 'POST' })).status, 202);
  await eventually(() => pending === 1);
  const expected = desktopTasks(true, 0, 2);
  for (const url of [route, '/api/qts-tasks?view=qts', '/qts-tasks?view=qts', '/GoogleCalendarBackup/GoogleCalendarBackup/api/qts-tasks/?view=qts']) {
    assert.deepEqual(await read(url), expected);
    assert.deepEqual(await read(url, 'POST'), expected);
  }
  child.send('fail');
  await eventually(() => pending === 2);
  assert.deepEqual(await read(), desktopTasks(true, 1, 2));
  child.send('finish');
  await eventually(async () => (await read()).datas.tasks.length === 0);
  assert.deepEqual(await read(), empty);
  const status = await (await fetch(base + '/api/status')).json();
  assert.equal(status.running, false);
  assert.equal(status.lastRun.complete, false);
  assert.deepEqual(status.lastRun.results.map(r => r.ok), [false, true]);
  assert.equal(fs.readdirSync(targetDir).filter(name => name.endsWith('.ics')).length, 1);
});
