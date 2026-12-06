import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import buildApp from '../src/app';
import { connectDB, disconnectDB } from '../src/config/db';
import { Message } from '../src/models/Message';

describe('GET /internal/messages/:id (reportes)', () => {
  let app: FastifyInstance;
  let mongoServer: MongoMemoryServer;

  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    await connectDB();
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

  const get = (id: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url: `/internal/messages/${id}`, headers });

  it('devuelve el mensaje con su canal, autor y texto', async () => {
    const msg = await Message.create({
      channelId: 'ch-1',
      authorId: 'u1',
      content: 'sos un estafador',
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
    });

    const res = await get(String(msg._id));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json(), {
      id: String(msg._id),
      channelId: 'ch-1',
      threadId: null,
      authorId: 'u1',
      content: 'sos un estafador',
      attachmentCount: 0,
      isDeleted: false,
      isSystem: false,
      createdAt: '2026-12-01T10:00:00.000Z',
    });
  });

  it('una respuesta de hilo trae el mensaje raíz', async () => {
    const root = await Message.create({ channelId: 'ch-1', authorId: 'u1', content: 'raíz' });
    const reply = await Message.create({ channelId: 'ch-1', authorId: 'u2', content: 'respuesta', threadParentId: root._id });

    assert.strictEqual((await get(String(reply._id))).json().threadId, String(root._id));
  });

  it('un mensaje borrado viene marcado y sin texto', async () => {
    const msg = await Message.create({ channelId: 'ch-1', authorId: 'u1', content: '', isDeleted: true, deletedAt: new Date() });

    const body = (await get(String(msg._id))).json();

    assert.strictEqual(body.isDeleted, true);
    assert.strictEqual(body.content, '');
  });

  it('404 si no existe o el id no es válido', async () => {
    assert.strictEqual((await get(String(new Types.ObjectId()))).statusCode, 404);
    assert.strictEqual((await get('no-es-un-id')).statusCode, 404);
  });

  it('404 si llega por Kong', async () => {
    const msg = await Message.create({ channelId: 'ch-1', authorId: 'u1', content: 'hola' });
    assert.strictEqual((await get(String(msg._id), { 'x-user-id': 'u1' })).statusCode, 404);
  });
});
