## ADR 08: Cache de permisos de canal (`/access`)

**Contexto:**
Antes de cada historial, `POST`, edición, reacción, pin, búsqueda, marca de leído y apertura de WebSocket,
`channelAccessGuard` le pregunta a Server-Roles qué puede hacer el usuario en el canal
(`GET /internal/channels/{id}/access`). La respuesta solo cambia cuando cambian permisos, roles, membresía,
mutes o el canal, y eso es raro comparado con la cantidad de lecturas.

En las pruebas de estrés (`docs/PRUEBAS-DE-CARGA.md` del orquestador, 4/12/2026), Server-Roles fue el cuello
de botella: un proceso con 0.5 CPU quedó clavado en su límite desde ~200 WebSockets y ~60 req/s, con p95 de
10 a 44 s en todo lo que pasa por él. Agrandar el pool de conexiones no ayudó, porque el límite es la CPU. El
nodo edge es un `t3.micro`, sin margen para darle más. Queda bajar la cantidad de llamadas que recibe.

Restricciones:

* **Chat ya recibe los cambios.** Consume `member.*`, `role.*`, `server.deleted`, `server.updated`,
  `server.suspended`, `channel.deleted` y `user.suspended`, y con ellos recalcula `canSend` de las sesiones
  abiertas o las cierra.
* **Una instancia por nodo.** La cola de eventos es una sola, durable y compartida: con varias instancias,
  cada evento llega a una. Las desconexiones por ban o kick ya dependen de eso.

**Decisión:**

* **Cache en memoria en `PermissionService.getChannelAccess`**, por usuario y canal. Se guarda la promesa,
  así los pedidos simultáneos del mismo usuario y canal (p. ej. 50 sockets abriéndose juntos) comparten una
  sola consulta.
* **Se guardan las respuestas 200 y 403.** Los errores (404, Server-Roles caído o con una respuesta
  inesperada) no: el siguiente pedido vuelve a preguntar.
* **Vence a los 30 s** (`PERMISSION_CACHE_TTL_MS`; 0 lo apaga) **o cuando termina el mute**, lo que pase
  primero. Así el timer de fin de mute de `EventConsumer` encuentra la respuesta nueva.
* **Cualquier evento que llega a `EventConsumer.handleEvent` vacía el cache entero**, antes de procesarlo.
  Todos los eventos de esa cola cambian quién ve o escribe en qué canal, y son pocos al lado de las lecturas.
  Lo que recalcula `canSend` después del evento ya ve la respuesta nueva.
* **Tope de 10 000 entradas**: al llegar, se vacía entero.
* `/check-message`, `/visible-channels`, `/member-ids` y los emojis no se cachean.

**Alternativas descartadas:**

| Alternativa | Por qué se descartó |
|---|---|
| Más pool de conexiones en Server-Roles | Probado en el estrés: no mejoró (y aumentó los `500`), porque el límite es la CPU. Además suma conexiones contra un RDS `db.t4g.micro` (~80 entre todos los servicios). |
| Más CPU o más procesos para Server-Roles | El nodo edge es un `t3.micro` que ya tiene repartida su CPU entre los límites del compose. |
| Cache en Redis | Una consulta de red por pedido en vez de cero, y vaciarlo entero pide un contador de versión o un `SCAN`. Hace falta recién con varias instancias. |
| Invalidar solo lo afectado (por usuario o por servidor) | El cache no sabe qué canales son de qué servidor sin guardarlo aparte, y los eventos de rol afectan a todos sus miembros. Vaciar todo es correcto y alcanza con la frecuencia de los eventos. |
| Cachear `/check-message` | Depende del texto de cada mensaje. Para sacarlo de Server-Roles, Chat tendría que traer la lista de palabras prohibidas y los emojis y revisar él mismo: otra decisión. |

**Consecuencias:**

* Un cambio de permisos se aplica en cuanto llega su evento, igual que antes para las sesiones abiertas. Si el
  evento se pierde o se atrasa, el cambio puede tardar hasta 30 s en aplicarse a los pedidos REST y a los
  WebSockets nuevos.
* Con varias instancias de Chat, solo la que recibe el evento vacía su cache: las demás esperan el
  vencimiento (hasta 30 s). Lo mismo que ya pasa con las desconexiones por evento. Para escalar a varias
  instancias, cada una necesita su propia cola (o avisarse por Redis pub/sub).
* En las pruebas de estrés `/access` es ~30 % de las llamadas a Server-Roles (el resto es `/check-message`,
  uno por mensaje, y `GET /servers`); en uso normal pesa más, porque las lecturas pasan todas por el guard.
* Los tests que cambian la respuesta de Core a mitad del test vacían el cache con
  `PermissionService.clearAccessCache()`, como lo haría el evento.
