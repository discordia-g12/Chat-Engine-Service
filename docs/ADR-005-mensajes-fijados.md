# ADR-005: El estado de fijado vive en el mensaje

- **Estado:** Aceptado
- **Fecha:** 21/11/2026

## Contexto
La historia "Fijar un mensaje" pide fijar, desfijar y listar fijados en canales y DMs, desde web y mobile. DM y
canal comparten modelo y rutas; los permisos (`MANAGE_MESSAGES`) los decide Core; los clientes ya mezclan
`MESSAGE_UPDATED` en su caché; el historial es paginado y un fijado puede no estar cargado.

## Decisión
- Campos `pinned`, `pinnedAt` y `pinnedBy` en el mensaje, con índice parcial.
- `PUT` fija y `DELETE` desfija, idempotentes.
- En un canal hace falta `MANAGE_MESSAGES` (el autor tampoco puede sin él); en un DM, cualquiera de los dos.
- Máximo 50 por canal o DM (`409`). No se fija un mensaje borrado, y borrarlo lo desfija.
- El cambio viaja como `MESSAGE_UPDATED` (y `DM_MESSAGE_UPDATED` en el inbox).

## Alternativas descartadas
- **Colección aparte `PinnedMessage`:** join para listar y dos colecciones que sincronizar.
- **Eventos nuevos `MESSAGE_PINNED` / `UNPINNED`:** obligan a cambiar todos los clientes.
- **Permiso nuevo `PIN_MESSAGES`:** migración en Core y UI; `MANAGE_MESSAGES` ya lo cubre.
- **Un toggle:** dos clientes fijando a la vez terminarían desfijando.
- **Filtrar en el cliente las páginas cargadas:** no ve los fijados viejos.

## Consecuencias
- El límite se cuenta sin transacción: dos fijados simultáneos pueden pasarlo por uno.
- Quien se reconecta no recibe cambios de fijado de mensajes viejos; relee la lista al abrirla.
- Fijar y desfijar no genera evento de auditoría (deuda técnica).
