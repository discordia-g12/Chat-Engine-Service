# Chat-Engine-Service

Mensajería en tiempo real de Discordia: canales de texto, hilos, mensajes directos, no leídos, búsqueda,
adjuntos y presencia. Cómo encaja con el resto:
[arquitectura del sistema](https://github.com/discordia-g12/discordia-orchestrator/blob/develop/docs/ARQUITECTURA.md).

No decide permisos: los pregunta a Server-Roles-Core y, en los mensajes directos, pregunta a Auth-User quién es
el usuario y qué relación tiene con el otro.

## Stack

- **Lenguaje y framework:** TypeScript sobre Node.js, Fastify 5 con `@fastify/websocket`.
- **Base de datos:** MongoDB (Mongoose). En producción, MongoDB Atlas.
- **Tiempo real entre instancias y presencia:** Redis (pub/sub).
- **Mensajería:** RabbitMQ, con outbox en el propio mensaje para `chat.message.created`.
- **Adjuntos:** S3 con URLs firmadas; sin S3, disco local.

```text
src/
├── server.ts, app.ts   arranque; app de Fastify con /livez y /readyz
├── plugins/            rutas HTTP y WebSocket
├── services/           lógica: mensajes, hilos, DMs, presencia, permisos, eventos
├── helpers/            identidad, menciones, búsqueda, firma de S3, heartbeat
├── models/             Message, ReadState, Conversation
└── config/             Mongo, Redis y readiness
tests/
docs/                   ADRs
```

## Requisitos

- Node.js 20 (la versión del CI; la imagen de Docker usa Node 26) y npm.
- Docker, para MongoDB y Redis.
- Otros servicios, según lo que se pruebe:

| Servicio | Sin él |
|---|---|
| [Server-Roles-Core](https://github.com/discordia-g12/Server-Roles-Core-Service) | Los canales de servidor responden `503` |
| [Auth-User](https://github.com/discordia-g12/Auth-User-Service) | Los mensajes directos y el inbox no funcionan |
| RabbitMQ | El chat funciona; los baneos, silencios y avisos no llegan en vivo |

## Correr en local

Desde el host, con recarga:

```bash
npm install
docker compose up -d chat-mongo chat-redis   # MongoDB en 27017 y Redis en 6379
CORE_SERVICE_URL=http://localhost:8080 AUTH_SERVICE_URL=http://localhost:8000 npm run dev
```

El servicio **no lee `.env`**: las variables van exportadas o en la línea de comando.

Todo en contenedores (el servicio queda en `localhost:3000`):

```bash
docker compose up -d --build
```

Ese compose busca Server-Roles en `host.docker.internal:8080` y Auth en `host.docker.internal:8001`, y usa la
base `chat_db`; `npm run dev` usa `discordia_chat`. `docker compose down` lo baja (`-v` borra los datos).

Para saber si anda:

```bash
curl localhost:3000/livez
curl localhost:3000/readyz   # {"status":"ready","checks":{"mongo":"ok","redis":"ok","rabbitmq":"disconnected"}}
```

Para mandar un mensaje, crear un servidor en Server-Roles (`POST /api/v1/servers`, trae el canal "general").
Sin Kong adelante, la identidad va en el header `X-User-Id` (el mismo usuario que creó el servidor):

```bash
CANAL=<id del canal>
npx wscat -c "ws://localhost:3000/channels/$CANAL/ws" -H "X-User-Id: auth0|local-test"
# escribir: {"content":"hola"}
```

El sistema completo, con Gateway, se levanta desde
[discordia-orchestrator](https://github.com/discordia-g12/discordia-orchestrator) (`deploy/docker-compose.yml`);
ahí se entra por `localhost:8000/api/v1/chat/...`.

## Configuración

| Variable | Default | Descripción |
|---|---|---|
| `PORT` | `3000` | Puerto HTTP y WebSocket |
| `MONGO_URI` | `mongodb://localhost:27017/discordia_chat` | Base de mensajes |
| `REDIS_URL` | `redis://localhost:6379` | Pub/sub y presencia |
| `CORE_SERVICE_URL` | `http://localhost:8000` | Server-Roles-Core (rutas `/internal/*`) |
| `AUTH_SERVICE_URL` | `http://localhost:8000` | Auth-User (rutas `/internal/*`) |
| `PERMISSION_CACHE_TTL_MS` | `30000` | Cache del acceso a canales; `0` lo apaga ([ADR-008](docs/ADR-008-cache-de-acceso-a-canales.md)) |
| `RABBITMQ_URL` | `amqp://admin:admin@rabbitmq:5672/` | Broker |
| `RABBITMQ_EXCHANGE` | `server.events` | Exchange de Server-Roles; ahí publica Chat |
| `RABBITMQ_USER_EXCHANGE` | `user.events` | Exchange de Auth-User |
| `RABBITMQ_QUEUE` | `chat_engine_events` | Cola durable del servicio |
| `INTERNAL_API_TOKEN` | — | Secreto de `POST /internal/inbox/events`. Sin definir, no se exige |
| `S3_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | — | Adjuntos en S3. Si falta alguna, van a disco |
| `AWS_REGION` | `us-east-1` | Región del bucket |
| `AWS_SESSION_TOKEN` | — | Solo con credenciales temporales |
| `UPLOAD_DIR` | `./uploads` | Adjuntos en disco |
| `CHAT_PUBLIC_URL` | `/api/v1/chat` | Prefijo de las URLs de adjuntos en disco |

## Tests

```bash
npm run test:coverage          # node:test + c8, mínimo 85 %
npm run lint                   # ESLint con reglas de seguridad
npm run typecheck              # tsc --noEmit
npm audit --audit-level=high
```

Los tests no necesitan Docker: usan un MongoDB en memoria (la primera vez descarga el binario) y simulan Redis,
RabbitMQ y los otros servicios.

## API

OpenAPI: pendiente.

Detrás de Kong las rutas van bajo `/api/v1/chat`. El usuario llega en `X-User-Id`, que agrega Kong al validar
el token. Los errores siguen RFC 7807 (`application/problem+json`).

### HTTP

`:channelId` es un canal de servidor o un mensaje directo (`dm-<id>`).

| Recurso | Qué hace |
|---|---|
| `GET`, `POST /channels/:channelId/messages` | Historial (`limit` hasta 100, `before`) y envío (`content`, `attachments`, `replyToId`) |
| `PATCH`, `DELETE /channels/:channelId/messages/:messageId` | Editar y borrar |
| `PUT …/messages/:messageId/reactions` | Poner o quitar una reacción (`emoji`, `emojiId`). Un emoji animado o de otro servidor sin Premium: 403 `PREMIUM_REQUIRED` |
| `PUT`, `DELETE …/messages/:messageId/pin` · `GET /channels/:channelId/pins` | Fijados ([ADR-005](docs/ADR-005-mensajes-fijados.md)) |
| `GET`, `POST …/messages/:messageId/thread` | Hilo (`after`, `limit`) y respuesta ([ADR-007](docs/ADR-007-hilos.md)) |
| `POST /channels/:channelId/attachments` | Subir un archivo (multipart): imágenes, PDF, TXT o ZIP; 10 MB, 25 MB con boost nivel 2, 50 MB con Premium (también en DMs) |
| `GET /servers/:serverId/messages/search` · `GET /channels/:channelId/messages/search` | Buscar por `q` y/o `authorId` (`limit` hasta 50, `before`) ([ADR-004](docs/ADR-004-busqueda-de-mensajes.md)) |
| `GET /unread` · `POST /channels/:channelId/read` · `POST /read-states/read-all` | No leídos y menciones ([ADR-002](docs/ADR-002-estado-de-lectura.md), [ADR-003](docs/ADR-003-menciones.md)) |
| `GET`, `POST /conversations` · `PUT /conversations/with/:userId` | Listar DMs, mandar el primer mensaje (`recipientId`, `content`), consultar si se puede escribir |
| `POST /conversations/:id/accept` · `…/decline` | Responder una solicitud de mensaje (solo el destinatario) |
| `POST /presence` · `GET`, `PUT /presence/me` | Presencia de hasta 100 usuarios y estado propio: `online`, `idle`, `dnd`, `invisible` ([ADR-006](docs/ADR-006-presencia.md)) |
| `GET /livez` · `GET /readyz` | Proceso vivo · Mongo y Redis (`503` si fallan; RabbitMQ solo se informa) |

En el texto de un mensaje (hasta 2000 caracteres), `<@userId>`, `<@&roleId>` y `@everyone` son menciones.

**Mensajes directos.** Un DM tiene id `dm-<id>` y usa las mismas rutas que un canal; el acceso lo decide ser
participante. Si no se puede escribir, la respuesta es `403` con `code`: `DM_NOT_DELIVERABLE` (bloqueo,
suspensión o usuario inexistente, sin decir cuál) o `DM_PENDING` (solicitud sin aceptar). Si Auth no responde,
`503` y no se guarda nada.

### Rutas internas

Para otros servicios, por la red del nodo. Un pedido que pasó por Kong (`X-User-Id` o `X-Forwarded-Prefix`)
recibe `404`.

| Recurso | Quién la usa |
|---|---|
| `GET`, `POST /internal/metrics/messages` | Métricas de mensajes por período (`from`, `to` ISO 8601); el `POST` filtra por `channelIds` y agrega el detalle diario. Backoffice |
| `GET /internal/conversations/:id/call-access?user_id=` | Si el usuario puede llamar en ese DM. Voice-Signaling |
| `GET /internal/users/:id/canonical` | `{ userId, suspended }`. Voice-Signaling |
| `POST /internal/inbox/events` | Publica un evento `CALL_*` o `NOTIFICATION_*` en el inbox de hasta 10 usuarios (`userIds`, `event` de hasta 8 KB). Requiere `X-Internal-Token`. Voice y Notification |

### WebSocket

| Socket | El cliente manda | El servidor manda |
|---|---|---|
| `/channels/:channelId/ws?last_message_id_seen=` | `{ content, attachments?, replyToId?, threadParentId? }` | Mensajes nuevos, `MESSAGE_UPDATED`, `MESSAGE_DELETED`, `MESSAGE_REACTION_UPDATED`, `THREAD_REPLY_CREATED`, `PERMISSIONS_UPDATED`; errores como `{ error, status, code? }` |
| `/inbox/ws` (uno por usuario) | `PRESENCE_SUBSCRIBE { userIds }` (hasta 500), `ACTIVITY { idle }` | `DM_MESSAGE`, `DM_MESSAGE_UPDATED`, `DM_MESSAGE_DELETED`, `DM_MESSAGE_REACTION_UPDATED`, `DM_THREAD_REPLY_CREATED`, `DM_CONVERSATION`, `PRESENCE_SNAPSHOT`, `PRESENCE_UPDATE`, `MY_STATUS`, `SERVER_UPDATED`, `SERVER_DELETED` y lo que llega por `/internal/inbox/events` |

Al reconectar con `last_message_id_seen` llegan los mensajes posteriores (hasta los 100 más recientes). El
servidor hace ping cada 30 s y cierra las conexiones que no responden.

| Código de cierre | Motivo |
|---|---|
| `4002` | Expulsión o salida del servidor |
| `4003` | Baneo |
| `4004` | Servidor o canal eliminado |
| `4010` | Cuenta suspendida |
| `4011` | Servidor suspendido |

### RabbitMQ

Consume en la cola `chat_engine_events`:

| Evento (exchange) | Efecto |
|---|---|
| `member.joined` (`server.events`) | Publica el mensaje de bienvenida en el canal que indica el evento |
| `member.banned`, `member.kicked`, `member.left` | Cierra las sesiones del usuario en el servidor |
| `member.muted`, `member.unmuted`, `member.role_assigned`, `member.role_removed`, `role.permissions_updated`, `role.channel_permissions_updated`, `role.deleted` | Actualiza quién puede escribir |
| `server.updated` | Avisa a los miembros por el inbox |
| `server.deleted`, `channel.deleted` | Cierra las sesiones y borra los mensajes |
| `server.suspended` | Cierra las sesiones de los canales del servidor |
| `user.suspended` (`user.events`) | Cierra todas las sesiones de la cuenta |

Publica en `server.events`:

| Evento | Cuándo |
|---|---|
| `chat.message.created` | Mensajes de DM, de canal y respuestas de hilo. Con confirmación y reintentos desde el outbox ([ADR-007](docs/ADR-007-hilos.md)) |
| `message.deleted_by_moderator` | Un moderador borra el mensaje de otro (auditoría) |

Si RabbitMQ no está al arrancar, el consumidor reintenta (de 1 a 30 s) sin bloquear el servicio.

## Deploy

[`ci.yml`](.github/workflows/ci.yml), en push y PR a `main` y `develop`: lint, typecheck, `npm audit`
(informativo) y tests con cobertura. En push, publica la imagen en GHCR. En push a `main`, la despliega en el
nodo realtime con el
[workflow del orquestador](https://github.com/discordia-g12/discordia-orchestrator/blob/main/.github/workflows/deploy.yml),
que vuelve a la versión anterior si no queda sana.

## Documentación

- [ADR-001: CI](docs/ADR-001-pipeline-de-ci.md) — herramientas, cobertura y bloqueo de merge.
- [ADR-002: Estado de lectura](docs/ADR-002-estado-de-lectura.md) — no leídos calculados al consultar.
- [ADR-003: Menciones](docs/ADR-003-menciones.md) — formato, permisos y conteo.
- [ADR-004: Búsqueda de mensajes](docs/ADR-004-busqueda-de-mensajes.md) — texto literal sobre canales visibles.
- [ADR-005: Mensajes fijados](docs/ADR-005-mensajes-fijados.md) — estado en el mensaje.
- [ADR-006: Presencia](docs/ADR-006-presencia.md) — estado en Redis y suscripción por el inbox.
- [ADR-007: Hilos](docs/ADR-007-hilos.md) — un nivel, resumen en el raíz y outbox.
- [ADR-008: Cache de acceso a canales](docs/ADR-008-cache-de-acceso-a-canales.md) — menos llamadas a Server-Roles.
