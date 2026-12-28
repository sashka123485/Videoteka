const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Writable } = require('stream');
const express = require('express');

process.env.ADMIN_TG_IDS = '111';
const resolve = p => require.resolve(path.join('..', 'src', p));
const inserted = [];
const received = [];

// Подмена MEGA, БД и Telegram
require.cache[resolve('mega.js')] = { id: 'mega', filename: resolve('mega.js'), loaded: true, exports: {
  isAccountConfigured: () => true,
  getFreeSpace: async () => 1e12,
  invalidateSpaceCache() {},
  async openUpload(name, size) {
    let done; const complete = new Promise(r => { done = r; });
    const stream = new Writable({
      write(chunk, _e, cb) { received.push(chunk); cb(); },
      final(cb) { done({ nodeId: 'NODE1', name, size }); cb(); }
    });
    return { stream, complete };
  }
} };
require.cache[resolve('db.js')] = { id: 'db', filename: resolve('db.js'), loaded: true, exports: {
  requirePool: () => ({ query: async (sql, params) => { if (/INSERT INTO videos/.test(sql)) inserted.push(params); return { rows: [{ id: 7, title: params?.[2], status: params?.[10] }], rowCount: 1 }; } })
} };
require.cache[resolve('telegram.js')] = { id: 'tg', filename: resolve('telegram.js'), loaded: true, exports: { telegramCall: async () => ({}) } };

const factory = require('../src/routes/uploads');

async function boot(telegramId) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => { req.user = { id: 5, telegram_id: telegramId }; next(); });
  const asPositiveInt = v => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
  app.use('/u', factory({ ensureCategory: async () => {}, asPositiveInt, normalizeHttpsUrl: v => v }));
  app.use((e, _req, res, _next) => res.status(e.status || 500).json({ ok: false, error: e.message, received: e.received }));
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  return { base: `http://127.0.0.1:${server.address().port}/u`, close: () => server.close() };
}
const json = (r) => r.json();
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('chunked upload: resume, duplicate chunk, bad offset, finish', async () => {
  const { base, close } = await boot('111');
  const meta = { title: 'Тест', filename: 'a.mp4', size: 10, fingerprint: 'a|10|1', mode: 'admin', duration_seconds: 12 };
  const init = await json(await post(`${base}/init`, meta));
  assert.equal(init.ok, true); assert.equal(init.received, 0);

  const put = (offset, bytes) => fetch(`${base}/${init.uploadId}/chunk?offset=${offset}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from(bytes) });
  assert.equal((await json(await put(0, [1, 2, 3, 4]))).received, 4);
  assert.equal((await json(await put(0, [1, 2, 3, 4]))).received, 4, 'повтор принятого куска идемпотентен');
  const bad = await put(8, [9, 9]); assert.equal(bad.status, 409); assert.equal((await bad.json()).received, 4);

  const resumed = await json(await post(`${base}/init`, meta));
  assert.equal(resumed.resumed, true); assert.equal(resumed.uploadId, init.uploadId); assert.equal(resumed.received, 4);

  const early = await post(`${base}/${init.uploadId}/finish`, {}); assert.equal(early.status, 409);
  assert.equal((await json(await put(4, [5, 6, 7, 8, 9, 10]))).received, 10);
  const fin = await post(`${base}/${init.uploadId}/finish`, {});
  assert.equal(fin.status, 201);
  assert.equal(Buffer.concat(received).length, 10);
  assert.equal(inserted.at(-1)[10], 'published');
  close();
});

test('regular user cannot use admin mode and uploads go to moderation', async () => {
  const { base, close } = await boot('222');
  const denied = await post(`${base}/init`, { title: 'x', filename: 'a.mp4', size: 5, mode: 'admin' });
  assert.equal(denied.status, 403);
  const bad = await post(`${base}/init`, { title: 'x', filename: 'a.exe', size: 5 });
  assert.equal(bad.status, 400);
  const ok = await json(await post(`${base}/init`, { title: 'x', filename: 'a.mp4', size: 3, fingerprint: 'z' }));
  await fetch(`${base}/${ok.uploadId}/chunk?offset=0`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from([1, 2, 3]) });
  assert.equal((await post(`${base}/${ok.uploadId}/finish`, {})).status, 201);
  assert.equal(inserted.at(-1)[10], 'pending');
  close();
});
