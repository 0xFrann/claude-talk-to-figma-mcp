# Cómo acercar el fork al MCP oficial de Figma (2026-12-16)

## Resumen

- **El cupo del MCP oficial está agotado este mes.** `use_figma` sí cuenta. No sirve ni para leer LF hasta que se renueve.
- El oficial no tiene magia en la mayoría de los casos: es la Plugin API pública ejecutada por un script. Todo eso se puede traer al fork.
- El oficial **no verifica solo**: en un redimensionado que Figma ignora, tampoco avisa. La verificación la hace el script releyendo. El fork puede hacerlo mejor que el oficial, dentro de cada setter.
- Recomendación: primero verificación y huecos chicos, después un lote atómico de operaciones declaradas y recién después scripts libres.
- No escribí prototipo: el punto que decide el diseño (si `triggerUndo` sirve en nuestro plugin) solo se prueba en Figma real, no con el `figma` simulado de los tests.

## 1. Cómo lo logra el oficial

Claves de evidencia: **L** = llamada mía de hoy; **A** = llamadas de la comparación anterior (registro de sesión); **S** = skill del plugin `figma`; **E** = esquema de la herramienta; **D** = documentación pública.

| Capacidad | Cómo lo hace | Evidencia | ¿Fork? |
|---|---|---|---|
| Una llamada con script | `use_figma` recibe JavaScript (máx. 50.000 caracteres), lo envuelve en una función async dentro de un sandbox de plugin y devuelve el `return` como JSON | E; S `figma-use/SKILL.md` reglas 1 y 2; A: el error trae `PLUGIN_0_SOURCE … at <eval>` | Sí |
| Atomicidad | No documentada. Un script que falló no dejó 0 de 5 frames (solo creaciones). `figma.commitUndo` responde `"commitUndo" is not a supported API`, así que no usa el undo del plugin; infiero que descarta los cambios del lado del servidor. La skill prevé errores no atómicos (`safeToRetryWithoutCanvasRead: false`) | A, L, S regla 14; D no dice nada | Sí, con otro mecanismo (2.3) |
| Rollback de modificaciones | **Sin comprobar**: mi llamada de prueba fue la que rechazó el cupo | L | n/a |
| Verificar cambios | No es automático. `resize` sobre un texto en una instancia quedó en 203×15 pidiendo 120×16, sin error. La skill manda releer y devolver IDs en el mismo script, y sacar captura | L; S reglas 5 y 15 | Sí |
| Truncado | `textTruncation = 'ENDING'` + `maxLines`; releído: `ENDING`, 1 | L | Sí. Hoy el fork solo acepta `textAutoResize: TRUNCATE` en `create_text`, sin `maxLines` |
| Color por rango, arcos, grid, exponer instancias | `setRangeFills`, `arcData`, `layoutMode = 'GRID'`, `isExposedInstance` | A (sonda); D; S `plugin-api-standalone.d.ts` | Sí, faltan herramientas |
| Redimensionar secciones | `resizeWithoutConstraints` (496×496 → 600×400) | L; D SectionNode | Sí |
| Páginas de 80.000 nodos | El script recorre todo sin presupuesto propio. En su entorno `skipInvisibleInstanceChildren` es `true`. La skill recomienda `findAllWithCriteria`, acotar al ancestro y una llamada por página. `get_metadata` devuelve XML mínimo (id, nombre, posición, tamaño) | L, A, S | Sí, paginando |
| Capturas en línea | `await node.screenshot()` dentro del script (método del entorno, no figura en la doc pública de la Plugin API) | S `SKILL.md` §5 | Sí, con `exportAsync` |
| Key de componente | `node.key` | L | Sí |
| `get_design_context` | React + Tailwind con `var(--lf-…, fallback)` tomados del code syntax WEB, `data-node-id`, props a partir de las variantes, URLs de assets, lista de estilos e instrucciones de adaptación. Acompaña `get_variable_defs` (var → valor). La implementación interna no es pública | A; D blog "TL;DR on MCP" | Sí, más simple (2.5) |
| Sin Figma abierto | Corre en servidores de Figma | A | **No** |

Límites documentados del oficial: respuesta de hasta 48 KB según developers y 20 KB según help.figma.com (se contradicen); imágenes nuevas solo con `upload_assets`; Code Connect pide Dev o Full en Organization o Enterprise (A).

### Lo que aprendí del sandbox

