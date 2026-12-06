import { ForbiddenError, NotFoundError, UpstreamUnavailableError } from '../errors';

export interface ChannelAccessResult {
  /** Puede ver el canal: abrir el WebSocket y leer el historial. */
  allowed: boolean;
  serverId?: string;
  /** Puede escribir (SEND_MESSAGES y sin mute vigente). Siempre false si `allowed` es false. */
  canSend: boolean;
  /** Cuándo vence el mute, si es lo único que le impide escribir. */
  mutedUntil?: Date;
  /** Tiene MENTION_EVERYONE: puede mencionar a @everyone y a roles. */
  canMentionEveryone: boolean;
  /** Roles del servidor del canal que puede mencionar (vacío sin MENTION_EVERYONE). */
  mentionableRoleIds: string[];
  /** Tiene MANAGE_MESSAGES, ADMINISTRATOR o es dueño: puede borrar mensajes ajenos. */
  canManageMessages: boolean;
  /** Tiene ADD_REACTIONS: puede agregar reacciones con emojis en el canal. */
  canAddReactions: boolean;
  /** Nivel de boost del servidor del canal (0 a 3; lo decide Payments). Opcional: Core anterior no lo manda. */
  boostLevel?: number;
  /** El usuario tiene Premium (adjuntos de 50 MB). Opcional: Core anterior no lo manda. */
  premium?: boolean;
}

/** Código de negocio de un emoji que pide Premium (animado o de otro servidor), en el 403 que ve el cliente. */
export const PREMIUM_REQUIRED = 'PREMIUM_REQUIRED';
const PREMIUM_REQUIRED_TYPE = 'https://discordia.app/problems/premium-required';

/** Emoji personalizado activo del servidor de un canal, tal como lo guarda Chat junto a la reacción. */
export interface ChannelEmoji {
  id: string;
  name: string;
  imageUrl: string;
  animated: boolean;
}

/** Resultado de revisar el texto de un mensaje con Server-Roles. */
export interface MessageCheck {
  /** null si se puede publicar; si no, el motivo para mostrarle al autor. */
  reason: string | null;
  /** Emojis personalizados del servidor que usa el texto (`<:nombre:id>`), para guardarlos con el mensaje. */
  emojis: ChannelEmoji[];
}

export interface VisibleChannels {
  channelIds: string[];
  /** Roles del usuario en sus servidores (sin los por defecto), para contar menciones de rol. */
  roleIds: string[];
}

interface AccessResponseBody {
  server_id?: string;
  can_send?: boolean;
  muted_until?: string | null;
  can_mention_everyone?: boolean;
  mentionable_role_ids?: unknown;
  can_manage_messages?: boolean;
  can_add_reactions?: boolean;
  boost_level?: number;
  premium?: boolean;
}

/** Una lista de strings, o vacía si no vino (Core anterior a #46) o no tiene esa forma. */
function stringList(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : [];
}

/** Los emojis de la respuesta de Core. Un Core anterior no manda `emojis`: se toma como lista vacía. */
function parseChannelEmojis(value: unknown): ChannelEmoji[] {
  if (!Array.isArray(value)) return [];
  const emojis: ChannelEmoji[] = [];
  for (const item of value as Array<Record<string, unknown>>) {
    if (typeof item?.id === 'string' && typeof item.name === 'string' && typeof item.image_url === 'string') {
      emojis.push({ id: item.id, name: item.name, imageUrl: item.image_url, animated: item.animated === true });
    }
  }
  return emojis;
}

// Cache de `/access` (ADR-08): Server-Roles era el cuello de botella en las pruebas de carga y el guard lo consulta
// en cada historial, POST y WebSocket que se abre. Se guarda la promesa, así los pedidos simultáneos del mismo
// usuario y canal comparten una sola consulta. Lo vacía cualquier evento de permisos (EventConsumer).
const ACCESS_CACHE_TTL_MS = Number(process.env.PERMISSION_CACHE_TTL_MS ?? 30_000);
const ACCESS_CACHE_MAX_ENTRIES = 10_000;
const accessCache = new Map<string, { expiresAt: number; result: Promise<ChannelAccessResult> }>();

export class PermissionService {
  /** Vacía el cache de `/access`: cambió algún permiso, membresía, mute o canal. */
  static clearAccessCache(): void {
    accessCache.clear();
  }

