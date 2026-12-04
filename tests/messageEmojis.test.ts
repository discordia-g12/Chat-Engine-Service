import { describe, it, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db';
import { Message } from '../src/models/Message';
import { ChatService } from '../src/services/ChatService';
import { PermissionService } from '../src/services/PermissionService';

const PELOTA = { id: 'e1', name: 'pelota', imageUrl: 'https://cdn/pelota.webp', animated: false };
const GOL = { id: 'e2', name: 'gol', imageUrl: 'https://cdn/gol.webp', animated: true };

describe('custom emojis in messages', () => {
  let mongoServer: MongoMemoryServer;
  let checkResult: { reason: string | null; emojis: unknown[] };
  let checkCalls: Array<[string, string]>;

  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    await connectDB();
    mock.method(PermissionService, 'checkMessage', async (channelId: string, content: string) => {
      checkCalls.push([channelId, content]);
      return checkResult;
    });
  });

  after(async () => {
    mock.restoreAll();
    await disconnectDB();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Message.deleteMany({});
    checkResult = { reason: null, emojis: [] };
    checkCalls = [];
  });

  it('stores the emojis Core resolved and returns them in the payload', async () => {
    checkResult = { reason: null, emojis: [PELOTA, GOL] };

    const payload = await ChatService.sendMessage('user-1', 'chan-1', 'golazo <:pelota:e1> <a:gol:e2>', true);

    assert.deepStrictEqual(payload.emojis, [PELOTA, GOL]);
    const saved = await Message.findById(payload.id);
    assert.strictEqual(saved?.emojis?.length, 2);
    assert.strictEqual(saved?.emojis?.[1]?.animated, true);
  });

  it('does not add the field when the text has no custom emojis', async () => {
    const payload = await ChatService.sendMessage('user-1', 'chan-1', 'hola', true);

    assert.strictEqual('emojis' in payload, false);
    assert.strictEqual((await Message.findById(payload.id))?.emojis, undefined);
  });

  it('does not save a message that uses an unavailable emoji', async () => {
    checkResult = { reason: 'Tu mensaje no se envió porque usa un emoji que no está disponible', emojis: [] };

    await assert.rejects(
      ChatService.sendMessage('user-1', 'chan-1', '<:fantasma:zzz>', true),
      (error: Error & { code?: string }) => error.name === 'ForbiddenError' && error.code === 'MESSAGE_BLOCKED'
    );
    assert.strictEqual(await Message.countDocuments({}), 0);
  });

  it('keeps showing the emoji after it is deleted in the server (history keeps the copy)', async () => {
    checkResult = { reason: null, emojis: [PELOTA] };
    const sent = await ChatService.sendMessage('user-1', 'chan-1', '<:pelota:e1>', true);

    // Core ya no tiene el emoji: el historial no le pregunta, usa la copia guardada
    checkResult = { reason: 'ya no existe', emojis: [] };
    const history = await ChatService.getHistory('chan-1');

    assert.strictEqual(history.find((m) => m.id === sent.id)?.emojis?.[0]?.imageUrl, PELOTA.imageUrl);
  });

  it('editing re-checks the text and replaces the saved emojis', async () => {
    checkResult = { reason: null, emojis: [PELOTA] };
    const sent = await ChatService.sendMessage('user-1', 'chan-1', '<:pelota:e1>', true);

    checkResult = { reason: null, emojis: [GOL] };
    const edited = await ChatService.editMessage('user-1', 'chan-1', sent.id, 'ahora <a:gol:e2>');
    assert.deepStrictEqual(edited.emojis, [GOL]);

    checkResult = { reason: null, emojis: [] };
    const plain = await ChatService.editMessage('user-1', 'chan-1', sent.id, 'sin emojis');
    assert.strictEqual('emojis' in plain, false);
    assert.strictEqual((await Message.findById(sent.id))?.emojis, undefined);
  });

  it('editing cannot add an unavailable emoji', async () => {
    const sent = await ChatService.sendMessage('user-1', 'chan-1', 'hola', true);
    checkResult = { reason: 'no disponible', emojis: [] };

    await assert.rejects(ChatService.editMessage('user-1', 'chan-1', sent.id, '<:fantasma:zzz>'), {
      name: 'ForbiddenError',
    });
    assert.strictEqual((await Message.findById(sent.id))?.content, 'hola');
  });

  it('does not ask Core in direct messages (no server): the token stays plain text', async () => {
    const payload = await ChatService.sendMessage('user-1', 'dm-abc', '<:pelota:e1>', true);

    assert.strictEqual(checkCalls.length, 0);
    assert.strictEqual('emojis' in payload, false);
  });
});
