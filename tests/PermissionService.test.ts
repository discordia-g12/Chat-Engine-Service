import { describe, it, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert';
import { PermissionService } from '../src/services/PermissionService';
import { EventConsumer } from '../src/services/EventConsumer';

// El cache de `/access` (ADR-08) no debe pasar respuestas de un test a otro
beforeEach(() => PermissionService.clearAccessCache());

const ok = (body: unknown) => ({ status: 200, json: async () => body }) as Response;

describe('PermissionService', () => {
  let originalFetch: typeof globalThis.fetch;

  before(() => {
    originalFetch = globalThis.fetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
  });

  it('calls /access with the channel and user', async () => {
    let calledUrl = '';
    mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
      calledUrl = url.toString();
      return ok({ server_id: 'srv-1', can_send: true, muted_until: null });
    });

    await PermissionService.getChannelAccess('user 1', 'channel-1');
    assert.match(calledUrl, /\/internal\/channels\/channel-1\/access\?user_id=user\+1$/);
  });

  it('allows a user who can view and send (200, can_send true)', async () => {
    mock.method(globalThis, 'fetch', async () => ok({ server_id: 'srv-123', can_send: true, muted_until: null }));

    const result = await PermissionService.getChannelAccess('valid-user', 'channel-1');
    assert.deepStrictEqual(result, {
      allowed: true,
      serverId: 'srv-123',
      canSend: true,
      mutedUntil: undefined,
      canMentionEveryone: false,
      mentionableRoleIds: [],
      canManageMessages: false,
      canAddReactions: false,
      // Core anterior no manda boost_level ni premium: nivel 0 y sin Premium
      boostLevel: 0,
      premium: false,
    });
  });

  it('returns whether the user has Premium (200, premium true)', async () => {
    mock.method(globalThis, 'fetch', async () => ok({ server_id: 'srv-1', can_send: true, premium: true }));

    const result = await PermissionService.getChannelAccess('user-1', 'channel-1');
    assert.strictEqual(result.premium, true);
  });

  it('returns the server boost level (200, boost_level 2)', async () => {
    mock.method(globalThis, 'fetch', async () => ok({ server_id: 'srv-1', can_send: true, boost_level: 2 }));

    const result = await PermissionService.getChannelAccess('user-1', 'channel-1');
    assert.strictEqual(result.boostLevel, 2);
  });

  it('returns whether the user can add reactions (200, can_add_reactions true)', async () => {
    mock.method(globalThis, 'fetch', async () =>
      ok({ server_id: 'srv-1', can_send: true, can_add_reactions: true })
    );

    const result = await PermissionService.getChannelAccess('reactor', 'channel-1');
    assert.strictEqual(result.canAddReactions, true);
  });

  it('returns whether the user can manage messages (200, can_manage_messages true)', async () => {
    mock.method(globalThis, 'fetch', async () =>
      ok({ server_id: 'srv-1', can_send: true, can_manage_messages: true })
    );

    const result = await PermissionService.getChannelAccess('moderator', 'channel-1');
    assert.strictEqual(result.canManageMessages, true);
  });

  it('returns whether the user can mention @everyone and which roles', async () => {
    mock.method(globalThis, 'fetch', async () =>
      ok({ server_id: 'srv-1', can_send: true, can_mention_everyone: true, mentionable_role_ids: ['r1', 'r2'] })
    );

    const result = await PermissionService.getChannelAccess('user-1', 'channel-1');
    assert.strictEqual(result.canMentionEveryone, true);
    assert.deepStrictEqual(result.mentionableRoleIds, ['r1', 'r2']);
  });

  it('ignores the roles without MENTION_EVERYONE or with an unexpected shape', async () => {
    mock.method(globalThis, 'fetch', async () =>
      ok({ server_id: 'srv-1', can_send: true, can_mention_everyone: false, mentionable_role_ids: ['r1'] })
    );
    assert.deepStrictEqual((await PermissionService.getChannelAccess('user-1', 'channel-1')).mentionableRoleIds, []);

    mock.method(globalThis, 'fetch', async () =>
      ok({ server_id: 'srv-1', can_send: true, can_mention_everyone: true, mentionable_role_ids: [1] })
    );
    assert.deepStrictEqual((await PermissionService.getChannelAccess('user-1', 'channel-1')).mentionableRoleIds, []);
  });

  it('allows a muted user to view but not send, with the mute expiry', async () => {
    const expiry = '2030-01-01T00:00:00.000Z';
    mock.method(globalThis, 'fetch', async () => ok({ server_id: 'srv-1', can_send: false, muted_until: expiry }));

    const result = await PermissionService.getChannelAccess('muted-user', 'channel-1');
    assert.strictEqual(result.allowed, true);
    assert.strictEqual(result.canSend, false);
    assert.strictEqual(result.mutedUntil?.toISOString(), expiry);
  });

  it('ignores an invalid muted_until', async () => {
    mock.method(globalThis, 'fetch', async () => ok({ server_id: 'srv-1', can_send: false, muted_until: 'nope' }));

    const result = await PermissionService.getChannelAccess('muted-user', 'channel-1');
    assert.strictEqual(result.mutedUntil, undefined);
  });

  it('assumes the user cannot send when the body does not say so', async () => {
    mock.method(globalThis, 'fetch', async () => ({ status: 200, json: async () => { throw new Error('no body'); } }) as unknown as Response);

    const result = await PermissionService.getChannelAccess('user-1', 'channel-1');
    assert.strictEqual(result.allowed, true);
    assert.strictEqual(result.canSend, false);
    assert.strictEqual(result.serverId, undefined);
  });

  it('denies access for a user who cannot view the channel (403)', async () => {
    mock.method(globalThis, 'fetch', async () => ({ status: 403 }) as Response);

    const result = await PermissionService.getChannelAccess('banned-user', 'channel-1');
    assert.deepStrictEqual(result, { allowed: false, canSend: false, canMentionEveryone: false, mentionableRoleIds: [], canManageMessages: false, canAddReactions: false });
  });

  it('throws if the channel does not exist (404)', async () => {
    mock.method(globalThis, 'fetch', async () => ({ status: 404 }) as Response);

    await assert.rejects(PermissionService.getChannelAccess('user-1', 'non-existent-channel'), {
      message: 'Channel not found',
    });
  });

  it('throws if Core returns an unexpected status (500)', async () => {
    mock.method(globalThis, 'fetch', async () => ({ status: 500 }) as Response);

    await assert.rejects(PermissionService.getChannelAccess('user-1', 'channel-1'), {
      message: 'Failed to communicate with permission service',
    });
  });

  it('throws on network failure (e.g. ECONNREFUSED)', async () => {
    mock.method(globalThis, 'fetch', async () => {
      throw new Error('fetch failed');
    });

    await assert.rejects(PermissionService.getChannelAccess('user-1', 'channel-1'), {
      message: 'Failed to communicate with permission service',
    });
  });

  it('throws if userId is missing', async () => {
    await assert.rejects(PermissionService.getChannelAccess('', 'channel-1'), {
      message: 'User ID and Channel ID are required to check permissions',
    });
  });

  it('throws if channelId is missing', async () => {
    await assert.rejects(PermissionService.getChannelAccess('user-1', ''), {
      message: 'User ID and Channel ID are required to check permissions',
    });
  });

  describe('getVisibleChannels', () => {
    it('calls /visible-channels and returns the channel ids and the user roles', async () => {
      let calledUrl = '';
      mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
        calledUrl = url.toString();
        return ok({ channel_ids: ['c1', 'c2'], role_ids: ['r1'] });
      });

      assert.deepStrictEqual(await PermissionService.getVisibleChannels('user 1'), {
        channelIds: ['c1', 'c2'],
        roleIds: ['r1'],
      });
      assert.match(calledUrl, /\/internal\/users\/user%201\/visible-channels$/);
    });

    it('filters by server when serverId is given (message search)', async () => {
      let calledUrl = '';
      mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
        calledUrl = url.toString();
        return ok({ channel_ids: ['c1'], role_ids: [] });
      });

      await PermissionService.getVisibleChannels('user-1', 'srv-1');
      assert.match(calledUrl, /\/internal\/users\/user-1\/visible-channels\?server_id=srv-1$/);
    });

    it('takes the roles as empty when Core does not send them (before #46)', async () => {
      mock.method(globalThis, 'fetch', async () => ok({ channel_ids: ['c1'] }));
      assert.deepStrictEqual(await PermissionService.getVisibleChannels('user-1'), { channelIds: ['c1'], roleIds: [] });

      mock.method(globalThis, 'fetch', async () => ok({ channel_ids: ['c1'], role_ids: 'r1' }));
      assert.deepStrictEqual(await PermissionService.getVisibleChannels('user-1'), { channelIds: ['c1'], roleIds: [] });
    });

    it('fails as unavailable when Core cannot be reached', async () => {
      mock.method(globalThis, 'fetch', async () => {
        throw new Error('fetch failed');
      });

      await assert.rejects(PermissionService.getVisibleChannels('user-1'), { name: 'UpstreamUnavailableError' });
    });

    it('fails as unavailable on an unexpected status or body', async () => {
      mock.method(globalThis, 'fetch', async () => ({ status: 500 }) as Response);
      await assert.rejects(PermissionService.getVisibleChannels('user-1'), { name: 'UpstreamUnavailableError' });

      mock.method(globalThis, 'fetch', async () => ok({ channel_ids: [1, 2] }));
      await assert.rejects(PermissionService.getVisibleChannels('user-1'), { name: 'UpstreamUnavailableError' });

      mock.method(globalThis, 'fetch', async () => ({ status: 200, json: async () => { throw new Error('no body'); } }) as unknown as Response);
      await assert.rejects(PermissionService.getVisibleChannels('user-1'), { name: 'UpstreamUnavailableError' });
    });

    it('requires a user id', async () => {
      await assert.rejects(PermissionService.getVisibleChannels(''), /User ID is required/);
    });
  });

  describe('getServerMemberIds', () => {
    it('calls /member-ids and returns the user ids', async () => {
      let calledUrl = '';
      mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
        calledUrl = url.toString();
        return ok({ server_id: 'srv 1', user_ids: ['u1', 'u2'] });
      });

      assert.deepStrictEqual(await PermissionService.getServerMemberIds('srv 1'), ['u1', 'u2']);
      assert.match(calledUrl, /\/internal\/servers\/srv%201\/member-ids$/);
    });

    it('throws NotFoundError if the server does not exist (404)', async () => {
      mock.method(globalThis, 'fetch', async () => ({ status: 404 }) as Response);
      await assert.rejects(PermissionService.getServerMemberIds('srv-1'), { name: 'NotFoundError' });
    });

    it('fails as unavailable when Core cannot be reached', async () => {
      mock.method(globalThis, 'fetch', async () => {
        throw new Error('fetch failed');
      });
      await assert.rejects(PermissionService.getServerMemberIds('srv-1'), { name: 'UpstreamUnavailableError' });
    });

    it('fails as unavailable on an unexpected status or body', async () => {
      mock.method(globalThis, 'fetch', async () => ({ status: 500 }) as Response);
      await assert.rejects(PermissionService.getServerMemberIds('srv-1'), { name: 'UpstreamUnavailableError' });

      mock.method(globalThis, 'fetch', async () => ok({ user_ids: [1] }));
      await assert.rejects(PermissionService.getServerMemberIds('srv-1'), { name: 'UpstreamUnavailableError' });

      mock.method(globalThis, 'fetch', async () => ({ status: 200, json: async () => { throw new Error('no body'); } }) as unknown as Response);
      await assert.rejects(PermissionService.getServerMemberIds('srv-1'), { name: 'UpstreamUnavailableError' });
    });

    it('requires a server id', async () => {
      await assert.rejects(PermissionService.getServerMemberIds(''), /Server ID is required/);
    });
  });

  describe('checkMessage (custom emojis)', () => {
    it('returns the emojis Core resolved for an allowed message', async () => {
      mock.method(globalThis, 'fetch', async () =>
        ok({
          allowed: true,
          reason: null,
          emojis: [
            { id: 'e1', name: 'pelota', image_url: 'https://cdn/p.webp', animated: false },
            { id: 'e2', name: 'gol', image_url: 'https://cdn/g.webp', animated: true },
          ],
        })
      );
      assert.deepStrictEqual(await PermissionService.checkMessage('channel-1', '<:pelota:e1>'), {
        reason: null,
        emojis: [
          { id: 'e1', name: 'pelota', imageUrl: 'https://cdn/p.webp', animated: false },
          { id: 'e2', name: 'gol', imageUrl: 'https://cdn/g.webp', animated: true },
        ],
      });
    });

    it('takes a Core without `emojis` (or with malformed ones) as an empty list', async () => {
      mock.method(globalThis, 'fetch', async () => ok({ allowed: true, reason: null }));
      assert.deepStrictEqual((await PermissionService.checkMessage('channel-1', 'hola')).emojis, []);
      mock.restoreAll();
      mock.method(globalThis, 'fetch', async () => ok({ allowed: true, emojis: [{ id: 1 }, null, 'x'] }));
      assert.deepStrictEqual((await PermissionService.checkMessage('channel-1', 'hola')).emojis, []);
    });

    it('sends the author so Core applies the Premium emoji rules', async () => {
      let sent: unknown;
      mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
        sent = JSON.parse(String(init?.body));
        return ok({ allowed: true, reason: null, emojis: [] });
      });

      await PermissionService.checkMessage('channel-1', '<:gol:e2>', 'user-1');
      assert.deepStrictEqual(sent, { content: '<:gol:e2>', user_id: 'user-1' });
    });

    it('returns the reason and no emojis when the message is rejected', async () => {
      mock.method(globalThis, 'fetch', async () =>
        ok({ allowed: false, reason: 'usa un emoji que no está disponible', emojis: [{ id: 'e1', name: 'a', image_url: 'u' }] })
      );
      assert.deepStrictEqual(await PermissionService.checkMessage('channel-1', '<:a:e1>'), {
        reason: 'usa un emoji que no está disponible',
        emojis: [],
      });
    });
  });

  describe('getChannelEmoji', () => {
    const forbidden = (body: unknown) => ({ status: 403, json: async () => body }) as Response;

    it('asks for the emoji as the user who reacts', async () => {
      let calledUrl = '';
      mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
        calledUrl = url.toString();
        return ok({ id: 'e1', name: 'gol', image_url: 'https://cdn/g.webp', animated: true });
      });

      const emoji = await PermissionService.getChannelEmoji('channel-1', 'e1', 'user 1');
      assert.match(calledUrl, /\/internal\/channels\/channel-1\/emojis\/e1\?user_id=user\+1$/);
      assert.deepStrictEqual(emoji, { id: 'e1', name: 'gol', imageUrl: 'https://cdn/g.webp', animated: true });
    });

    it('an emoji that needs Premium is a 403 with code PREMIUM_REQUIRED', async () => {
      mock.method(globalThis, 'fetch', async () =>
        forbidden({ type: 'https://discordia.app/problems/premium-required', status: 403 })
      );
      await assert.rejects(PermissionService.getChannelEmoji('channel-1', 'e1', 'user-1'), {
        name: 'ForbiddenError',
        code: 'PREMIUM_REQUIRED',
      });
    });

    it('any other 403 is the suspended server', async () => {
      mock.method(globalThis, 'fetch', async () =>
        forbidden({ type: 'https://discordia.app/problems/server-suspended', status: 403 })
      );
      await assert.rejects(PermissionService.getChannelEmoji('channel-1', 'e1', 'user-1'), {
        name: 'ForbiddenError',
        message: 'Server is suspended',
      });
    });
  });

  describe('isPremium', () => {
    it('reads /internal/users/{id}/premium', async () => {
      let calledUrl = '';
      mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
        calledUrl = url.toString();
        return ok({ user_id: 'user-1', premium: true, premium_until: '2099-01-01T00:00:00.000Z' });
      });
      assert.strictEqual(await PermissionService.isPremium('user-1'), true);
      assert.match(calledUrl, /\/internal\/users\/user-1\/premium$/);
    });

    it('without Premium, or if Core does not answer, is false (the upload is limited, not rejected)', async () => {
      mock.method(globalThis, 'fetch', async () => ok({ premium: false }));
      assert.strictEqual(await PermissionService.isPremium('user-1'), false);
      mock.restoreAll();
      mock.method(globalThis, 'fetch', async () => ({ status: 500 }) as Response);
      assert.strictEqual(await PermissionService.isPremium('user-1'), false);
      mock.restoreAll();
      mock.method(globalThis, 'fetch', async () => {
        throw new Error('ECONNREFUSED');
      });
      assert.strictEqual(await PermissionService.isPremium('user-1'), false);
    });
  });

  describe('checkMessageContent', () => {
    it('posts the text to /check-message of the channel', async () => {
      let calledUrl = '';
      let init: RequestInit | undefined;
      mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
        calledUrl = url.toString();
        init = options;
        return ok({ allowed: true, reason: null });
      });

      await PermissionService.checkMessageContent('channel 1', 'hola');
      assert.match(calledUrl, /\/internal\/channels\/channel%201\/check-message$/);
      assert.strictEqual(init?.method, 'POST');
      assert.deepStrictEqual(JSON.parse(String(init?.body)), { content: 'hola' });
    });

    it('returns null when the message is allowed', async () => {
      mock.method(globalThis, 'fetch', async () => ok({ allowed: true, reason: null }));
      assert.strictEqual(await PermissionService.checkMessageContent('channel-1', 'hola'), null);
    });

    it('returns the reason when the message has banned words', async () => {
      mock.method(globalThis, 'fetch', async () => ok({ allowed: false, reason: 'Tu mensaje no se envió' }));
      assert.strictEqual(await PermissionService.checkMessageContent('channel-1', 'mala'), 'Tu mensaje no se envió');
    });

    it('uses a default reason if Core does not send one', async () => {
      mock.method(globalThis, 'fetch', async () => ok({ allowed: false }));
      assert.strictEqual(await PermissionService.checkMessageContent('channel-1', 'mala'), 'Message contains banned words');
    });

    it('fails with NotFoundError if the channel does not exist (404)', async () => {
      mock.method(globalThis, 'fetch', async () => ({ status: 404 }) as Response);
      await assert.rejects(PermissionService.checkMessageContent('channel-1', 'hola'), { name: 'NotFoundError' });
    });

    it('fails with ForbiddenError if the server is suspended (403)', async () => {
      mock.method(globalThis, 'fetch', async () => ({ status: 403 }) as Response);
      await assert.rejects(PermissionService.checkMessageContent('channel-1', 'hola'), { name: 'ForbiddenError' });
    });

    it('fails as unavailable if Core is down', async () => {
      mock.method(globalThis, 'fetch', async () => {
        throw new Error('fetch failed');
      });
      await assert.rejects(PermissionService.checkMessageContent('channel-1', 'hola'), { name: 'UpstreamUnavailableError' });
    });

    it('fails as unavailable on an unexpected status or body', async () => {
      mock.method(globalThis, 'fetch', async () => ({ status: 500 }) as Response);
      await assert.rejects(PermissionService.checkMessageContent('channel-1', 'hola'), { name: 'UpstreamUnavailableError' });

      mock.method(globalThis, 'fetch', async () => ok({ allowed: 'yes' }));
      await assert.rejects(PermissionService.checkMessageContent('channel-1', 'hola'), { name: 'UpstreamUnavailableError' });

      mock.method(globalThis, 'fetch', async () => ({ status: 200, json: async () => { throw new Error('no body'); } }) as unknown as Response);
      await assert.rejects(PermissionService.checkMessageContent('channel-1', 'hola'), { name: 'UpstreamUnavailableError' });
    });

    it('requires a channel id', async () => {
      await assert.rejects(PermissionService.checkMessageContent('', 'hola'), /Channel ID is required/);
    });
  });
});

