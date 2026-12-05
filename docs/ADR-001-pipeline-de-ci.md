# ADR-001: Pipeline de CI

> Marcado: no es una decisión de diseño según la guía de documentación
> (describe la configuración del pipeline). Revisar si se conserva.

- **Estado:** Aceptado. La parte de CD quedó superada: hoy se despliega desde `main` (ver [README](../README.md#deploy)).
- **Fecha:** 10/09/2026

## Contexto
El TP exige un CI que corra en cada push, bloquee el merge si fallan los tests, con cobertura mínima del 70 % en
los servicios backend, y recomienda análisis estático de seguridad. El repo no tenía ningún workflow. El código
se había migrado antes de JavaScript a TypeScript, según el ADR 0002 de la organización.

## Decisión
- Tests con `node:test` (vía `tsx --test`) y cobertura con `c8`, con mínimo de 85 % (el mismo que Auth-User).
- `tsc --noEmit` como paso aparte.
- ESLint (flat config) con `typescript-eslint` y `eslint-plugin-security` como SAST.
- `npm audit --audit-level=high` informativo, no bloquea.
- La app (`buildApp()`) se separa del arranque (`server.ts`) para testearla sin abrir un puerto.
- El job `test` se configura como *required status check* en GitHub; el merge no es automático.
- CD fuera de alcance hasta decidir la plataforma de despliegue.

## Alternativas descartadas
- **Jest u otro framework de testing:** suma dependencias; `node:test` viene con Node.

## Consecuencias
- Ningún merge con tests, tipos o cobertura en rojo, si el check obligatorio está configurado.
- `npm audit` puede mostrar vulnerabilidades sin frenar el merge.
