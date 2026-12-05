# ADR-008: Cache en memoria del acceso a canales

- **Estado:** Aceptado
- **Fecha:** 04/12/2026

## Contexto
Casi toda operación sobre un canal consulta a Server-Roles qué puede hacer el usuario (`/access`), y la respuesta
cambia poco. En las [pruebas de estrés](https://github.com/discordia-g12/discordia-orchestrator/blob/main/docs/PRUEBAS-DE-CARGA.md)
Server-Roles fue el cuello de botella por CPU, en un nodo `t3.micro` sin margen. Chat ya consume los eventos que
cambian permisos, y hay una sola instancia por nodo con una cola compartida.

## Decisión
- Cache en memoria por usuario y canal; los pedidos simultáneos comparten una consulta.
- Se guardan las respuestas `200` y `403`, no los errores.
- Vence a los 30 s (`PERMISSION_CACHE_TTL_MS`, `0` lo apaga) o al terminar el mute.
- Cualquier evento de la cola lo vacía entero. Tope de 10 000 entradas.

## Alternativas descartadas
- **Más pool de conexiones en Server-Roles:** probado, no mejoró; el límite es la CPU.
- **Más CPU o procesos:** el nodo edge no tiene margen.
- **Cache en Redis:** una consulta de red por pedido e invalidación más compleja; solo hace falta con varias
  instancias.
- **Invalidar solo lo afectado:** requiere saber qué canal es de qué servidor; los eventos son pocos.
- **Cachear la revisión de cada mensaje (`check-message`):** depende del texto.

## Consecuencias
- Si un evento se pierde o se atrasa, un cambio de permisos puede tardar hasta 30 s en REST y WebSockets nuevos.
- Con varias instancias solo vacía su cache la que recibe el evento: antes de escalar, cada una necesita su cola
  o avisarse por Redis.
