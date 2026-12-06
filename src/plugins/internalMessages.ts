import { FastifyInstance } from 'fastify';
import mongoose from 'mongoose';
import { NotFoundError } from '../errors';
import { rejectProxiedRequests } from '../helpers/internalOnly';
import { Message } from '../models/Message';

/**
 * Un mensaje por id, para "Reportar mensaje o usuario" (Notification-Audit-Metrics guarda una copia en el reporte,
 * así los moderadores lo ven aunque después se borre). Quién puede verlo lo decide quien llama con
 * /internal/channels/{id}/access de Server-Roles. Solo red del nodo: ver `rejectProxiedRequests`.
 */
export default async function internalMessagesPlugin(app: FastifyInstance) {
  app.addHook('onRequest', rejectProxiedRequests);

  app.get('/internal/messages/:id', async (req) => {
    const { id } = req.params as { id: string };
    if (!mongoose.isValidObjectId(id)) throw new NotFoundError('Mensaje no encontrado.');
    const message = await Message.findById(id)
      .select({ channelId: 1, authorId: 1, content: 1, createdAt: 1, isDeleted: 1, threadParentId: 1, attachments: 1, systemEvent: 1 })
      .lean();
    if (!message) throw new NotFoundError('Mensaje no encontrado.');
    return {
      id: String(message._id),
      channelId: message.channelId,
      // Respuesta de hilo: el mensaje raíz (para abrirlo en su hilo)
      threadId: message.threadParentId ? String(message.threadParentId) : null,
      authorId: message.authorId,
      content: message.isDeleted ? '' : message.content,
      attachmentCount: message.isDeleted ? 0 : (message.attachments?.length ?? 0),
      isDeleted: message.isDeleted === true,
      isSystem: Boolean(message.systemEvent),
      createdAt: message.createdAt.toISOString(),
    };
  });
}
