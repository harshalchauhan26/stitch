// One service is the app AND the API (render.yaml): the API serves the built app (frontend/dist) next to /api.
// A throwaway folder stands in for frontend/dist, so this needs no build. The app is picked with FRONTEND_DIR.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

let server, url, dir;
const get = async (p, opts) => { const r = await fetch(url + p, opts); return { status: r.status, type: r.headers.get('content-type') ?? '', cache: r.headers.get('cache-control') ?? '', text: await r.text() }; };

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-web-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.mkdirSync(path.join(dir, 'landing'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Stitch app</title>');
  fs.writeFileSync(path.join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
  fs.writeFileSync(path.join(dir, 'landing', 'index.html'), '<!doctype html><title>Landing</title>');
  server = createApp(loadConfig({ FRONTEND_DIR: dir, WEBHOOK_WORKER: 'off' })).listen(0);
  await new Promise((ok) => server.once('listening', ok));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((ok) => server.close(ok)); fs.rmSync(dir, { recursive: true, force: true }); });

test('the address itself and any page address give the app, so a refresh on /leads or /chats/123 works', async () => {
  for (const p of ['/', '/leads', '/chats/6b0fe5c7058e8b0b', '/settings/brands']) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.match(r.text, /Stitch app/, p);
  }
});

test('the landing page is its own page, and hashed files cache for a year', async () => {
  assert.match((await get('/landing/')).text, /Landing/);
  const a = await get('/assets/app-abc123.js');
  assert.equal(a.status, 200);
  assert.match(a.cache, /max-age=31536000/);
  assert.match(a.cache, /immutable/);
});

test('/api is still the API: health answers JSON, an unknown API address is a JSON error (401 before login) and never the app', async () => {
  const h = await get('/api/health');
  assert.match(h.type, /application\/json/);
  const nope = await get('/api/no-such-thing');
  assert.ok([401, 404].includes(nope.status), `status ${nope.status}`);       // the login check runs before the 404
  assert.match(nope.type, /application\/json/);
  assert.doesNotMatch(nope.text, /Stitch app/);
});

test('only page loads get the app: a POST to a page address is not answered with it', async () => {
  const r = await get('/leads', { method: 'POST' });
  assert.notEqual(r.status, 200);
});

test('with no built app (development, tests) nothing changes: pages are 404 and the API works', async () => {
  const bare = createApp(loadConfig({ FRONTEND_DIR: path.join(dir, 'does-not-exist'), WEBHOOK_WORKER: 'off' })).listen(0);
  await new Promise((ok) => bare.once('listening', ok));
  const r = await fetch(`http://127.0.0.1:${bare.address().port}/leads`);
  assert.equal(r.status, 404);
  await new Promise((ok) => bare.close(ok));
});
