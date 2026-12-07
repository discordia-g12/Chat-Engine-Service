import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import { FastifyInstance } from 'fastify';
import { MongoMemoryServer } from 'mongodb-memory-server';
import buildApp from '../src/app';
import { connectDB, disconnectDB } from '../src/config/db';
import { BOOSTED_ATTACHMENT_SIZE, MAX_ATTACHMENT_SIZE, PREMIUM_ATTACHMENT_SIZE } from '../src/services/StorageService';

function multipartBody(boundary: string, size: number): Buffer {
  const prefix = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="big.zip"\r\n` +
      `Content-Type: application/zip\r\n\r\n`
  );
  // Empieza con la firma de un ZIP (PK 03 04): Chat revisa el contenido real, no solo la extensión
  const zip = Buffer.concat([ZIP_SIGNATURE, Buffer.alloc(size - ZIP_SIGNATURE.length, 0x61)]);
  return Buffer.concat([prefix, zip, Buffer.from(`\r\n--${boundary}--\r\n`)]);
}

const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('resto-del-png')]);

/** Un multipart con un archivo cualquiera (bytes tal cual, sin pasar por UTF-8). */
function fileBody(boundary: string, filename: string, contentType: string, data: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
}

describe('Attachments Plugin & Storage Endpoints', () => {
  let app: FastifyInstance;
  let mongoServer: MongoMemoryServer;
  let originalFetch: typeof globalThis.fetch;
  const tmpUploadDir = path.join(process.cwd(), 'tmp-test-attachments-uploads');
  process.env.UPLOAD_DIR = tmpUploadDir;

  before(async () => {
    originalFetch = globalThis.fetch;
    mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
      if (String(url).includes('/check-message')) return { status: 200, json: async () => ({ allowed: true, reason: null }) } as Response;
      const urlStr = url.toString();
      if (urlStr.includes('banned-user') || urlStr.includes('no-access')) {
        return { status: 403 } as Response;
      }
      const canSend = !urlStr.includes('muted-user');
      // Un canal de un servidor con nivel 2 de boost: adjuntos de hasta 25 MB
      const boostLevel = urlStr.includes('boosted-channel') ? 2 : 0;
      // Un usuario con Premium: adjuntos de hasta 50 MB
      const premium = urlStr.includes('premium-user');
      return {
        status: 200,
        json: async () => ({
          server_id: 'srv-1',
          can_send: canSend,
          muted_until: null,
          boost_level: boostLevel,
          premium,
        }),
      } as Response;
    });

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
    delete process.env.UPLOAD_DIR;
    if (fs.existsSync(tmpUploadDir)) {
      await fs.promises.rm(tmpUploadDir, { recursive: true, force: true });
    }
  });

  describe('POST /channels/:channelId/attachments', () => {
    it('should return 401 if X-User-Id header is missing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/channels/ch-1/attachments',
      });
      assert.strictEqual(res.statusCode, 401);
    });

    it('should return 403 if user cannot send in channel', async () => {
      const boundary = '----WebKitFormBoundaryTest';
      const body =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="photo.png"\r\n` +
        `Content-Type: image/png\r\n\r\n` +
        `fake-png-bytes\r\n` +
        `--${boundary}--\r\n`;

      const res = await app.inject({
        method: 'POST',
        url: '/channels/ch-1/attachments',
        headers: {
          'x-user-id': 'muted-user',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      assert.strictEqual(res.statusCode, 403);
    });

    it('should upload valid image successfully (CA 1)', async () => {
      const boundary = '----WebKitFormBoundaryTest';
      const body = fileBody(boundary, 'valid_image.png', 'image/png', PNG_BYTES);

      const res = await app.inject({
        method: 'POST',
        url: '/channels/ch-1/attachments',
        headers: {
          'x-user-id': 'user-1',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      assert.strictEqual(res.statusCode, 201);
      const data = JSON.parse(res.payload);
      assert.ok(data.id);
      assert.strictEqual(data.name, 'valid_image.png');
      assert.strictEqual(data.contentType, 'image/png');
      assert.ok(data.url);
      assert.strictEqual(data.size, PNG_BYTES.length);
    });

    it('rechaza un archivo cuyo contenido no es del formato que dice su extensión', async () => {
      const boundary = '----WebKitFormBoundaryTest';
      // Un ejecutable de Windows (empieza con "MZ") renombrado a foto.png, con el Content-Type de una imagen
      const exe = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]), Buffer.alloc(64, 0)]);

      const res = await app.inject({
        method: 'POST',
        url: '/channels/ch-1/attachments',
        headers: { 'x-user-id': 'user-1', 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: fileBody(boundary, 'foto.png', 'image/png', exe),
      });

      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(
        JSON.parse(res.payload).detail,
        'El contenido del archivo no corresponde a su formato. Usá imágenes (JPG, PNG, WebP, GIF) o documentos (PDF, TXT, ZIP).'
      );
    });

    it('should reject unsupported format with CA 2 error message', async () => {
      const boundary = '----WebKitFormBoundaryTest';
      const body =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="danger.exe"\r\n` +
        `Content-Type: application/x-msdownload\r\n\r\n` +
        `exe-bytes\r\n` +
        `--${boundary}--\r\n`;

      const res = await app.inject({
        method: 'POST',
        url: '/channels/ch-1/attachments',
        headers: {
          'x-user-id': 'user-1',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      assert.strictEqual(res.statusCode, 400);
      const data = JSON.parse(res.payload);
      assert.strictEqual(
        data.detail,
        'Formato de archivo no permitido. Usá imágenes (JPG, PNG, WebP, GIF) o documentos (PDF, TXT, ZIP).'
      );
    });

    it('should reject file exceeding 10MB with CA 3 error message', async () => {
      const boundary = '----WebKitFormBoundaryTest';
      // Construct a payload larger than 10MB
      const bigBuffer = Buffer.alloc(MAX_ATTACHMENT_SIZE + 100, 0x61);
      const prefix = Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="huge.png"\r\n` +
        `Content-Type: image/png\r\n\r\n`
      );
      const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
      const body = Buffer.concat([prefix, bigBuffer, suffix]);

      const res = await app.inject({
        method: 'POST',
        url: '/channels/ch-1/attachments',
        headers: {
          'x-user-id': 'user-1',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      assert.strictEqual(res.statusCode, 413);
      const data = JSON.parse(res.payload);
      assert.strictEqual(
        data.detail,
        'El archivo supera el tamaño máximo permitido de 10 MB.'
      );
    });
  });

  describe('Límite de adjuntos por nivel de boost y Premium (ADR-008 y ADR-011 de Payments)', () => {
    const boundary = '----WebKitFormBoundaryBoost';
    const upload = (channelId: string, size: number, userId = 'user-1') =>
      app.inject({
        method: 'POST',
        url: `/channels/${channelId}/attachments`,
        headers: { 'x-user-id': userId, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: multipartBody(boundary, size),
      });

    it('con Premium acepta más de 25 MB aunque el servidor no tenga nivel', async () => {
      const res = await upload('ch-1', 30 * 1024 * 1024, 'premium-user');
      assert.strictEqual(res.statusCode, 201, res.payload);
    });

    it('con Premium rechaza más de 50 MB', async () => {
      const res = await upload('boosted-channel', PREMIUM_ATTACHMENT_SIZE + 100, 'premium-user');
      assert.strictEqual(res.statusCode, 413);
      assert.strictEqual(JSON.parse(res.payload).detail, 'El archivo supera el tamaño máximo permitido de 50 MB.');
    });

    it('un servidor con nivel 2 acepta archivos de más de 10 MB', async () => {
      const res = await upload('boosted-channel', 12 * 1024 * 1024);
      assert.strictEqual(res.statusCode, 201, res.payload);
      assert.strictEqual(JSON.parse(res.payload).size, 12 * 1024 * 1024);
    });

    it('un servidor con nivel 2 rechaza más de 25 MB', async () => {
      const res = await upload('boosted-channel', BOOSTED_ATTACHMENT_SIZE + 100);
      assert.strictEqual(res.statusCode, 413);
      assert.strictEqual(JSON.parse(res.payload).detail, 'El archivo supera el tamaño máximo permitido de 25 MB.');
    });

    it('sin Premium, pasar el máximo del parser informa el límite propio (10 MB), no el de Premium', async () => {
      const res = await upload('ch-1', PREMIUM_ATTACHMENT_SIZE + 100);
      assert.strictEqual(res.statusCode, 413);
      assert.strictEqual(JSON.parse(res.payload).detail, 'El archivo supera el tamaño máximo permitido de 10 MB.');
    });

    it('sin nivel, 12 MB sigue siendo demasiado', async () => {
      const res = await upload('ch-1', 12 * 1024 * 1024);
      assert.strictEqual(res.statusCode, 413);
      assert.strictEqual(JSON.parse(res.payload).detail, 'El archivo supera el tamaño máximo permitido de 10 MB.');
    });
  });

  describe('POST /channels/:channelId/messages with attachments', () => {
    it('should persist message with attachments and return payload', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/channels/ch-1/messages',
        headers: {
          'x-user-id': 'user-1',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          content: 'Look at this document',
          attachments: [
            {
              id: 'att-test-1',
              name: 'document.pdf',
              url: 'https://example.com/document.pdf',
              size: 5000,
              contentType: 'application/pdf',
            },
          ],
        }),
      });

      assert.strictEqual(res.statusCode, 201);
      const data = JSON.parse(res.payload);
      assert.strictEqual(data.content, 'Look at this document');
      assert.strictEqual(data.authorId, 'user-1');
      assert.ok(Array.isArray(data.attachments));
      assert.strictEqual(data.attachments.length, 1);
      assert.strictEqual(data.attachments[0].name, 'document.pdf');
    });

    it('should persist message with only attachments and empty content', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/channels/ch-1/messages',
        headers: {
          'x-user-id': 'user-1',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          content: '',
          attachments: [
            {
              id: 'att-test-2',
              name: 'only_photo.png',
              url: 'https://example.com/photo.png',
              size: 12000,
              contentType: 'image/png',
            },
          ],
        }),
      });

      assert.strictEqual(res.statusCode, 201);
      const data = JSON.parse(res.payload);
      assert.strictEqual(data.content, '');
      assert.strictEqual(data.attachments[0].name, 'only_photo.png');
    });
  });
});
