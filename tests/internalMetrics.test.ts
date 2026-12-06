import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { FastifyInstance } from 'fastify';
import { MongoMemoryServer } from 'mongodb-memory-server';
import buildApp from '../src/app';
import { connectDB, disconnectDB } from '../src/config/db';
import { Message } from '../src/models/Message';

const FROM = '2026-11-01T00:00:00.000Z';
const TO = '2026-11-08T00:00:00.000Z';

describe('GET /internal/metrics/messages', () => {
  let app: FastifyInstance;
  let mongoServer: MongoMemoryServer;

  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    await connectDB();
    await Message.syncIndexes();
    app = buildApp();
    await app.ready();
  });

  after(async () => {
    await app.close();
    await disconnectDB();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Message.deleteMany({});
  });

  const post = (authorId: string, createdAt: string, extra: object = {}) =>
    Message.create({ channelId: 'general', authorId, content: 'hola', createdAt: new Date(createdAt), ...extra });

  const getMetrics = (query: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url: `/internal/metrics/messages${query}`, headers });

  it('cuenta mensajes de canales y DMs, borrados incluidos, y autores distintos en [from, to)', async () => {
    await post('u1', '2026-11-01T00:00:00.000Z'); // justo en `from`: entra
    await post('u1', '2026-11-03T10:00:00.000Z');
    await post('u2', '2026-11-04T10:00:00.000Z', { channelId: 'dm-0123456789abcdef01234567' });
    await post('u3', '2026-11-05T10:00:00.000Z', { isDeleted: true, deletedAt: new Date(), content: '' });
    await post('u4', '2026-10-31T23:59:59.999Z'); // antes del rango
    await post('u5', '2026-11-08T00:00:00.000Z'); // justo en `to`: no entra

    const res = await getMetrics(`?from=${FROM}&to=${TO}`);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json(), { from: FROM, to: TO, messages: 4, activeUsers: 3 });
  });

  it('normaliza las fechas a ISO en UTC', async () => {
    const res = await getMetrics('?from=2026-11-01&to=2026-11-01T03:00:00-03:00');

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json(), {
      from: '2026-11-01T00:00:00.000Z',
      to: '2026-11-01T06:00:00.000Z',
      messages: 0,
      activeUsers: 0,
    });
  });

  it('rango sin mensajes: 0 y 0', async () => {
    await post('u1', '2026-10-15T10:00:00.000Z');

    const res = await getMetrics(`?from=${FROM}&to=${TO}`);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json(), { from: FROM, to: TO, messages: 0, activeUsers: 0 });
  });

  it('usa el índice { createdAt, authorId }', async () => {
    const indexes = await Message.collection.indexes();
    assert.ok(indexes.some((i) => JSON.stringify(i.key) === JSON.stringify({ createdAt: 1, authorId: 1 })));
  });

  const invalid: [string, string][] = [
    ['falta from', `?to=${TO}`],
    ['falta to', `?from=${FROM}`],
    ['faltan los dos', ''],
    ['from vacío', `?from=&to=${TO}`],
    ['from no es fecha', `?from=ayer&to=${TO}`],
    ['to no es ISO 8601', `?from=${FROM}&to=1730419200000`],
    ['fecha imposible', `?from=2026-13-45&to=${TO}`],
    ['from repetido', `?from=${FROM}&from=${FROM}&to=${TO}`],
    ['from igual a to', `?from=${FROM}&to=${FROM}`],
    ['from posterior a to', `?from=${TO}&to=${FROM}`],
  ];

  for (const [name, query] of invalid) {
    it(`400 si ${name}`, async () => {
      const res = await getMetrics(query);

      assert.strictEqual(res.statusCode, 400);
      assert.match(res.headers['content-type'] as string, /application\/problem\+json/);
      const body = res.json();
      assert.strictEqual(body.status, 400);
      assert.strictEqual(body.title, 'Bad Request');
      assert.ok(body.detail);
    });
  }

  it('404 si llega por Kong (trae X-User-Id o X-Forwarded-Prefix)', async () => {
    for (const headers of [{ 'x-user-id': 'u1' }, { 'x-forwarded-prefix': '/api/v1/chat' }]) {
      const res = await getMetrics(`?from=${FROM}&to=${TO}`, headers);
      assert.strictEqual(res.statusCode, 404);
      assert.strictEqual(res.json().status, 404);
    }
  });

  it('POST /internal/metrics/messages filtra por channelIds y agrupa por día', async () => {
    await post('u1', '2026-11-01T10:00:00.000Z', { channelId: 'ch-a' });
    await post('u1', '2026-11-01T12:00:00.000Z', { channelId: 'ch-b' });
    await post('u2', '2026-11-03T10:00:00.000Z', { channelId: 'ch-a', isDeleted: true, content: '' });
    await post('u3', '2026-11-03T10:00:00.000Z', { channelId: 'ch-other-server' });
    await post('u4', '2026-11-03T10:00:00.000Z', { channelId: 'dm-123' });

    const res = await app.inject({
      method: 'POST',
      url: '/internal/metrics/messages',
      payload: { from: FROM, to: TO, channelIds: ['ch-a', 'ch-b'] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json(), {
      from: FROM,
      to: TO,
      messages: 3,
      activeUsers: 2,
      daily: [
        { date: '2026-11-01', messages: 2, activeUsers: 1 },
        { date: '2026-11-03', messages: 1, activeUsers: 1 },
      ],
    });

    const emptyRes = await app.inject({
      method: 'POST',
      url: '/internal/metrics/messages',
      payload: { from: FROM, to: TO, channelIds: [] },
    });
    assert.strictEqual(emptyRes.statusCode, 200);
    assert.deepStrictEqual(emptyRes.json(), { from: FROM, to: TO, messages: 0, activeUsers: 0, daily: [] });

    const invalidRes = await app.inject({
      method: 'POST',
      url: '/internal/metrics/messages',
      payload: { from: FROM, to: TO, channelIds: 'bad' },
    });
    assert.strictEqual(invalidRes.statusCode, 400);
  });
});

