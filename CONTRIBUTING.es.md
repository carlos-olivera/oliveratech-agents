# Cómo contribuir

[English](CONTRIBUTING.md) · [Español](CONTRIBUTING.es.md)

Gracias por tu interés. Estos agentes hablan con clientes reales y trabajan junto a un camino del dinero
real, así que la exigencia para cambiar guardrails, aprobaciones, presupuestos y permisos por rol es
deliberadamente alta.

## Configuración

```bash
pnpm install            # Node.js >= 20.19, pnpm según la versión fijada en package.json (corepack enable)
cp .env.example .env    # nunca hagas commit de .env; ya apunta a la plataforma simulada
pnpm sim:server         # opcional: plataforma MCP simulada con datos falsos en 127.0.0.1:8787
```

## Verificaciones (deben pasar antes de fusionar un PR)

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

`pnpm lint` corre eslint y `prettier --check`; `pnpm format` aplica Prettier.

La suite de tests corre **sin red**: usa una plataforma simulada (`src/sim/`) y un modelo con guion
(`test/support/`). No hacen falta red, clave de OpenAI ni tokens de la plataforma, y los tests deben seguir
así.

## Convenciones

- **El dinero se queda en la plataforma.** Ninguna llamada a herramientas puede llevar montos, precios,
  monedas, estados de pago ni estados de pedido decididos por un modelo. Los agentes solo _piden_ (cotizar,
  cobrar); la plataforma calcula y escribe.
- **Las allow-lists por rol son deny by default.** Una herramienta nueva necesita un permiso explícito en
  `src/config/roles.ts`, igual que en la lista de roles de la plataforma, y un test (`test/roles.test.ts`
  fija las listas).
- **Guardrails, aprobaciones y presupuestos necesitan tests**, incluidos los caminos de falla (fallar
  cerrado, escalar a una persona).
- **Sin datos reales en fixtures, ejemplos ni docs**: ni nombres, teléfonos, correos, NIT/CI, direcciones,
  precios, tokens ni claves reales. Usa valores claramente ficticios (`ana@example.com`, `miempresa.com`,
  `NIT 1234567019`, `sim-token-…-000000`, `+591 70000000`).
- **Ningún secreto en git.** Los valores reales viven en tu gestor de secretos o en el entorno de despliegue.
- **Las cifras de configuración van al entorno.** Presupuestos y topes de pauta se leen de variables de
  entorno; los valores por defecto del código son ilustrativos.
- Logs: pasa identificadores y conteos, nunca texto de mensajes ni datos personales; el logger redacta,
  pero no dependas de eso.
- Los textos en español (prompts, borradores, docs) usan español neutro con _tú_.
- TypeScript estricto, módulos ES, `import type` para los tipos.

## Commits y pull requests

- Usa [Conventional Commits](https://www.conventionalcommits.org/es/) (`feat:`, `fix:`, `docs:`, `test:`,
  `refactor:`, `chore:`…).
- Flujo simple, sin CLA y sin firma DCO:
  1. Haz un fork, crea una rama y haz commits enfocados.
  2. Abre un PR que describa el cambio, su riesgo (guardrails, aprobaciones, presupuestos, permisos) y cómo
     lo probaste.
  3. Una persona mantenedora lo revisa; la CI debe estar en verde.

Al contribuir aceptas que tu contribución se licencia bajo la Licencia MIT de este repositorio.

Preguntas e ideas: [Discussions](https://github.com/carlos-olivera/oliveratech-agents/discussions).
Problemas de seguridad: no abras un PR ni un issue; mira [SECURITY.md](SECURITY.md).
