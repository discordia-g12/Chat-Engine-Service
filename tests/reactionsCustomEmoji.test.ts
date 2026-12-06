import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { FastifyInstance } from 'fastify';
import { MongoMemoryServer } from 'mongodb-memory-server';
import buildApp from '../src/app';
import { connectDB, disconnectDB } from '../src/config/db';
import { Message } from '../src/models/Message';
import { Conversation } from '../src/models/Conversation';

const EMOJI_ID = '11111111-1111-4111-8111-111111111111';
const DELETED_ID = '22222222-2222-4222-8222-222222222222';
const SUSPENDED_ID = '33333333-3333-4333-8333-333333333333';
const BROKEN_ID = '44444444-4444-4444-8444-444444444444';

describe('Reactions with custom emojis (PUT /channels/:channelId/messages/:messageId/reactions)', () => {
  let app: FastifyInstance;
  let mongoServer: MongoMemoryServer;
  let originalFetch: typeof globalThis.fetch;
  let emojiLookups: string[] = [];
  const channelId = 'channel-custom-emoji-test';

  before(async () => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: string | URL | Request) => {
      const urlStr = url.toString();
      if (urlStr.includes('/emojis/')) {
        emojiLookups.push(urlStr);
        // Chat manda el usuario que reacciona (?user_id=): el emoji es lo de antes del query
        const emojiUrl = urlStr.split('?')[0];
        if (emojiUrl.endsWith(EMOJI_ID)) {
          return {
            status: 200,
            json: async () => ({ id: EMOJI_ID, name: 'pelota', image_url: 'https://cdn/pelota.webp', animated: true }),
          } as Response;
        }
        if (emojiUrl.endsWith(SUSPENDED_ID)) return { status: 403 } as Response;
        if (emojiUrl.endsWith(BROKEN_ID)) return { status: 500 } as Response;
        return { status: 404 } as Response;
      }
      if (urlStr.includes('/internal/users/')) {
        const userId = urlStr.split('/internal/users/')[1].split('/')[0];
        return { status: 200, json: async () => ({ user_id: userId, suspended: false }) } as Response;
      }
      return {
        status: 200,
        json: async () => ({
          server_id: 'srv-1',
          can_send: true,
          muted_until: null,
          can_mention_everyone: false,
          mentionable_role_ids: [],
          can_manage_messages: false,
          can_add_reactions: !urlStr.includes('no-react-user'),
        }),
      } as Response;
    };

    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    await connectDB();
    app = buildApp();
    await app.listen({ port: 0 });
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    await app.close();
    await disconnectDB();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Message.deleteMany({});
    await Conversation.deleteMany({});
    emojiLookups = [];
  });

  const react = (messageId: string, userId: string, payload: Record<string, unknown>, channel = channelId) =>
    app.inject({
      method: 'PUT',
      url: `/channels/${channel}/messages/${messageId}/reactions`,
      headers: { 'x-user-id': userId },
      payload,
    });

  it('adds a reaction with a server emoji and keeps a copy of its data', async () => {
    const msg = await Message.create({ content: 'hola', authorId: 'author-1', channelId });

    const res = await react(msg._id.toString(), 'user-1', { emojiId: EMOJI_ID });

    assert.strictEqual(res.statusCode, 200);
    const [reaction] = res.json().reactions;
    assert.deepStrictEqual(reaction, {
      emoji: ':pelota:',
      count: 1,
      users: ['user-1'],
      emojiId: EMOJI_ID,
      imageUrl: 'https://cdn/pelota.webp',
      animated: true,
    });
    const saved = await Message.findById(msg._id);
    assert.strictEqual(saved?.reactions?.[0]?.emojiImageUrl, 'https://cdn/pelota.webp');
  });

  it('groups by emoji id: a second user adds to the same reaction', async () => {
    const msg = await Message.create({ content: 'hola', authorId: 'author-1', channelId });
    await react(msg._id.toString(), 'user-1', { emojiId: EMOJI_ID });

    const res = await react(msg._id.toString(), 'user-2', { emojiId: EMOJI_ID });

    const reactions = res.json().reactions;
    assert.strictEqual(reactions.length, 1);
    assert.strictEqual(reactions[0].count, 2);
    assert.strictEqual(reactions[0].imageUrl, 'https://cdn/pelota.webp');
  });

  it('does not mix a custom emoji with a unicode reaction that has the same text', async () => {
    const msg = await Message.create({
      content: 'hola',
      authorId: 'author-1',
      channelId,
      reactions: [{ emoji: ':pelota:', count: 1, users: ['user-9'] }],
    });

    const res = await react(msg._id.toString(), 'user-1', { emojiId: EMOJI_ID });

    assert.strictEqual(res.json().reactions.length, 2);
  });

  it('removes the own reaction without asking Core, even if the emoji was deleted', async () => {
    const msg = await Message.create({
      content: 'hola',
      authorId: 'author-1',
      channelId,
      reactions: [
        { emoji: ':vieja:', count: 2, users: ['user-1', 'user-2'], emojiId: DELETED_ID, emojiImageUrl: 'https://cdn/v.webp' },
      ],
    });

    const res = await react(msg._id.toString(), 'user-1', { emojiId: DELETED_ID });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json().reactions[0].users, ['user-2']);
    assert.strictEqual(res.json().reactions[0].imageUrl, 'https://cdn/v.webp');
    assert.strictEqual(emojiLookups.length, 0);
  });

  it('rejects adding to a reaction whose emoji was deleted (404) but keeps it in history', async () => {
    const msg = await Message.create({
      content: 'hola',
      authorId: 'author-1',
      channelId,
      reactions: [{ emoji: ':vieja:', count: 1, users: ['user-2'], emojiId: DELETED_ID, emojiImageUrl: 'https://cdn/v.webp' }],
    });

    const res = await react(msg._id.toString(), 'user-1', { emojiId: DELETED_ID });

    assert.strictEqual(res.statusCode, 404);
    const saved = await Message.findById(msg._id);
    assert.deepStrictEqual(saved?.reactions?.[0]?.users, ['user-2']);
  });

  it('rejects an unknown or foreign emoji (404)', async () => {
    const msg = await Message.create({ content: 'hola', authorId: 'author-1', channelId });

    const res = await react(msg._id.toString(), 'user-1', { emojiId: DELETED_ID });

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual((await Message.findById(msg._id))?.reactions?.length ?? 0, 0);
  });

  it('rejects a suspended server (403) and a Core failure (503)', async () => {
    const msg = await Message.create({ content: 'hola', authorId: 'author-1', channelId });

    assert.strictEqual((await react(msg._id.toString(), 'user-1', { emojiId: SUSPENDED_ID })).statusCode, 403);
    assert.strictEqual((await react(msg._id.toString(), 'user-1', { emojiId: BROKEN_ID })).statusCode, 503);
  });

  it('rejects a malformed emojiId (400) without calling Core', async () => {
    const msg = await Message.create({ content: 'hola', authorId: 'author-1', channelId });

    const res = await react(msg._id.toString(), 'user-1', { emojiId: 'no-es-un-uuid' });

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(emojiLookups.length, 0);
  });

  it('requires ADD_REACTIONS to react with a custom emoji (403)', async () => {
    const msg = await Message.create({ content: 'hola', authorId: 'author-1', channelId });

    const res = await react(msg._id.toString(), 'no-react-user', { emojiId: EMOJI_ID });

    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(emojiLookups.length, 0);
  });

  it('does not allow custom emojis in direct messages (400)', async () => {
    const conv = await Conversation.create({
      participantKey: 'dm-a:dm-b',
      participantIds: ['dm-a', 'dm-b'],
      status: 'accepted',
      requestedBy: 'dm-a',
      lastMessagePreview: 'hola',
      lastMessageAt: new Date(),
    });
    const dmChannelId = `dm-${conv._id.toString()}`;
    const msg = await Message.create({ content: 'hola', authorId: 'dm-a', channelId: dmChannelId });

    const res = await react(msg._id.toString(), 'dm-a', { emojiId: EMOJI_ID }, dmChannelId);

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(emojiLookups.length, 0);
  });

  it('still requires an emoji when no emojiId is sent (400)', async () => {
    const msg = await Message.create({ content: 'hola', authorId: 'author-1', channelId });

    assert.strictEqual((await react(msg._id.toString(), 'user-1', {})).statusCode, 400);
  });
});
