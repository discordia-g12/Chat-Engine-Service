import { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { channelAccessGuard } from '../helpers/auth';
import { ForbiddenError, PayloadTooLargeError, ValidationError } from '../errors';
import { StorageService, MAX_UPLOAD_SIZE, attachmentLimitFor, tooLargeMessage } from '../services/StorageService';
import { fileSystem as fs } from '../helpers/fs';
import { ConversationService } from '../services/ConversationService';
import { isDmChannel } from '../helpers/directMessages';
import { PermissionService } from '../services/PermissionService';

export default async function attachmentsPlugin(app: FastifyInstance) {
  await app.register(multipart, {
    limits: {
      // El máximo posible (autor con Premium); el de cada pedido se aplica abajo
      fileSize: MAX_UPLOAD_SIZE,
      files: 1,
    },
  });

  // Sin S3 (desarrollo y pruebas) los adjuntos quedan en disco y se sirven sin token. Con S3 no se sirve
  // nada desde acá: el bucket es privado y cada adjunto sale con una URL firmada (StorageService)
  if (!StorageService.isS3Configured()) {
    const uploadDir = StorageService.getUploadDir();
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    await app.register(fastifyStatic, {
      root: uploadDir,
      prefix: '/uploads/',
      decorateReply: false,
    });

    // Servir también con el prefijo completo por si se llama directo a Chat-Engine sin strip_path
    await app.register(fastifyStatic, {
      root: uploadDir,
      prefix: '/api/v1/chat/uploads/',
      decorateReply: false,
    });
  }

  app.post(
    '/channels/:channelId/attachments',
    { preValidation: channelAccessGuard },
    async (req, reply) => {
      if (req.canSend === false) {
        throw new ForbiddenError('User does not have permission to send messages in this channel');
      }

      const { channelId } = req.params as { channelId: string };
      if (isDmChannel(channelId)) {
        await ConversationService.assertCanSend(req.userId, channelId);
      }

      const fileData = await req.file();
      if (!fileData) {
        throw new ValidationError('No file was uploaded');
      }

      // 10 MB, 25 MB si el servidor tiene nivel 2 de boost, o 50 MB si el autor tiene Premium (el mayor). En un
      // canal de servidor los dos datos vienen en el acceso al canal; un DM no tiene servidor y Premium se consulta
      const premium = isDmChannel(channelId)
        ? await PermissionService.isPremium(req.userId)
        : req.channelAccess?.premium === true;
      const limit = attachmentLimitFor(req.channelAccess?.boostLevel ?? 0, premium);
      let buffer: Buffer;
      try {
        buffer = await fileData.toBuffer();
      } catch (error) {
        // Pasó el máximo absoluto del parser (MAX_UPLOAD_SIZE): se informa el límite de este usuario y canal
        if ((error as { code?: unknown })?.code === 'FST_REQ_FILE_TOO_LARGE') {
          throw new PayloadTooLargeError(tooLargeMessage(limit));
        }
        throw error;
      }
      if (fileData.file.truncated || buffer.length > limit) {
        throw new PayloadTooLargeError(tooLargeMessage(limit));
      }

      const attachment = await StorageService.saveAttachment(
        channelId,
        { filename: fileData.filename, mimetype: fileData.mimetype, data: buffer },
        limit
      );

      reply.status(201);
      return attachment;
    }
  );
}

