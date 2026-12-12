# Curación de skills al cerrar la sesión (cierre de Engram)

Rama `cobies`, sobre los tres commits de `odd/tasks/dynamic-specialists.md`. El arquetipo `skill-curator` y el addon `assets/orchestrator-curation.md` existen; lo que falta es el **disparador** y la **raíz configurable** donde viven las skills del usuario.

## Specs

- **S1 Disparo en el cierre de Engram.** "se debe disparar al cerrar sesion al mismo tiempo cuando le digo a engram que cierre sesion por que la tarea de la sesion termino ahi tambien se dispara". El disparador es la llamada del padre a `mem_session_end` o `mem_session_summary`, observada en `pi.on("tool_call")` (`event.toolName` ya se usa así en `extensions/child-safety.ts:16`). Exactamente **un** aviso por sesión, visible y con `{ triggerTurn: true, deliverAs: "followUp" }` (el patrón de `extensions/gentle-ai.ts:13436`). Nunca en un hijo (`GENTLE_PI_AGENTS_CHILD === "1"`).
- **S2 Raíz configurable.** "debe actualizar de la carpeta que indicare o que configure el lugar de mis skills en este caso esta en : /home/cobies/.agents/skills". Precedencia: `GENTLE_PI_SKILL_CURATION_ROOT` → `<configHome>/skill-curation.json` con `{ "skillsRoot": "<ruta absoluta>" }` → default `~/.agents/skills`. El aviso nombra la raíz resuelta y los paths reales: el modelo nunca inventa dónde escribir.
- **S3 Crear o mejorar.** "para mejorar una existente o crear una nueva segun lo que se hizo en la sesion". El aviso pide **un** launch de `skill-curator` con `## Allowed edit surfaces` = la raíz configurada, y el arquetipo debe poder **editar** un `SKILL.md` existente (mejorarlo) cuando ya cubre el tema, no sólo proponer el cambio. Si nada califica, "no skill is warranted" sigue siendo la respuesta válida.
- **S4 Hueco exacto en la admisión.** `## Allowed edit surfaces` exige rutas relativas al repo y rechaza absolutas (`lib/bounded-writer-admission.ts:29`). Se abre **sólo** la raíz de curación: una ruta absoluta se acepta si y sólo si es exactamente la raíz configurada o algo debajo. Cualquier otra absoluta (`~`, `/etc`, otro home) sigue rechazada con el mensaje actual. Nada más se relaja.
- **S5 `session_shutdown` intacto.** Ninguna curación en ese handler, que es síncrono a propósito (`extensions/gentle-ai.ts:12532`). El cierre de Engram es el disparador; el shutdown no se toca.
- **S6 Evidencia antes de prosa.** RED primero para: precedencia y validación de la raíz, aviso único por sesión en cualquiera de las dos tools de cierre, silencio en hijos, y el hueco de absolutas (acepta la raíz y sus hijos, rechaza todo lo demás). El arquetipo actualizado y la doc se verifican por lectura del contrato, no por prosa.

## Tasks

- T1 [ ] S2, S4, S6 — `lib/skill-curation-close.ts` (nuevo): resolución de raíz con precedencia y validación, `curationSurfaces(root)`, helper del hueco de absolutas; opción nueva en `lib/bounded-writer-admission.ts` usada sólo por la admisión de `skill-curator`. Tests `tests/skill-curation-close.test.ts`. Route: gentle-ai-worker. Commit: —
- T2 [ ] S1, S5, S6 — cableado del disparador en `extensions/gentle-ai.ts`: `pi.on("tool_call")` sobre `mem_session_end`/`mem_session_summary`, guarda una vez por sesión, silencio en hijos, mensaje con la raíz y el pedido de un único launch. Tests de integración del hook. Route: gentle-ai-worker. Commit: —
- T3 [ ] S3 — `assets/agents/skill-curator.md` (mejorar en vez de sólo proponer; raíz configurable como destino) y `assets/orchestrator-curation.md` (disparador de cierre de Engram, raíz configurada, una vez por sesión). Docs en `docs/readme-reference.md` y `docs/gentle-shell.md`. Route: gentle-ai-worker. Commit: —
- T4 [ ] all — verificación independiente (aparece una ruta de escritura fuera del repo y un hook nuevo: `Risk: item 2` y `item 3`). Route: gentle-ai-verify. Commit: —

## Log

- **L1** (usuario, verbatim): "ok y el tema de lo que es al cerrar sesion que pueda analizar o delegar para que se actualice la carpeta de skills para mejorar una existente o crear una nueva segun lo que se hizo en la sesion"
- **L2** (usuario, decisión de disparo y raíz, verbatim): "se debe disparar al cerrar sesion al mismo tiempo cuando le digo a engram que cierre sesion por que la tarea de la sesion termino ahi tambien se dispara y debe actualizar de la carpeta que indicare o que configure el lugar de mis skills en este caso esta en : /home/cobies/.agents/skills"
- **E1**: `pi.registerCommand(nombre, {description, handler})` existe (`extensions/skill-registry.ts:1012`); `pi.on("tool_call", (event, ctx) => …)` expone `event.toolName`/`event.input` y admite handlers async (`extensions/child-safety.ts:16`, `extensions/gentle-ai.ts:13578`); el aviso que dispara turno ya se usa en `agent_end` (`extensions/gentle-ai.ts:13436`); `session_shutdown` es síncrono y no se toca.
- **D1** (decisión técnica): el disparador observa las tools de cierre de Engram en vez de un hook de ciclo de vida, porque es el momento que el usuario nombra y no bloquea el quit.
- **D2** (decisión técnica): el hueco de admisión es *exactamente* la raíz configurada y sus descendientes, no "cualquier absoluta bajo el home", para que la superficie de escritura fuera del repo sea una sola y auditable.
