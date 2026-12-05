# ADR-004: Búsqueda literal en MongoDB sobre los canales que da Core

- **Estado:** Aceptado
- **Fecha:** 15/11/2026

## Contexto
La historia "Buscar mensajes" pide encontrar mensajes por término o autor, solo en los canales accesibles, e
indicar cuando no hay resultados. Los permisos los decide Core, los mensajes no guardan el servidor (solo
`channelId`) y el cliente no es confiable.

## Decisión
- Los canales del servidor los da Core (`visible-channels` con `server_id`). Si el usuario no es miembro, la lista
  viene vacía y no se filtra nada.
- El término se busca literal en cualquier parte del contenido, sin distinguir mayúsculas ni tildes.
- Del más nuevo al más viejo, paginado por cursor. Sin coincidencias, `200` con lista vacía. Los borrados no
  aparecen.
- También se puede buscar dentro de un canal o DM, con el mismo control de acceso que el historial. La búsqueda de
  servidor no incluye DMs.

## Alternativas descartadas
- **Índice de texto de MongoDB (`$text`):** busca palabras enteras con stemming; "deplo" no encuentra "deploy".
- **Atlas Search o Elasticsearch:** suma infraestructura para el volumen actual; se puede cambiar sin tocar el
  contrato.
- **Que el cliente mande los canales:** podría pedir canales que no ve.
- **Endpoint nuevo en Core:** duplicaría el cálculo de permisos.
- **Buscar en todos los DMs a la vez:** mezcla conversaciones distintas.
- **`403` si no es miembro:** distinguirlo de "no ve ningún canal" revela información sin aportar.

## Consecuencias
- La expresión regular sin ancla recorre los mensajes de los canales visibles; si no alcanza, Atlas Search.
- El filtro por autor no tiene índice propio.
- Buscar un nombre no encuentra sus menciones, que se guardan como ids.
- Cada búsqueda de servidor depende de Core, que debe desplegarse antes que Chat.
