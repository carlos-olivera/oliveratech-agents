# Seguridad / Security

> **English summary.** Report vulnerabilities privately (GitHub "Report a vulnerability" on this
> repository, or e-mail hola@oliveratech.com if you cannot use GitHub). Do not open public issues for
> security problems and never include real tokens or customer data in reports.

## Cómo reportar

Usa **"Report a vulnerability"** (GitHub Security Advisories) en este repositorio. Si no puedes usar
GitHub, escribe a **hola@oliveratech.com** con el asunto «Seguridad». No abras issues públicos para
problemas de seguridad. Incluye pasos para reproducir con el **servidor simulado**
(`pnpm sim:server`) y nunca pegues tokens reales, claves ni datos de clientes.

## Alcance

- Este repositorio: orquestador, guardrails, política de aprobación, presupuestos, CLIs.
- El servidor MCP, el camino del dinero y los datos viven en
  [oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform) (ver su `SECURITY.md`).

## Principios que no se negocian

- Un token por agente; la plataforma es la autoridad de permisos (deny by default). La allow-list del
  cliente es solo defensa en profundidad.
- Ningún agente puede mover dinero, marcar pagos, activar servicios ni escribir asientos: esas
  funciones no existen como herramientas.
- Sin secretos en el repo, en los prompts, en los logs ni en las trazas (las trazas nunca incluyen datos
  sensibles). Los valores de `.env.example` son marcadores.
- El estado en `data/` (conversaciones, aprobaciones pendientes, consumo) puede contener datos
  personales: se escribe con permisos `0600`, está fuera de git y debe tener retención definida en
  producción.
