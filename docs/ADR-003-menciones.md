# ADR-003: Las menciones se parsean en Chat y se resuelven al leer

- **Estado:** Aceptado
- **Fecha:** 31/10/2026

## Contexto
La historia #46 pide mencionar usuarios, roles y `@everyone`; estas dos últimas solo con permiso, y sin él deben
rechazarse o quedar como texto. Restricciones: los permisos (`MENTION_EVERYONE`) los decide Core; Chat no conoce
miembros ni roles; lo no leído se calcula al leer ([ADR-002](ADR-002-estado-de-lectura.md)); el cliente no es
confiable.

## Decisión
- Formato en el texto: `<@userId>`, `<@&roleId>` y `@everyone`. Chat lo parsea al enviar y guarda en el mensaje
  lo que notifica. Como mucho 20 usuarios y roles distintos por mensaje.
- Rol y `@everyone` exigen `MENTION_EVERYONE` en el canal. Sin el permiso, el mensaje sale como texto plano.
- El permiso se consulta a Core al enviar, solo si el texto tiene esas menciones. Si Core no responde, `503` y el
  mensaje no se guarda.
- A quién le llega se resuelve en `GET /unread`, con los roles que Core ya devuelve junto a los canales visibles.

## Alternativas descartadas
- **Expandir al enviar (guardar los usuarios alcanzados):** con `@everyone` serían todos los miembros en cada
  mensaje, y la lista queda vieja si cambian los roles.
- **Que el cliente mande las menciones aparte:** podría notificar a quien quiera o saltarse el permiso.
- **Rechazar el mensaje sin permiso:** frena una conversación por escribir una palabra.
- **Flag `mentionable` por rol:** necesita migración y UI; se puede sumar sin cambiar el formato.
- **Usar el permiso calculado al abrir el WebSocket:** un permiso quitado seguiría valiendo.
- **Índice propio de menciones:** el conteo ya recorre solo el tramo no leído; se agrega si las pruebas lo piden.

## Consecuencias
- Los mensajes con `@everyone` o rol dependen de Core al enviarse.
- Si a alguien le dan un rol, cuentan como mención los no leídos que ya lo mencionaban.
- Los mensajes anteriores con `@nombre` en texto plano no notifican.
- Orden de deploy: Core, Chat, WebApp.
