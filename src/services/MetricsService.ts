import { isDmChannel } from '../helpers/directMessages';
import { Message } from '../models/Message';

export interface MessageMetrics {
  messages: number;
  activeUsers: number;
}

export interface DailyChannelMetrics extends MessageMetrics {
  date: string;
}

export interface ChannelMetrics extends MessageMetrics {
  daily: DailyChannelMetrics[];
}

export interface UserMessageMetrics {
  /** Mensajes en el rango, en canales de servidor y en DMs. */
  messages: number;
  /** De esos, los que hoy están borrados (por el autor o por un moderador). */
  deletedMessages: number;
  /** Canales de servidor distintos donde escribió en el rango. */
  channels: number;
  /** Conversaciones directas distintas donde escribió en el rango. */
  directMessages: number;
  /** Su último mensaje, de cualquier fecha (ISO en UTC), o null si nunca escribió. */
  lastMessageAt: string | null;
}

/** Los mensajes del sistema ("se unió …") no cuentan: no los mandó nadie. */
const SENT_BY_USERS = { systemEvent: { $exists: false } };

/**
 * Métricas de plataforma para el backoffice, consultadas en el momento por Notification-Audit-Metrics.
 * Cuentan mensajes de canales y de DMs (los dos viven en `Message`), borrados incluidos: se enviaron igual.
 * Los del sistema, no.
 */
export const MetricsService = {
  /**
   * Mensajes en `[from, to)` y autores distintos (usuario activo = mandó al menos un mensaje).
   * Un solo aggregate en vez de `distinct`, que devuelve un documento y tiene el límite de 16 MB.
   * Usa el índice `{ createdAt: 1, authorId: 1 }`.
   */
  async messageMetrics(from: Date, to: Date): Promise<MessageMetrics> {
    const [result] = await Message.aggregate<MessageMetrics>([
      { $match: { createdAt: { $gte: from, $lt: to }, ...SENT_BY_USERS } },
      { $group: { _id: '$authorId', count: { $sum: 1 } } },
      { $group: { _id: null, messages: { $sum: '$count' }, activeUsers: { $sum: 1 } } },
      { $project: { _id: 0, messages: 1, activeUsers: 1 } },
    ]);
    return result ?? { messages: 0, activeUsers: 0 };
  },

  /**
   * Métricas por servidor en `[from, to)` filtrando por sus `channelIds` (usa el índice `{ channelId: 1, createdAt: -1 }`).
   * Devuelve totales y serie diaria UTC en una única consulta agregada.
   */
  async channelMessageMetrics(from: Date, to: Date, channelIds: string[]): Promise<ChannelMetrics> {
    if (channelIds.length === 0) {
      return { messages: 0, activeUsers: 0, daily: [] };
    }
    const [facetResult] = await Message.aggregate<{
      totals: MessageMetrics[];
      daily: DailyChannelMetrics[];
    }>([
      { $match: { channelId: { $in: channelIds }, createdAt: { $gte: from, $lt: to }, ...SENT_BY_USERS } },
      {
        $facet: {
          totals: [
            { $group: { _id: '$authorId', count: { $sum: 1 } } },
            { $group: { _id: null, messages: { $sum: '$count' }, activeUsers: { $sum: 1 } } },
            { $project: { _id: 0, messages: 1, activeUsers: 1 } },
          ],
          daily: [
            {
              $group: {
                _id: {
                  date: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                  authorId: '$authorId',
                },
                count: { $sum: 1 },
              },
            },
            {
              $group: {
                _id: '$_id.date',
                messages: { $sum: '$count' },
                activeUsers: { $sum: 1 },
              },
            },
            { $project: { _id: 0, date: '$_id', messages: 1, activeUsers: 1 } },
            { $sort: { date: 1 } },
          ],
        },
      },
    ]);
    const totals = facetResult?.totals[0];
    return {
      messages: totals?.messages ?? 0,
      activeUsers: totals?.activeUsers ?? 0,
      daily: facetResult?.daily ?? [],
    };
  },

  /**
   * Actividad de un usuario para su expediente en el backoffice: cuánto escribió en `[from, to)`, en cuántos
   * canales y DMs, y cuándo escribió por última vez. No devuelve el contenido de los mensajes.
   * Usa el índice `{ authorId: 1, createdAt: -1 }`.
   */
  async userMessageMetrics(userId: string, from: Date, to: Date): Promise<UserMessageMetrics> {
    const [inRange] = await Message.aggregate<{
      messages: number;
      deletedMessages: number;
      channelIds: string[];
    }>([
      { $match: { authorId: userId, createdAt: { $gte: from, $lt: to }, ...SENT_BY_USERS } },
      {
        $group: {
          _id: null,
          messages: { $sum: 1 },
          deletedMessages: { $sum: { $cond: [{ $eq: ['$isDeleted', true] }, 1, 0] } },
          channelIds: { $addToSet: '$channelId' },
        },
      },
    ]);
    const last = await Message.findOne({ authorId: userId, ...SENT_BY_USERS })
      .sort({ createdAt: -1 })
      .select({ createdAt: 1 })
      .lean<{ createdAt: Date }>();

    const channelIds = inRange?.channelIds ?? [];
    const directMessages = channelIds.filter(isDmChannel).length;
    return {
      messages: inRange?.messages ?? 0,
      deletedMessages: inRange?.deletedMessages ?? 0,
      channels: channelIds.length - directMessages,
      directMessages,
      lastMessageAt: last ? last.createdAt.toISOString() : null,
    };
  },
};
