# ADR-002: El estado de lectura vive en Chat y lo no leído se calcula al consultar

- **Estado:** Aceptado
- **Fecha:** 27/10/2026

## Contexto
Las historias #27 y #28 piden un indicador de no leído por canal y por servidor, distinto si hay una mención,
que se borre al abrir el canal, y "marcar todo como leído". Restricciones:

- El WebSocket es por canal: no hay por dónde avisar la actividad de los demás.
- Chat no conoce los permisos: los decide Server-Roles-Core. Contar canales que el usuario no ve filtraría
  información.
- El historial ya usa `_id` como cursor, y los ObjectId crecen con la fecha de creación.

## Decisión
- Colección `readstates`: un documento por usuario y canal con `lastReadMessageId`. Lo no leído no se guarda:
  se cuentan los mensajes de otros con `_id` mayor, con tope de 100 y el índice `{ channelId, _id }`.
- Marcar como leído nunca retrocede (`$max` con `upsert`): es idempotente y tolera pedidos fuera de orden.
- Un canal sin registro arranca leído hasta su último mensaje, para no mostrar todo el historial como nuevo.
- Los mensajes propios no cuentan, y enviar avanza la lectura de quien escribe.
- Los canales visibles los da Core en una llamada sincrónica; si no responde, `503`.
- Los clientes consultan por polling cada 30 s y marcan leído el canal abierto.

## Alternativas descartadas
- **Guardarlo en Notification-Audit-Metrics:** tendría que replicar los mensajes por eventos para contarlos.
- **Contador por usuario y canal:** una escritura por miembro en cada mensaje, y se desincroniza.
- **Que el cliente mande la lista de canales:** permitiría contar mensajes de canales ajenos.
- **Avisar en tiempo real por un WebSocket por usuario:** requería un socket nuevo, los miembros de cada canal y
  reparto entre instancias; el polling cumple los criterios de aceptación.
- **Réplica local de permisos en Chat:** duplica la lógica de Core.

## Consecuencias
- Cada `GET /unread` hace una llamada a Core y un conteo por canal visible, cada 30 s por usuario conectado.
- Lo leído en un dispositivo se ve en otro en el siguiente polling.
- Lo enviado entre que alguien entra a un servidor y su primer `GET /unread` cuenta como leído.
- Los registros de lectura de quien deja un servidor quedan en la base.
- Pendiente: las llamadas a Core no tienen timeout ni reintentos.