  /**
   * Lo que puede hacer el usuario en el canal (`fetchChannelAccess`), cacheado hasta
   * `PERMISSION_CACHE_TTL_MS` (30 s; 0 lo apaga) o hasta que vence su mute, lo que pase primero. Los errores
   * (canal inexistente, Server-Roles caído) no se guardan.
   */
  static getChannelAccess(userId: string, channelId: string): Promise<ChannelAccessResult> {
    if (ACCESS_CACHE_TTL_MS <= 0) return PermissionService.fetchChannelAccess(userId, channelId);

    const key = `${userId}\u0000${channelId}`;
    const now = Date.now();
    const cached = accessCache.get(key);
    if (cached && cached.expiresAt > now) return cached.result;

    // shortcut: se vacía entero al llenarse en vez de sacar los más viejos; alcanza para una instancia
    if (accessCache.size >= ACCESS_CACHE_MAX_ENTRIES) accessCache.clear();
    const entry = { expiresAt: now + ACCESS_CACHE_TTL_MS, result: PermissionService.fetchChannelAccess(userId, channelId) };
    accessCache.set(key, entry);
    entry.result.then(
      (access) => {
        // Al vencer el mute tiene que volver a preguntar (lo hace el timer de EventConsumer)
        if (access.mutedUntil) entry.expiresAt = Math.min(entry.expiresAt, access.mutedUntil.getTime());
      },
      () => {
        if (accessCache.get(key) === entry) accessCache.delete(key);
      }
    );
    return entry.result;
  }

  /**
   * Pregunta a Server-Roles qué puede hacer el usuario en el canal
   * (`GET /internal/channels/{id}/access`).
   *
   * Ver y escribir son permisos distintos: un usuario muteado puede ver el canal (`allowed: true`)
   * pero no escribir (`canSend: false`). Si la respuesta no dice que puede escribir, se asume que no. Lo
   * mismo con mencionar a @everyone o a roles.
   *
   * @throws NotFoundError si el canal no existe
   * @throws UpstreamUnavailableError si Server-Roles no responde o responde algo inesperado
   */
  static async fetchChannelAccess(userId: string, channelId: string): Promise<ChannelAccessResult> {
    if (!userId || !channelId) {
      throw new Error('User ID and Channel ID are required to check permissions');
    }

    const coreUrl = process.env.CORE_SERVICE_URL || 'http://localhost:8000';
    const url = `${coreUrl}/internal/channels/${encodeURIComponent(channelId)}/access?${new URLSearchParams({ user_id: userId })}`;

    let response: Response;
    try {
      response = await fetch(url);
    } catch (cause) {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', { cause });
    }

    switch (response.status) {
      case 200: {
        let body: AccessResponseBody | null = null;
        try {
          body = (await response.json()) as AccessResponseBody | null;
        } catch {
          body = null;
        }
        const mutedUntil = body?.muted_until ? new Date(body.muted_until) : undefined;
        return {
          allowed: true,
          serverId: body?.server_id,
          canSend: body?.can_send === true,
          mutedUntil: mutedUntil && !Number.isNaN(mutedUntil.getTime()) ? mutedUntil : undefined,
          canMentionEveryone: body?.can_mention_everyone === true,
          mentionableRoleIds: body?.can_mention_everyone === true ? stringList(body?.mentionable_role_ids) : [],
          canManageMessages: body?.can_manage_messages === true,
          canAddReactions: body?.can_add_reactions === true,
          boostLevel: typeof body?.boost_level === 'number' ? body.boost_level : 0,
          premium: body?.premium === true,
        };
      }
      case 403:
        return { allowed: false, canSend: false, canMentionEveryone: false, mentionableRoleIds: [], canManageMessages: false, canAddReactions: false };
      case 404:
        throw new NotFoundError('Channel not found');
      default:
        throw new UpstreamUnavailableError('Failed to communicate with permission service', {
          cause: new Error(`Core service returned unexpected status: ${response.status}`),
        });
    }
  }