| Comprobación | Resultado |
|---|---|
| `eval`, `Function` en `use_figma` | funcionan |
| `AsyncFunction` en `use_figma` | funciona |
| `AsyncFunction` en un plugin de desarrollo | restringido según el código de figma-console-mcp (MIT), que usa `eval` con una IIFE async ([code.js, línea 556](https://github.com/southleft/figma-console-mcp/blob/main/figma-desktop-bridge/code.js)) |
| `commitUndo` / `triggerUndo` en un plugin de desarrollo | documentados ([API](https://developers.figma.com/docs/plugins/api/figma/)); **sin probar en el nuestro** |

## 2. Backlog priorizado

| # | Mejora | Ganancia | Costo | Riesgo | ¿Plugin API? |
|---|---|---|---|---|---|
| 0 | Sonda de undo y `eval` | Decide 3 y 6 | Muy chico | Ninguno en `mcp-bench` | Sin confirmar |
| 1 | Verificación en todos los setters | Se acaban los "éxito" falsos | Medio | Bajo; avisos falsos por redondeo | Sí |
| 2 | Huecos chicos | Cubre casi toda la diferencia funcional | Chico | Bajo | Sí |
| 3 | `apply_operations` atómico | Decenas de llamadas → 1, sin restos | Grande | Medio | Sí |
| 4 | Recorrido paginado | Auditar páginas enteras | Medio | Bajo | Sí |
| 5 | `get_design_context` propio | Diseño a código con `var(--lf-…)` | Medio | Medio: calidad del CSS | Sí |
| 6 | `run_script` | Bucles y condiciones en una llamada | Medio sobre 3 | Alto | Sí |

### 2.1 Verificación después de escribir

Hoy ningún handler compara lo leído con lo pedido (80+ comandos de escritura revisados). Varios devuelven lo pedido como si fuera lo aplicado: `set_fill_color`, `set_variable`, `apply_variable_to_node`, `set_grid`, `set_guide`, los de imagen.

**Contrato.** Toda escritura devuelve `applied: {campo: valor releído}`. Si algo difiere:

```json
{"error":"NOT_APPLIED","nodeId":"4:8","fields":[{"field":"width","requested":120,"actual":203,"hint":"texto dentro de una instancia: cambiar en el componente principal"}]}
```

Es error y no aviso, para que un agente no siga de largo.

**Diseño.** Una tabla en `code.js`: comando → `{read(node), expected(params)}`, y un solo `verify()` que la usa después del handler. Tolerancia de 0,01 en números y 1/255 en color. La misma tabla sirve de snapshot para el rollback de 2.3.

**Arreglos que van juntos.**
- `setTextContent` ignora el `false` de `setCharacters` y responde éxito.
- `set_multiple_text_contents` deja el resaltado naranja si falla a mitad.

**Tests** (`tests/helpers/plugin-sandbox.ts`): un fake que ignora `resize` → `NOT_APPLIED`; redondeo dentro de tolerancia → éxito; `setCharacters` falla → error y fills restaurados; un test que recorra la lista de comandos de escritura y exija una entrada en la tabla.

### 2.2 Huecos chicos

| Cambio | Contrato | Test |
|---|---|---|
| `set_text_properties` (nueva) | `{nodeId, maxLines?, textTruncation?, ranges?: [{start, end, color?, variableId?}]}` | valores releídos; rango fuera de límites → error sin escribir |
| `resize_node` en secciones | usa `resizeWithoutConstraints` si `type === 'SECTION'` | sección cambia de tamaño |
| `key` en `get_node_info` | en `COMPONENT` y `COMPONENT_SET` | el campo aparece |
| `set_node_properties` | suma `arcData`, `isExposedInstance` | exponer fuera de un componente → error claro |
| `set_auto_layout` | `layoutMode: 'GRID'` con filas, columnas y gaps | relectura |

Cierra las filas `component-key-by-node` y `section-resize`.

### 2.3 `apply_operations`: lote atómico con guardas

Operaciones declaradas, sin JavaScript. Reutiliza los handlers actuales.

```json
{"operations":[
  {"ref":"card","command":"create_frame","params":{"parentId":"1:2","x":0,"y":0,"width":320,"height":200}},
  {"command":"set_fill_color","params":{"nodeId":"$card.id","r":1,"g":1,"b":1}}
 ],
 "allowDestructive":false}
```

Respuesta: `{ok:true, results:[{ref, command, nodeId, applied}]}` o `{ok:false, failedAt, error, rolledBack:true, rollbackErrors:[]}`.

**Guardas.**
- Lista positiva de comandos: solo los que tienen inversa definida. Quedan afuera páginas, modos, agrupar, convertir y detach.
- `parentId` obligatorio en creaciones, validado en el plugin. Hoy lo valida el relay, que no vería las operaciones internas.
- `delete_node` solo con `allowDestructive: true`, y se ejecuta al final, cuando todo lo demás salió bien.
- Máximo 200 operaciones, 1 MB de entrada y 48 KB de respuesta.

**Atomicidad.** Antes de cada operación se guarda un snapshot con la tabla de 2.1. Si algo falla, se restaura en orden inverso y se borra lo creado. Si el plugin se cierra a mitad, no hay rollback: la respuesta de error no puede prometerlo.

Alternativa si la sonda 0 sale bien: `commitUndo()` al empezar y `triggerUndo()` al fallar. Es mucho menos código y cubre más comandos, pero puede deshacer también lo que una persona haya editado en ese intervalo. Por eso prefiero el journal.

**Relay.** El timeout de 120 s por comando no se reinicia con `progress_update`; un lote largo moriría ahí. Hay que reiniciarlo con cada progreso.

**Tests:** falla en la operación 3 de 5 → estado idéntico al inicial; `$ref` inexistente → error antes de escribir; borrado sin permiso → rechazo; borrado permitido más fallo posterior → el nodo sigue; comando fuera de la lista → rechazo; 201 operaciones → rechazo.

### 2.4 Recorrido paginado

`find_nodes`:

```json
{"rootId":"81:76596","types":["TEXT"],"nameContains":"","fields":["name","fills","boundVariables"],"limit":500,"cursor":null}
```

Devuelve `{nodes, nextCursor, scanned}`. Sin estado en el plugin: el cursor es el camino de índices desde la raíz, más el id del último nodo para detectar que el árbol cambió (`CURSOR_STALE`). Activa `skipInvisibleInstanceChildren` (opción `includeHidden` para apagarlo), cede cada N nodos y corta por cantidad o por bytes. No reemplaza el presupuesto de 2.000 de `get_node_info`, que protege contra la caída.

Segundo paso: `audit_bindings`, que hace dentro del plugin lo que hoy hace `tools/ds/audit.mjs` de LF y devuelve solo los valores crudos.

**Tests:** árbol de 10.000 nodos falsos: la unión de las páginas es el árbol sin repetidos; cursor viejo → `CURSOR_STALE`.

### 2.5 `get_design_context` propio

`get_design_context({nodeId, depth, format: "tree" | "jsx", includeScreenshot})`

- `getCSSAsync()` da el CSS del panel Inspect por nodo ([tipos, línea 4108](https://developers.figma.com/docs/plugins/api/node-properties/)). **Falta confirmar** que ya traiga `var()` según el code syntax; si no, se sustituye con `boundVariables` + `codeSyntax.WEB`.
- Devuelve: árbol compacto con CSS y `data-node-id`, mapa `var → valor`, estilos de texto y efecto, props de variantes, íconos como SVG y captura.
- Empezar con `format: "tree"`. El agente escribe React mejor desde datos exactos que desde un generador nuestro a medias, y LF no usa necesariamente Tailwind.
- Los prefijos `--lf-` salen del archivo (code syntax), no del código: sirve para cualquier sistema.

**Tests:** nodo con variables → `var(--x, fallback)`; variable sin code syntax → valor crudo y listado en `unmapped`; instancia → nombre del set y props; salida grande → árbol con stubs.

### 2.6 `run_script`

`run_script({code, parentId, allowRemove: false, timeoutMs})`, con `eval` de una IIFE async.

Las guardas sobre JavaScript libre no son una barrera: un script puede llegar a `figma` por otro camino. Dos opciones:

| Opción | Guardas y rollback | Poder |
|---|---|---|
| Fachada `api` (`get`, `find`, `create`, `set`, `remove`) sobre el journal de 2.3; `figma` tapado | Reales contra accidentes, rollback exacto | Menor |
| `figma` completo | Solo por convención; rollback depende de `triggerUndo` | Igual al oficial |

Recomiendo la fachada. **Tests:** error a mitad → sin cambios; `api.remove` sin permiso → error; crear sin padre → usa `parentId`; bucle que excede `timeoutMs` entre llamadas a `api` → corta y revierte. Un bucle sin llamadas a `api` no se puede interrumpir.

## 3. Investigación web

La hizo un subagente Haiku. **[V]** = página o archivo leído; **[S]** = solo un fragmento de búsqueda.

### Hallazgos

- [V] La [página de límites](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/) dice 20 por mes para View/Collab, que los límites aplican a las herramientas de lectura y que "tools that write to Figma files" están exentas "such as" `create_new_file`, `add_code_connect_map`, `generate_figma_design`, `whoami`, `send_feedback`. `use_figma` no figura, y en la práctica contó.
- [V] La doc de [write to canvas](https://developers.figma.com/docs/figma-mcp-server/write-to-canvas/) no habla de atomicidad ni rollback.
- [V] [`commitUndo`](https://developers.figma.com/docs/plugins/api/properties/figma-commitundo) marca puntos en el historial; no deshace.
- [S] Hay [reportes en el foro](https://forum.figma.com/archive-21/enable-a-single-undo-for-multiple-operations-31082) de comportamientos inesperados del undo en plugins.
- [V] El [blog de Figma](https://www.figma.com/blog/the-tldr-on-mcp/) recomienda definir code syntax en las variables para que el contexto salga con los nombres del código.

### Qué se puede reutilizar

| Proyecto | Licencia | Qué tomar |
|---|---|---|
| [arinspunk/claude-talk-to-figma-mcp](https://github.com/arinspunk/claude-talk-to-figma-mcp) (upstream) | MIT [V] | Base actual |
| [0xFrann/claude-talk-to-figma-mcp](https://github.com/0xFrann/claude-talk-to-figma-mcp) (el nuestro) | MIT [V], con los avisos de sonnylazuardi y arinspunk | n/a |
| [grab/cursor-talk-to-figma-mcp](https://github.com/grab/cursor-talk-to-figma-mcp) (original) | MIT [V] | Cambios posteriores a revisar |
| [southleft/figma-console-mcp](https://github.com/southleft/figma-console-mcp) | MIT [V] | Ejecución con `eval`; validación previa; estado "ocupado" por archivo tras un timeout ([arquitectura](https://docs.figma-console-mcp.southleft.com/architecture)) |
| [GLips/Figma-Context-MCP](https://github.com/GLips/Figma-Context-MCP) (Framelink) | MIT [V] | Simplificación del contexto de diseño. No leí su código; hay que leerlo antes de 2.5 |

MIT permite reutilizar conservando el aviso de copyright y la licencia en las copias o partes sustanciales. Otros forks vistos solo en búsquedas no tienen licencia comprobada: no copiar nada de ellos.

### Ideas sumadas al backlog

- Estado "ocupado" por canal después de un timeout, para no apilar comandos sobre un plugin colgado.
- Usar los nombres del oficial (`get_design_context`, `get_metadata`, `get_variable_defs`, `get_screenshot`) para que migrar en cualquier dirección sea fácil.
- Al ser un fork público, 2.1, 2.3 y 2.5 son buenos candidatos a proponer upstream.

## 4. Cupo gastado

| Momento | Llamadas que cuentan | Acumulado |
|---|---|---|
| Comparación anterior (registros de este mes) | 2 `get_metadata`, 1 `get_screenshot`, 1 `get_design_context`, 1 `get_variable_defs`, 1 `get_code_connect_map`, 13 `use_figma` | 19 |
| Mía 1: `use_figma`, sandbox, undo y redimensionado | 1 | 20 |
| Mía 2: `use_figma`, rollback de modificaciones | **rechazada**: "You've reached the Figma MCP tool call limit on the Starter plan" | 20 |

- Gasté **1 llamada** (más 1 rechazada) y **0 de lectura**. No quedan llamadas este mes.
- Cómo comprobé que `use_figma` cuenta: sumé las llamadas anteriores en los registros sin gastar ninguna. Con solo 6 lecturas, la segunda mía habría pasado; el límite cortó exactamente en la número 21.
- `create_session`, `create_new_file` y `whoami` no entran en la cuenta (la suma solo cierra así).
- El dato de "quedan unas 14" y la inferencia del informe anterior ("`use_figma` no cuenta") eran incorrectos.
- En `mcp-bench` quedó una sección `lab-research` con un componente y una instancia. No escribí en LF ni toqué el relay o el plugin.

## 5. Decisiones para Franco

1. **¿Se aprueba el orden 0 → 1 y 2 → 3 → 4 → 5 → 6?** Recomiendo que sí; 1 y 2 sirven aunque el resto no se haga.
2. **¿Puedo cargar un segundo plugin de desarrollo en Figma desktop para la sonda 0?** Usa otro manifest, canal de prueba y `mcp-bench`. No toca el vivo, pero toma el foco un momento.
3. **`run_script`: ¿fachada o `figma` completo?** Recomiendo la fachada.
4. **Lote atómico: ¿journal o undo de Figma?** Recomiendo journal; el undo puede pisar ediciones tuyas.
5. **¿Qué se hace con el plan híbrido anterior?** Con asiento View el oficial da 20 llamadas por mes: no alcanza ni como camino secundario. Recomiendo tratar el fork como único camino.
