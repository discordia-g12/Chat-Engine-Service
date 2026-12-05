# ADR-006: Presencia en Redis, con suscripción por el inbox

- **Estado:** Aceptado
- **Fecha:** 21/11/2026

## Contexto
El usuario elige su estado (Conectado, Ausente, No molestar, Invisible) y los demás lo ven en amigos, DMs y
miembros de un servidor. El estado elegido no salía del cliente, `activity_status` de Auth no se actualizaba y los
demás se enteraban por polling. La conexión ya vive en Chat (inbox y heartbeat), puede haber varias instancias, y
Chat no puede calcular quién mira a quién (los miembros de un servidor son de Core).

## Decisión
- El estado elegido se guarda en Redis sin vencimiento; la conexión, en una clave con TTL de 60 s renovada por el
  heartbeat. Lo que ven los demás se calcula al leer: desconectado, suspendido o invisible es `offline`.
- El cliente se suscribe por el inbox a los usuarios que tiene en pantalla; los cambios se publican en un único
  canal de Redis (`presence-updates`) y cada instancia los reenvía a sus sockets suscriptos.
- Solo se publican transiciones, no las renovaciones.
- La inactividad es de la sesión: con todas las pestañas inactivas, quien eligió Conectado se ve Ausente.
- El polling queda como respaldo, cada 60 s.

## Alternativas descartadas
- **Guardarlo en Auth:** dos servicios para un solo dato; la conexión ya está en Chat.
- **Avisar a amigos y conversaciones:** no cubre la lista de miembros de un servidor.
- **Publicar a todos los inbox:** crece con el cuadrado de los conectados.
- **Un canal de Redis por usuario observado:** miles de suscripciones; se puede cambiar sin tocar el cliente.
- **Inactividad como estado elegido:** al volver a entrar arrancaría Ausente.
- **Keyspace notifications de Redis:** requiere configuración y solo cubre una instancia caída.

## Consecuencias
- Si una instancia se cae, sus usuarios siguen figurando hasta que vencen las claves y llega el polling.
- La inactividad se junta por instancia: con varias, gana la última que renovó.
- No hay control de quién puede consultar la presencia de quién.
- Mobile cierra el inbox en segundo plano: figura desconectado, no ausente.