describe('GET /internal/metrics/users/:userId', () => {
  let app: FastifyInstance;
  let mongoServer: MongoMemoryServer;

  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    await connectDB();
    await Message.syncIndexes();
    app = buildApp();
    await app.ready();
  });

  after(async () => {
    await app.close();
    await disconnectDB();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Message.deleteMany({});
  });

  const post = (authorId: string, channelId: string, createdAt: string, extra: object = {}) =>
    Message.create({ channelId, authorId, content: 'hola', createdAt: new Date(createdAt), ...extra });

  const getUser = (userId: string, query: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url: `/internal/metrics/users/${userId}${query}`, headers });

  it('cuenta sus mensajes, borrados, canales y DMs en [from, to), y su último mensaje de cualquier fecha', async () => {
    await post('u1', 'ch-a', '2026-11-01T00:00:00.000Z');
    await post('u1', 'ch-a', '2026-11-02T10:00:00.000Z', { isDeleted: true, deletedAt: new Date(), content: '' });
    await post('u1', 'ch-b', '2026-11-03T10:00:00.000Z');
    await post('u1', 'dm-0123456789abcdef01234567', '2026-11-04T10:00:00.000Z');
    await post('u1', 'ch-c', '2026-11-08T00:00:00.000Z'); // justo en `to`: no entra, pero es el último
    await post('u2', 'ch-a', '2026-11-05T10:00:00.000Z'); // otro autor
    await post('u1', 'ch-a', '2026-11-06T10:00:00.000Z', { systemEvent: 'member_join', content: '' });

    const res = await getUser('u1', `?from=${FROM}&to=${TO}`);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json(), {
      userId: 'u1',
      from: FROM,
      to: TO,
      messages: 4,
      deletedMessages: 1,
      channels: 2,
      directMessages: 1,
      lastMessageAt: '2026-11-08T00:00:00.000Z',
    });
  });

  it('usuario que nunca escribió: todo en 0 y lastMessageAt null', async () => {
    const res = await getUser('nadie', `?from=${FROM}&to=${TO}`);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json(), {
      userId: 'nadie',
      from: FROM,
      to: TO,
      messages: 0,
      deletedMessages: 0,
      channels: 0,
      directMessages: 0,
      lastMessageAt: null,
    });
  });

  it('400 con fechas inválidas o from >= to', async () => {
    assert.strictEqual((await getUser('u1', `?to=${TO}`)).statusCode, 400);
    assert.strictEqual((await getUser('u1', `?from=${TO}&to=${FROM}`)).statusCode, 400);
  });

  it('404 si llega por Kong', async () => {
    const res = await getUser('u1', `?from=${FROM}&to=${TO}`, { 'x-user-id': 'u1' });
    assert.strictEqual(res.statusCode, 404);
  });

  it('usa el índice { authorId, createdAt }', async () => {
    const indexes = await Message.collection.indexes();
    assert.ok(indexes.some((i) => JSON.stringify(i.key) === JSON.stringify({ authorId: 1, createdAt: -1 })));
  });
});
