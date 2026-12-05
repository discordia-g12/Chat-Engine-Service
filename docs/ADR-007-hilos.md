# ADR-007: Hilos de un nivel sobre el mismo modelo de mensaje, con outbox

- **Estado:** Aceptado
- **Fecha:** 23/11/2026

## Contexto
La historia "Responder en un hilo" pide responder sin interrumpir el canal, ver cuántas respuestas hay y avisar a
quienes participan, en canales y DMs. Restricciones:

- El historial, la reconexión y los no leídos son por canal: una respuesta suelta aparecería en los tres.
- Los clientes viejos agregan al canal cualquier payload con `id` y `content`.
- Las preferencias de notificación son de Notification
  ([ADR 0017](https://github.com/discordia-g12/org-docs/blob/main/docs/architecture/decisions/0017-notificaciones-in-app.md)).
- Atlas M0: evitar transacciones caras y colecciones de más.

## Decisión
- Un solo nivel. La respuesta es un `Message` con `threadParentId`: editar, borrar y reaccionar no cambian.
- Queda fuera del historial, la reconexión y los no leídos; la búsqueda sí la incluye.
- El mensaje raíz guarda un resumen (cantidad, última respuesta, participantes) actualizado de forma atómica.
- En tiempo real viaja como `THREAD_REPLY_CREATED`, que un cliente viejo ignora.
- Aviso a Notification con `chat.message.created`: Chat dice quién participa, Notification filtra.
- Outbox dentro del mismo documento y un relay (`ThreadOutbox`) que reintenta con backoff y el mismo `event_id`,
  y recuenta el hilo si quedó a medias.
- El mismo evento y outbox se usan para los mensajes de DM y de canal. En un DM lleva `recipient_ids`.

## Alternativas descartadas
- **Colección aparte `ThreadReply`:** duplica edición, borrado, reacciones, adjuntos y búsqueda.
- **Hilos anidados:** complica la UI y ninguna historia lo pide.
- **Contar respuestas al leer:** una consulta por mensaje en cada página (N+1).
- **Mandar la respuesta como mensaje común:** los clientes viejos la pondrían en el canal.
- **Que Chat decida a quién avisar:** tendría que leer las preferencias en cada mensaje.
- **Publicar sin outbox:** una caída o RabbitMQ caído pierden el aviso.
- **Colección `Outbox` con transacción:** suma latencia; en un solo documento la escritura ya es atómica.

## Consecuencias
- Cada mensaje de usuario publica un evento y hace una escritura más para limpiar el outbox.
- Tras una caída, el contador puede quedar uno arriba hasta el próximo recuento.
- Con varias instancias, dos relays pueden publicar el mismo aviso; Notification deduplica por `event_id`.
- Si RabbitMQ no vuelve, el relay abandona tras 25 intentos (unas 9 h) y lo loguea.
- El texto del aviso se recorta a 140 caracteres y lleva las menciones sin resolver.
- Quien se reconecta relee las respuestas al abrir el hilo.
