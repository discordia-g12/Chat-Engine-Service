import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert';
import { ChatService } from '../src/services/ChatService';
import { PermissionService } from '../src/services/PermissionService';

// Estos casos cortan antes de guardar: no necesitan MongoDB. El camino feliz (se guarda) lo cubren
// los demás tests de ChatService.sendMessage.
const ACCESS = {
  allowed: true,
  serverId: 'srv-1',
  canSend: true,
  canMentionEveryone: false,
  mentionableRoleIds: [],
  canManageMessages: false,
  canAddReactions: false,
};

describe('banned words in ChatService.sendMessage', () => {
  let checkCalls: Array<[string, string]>;

  before(() => {
    checkCalls = [];
    mock.method(PermissionService, 'getChannelAccess', async () => ACCESS);
  });

  after(() => {
    mock.restoreAll();
  });

  it('does not publish a message with banned words and tells the author why', async () => {
    mock.method(PermissionService, 'checkMessage', async (channelId: string, content: string) => {
      checkCalls.push([channelId, content]);
      return { reason: 'Tu mensaje no se envió porque contiene palabras prohibidas en este servidor.', emojis: [] };
    });

    await assert.rejects(ChatService.sendMessage('user-1', 'channel-1', 'qué mala onda'), (error: Error & { code?: string; statusCode?: number }) => {
      assert.strictEqual(error.name, 'ForbiddenError');
      assert.strictEqual(error.statusCode, 403);
      assert.strictEqual(error.code, 'MESSAGE_BLOCKED');
      assert.match(error.message, /palabras prohibidas/);
      return true;
    });
    assert.deepStrictEqual(checkCalls, [['channel-1', 'qué mala onda']]);
  });

  it('does not publish if Core cannot check the message (same as with permissions)', async () => {
    mock.method(PermissionService, 'checkMessage', async () => {
      const { UpstreamUnavailableError } = await import('../src/errors');
      throw new UpstreamUnavailableError('Failed to communicate with permission service');
    });

    await assert.rejects(ChatService.sendMessage('user-1', 'channel-1', 'hola'), { name: 'UpstreamUnavailableError' });
  });

  it('checks replies too, because they go through sendMessage', async () => {
    mock.method(PermissionService, 'checkMessage', async () => ({ reason: 'bloqueado', emojis: [] }));
    await assert.rejects(
      ChatService.sendMessage('user-1', 'channel-1', 'mala', undefined, false, undefined, undefined, 'srv-1'),
      { name: 'ForbiddenError' }
    );
  });

  it('also checks when the caller passes skipCheck (the WebSocket, REST and thread paths do)', async () => {
    mock.method(PermissionService, 'checkMessage', async () => ({ reason: 'bloqueado', emojis: [] }));
    await assert.rejects(
      ChatService.sendMessage('user-1', 'channel-1', 'mala', undefined, true, undefined, undefined, 'srv-1'),
      (error: Error & { code?: string }) => error.name === 'ForbiddenError' && error.code === 'MESSAGE_BLOCKED'
    );
  });
});