  /**
   * Canales de texto que el usuario puede ver en todos sus servidores (o solo en `serverId`), y sus roles
   * (`GET /internal/users/{id}/visible-channels`). Los no leídos y la búsqueda se calculan solo sobre estos,
   * así no se confía en la lista que mande el cliente. Si Core no manda `role_ids` (versión anterior a #46),
   * se toman como vacíos: solo cuentan las menciones directas y @everyone.
   *
   * @throws UpstreamUnavailableError si Server-Roles no responde o responde algo inesperado
   */
  static async getVisibleChannels(userId: string, serverId?: string): Promise<VisibleChannels> {
    if (!userId) {
      throw new Error('User ID is required to list visible channels');
    }

    const coreUrl = process.env.CORE_SERVICE_URL || 'http://localhost:8000';
    const query = serverId ? `?${new URLSearchParams({ server_id: serverId })}` : '';
    const url = `${coreUrl}/internal/users/${encodeURIComponent(userId)}/visible-channels${query}`;

    let response: Response;
    try {
      response = await fetch(url);
    } catch (cause) {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', { cause });
    }

    let body: { channel_ids?: unknown; role_ids?: unknown } | null = null;
    if (response.status === 200) {
      try {
        body = (await response.json()) as { channel_ids?: unknown; role_ids?: unknown } | null;
      } catch {
        body = null;
      }
    }
    const channelIds = body?.channel_ids;
    if (!Array.isArray(channelIds) || !channelIds.every((id) => typeof id === 'string')) {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', {
        cause: new Error(`Core service returned an unexpected visible-channels response (status ${response.status})`),
      });
    }
    return { channelIds, roleIds: stringList(body?.role_ids) };
  }

  /**
   * Ids de todos los miembros del servidor (`GET /internal/servers/{id}/member-ids`), para avisarles por el
   * inbox un cambio de configuración (server.updated).
   *
   * @throws NotFoundError si el servidor ya no existe (p. ej. se borró antes de procesar el evento)
   * @throws UpstreamUnavailableError si Server-Roles no responde o responde algo inesperado
   */
  static async getServerMemberIds(serverId: string): Promise<string[]> {
    if (!serverId) {
      throw new Error('Server ID is required to list its members');
    }

    const coreUrl = process.env.CORE_SERVICE_URL || 'http://localhost:8000';
    const url = `${coreUrl}/internal/servers/${encodeURIComponent(serverId)}/member-ids`;

    let response: Response;
    try {
      response = await fetch(url);
    } catch (cause) {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', { cause });
    }

    if (response.status === 404) {
      throw new NotFoundError('Server not found');
    }

    let body: { user_ids?: unknown } | null = null;
    if (response.status === 200) {
      try {
        body = (await response.json()) as { user_ids?: unknown } | null;
      } catch {
        body = null;
      }
    }
    const userIds = body?.user_ids;
    if (!Array.isArray(userIds) || !userIds.every((id) => typeof id === 'string')) {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', {
        cause: new Error(`Core service returned an unexpected member-ids response (status ${response.status})`),
      });
    }
    return userIds;
  }

  /**
   * Pregunta a Server-Roles si el texto se puede publicar en el canal
   * (`POST /internal/channels/{id}/check-message`): sin palabras prohibidas del servidor y con emojis personalizados
   * (`<:nombre:id>`) que el autor pueda usar: los de este servidor y, con Premium, los animados y los de sus otros
   * servidores. Lo que diga la lista se lee en cada mensaje, así que un
   * cambio rige desde el mensaje siguiente.
   *
   * @returns `reason` null si se puede publicar (con los emojis que usa); si no, el motivo para el autor
   * @throws NotFoundError si el canal no existe (un DM no tiene servidor: no hay que consultarlo)
   * @throws ForbiddenError si el servidor está suspendido
   * @throws UpstreamUnavailableError si Server-Roles no responde o responde algo inesperado
   */
  static async checkMessage(channelId: string, content: string, authorId?: string): Promise<MessageCheck> {
    if (!channelId) {
      throw new Error('Channel ID is required to check message content');
    }

    const coreUrl = process.env.CORE_SERVICE_URL || 'http://localhost:8000';
    const url = `${coreUrl}/internal/channels/${encodeURIComponent(channelId)}/check-message`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(authorId ? { content, user_id: authorId } : { content }),
      });
    } catch (cause) {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', { cause });
    }

    if (response.status === 404) {
      throw new NotFoundError('Channel not found');
    }
    if (response.status === 403) {
      throw new ForbiddenError('User does not have permission to send messages in this channel');
    }

    type CheckBody = { allowed?: unknown; reason?: unknown; emojis?: unknown };
    let body = null as CheckBody | null;
    if (response.status === 200) {
      try {
        body = (await response.json()) as CheckBody | null;
      } catch {
        body = null;
      }
    }
    if (typeof body?.allowed !== 'boolean') {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', {
        cause: new Error(`Core service returned an unexpected check-message response (status ${response.status})`),
      });
    }
    if (!body.allowed) {
      return {
        reason: typeof body.reason === 'string' && body.reason ? body.reason : 'Message contains banned words',
        emojis: [],
      };
    }
    return { reason: null, emojis: parseChannelEmojis(body.emojis) };
  }

  /** Igual que `checkMessage`, pero solo el motivo (null si se puede publicar). */
  static async checkMessageContent(channelId: string, content: string): Promise<string | null> {
    return (await PermissionService.checkMessage(channelId, content)).reason;
  }

  /**
   * Emoji personalizado de una reacción (`GET /internal/channels/{id}/emojis/{emoji_id}`): tiene que estar activo
   * y poder usarlo `userId` en el canal (del servidor del canal; con Premium también animados y de sus otros
   * servidores). Uno eliminado o ajeno no se puede usar en reacciones nuevas.
   *
   * @throws NotFoundError si el canal o el emoji no existen, o el emoji es ajeno
   * @throws ForbiddenError si el servidor está suspendido, o con code PREMIUM_REQUIRED si el emoji pide Premium
   * @throws UpstreamUnavailableError si Server-Roles no responde o responde algo inesperado
   */
  static async getChannelEmoji(channelId: string, emojiId: string, userId?: string): Promise<ChannelEmoji> {
    const coreUrl = process.env.CORE_SERVICE_URL || 'http://localhost:8000';
    const query = userId ? `?${new URLSearchParams({ user_id: userId })}` : '';
    const url = `${coreUrl}/internal/channels/${encodeURIComponent(channelId)}/emojis/${encodeURIComponent(emojiId)}${query}`;

    let response: Response;
    try {
      response = await fetch(url);
    } catch (cause) {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', { cause });
    }

    if (response.status === 404) {
      throw new NotFoundError('Emoji not found');
    }
    if (response.status === 403) {
      let problem = null as { type?: unknown } | null;
      try {
        problem = (await response.json()) as { type?: unknown } | null;
      } catch {
        problem = null;
      }
      if (problem?.type === PREMIUM_REQUIRED_TYPE) {
        throw new ForbiddenError('Animated emojis and emojis from other servers require Premium', {
          code: PREMIUM_REQUIRED,
        });
      }
      throw new ForbiddenError('Server is suspended');
    }

    type EmojiBody = { id?: unknown; name?: unknown; image_url?: unknown; animated?: unknown };
    let body = null as EmojiBody | null;
    if (response.status === 200) {
      try {
        body = (await response.json()) as EmojiBody | null;
      } catch {
        body = null;
      }
    }
    if (typeof body?.id !== 'string' || typeof body.name !== 'string' || typeof body.image_url !== 'string') {
      throw new UpstreamUnavailableError('Failed to communicate with permission service', {
        cause: new Error(`Core service returned an unexpected emoji response (status ${response.status})`),
      });
    }
    return { id: body.id, name: body.name, imageUrl: body.image_url, animated: body.animated === true };
  }

  /**
   * Si el usuario tiene Premium (`GET /internal/users/{id}/premium`), para el límite de adjuntos en un DM, que no
   * tiene canal de servidor que consultar.
   *
   * @returns false también si Server-Roles no responde: el adjunto se limita a 10 MB en vez de fallar
   */
  static async isPremium(userId: string): Promise<boolean> {
    const coreUrl = process.env.CORE_SERVICE_URL || 'http://localhost:8000';
    try {
      const response = await fetch(`${coreUrl}/internal/users/${encodeURIComponent(userId)}/premium`);
      if (response.status !== 200) return false;
      const body = (await response.json()) as { premium?: unknown } | null;
      return body?.premium === true;
    } catch {
      return false;
    }
  }
}