describe('PermissionService access cache (ADR-08)', () => {
  let originalFetch: typeof globalThis.fetch;
  let calls = 0;

  before(() => {
    originalFetch = globalThis.fetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
  });

  const answer = (respond: () => Promise<Response>) => {
    calls = 0;
    mock.method(globalThis, 'fetch', async () => {
      calls++;
      return respond();
    });
  };

  it('reuses the answer for the same user and channel, not for another one', async () => {
    answer(async () => ok({ server_id: 'srv-1', can_send: true }));

    await PermissionService.getChannelAccess('u1', 'c1');
    const again = await PermissionService.getChannelAccess('u1', 'c1');
    await PermissionService.getChannelAccess('u2', 'c1');

    assert.strictEqual(again.canSend, true);
    assert.strictEqual(calls, 2);
  });

  it('shares one request between simultaneous calls', async () => {
    answer(async () => ok({ server_id: 'srv-1', can_send: true }));

    await Promise.all(Array.from({ length: 50 }, () => PermissionService.getChannelAccess('u1', 'c1')));
    assert.strictEqual(calls, 1);
  });

  it('caches a 403 (no access) too', async () => {
    answer(async () => ({ status: 403, json: async () => ({}) }) as Response);

    await PermissionService.getChannelAccess('u1', 'c1');
    const again = await PermissionService.getChannelAccess('u1', 'c1');
    assert.strictEqual(again.allowed, false);
    assert.strictEqual(calls, 1);
  });

  it('does not cache errors: the next call asks again', async () => {
    answer(async () => ({ status: 500, json: async () => ({}) }) as Response);

    await assert.rejects(PermissionService.getChannelAccess('u1', 'c1'));
    await assert.rejects(PermissionService.getChannelAccess('u1', 'c1'));
    assert.strictEqual(calls, 2);
  });

  it('asks again once the mute is over', async () => {
    const mutedUntil = new Date(Date.now() + 20).toISOString();
    answer(async () => ok({ server_id: 'srv-1', can_send: false, muted_until: mutedUntil }));

    await PermissionService.getChannelAccess('u1', 'c1');
    await new Promise((resolve) => setTimeout(resolve, 40));
    await PermissionService.getChannelAccess('u1', 'c1');
    assert.strictEqual(calls, 2);
  });

  it('a permission event from RabbitMQ empties it', async () => {
    answer(async () => ok({ server_id: 'srv-1', can_send: true }));

    await PermissionService.getChannelAccess('u1', 'c1');
    await EventConsumer.handleEvent('member.banned', { user_id: 'u1', server_id: 'srv-1' });
    await PermissionService.getChannelAccess('u1', 'c1');
    assert.strictEqual(calls, 2);
  });

  it('asks again after clearAccessCache (a permission event arrived)', async () => {
    answer(async () => ok({ server_id: 'srv-1', can_send: true }));

    await PermissionService.getChannelAccess('u1', 'c1');
    PermissionService.clearAccessCache();
    await PermissionService.getChannelAccess('u1', 'c1');
    assert.strictEqual(calls, 2);
  });
});
