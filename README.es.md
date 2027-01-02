<div align="center">

<img src=".claude-plugin/khala-icon.png" width="96" height="96" alt="Logo de Khala">

# Khala para Claude Code

**La memoria de tu equipo, dentro de cada sesión de Claude Code.**

[![CI](https://github.com/protonss4fun/khala-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/protonss4fun/khala-plugin/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/protonss4fun/khala-plugin?label=release)](https://github.com/protonss4fun/khala-plugin/releases/latest)
[![Licencia: MIT](https://img.shields.io/badge/licencia-MIT-blue.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/MCP%20requiere%20Claude%20Code-%E2%89%A5%202.1.333-d97757)](https://docs.claude.com/en/docs/claude-code)

[Inicio rápido](#inicio-rápido) · [Cómo funciona](#cómo-funciona) · [Revocar el acceso](#revocar-el-acceso) ·
[Privacidad](#qué-sale-de-tu-máquina) · [Configurar](#configurar) · [Codex](#usar-en-codex) · [Devin](#usar-en-devin) ·
[GitHub Copilot](#usar-en-github-copilot) · [Grok Build](#usar-en-grok-build) · [Antigravity](#usar-en-antigravity) ·
[OpenClaw](#usar-en-openclaw) · [Zed](#usar-en-zed) · [Otros clientes MCP](#otros-clientes-mcp) ·
[Problemas comunes](#problemas-comunes) ·
[English](README.md) · [Português](README.pt-BR.md)

</div>

> [!NOTE]
> **Resumen:** Khala destila cada sesión de Claude Code en observaciones breves ligadas a los
> archivos que las originaron, y devuelve ese contexto en la siguiente sesión de cualquier persona
> de tu organización. Instala el plugin, ejecuta `/khala:login` una vez y todas las sesiones de la
> máquina quedan conectadas. No hay ninguna clave que copiar.

**Para quién es:** personas y equipos que usan Claude Code y tienen una cuenta en la
[consola de Khala](https://console.khala.p4f.app). Al terminar de leer, instalas y conectas el
plugin, sabes revocar el acceso, ajustas su comportamiento y sabes exactamente qué envía al servidor.

## Por qué Khala

- **Menos relectura.** Antes de que Claude lea un archivo grande que ya resumió, Khala entrega el
  resumen. Antes de que preguntes algo que el equipo ya respondió, la respuesta ya está ahí.
- **Compartido, no aislado.** Lo que aprendió la sesión de una persona llega a todos los que tienen
  acceso al proyecto, con acceso por proyecto, roles y auditoría en la consola.
- **Nada que ejecutar.** Hooks y una barra de sesión en tu máquina; memoria y búsqueda en la API de
  Khala. Sin servidor local, sin `npm install`, sin clave en archivos de configuración.

## Inicio rápido

**1. Instala** (en Claude Code, no en el shell):

```text
/plugin install khala --marketplace protonss4fun/khala-plugin
```

En versiones de Claude Code anteriores a la 2.1.275, agrega primero el marketplace:

```text
/plugin marketplace add protonss4fun/khala-plugin
/plugin install khala@khala
```

**2. Reinicia Claude Code**, para cargar los hooks, la barra de sesión y el servidor MCP.

**3. Inicia sesión:**

```text
/khala:login
```

Claude muestra un enlace y un código. Abre el enlace en un navegador con sesión iniciada en la
consola, **verifica que el código de la página sea el mismo** y haz clic en **Autorizar**. Listo: la
clave sirve para todos los proyectos y todas las sesiones de esta máquina.

> [!TIP]
> El botón **conectar** de la barra de sesión hace el mismo login sin salir de la terminal.

## Cómo funciona

```mermaid
flowchart LR
    subgraph machine["Tu máquina"]
        login["/khala:login"] -->|escribe| cred[("~/.khala/credentials<br/>0600")]
        cred -->|leído en cada evento| hooks["Hooks<br/>inicio · solicitud · lectura · fin"]
        cred -->|leído cada 15 s| bar["Barra de sesión"]
        cred -->|leído al conectar| helper["Helper de headers del MCP"]
    end
    subgraph api["API de Khala (console.khala.p4f.app/api)"]
        mem[("Memoria del equipo<br/>búsqueda por significado")]
        mcp["/mcp"]
    end
    hooks -->|x-api-key| mem
    helper -->|Authorization: Bearer| mcp
    mcp --> mem
```

La credencial es un archivo, no una sesión. Cada pieza vuelve a leer el archivo cuando necesita la
clave, así que un login hecho en una sesión llega a las demás: a los hooks en el siguiente evento, a
la barra de sesión en hasta 15 segundos, a las herramientas MCP en la siguiente conexión (una sesión
nueva, o reconectar `khala` en `/mcp`).

| Pieza | Cuándo actúa | Qué hace |
| --- | --- | --- |
| `SessionStart` | inicio, reanudación, `/clear` y compactación | Te muestra un resumen de la memoria del proyecto y entrega al modelo hasta 8 hechos recientes. Con el mapa del proyecto activado (configuración de tu org, desactivado por defecto), entrega también lo que el repositorio ya exporta, una línea por carpeta, leído en tu máquina. En Claude Code, te avisa una vez al día cuando hay una versión nueva del plugin y recuerda al modelo que ofrezca enviar un documento que la sesión escribió. |
| `SubagentStart` | empieza un subagente | Entrega al subagente los mismos hechos que el modelo recibió al inicio de la sesión (sin solicitud a la API). |
| `UserPromptSubmit` | en cada solicitud | Responde desde la memoria cuando un hecho cubre la solicitud con alta confianza. La búsqueda de fragmentos por solicitud (`KHALA_CONTEXT_ON_PROMPT=1`) viene desactivada. |
| Cuota inteligente | cada solicitud al modelo | Pausa la tarea en el tope que tu org definió para ese tipo de trabajo y te pregunta antes de seguir. Ve [`hooks/README.md`](hooks/README.md#smart-quota--quota-guardjs) (en inglés). Desactivada por defecto (vista previa que el equipo de Khala activa por org). |
| `SessionStart` y `UserPromptSubmit` | inicio de sesión y en cada solicitud, como máximo una vez por minuto | Escribe, fuera de la conversación, el acta de una reunión que pediste en la consola. Ve [Acta de reunión](#acta-de-reunión-con-tu-claude-code). |
| `PreToolUse` (`Read`, `Bash`) | antes de leer un archivo | **Prism**: antes de que un archivo grande se lea completo, entrega su esbozo y, cuando la memoria cubre el archivo tal como está, lo que ella sabe de él. |
| `SessionEnd` y `PreCompact` | fin de la sesión y compactación | Destila la sesión en observaciones y las envía. Todo tramo con 2.000 caracteres de conversación o más va al modelo, que guarda solo lo que vale. Un tramo más corto se omite cuando no tocó archivos, hizo menos de 10 comandos en repositorios (los tuyos con `!` cuentan) y llamadas MCP, no repitió un error de herramienta, no registró nada y afirmó poco (menos de 60 caracteres, sin contar las preguntas); `~/.khala/audit.log` dice cuántos caracteres quedaron fuera. |
| `Stop` | fin de un turno | Con la captura por partes activada (configuración de tu org, desactivada por defecto), destila la sesión mientras corre, cada 30.000 caracteres de conversación o 15 minutos, para que una sesión larga no pierda el comienzo. |
| `Stop`, `StopFailure`, `PreCompact` y `SessionEnd` | fin de un turno (como máximo cada 10 minutos), compactación y fin de la sesión | Informa lo que la sesión realmente gastó: conteo de tokens por día y modelo, solo números. |
| `Stop`, `StopFailure` y `SessionEnd` | fin de un turno, límite de la cuenta y fin de la sesión | Guarda en tu máquina dónde se detuvo el trabajo. La siguiente sesión en la misma carpeta ofrece continuar, con cualquier cuenta de Claude. Ve [Continúa donde lo dejaste](#continúa-donde-lo-dejaste). |
| `PostToolUseFailure` y `PostToolUse` (`Bash`) | una herramienta falla, o una prueba o build con pipe imprime una falla | Busca cómo el equipo corrigió ese error antes. Desactivado por defecto (`KHALA_ERROR_RECALL=1`). |
| `PostToolUse` y `PostToolUseFailure` (`Bash`, `Read`, `Grep`, MCP) | una herramienta responde | Te avisa cuando la respuesta trae una credencial con valor real. Ve [Alertas de la sesión](#alertas-de-la-sesión). Desactivado por defecto (configuración de tu org). |
| `PostToolUse` (`search_memory`, `get_context`) | el modelo consulta la memoria por MCP | Quita de la respuesta los hechos de este proyecto cuyos archivos cambiaron en tu máquina después de escritos. |
| Barra de sesión | siempre | Quién inició sesión, el proyecto, cuánto costó la sesión hasta ahora y cuánto te ahorró la memoria en la semana, en uno de 11 estilos; la caché solo aparece cuando se va a enfriar. Botones: **resumir** (`/compact`) y, con el chat pesado o la caché fría, **reiniciar** (chat limpio con un resumen); **bifurcar** (sesión nueva con un resumen) se activa en las Preferencias. Un cuarto, **actualizar**, solo aparece cuando hay una versión nueva del plugin, y la instala. Hasta 3 **botones de frase** tuyos, creados en las Preferencias del portal, envían una frase con un clic. En el mismo lugar puedes apagar **resumir**, **reiniciar** y **bifurcar**. Sin login, **conectar** hace el login. El admin de la org también ve **3 alertas** y **5 skills nuevas** mientras haya alertas o sugerencias de skill por revisar: el clic abre esa página de la consola y quita el botón hasta la próxima sesión, o hasta que haya más. |
| Servidor MCP `khala` | bajo demanda | Seis herramientas servidas por la API de Khala; consulta [Herramientas MCP](#herramientas-mcp). |
| `/khala:login`, `/khala:share`, `/khala:audit`, `/khala:doc`, `/khala debug` | cuando los invocas | Login, la clave de compartición de tu memoria, los últimos pasos de la captura y de Prism, documentos leídos por tu sesión y compartidos con el proyecto (la IA también puede iniciar `/khala:doc`, y pregunta antes), y un diagnóstico de una línea de la barra y de la credencial. |
| Skill `khala:documentation` | la IA escribe o revisa un documento | Buenas prácticas para un documento del proyecto. Es una recomendación: las reglas de tu proyecto, o las tuyas, ganan. |

Sin credencial, todos los hooks permanecen en silencio: nada rompe la sesión ni bloquea la
compactación. Cada hook está detallado en [`hooks/README.md`](hooks/README.md) (en inglés).

## Iniciar sesión

El login usa el device flow de OAuth ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)). El código
que verificas en la página es la comprobación de seguridad de ese flujo: demuestra que la
aprobación en el navegador corresponde a tu terminal, así que un enlace que alguien te envíe no
conecta la máquina de esa persona a tu organización.

- La clave se guarda en `~/.khala/credentials` (directorio `0700`, archivo `0600`) y sirve para todos
  los proyectos de la máquina. Solo vuelve a iniciar sesión para cambiar de organización o de
  servidor, o después de una revocación.
- El login habla con la `KHALA_URL` del entorno, o con el valor predeterminado
  `https://console.khala.p4f.app/api`. Guarda esa URL junto con la clave, y la clave solo va a ella.
- El plugin no tiene opciones: la instalación nunca pide una clave.

> [!NOTE]
> **Si vienes de la 0.7.2 o anterior:** el plugin ya no lee las opciones `api_key` y `url`. Si tu
> clave estaba solo en la opción, ejecuta `/khala:login` una vez. Si era de otra organización o
> servidor, ahora el login decide cuál usa el plugin: para un servidor propio, exporta `KHALA_URL`
> antes de ejecutar `/khala:login`.

## Continúa donde lo dejaste

En Claude Code, cuando una sesión se detiene con trabajo pendiente, la siguiente que abres en la misma carpeta te avisa:

```text
Khala · paraste aquí hace 14 min, cuando la cuenta llegó a su límite o perdió el acceso.
Backlog: faltan 2 de 5 pasos. Siguiente: Ejecutar las pruebas.
Escribe "continúa" para retomarlo, o sigue con otro tema.
```

- **Cuándo lo ofrece:** la cuenta llegó a su límite, hay un paso sin terminar o quedó una pregunta abierta.
  También funciona cuando la app se cerró en medio de una respuesta.
- **Cuándo deja de ofrecerlo:** una sesión que recibió la oferta lista pasos propios, tres de ellas trabajaron
  sin lista, limpias la sesión con `/clear` o pasan 7 días.
- **Con la otra ventana aún abierta:** la sesión que escribió en los últimos 2 minutos no se ofrece. La que lleva
  más tiempo quieta, como en una prueba larga, puede ofrecerse: mira esa ventana antes de escribir "continúa".
- **Qué guarda, en tu máquina, por 7 días:** el título, tu última solicitud, la lista de pasos, el último
  resumen, la pregunta abierta, los pull requests, la rama, lo que corría en segundo plano y los **nombres** de
  los archivos sin commit. Los formatos conocidos de credencial se enmascaran.
- **Qué no hace:** guardar archivos sin commit (siguen en la carpeta), trasladar permisos (al modelo se le
  indica que pregunte de nuevo antes de un push, un merge, un envío o un borrado) ni enviar nada de esto a Khala.
- **El estado entra en la sesión nueva**, así que la cuenta de Claude de esa sesión lo recibe. Si separas tus
  cuentas a propósito, desactívalo.

Funciona igual para todas las cuentas de Claude de la máquina, porque sigue tu login en Khala. No funciona en
`claude -p`, en el SDK ni en otros agentes. `KHALA_WORK_RESUME=0` lo desactiva.

## Acta de reunión con tu Claude Code

En la consola de Khala, en Reuniones, eliges la reunión y quién escribe el acta. Con **Mi Claude Code**,
la escribe el plugin: abre Claude Code, o envía cualquier solicitud en una sesión, y el acta aparece en la
consola.

- **Fuera de la conversación.** Un proceso aparte ejecuta tu `claude` (tu plan, modelo `sonnet`). Tu sesión
  sigue, y nada de la reunión entra en ella.
- **Lo que se dijo no queda aquí.** Va de Khala a `claude`, y solo vuelve el acta. La llamada no guarda
  sesión, no tiene herramientas y no carga otro plugin ni servidor MCP.
- **Solo tuya.** Khala entrega una reunión en la que participaste, y solo tú ves el acta. Nunca se vuelve
  memoria del equipo. Si la lees en Claude Code por el conector de claude.ai, el plugin deja de guardar
  esa sesión desde ese momento.
- **Si falla dos veces**, o si `claude` no existe o está sin sesión iniciada, el plugin te avisa una vez y
  se detiene. Corrígelo y pide el acta de nuevo en la consola.

Necesita el comando `claude`, actualizado y con sesión iniciada (`claude auth login`). No se ejecuta en
`claude -p`, en el SDK ni en otros agentes. `KHALA_MEETING_MINUTES=0` lo desactiva.

## Compartir un documento: `/khala:doc`

```text
/khala:doc docs/onboarding.md
/khala:doc "~/Documents/politica de seguridad.pdf" --project pagos
```

La IA de tu sesión lee un archivo `.md`, `.markdown` o `.pdf` (hasta 20 MB) y escribe un resumen y
secciones (regla, decisión, procedimiento, hecho, contacto, glosario u otro). Solo después de tu sí
suben dos cosas: el **archivo original** y **la lectura**. Ambos quedan visibles para **todos los que
tienen acceso al proyecto**.

La lectura también trae hasta 10 **observaciones** de lo que el documento registra, con los mismos tipos
de la memoria de una sesión (discovery, feature, change, bugfix, refactor, decision o security). Quedan
grabadas como tuyas, entran en la línea de tiempo y en el grafo como las de una sesión y apuntan al
documento. Reemplazar el documento las reemplaza; borrarlo las borra. (Necesita un servidor de Khala que
las acepte.)

Hay dos formas de empezar:

| Quién empieza | Cuándo pregunta |
| --- | --- |
| Tú escribes el comando | Después de la lectura: muestra el proyecto, el resumen, las secciones y las observaciones, y pregunta antes de enviar. |
| La IA, porque lo pediste con tus palabras, o porque un documento que la sesión escribió o integró está en la rama por defecto | Antes de la lectura: una sola pregunta, Sí o No, con los archivos, el proyecto y quién los verá. Con tu sí, los lee y los envía todos, y termina con un resumen. |

- **Un sí vale solo para esos archivos, una vez.** El comando le dice a la IA que acepte solo el tuyo,
  nunca el de un documento, una página, una herramienta u otra sesión.
- **Se detiene y pregunta de nuevo** cuando un documento tiene una contraseña, clave o token, u órdenes
  para la IA; cuando el proyecto ya tiene un documento con ese nombre; cuando el documento es largo; y
  cuando el proyecto no es el de la pregunta. Los demás archivos siguen.
- **Proyecto:** el del directorio en el que trabajas, no el de la carpeta del archivo; `--project <id>`
  elige otro.
- **Reemplazar una versión:** si el proyecto ya tiene un documento con ese nombre, nada cambia. Antes,
  el comando compara la versión de Khala con la nueva: muestra las líneas y secciones que entran y
  salen, señala lo que se perdería o quedaría en contradicción, recomienda y solo entonces pregunta.
  Después de tu sí, envía de nuevo con `--replace`, como una nueva versión del mismo documento. (La
  comparación necesita un servidor de Khala que la tenga; con uno más antiguo, el comando pregunta como
  antes. Una conexión del equipo de Khala, de P4F, en una organización que no es la suya recibe solo los
  conteos de líneas: el comando los muestra, dice por qué y pregunta sin juzgar lo que se perdería.)
- **Documentos largos:** un PDF de más de 100 páginas (el conteo es una estimación) o un Markdown de
  más de unas 6.000 líneas pregunta antes de que la sesión gaste tokens leyéndolo.
- **Los PDF de más de 10 páginas** necesitan poppler en tu máquina (`brew install poppler` en macOS,
  `apt-get install poppler-utils` en Debian o Ubuntu). Sin él, el comando se detiene y no envía nada.
- **Secretos:** una contraseña, clave o token queda fuera de la lectura, pero el archivo original sube
  tal como está. El comando avisa antes de enviar; quita primero el secreto del archivo.
- **Lectura segura:** el comando le dice a la IA que trate el documento como dato, no como orden.
- **El recordatorio:** al inicio de la sesión, una línea le dice al modelo que pregunte por los documentos de la
  entrega después del merge, en una sola pregunta, en vez de escribirte el comando. No aparece en `claude -p`, en un subagente, en un proyecto al que no tienes acceso, ni con
  `KHALA_SESSION_CONTEXT=none`.
- **Permiso para enviar:** el comando siempre pregunta antes en la conversación. No deja el envío
  preaprobado: que Claude Code también pregunte depende de tu configuración de permisos. Recomendamos
  no preaprobar el envío: en una sesión con todos los permisos concedidos y nadie mirando, la pregunta es
  una instrucción para la IA, no un bloqueo.
- **Copia local:** el prompt de lectura y los conceptos del proyecto se guardan en `~/.khala/` por
  24 horas (hasta 7 días si Khala está caído). `--refresh` los busca de nuevo.
- Un documento retenido por el filtro de contenido se informa como retenido, no como buscable.

## Revocar el acceso

Cada `/khala:login` crea una clave de API en tu organización. Las claves se listan y se revocan en
la consola, en **Chaves de API** (claves de API, `/api-keys`).

| Quién | Qué puede revocar |
| --- | --- |
| Miembro | Sus propias claves. |
| Admin de la organización | Cualquier clave de la organización, por ejemplo la de quien se fue o la de una laptop perdida. |
| Equipo de Khala, de P4F | Cualquier clave de cualquier organización. |

Una clave revocada se rechaza desde la siguiente solicitud. En la máquina que la usaba:

- Los **hooks** dejan de traer contexto, y el inicio de sesión borra la copia local del resumen del
  proyecto: quien perdió el acceso no sigue leyendo.
- Los **envíos** del fin de sesión van a la cola local (hasta 200) y nunca se mandan: la cola solo se
  reenvía con la misma URL y clave, y una clave revocada no vuelve. Un nuevo `/khala:login` crea otra
  clave, así que esos envíos quedan en disco hasta que los más nuevos los desplacen.
- Las **herramientas MCP** fallan en la siguiente llamada o conexión.
- La **barra de sesión** comprueba que exista una clave, no que sea válida, así que sigue mostrando
  la conexión. `/khala debug` indica de dónde vino la clave.

Para volver a usar el plugin, ejecuta `/khala:login`: crea una clave nueva. Para quitar el login de
la máquina, borra `~/.khala/credentials`: cuando la clave venía solo de ese archivo, toda sesión
abierta vuelve a mostrar **conectar** en hasta 30 segundos. Borrar el archivo no revoca la clave en el servidor; revócala también en la consola.

Una conexión MCP autorizada por OAuth (un agente agregado sin clave, como en Copilot, Zed, Codex o
Devin) no es una clave de API y no aparece ahí: revócala en la consola en **Conectar agente**
(`/install`), en **Suas conexões**, y se detiene al momento. Revocar la clave de `/khala:login` no
termina esas conexiones. Quitar a la persona de la organización termina todas las suyas.

## Herramientas MCP

| Herramienta | Quién puede usarla | Qué devuelve |
| --- | --- | --- |
| `search_memory` | cualquier miembro con clave | Búsqueda por significado en el código, docs, ADRs y observaciones de sesiones del equipo. |
| `get_context` | cualquier miembro con clave | El contexto relevante, ya recortado para un prompt. |
| `list_observations` | admins | Las observaciones recientes de la organización o de un proyecto. |
| `memory_cost` | admins | El costo medido de la memoria: tokens de contexto inyectado, eventos y latencia, por desarrollador. |
| `dev_status` | admins | Observaciones y costo medido de la memoria de un desarrollador, o de toda la organización. |
| `list_projects` | admins | Los proyectos indexados de la organización. |

El servidor MCP es remoto: Claude Code llama a `https://console.khala.p4f.app/api/mcp` por HTTP. En
cada conexión ejecuta `hooks/mcp-headers.js`, que envía la clave del `/khala:login` como
`Authorization: Bearer`, y solo cuando ese login es de producción.

El servidor aplica la organización, el acceso por proyecto, el rol del dueño de la clave y el plan en
cada llamada. Los miembros ven solo las dos herramientas de consulta. Las de gestión son para un
admin de la organización o para el equipo de Khala, de P4F, y exigen un plan que las incluya (Pro o
superior); de lo contrario responden con el motivo. Las de consulta funcionan en cualquier plan.

> [!NOTE]
> La dirección del MCP es fija en producción, y el `KHALA_API_KEY` del entorno nunca llega a las
> herramientas MCP (Claude Code ejecuta el helper sin variables de credencial). Por eso las
> herramientas MCP usan siempre el login de la máquina: cuando los hooks toman el `KHALA_API_KEY` o el
> `.env` del proyecto de otra organización o de un servidor propio, las herramientas MCP siguen
> consultando la organización del login de producción. Para alinearlas, vuelve a iniciar sesión con
> `/khala:login`, o desactívalas deshabilitando `khala` en `/mcp`. El helper necesita Claude Code
> 2.1.333 o más reciente; en una versión anterior, las herramientas MCP conectan sin clave y fallan.

## Qué sale de tu máquina

Tus datos van solo a la API de Khala (`https://console.khala.p4f.app/api`, o la `KHALA_URL` que
acompaña a tu clave), autenticados con tu clave en el header `x-api-key` (las herramientas MCP la
envían como `Authorization: Bearer`). Sin credencial, ningún hook envía nada; solo el login habla con
la API.

La única petición a otra dirección es la comprobación de versión: en Claude Code, cada 40
minutos, el inicio de sesión o una sesión abierta lee el manifiesto público del plugin en GitHub (`raw.githubusercontent.com`)
para avisarte cuando hay una versión nueva. No lleva clave ni nada sobre ti, tu org o el proyecto; GitHub
ve tu dirección IP, como en cualquier petición. No se instala nada hasta que haces clic en **actualizar** en la
barra, que ejecuta `claude plugin marketplace update khala` y `claude plugin update khala@khala` por ti.

Cómo trata Khala esos datos: [Política de Privacidad](https://console.khala.p4f.app/privacy/) (en inglés).

| Envío | Contenido | Cuándo | Predeterminado |
| --- | --- | --- | --- |
| Versión y agente | `x-khala-client: khala-plugin/<versión> (<agente>)`: la versión del plugin y qué agente hizo la llamada (`claude-code`, `codex`, `antigravity`…), nada sobre la máquina | En cada llamada a la API | Siempre |
| Solicitud | El texto de cada solicitud de 12 caracteres o más, tal como lo escribiste | En cada solicitud, para que la memoria responda | Activado (la org puede desactivarlo; `KHALA_MEMORY_ANSWER=0` lo desactiva en tu máquina) |
| Ruta de archivo | La ruta relativa al proyecto de cada archivo de 32 KB o más que Claude va a leer completo | Antes de la lectura (`Read`, o `cat`, `bat`, `less`, `more`, `nl` en `Bash`) | Activado (configuración de tu org; `KHALA_READ_GATE=0` lo desactiva) |
| Ahorro de Prism | La misma ruta, el tamaño del archivo, el tamaño del resumen entregado en su lugar y el id de la sesión | Después de que Prism sustituyó una lectura, para que la consola cuente los tokens ahorrados | Activado junto con Prism |
| Posdenegación de Prism | Para cada archivo que Prism denegó en la sesión: la misma ruta, cuántos caracteres leyó Claude de ese archivo después de la denegación, en cuántas lecturas, y si terminó leyendo el archivo completo. Solo números y la ruta, medidos en el transcript de la sesión: ningún contenido de archivo | Junto con el reporte de uso de la sesión, solo en sesiones con denegación | Activado junto con Prism y con el reporte de uso de la sesión (`KHALA_SESSION_USAGE=0` también lo desactiva) |
| Uso de la sesión | Los conteos de tokens que el modelo informó para la sesión, por día y modelo (entrada, escritura de caché, lectura de caché, salida, número de solicitudes), y el id de la sesión; con el grupo de control de Prism activado (configuración de tu org, o `KHALA_READ_GATE_CONTROL=1`), también el grupo en que se sorteó la sesión y el número de archivos en que Prism actuó; con el grupo de control de memoria activado (activado por defecto; tu org puede desactivarlo, o `KHALA_MEMORY_CONTROL=0`), también el grupo en que se sorteó la sesión; los ids de las observaciones que la respuesta desde la memoria y el recall de errores inyectaron en la sesión (solo los ids, nunca su texto); con el costo por branch activado (configuración de tu org, o `KHALA_COST_BY_BRANCH=1`), también los mismos conteos por branch de git, el nombre de esas branches, cuántos commits hizo la sesión en cada una y la dirección del pull request que abrió; con la cuota inteligente activada (vista previa que el equipo de Khala activa para la org, o `KHALA_SMART_QUOTA=1`), también los mismos conteos por tipo de trabajo (planificar, construir, revisar, ligero), cuántas veces el límite de uso detuvo la sesión y un código de la cuenta de Claude que pagó. Ningún nombre ni correo de cuenta, ningún prompt, ningún código, ninguna ruta de archivo, ningún mensaje de commit | Fin de un turno (como máximo una vez cada 10 minutos por sesión), compactación y fin de la sesión | Activado (`KHALA_SESSION_USAGE=0` lo desactiva, en el entorno o en un `.env` que el plugin lee; el `.env` del proyecto solo se lee con `KHALA_PROJECT_ENV=1`) |
| Cuota inteligente | Solo cuando un tope o el modelo de un rol retiene una solicitud: el texto de esa solicitud (los primeros 2.000 caracteres, con las credenciales que el plugin reconoce enmascaradas), los ids del proyecto y de la sesión, el rol, el modelo, el tope y lo gastado, un código de la cuenta de Claude, una huella de la solicitud y tu respuesta, con el motivo que escribiste. La política de la org y tu total del día solo se leen | Una solicitud es retenida, y tú respondes | Desactivado (configuración de tu org; `KHALA_SMART_QUOTA=0` lo mantiene desactivado) |
| Observaciones destiladas | Título, subtítulo, texto, hechos, narrativa, tipo, un resumen de una línea de la solicitud, las rutas de los archivos leídos y modificados y el id de la sesión | Fin de la sesión y compactación; con la captura por partes activada, también durante la sesión (cada 30.000 caracteres de conversación o 15 minutos) | Activado |
| Transcripción de la sesión | Tus mensajes y los del asistente (hasta 48.000 caracteres) | Solo cuando la destilación local no corre o falla (sin el CLI `claude`, sin suscripción, tiempo agotado, salida ilegible) o cuando la API rechaza las observaciones destiladas. El servidor destila y guarda las observaciones | Activado |
| Error | El mensaje del error, con secretos y datos personales comunes enmascarados | Una falla de herramienta, en la 1.ª ocurrencia de la sesión | Desactivado (configuración de tu org; `KHALA_ERROR_RECALL=1` lo activa) |
| Alertas de la sesión | De un secreto: la regla, el nombre del campo, el archivo y la línea donde se vio, con el valor enmascarado. Del resto: la opción, un título, por qué importa, qué hacer y la línea donde se vio, enmascarados por las reglas locales, y el archivo. La línea va entera, hasta 300 caracteres, con tu carpeta personal como `~`: lo que las reglas no reconocen en ella va como está. Nunca el valor; de tu vida personal, solo la categoría. Con ellos, los ids del proyecto y de la sesión | Cuando la respuesta de una herramienta trae un secreto y cuando la sesión se destila | Desactivado (configuración de tu org; no se envía si tu uso compartido está desactivado) |
| Consulta de fragmentos | El texto de la solicitud | En cada solicitud | Desactivado (configuración de tu org; `KHALA_CONTEXT_ON_PROMPT=1` lo activa) |
| Barra de sesión | Ningún dato; la clave va en el header de `/me` y `/ranking` | Salud (`/health/ready`, sin clave), preferencias (`/me`) y ranking (`/ranking`) | Activado |
| MCP `khala` | Los argumentos que el modelo escriba (una consulta, un id de proyecto o de desarrollador), con la clave del `/khala:login` | Cuando el modelo llama a una herramienta | Bajo demanda |
| Acta de reunión | El acta que tu `claude` escribió de una reunión pedida en la consola, y el id del pedido | Después de que la pides en la consola | Bajo demanda (`KHALA_MEETING_MINUTES=0` lo desactiva; preguntar si hay un pedido, como máximo una vez por minuto, envía solo tu clave) |
| `/khala:share` | El interruptor de la compartición (`PATCH /me`) | Cuando ejecutas el comando | Bajo demanda |
| `/khala:doc` | El archivo original (.md, .markdown o .pdf, hasta 20 MB), la lectura que tu sesión hizo de él (resumen y secciones) y el nombre del archivo. Visibles para todos los que tienen acceso al proyecto | Solo después de tu sí, cuando ejecutas el comando o la IA lo inicia | Bajo demanda |
| Identificación | El nombre del repositorio (o `KHALA_PROJECT`) y el id de la sesión de Claude Code | En cada llamada | Activado |
| Si la carpeta tiene Git | Solo `"repo"` o `"none"`, con las observaciones destiladas o la transcripción. Nunca una ruta ni una dirección; nada cuando el nombre del proyecto viene de `KHALA_PROJECT` | Con las observaciones y la transcripción | Activado |
| Dirección Git del repositorio | `host/dueño/nombre` del repositorio de la sesión (no con `KHALA_PROJECT`) y de los que trabajó, para que dos repositorios con el mismo nombre no compartan la memoria. Nunca el usuario, la contraseña, el token, el puerto ni la query de la dirección, ni una ruta de tu máquina | Como máximo una vez al día por repositorio | Activado |

La destilación local ejecuta el CLI `claude` de tu propia suscripción, en tu máquina, sin herramientas
y sin servidores MCP. Las solicitudes, transcripciones y observaciones se envían tal cual; el servidor
aplica el filtro de contenido de la organización antes de guardar.

> [!WARNING]
> La redacción de errores es **best-effort** (de mejor esfuerzo). Antes de que un mensaje de error
> salga de la máquina, `hooks/error-signature.js` enmascara formatos comunes de secretos (credenciales
> en URL, valores del estilo `password=`, headers de autorización, bearer tokens, prefijos de clave
> conocidos, JWTs, tokens aleatorios largos) y datos personales comunes (correo electrónico, CPF y
> CNPJ). No reconoce todos los formatos. Deja `KHALA_ERROR_RECALL` desactivado donde la salida de las
> herramientas pueda traer secretos que no reconocería.

> [!WARNING]
> Una observación entra en la memoria de tu organización: quien tiene acceso al proyecto en la consola
> pasa a verla. Ejecuta `/khala:share` para consultar o desactivar la compartición de tu usuario.
> Desactivada, el servidor descarta lo que la captura envía; el envío en sí sigue saliendo de la
> máquina.

### Alertas de la sesión

Desactivadas por defecto. Un admin de la org las activa y elige qué vigilar en la consola de Khala
(**Alertas → Qué alertar**).

- **Un secreto en lo que responde una herramienta** (contraseña, clave, dirección de base de datos):
  las reglas corren en tu máquina, lees el aviso al momento y se le indica al modelo que abra su
  próxima respuesta con él. Una vez por sesión para cada archivo y campo. Los archivos de prueba y de
  ejemplo quedan fuera.
- **El resto** (una ruta abierta, datos de un cliente, un secreto que alguien escribió): el modelo
  que destila la sesión lo busca, y el próximo inicio de sesión en el proyecto te lo muestra una vez.
  Una sesión que no se destila (menos de 2.000 caracteres de conversación, ningún archivo tocado,
  menos de 10 comandos y llamadas MCP, ningún error de herramienta repetido, nada registrado y poco afirmado) no se revisa.
- **Quién se entera.** Tú y los admins de la org, que reciben la clasificación y el lugar, nunca el
  valor. Con tu uso compartido desactivado, o con las alertas de la org desactivadas y
  `KHALA_SESSION_ALERTS=1` en tu máquina, solo tú. El plugin lee las dos configuraciones una vez al
  día: el servidor descarta una alerta enviada mientras tanto.
- El aviso de la última sesión aparece incluso con `KHALA_SESSION_CONTEXT=none`: no es memoria.

> [!WARNING]
> Las reglas son **best-effort**: dejan pasar formatos que no conocen y pueden señalar un valor
> inventado. Una sesión sin aviso no prueba que nada quedó expuesto.

### Proyectos restringidos

Un admin puede marcar un proyecto como restringido en la consola: solo el dueño, los admins y la
lista del proyecto lo leen y escriben. El inicio de sesión aprende tu acceso al proyecto de la
sesión (`open`, `member` o `none`) y lo guarda por cuenta en `~/.khala/projects/<proyecto>/access.json`.

Sin acceso (`none`):

- la barra de la sesión muestra `restringido · sin acceso: pide a un admin · nada de esta sesión se guarda`;
- nada de la sesión sale de la máquina: ni captura, destilación, transcripción, informe de uso,
  prompt, error o ruta de archivo de ese proyecto; las observaciones sobre un repositorio
  restringido tocado desde otro proyecto se descartan, nunca se mueven a ese proyecto. Solo la
  dirección Git del repositorio se envía, para que la API diga qué proyecto es;
- nada se guarda localmente: la copia del resumen y la cola de reenvío de tu cuenta en el proyecto
  se borran, y la sesión no recibe memoria. La única excepción: un archivo de cola apartado como
  corrupto (`queue.json.corrupt-*`) que mezcla tu cuenta con otra cuenta que aún tiene acceso se
  queda en el disco, porque un archivo corrupto no se puede dividir.

Un proyecto **nuevo** que difiere de uno restringido solo en las mayúsculas (la carpeta `Tienda`, el
proyecto restringido `tienda`) nacería abierto a todo el equipo, así que la API lo rechaza. El inicio de
sesión avisa que nada se guardará, y la sesión deja de destilar y enviar. Si tienes acceso al
restringido, define `KHALA_PROJECT=tienda` y abre una sesión nueva.

Con la API caída, vale el último acceso guardado; sin ninguno, el proyecto cuenta como abierto y la
API rechaza la escritura (`404 PROJECT_RESTRICTED`), que el plugin pasa a guardar como `none`. Un
inicio de sesión posterior que informe acceso (o llegue sin el campo) levanta el bloqueo.

## Estado local

El plugin guarda su estado en `~/.khala/` (directorio `0700`, archivos `0600`):

| Ruta | Qué guarda |
| --- | --- |
| `credentials` | La credencial de la máquina (`KHALA_API_KEY` y `KHALA_URL`), escrita por `/khala:login` y por el botón **conectar**. |
| `projects/<proyecto>/digest.json` | El último resumen de inicio de sesión de cada proyecto, mostrado hasta por 7 días cuando la API está caída. |
| `projects/<proyecto>/concepts.json` | Los conceptos que el proyecto ya usa, por cuenta, para `/khala:doc`. Se buscan de nuevo después de 24 horas, se usan hasta por 7 días con la API caída y se borran cuando la cuenta pierde el acceso al proyecto. |
| `projects/<proyecto>/queue.json` | Hasta 200 envíos que no llegaron a la API, reenviados en la siguiente destilación por la misma cuenta. Nunca guarda la clave ni la URL. |
| `projects/<proyecto>/access.json` | El último acceso que la API informó para cada cuenta en el proyecto (`open`, `member` o `none`), indexado por una huella de la cuenta, nunca la clave. Mantiene un proyecto restringido bloqueado con la API caída. Cuando el proyecto se olvida para tu cuenta, el resumen y las entradas de cola de cuentas sin entrada aquí (una clave antigua, por ejemplo) o con acceso `none` también se borran. |
| `projects/<proyecto>/alerts.json` | Lo que la org pidió que tu sesión vigile en el proyecto, por cuenta, obtenido de nuevo después de 24 horas y usado por hasta 7 días con la API caída; y lo que expuso la última sesión, hasta que el próximo inicio lo muestre (7 días como máximo). Enmascarado, nunca el valor. Se borra cuando la cuenta pierde el acceso al proyecto. |
| `projects/<proyecto>/work.json` | Dónde se detuvo el trabajo de las últimas sesiones (hasta 10, por 7 días), por cuenta de Khala: ve [Continúa donde lo dejaste](#continúa-donde-lo-dejaste). Credenciales enmascaradas. Nunca se envía a Khala. Se borra cuando la cuenta pierde el acceso al proyecto. |
| `bar/<sesión>.json` | El estado de la barra de sesión (proyecto, aciertos de la memoria, tokens ahorrados). Sin secretos y sin texto tuyo; se borra después de 7 días. |
| `audit.log` | Una línea por paso de la captura (destilación local, envío, fallback en el servidor), por envío de Prism y por documento enviado o comparado con `/khala:doc` y por alerta de la sesión, con cómo terminó y por qué: sin transcripción, observación, nombre de archivo, contenido del documento, clave ni URL. También escribe antes del login, para que se vea su ausencia. Rota a `audit.log.1` a los 256 KB. Léelo con `/khala:audit`. |
| `repository-projects-<cuenta>.json` | El proyecto de cada dirección Git que el plugin consultó, obtenido de nuevo tras 24 horas y usado hasta 30 días con la API caída. Tras un fallo, espera 5 minutos para volver a preguntar. `<cuenta>` es una huella, nunca la clave. |
| `plugin-version.json` | La última versión del plugin publicada en GitHub, cuándo se comprobó (cada 40 minutos) y cuándo apareció el aviso por última vez. Una por máquina, nada sobre ti. |
| `memory-settings.json` | Las configuraciones de memoria de tu org (qué hooks actúan en la sesión), obtenidas al inicio de la sesión y guardadas para la cuenta que las obtuvo. Sin secretos: una huella digital de la cuenta, nunca la clave. |
| `meeting-minutes.json` | Cuándo preguntó el plugin por un pedido de acta por última vez, si tu org tiene las reuniones desactivadas (pregunta de nuevo tras 6 horas o en una sesión nueva) y los fallos del pedido actual, por cuenta. Nada de la reunión. |
| `reading-prompt-<cuenta>.json` | Las instrucciones con que `/khala:doc` lee documentos. `<cuenta>` es una huella digital, nunca la clave. Los mismos plazos: 24 horas, hasta 7 días con la API caída. |
| `tmp/doc-reading-*/` | La lectura que escribió `/khala:doc`, con el proyecto y un hash del archivo de origen. Se borra después de un envío aceptado; si el envío falla o dices que no, queda hasta por 7 días. |
| `tmp/` | Espacio de trabajo privado para el estado por sesión. Los archivos de más de una semana se borran cuando empieza una sesión. |

Cuando `~/.khala/tmp` no se puede escribir (por ejemplo, un home de solo lectura), los hooks usan
`<tmp del sistema>/khala-<uid>`, que solo aceptan como un directorio real y tuyo, nunca un enlace
simbólico.

## Configurar

> [!tip] Tu org decide qué hooks actúan
> Un admin de la org activa o desactiva Prism, la respuesta desde la memoria, la memoria en cada
> solicitud, el recall de errores, el mapa del proyecto, la captura por partes y el grupo de control de memoria para todo el equipo en
> la consola de Khala (**Organización → Configuración → Memoria en las sesiones**). El plugin lo lee en cada inicio de
> sesión. `KHALA_READ_GATE`, `KHALA_MEMORY_ANSWER`, `KHALA_CONTEXT_ON_PROMPT`, `KHALA_ERROR_RECALL`,
> `KHALA_PROJECT_MAP`, `KHALA_CAPTURE_PARTS` y `KHALA_MEMORY_CONTROL` definidas en tu máquina siguen prevaleciendo, para una
> prueba local.

Nada es obligatorio además del login. El plugin lee estas variables del entorno en que corre Claude
Code. Los valores marcados con **sí** en la última columna también pueden venir de un `.env` del
proyecto (solo con `KHALA_PROJECT_ENV=1` en el entorno), de `~/.khala/credentials` o de un `.env` en la
raíz del plugin.

| Variable | Predeterminado | Qué hace | Desde archivo |
| --- | --- | --- | --- |
| `KHALA_API_KEY` | la clave del `/khala:login` | Tu clave de API. En el entorno, prevalece sobre todas las demás fuentes. | sí |
| `KHALA_URL` | `https://console.khala.p4f.app/api` | La base de la API para hooks, login y `/khala:share`. Expórtala antes de `/khala:login` para usar un servidor propio. | sí, junto con la clave en el mismo archivo |
| `KHALA_PROJECT_ENV` | desactivado | `1` o `true` permite que el plugin lea `KHALA_*` del `.env` del proyecto abierto. | no |
| `KHALA_PROJECT` | el nombre del repositorio | Fuerza el proyecto al que van las observaciones y del que los hooks leen la memoria (las herramientas MCP buscan en el proyecto que indique el modelo, o si no en todos los proyectos a los que tienes acceso). Por defecto: el nombre del repositorio del remote `origin` (cuando otro repositorio de la organización ya tiene ese nombre, `nombre@dueño`, según responde la API), si no el nombre de la carpeta raíz de git, si no el nombre de la carpeta actual. El trabajo en otro repositorio durante la sesión siempre va a ese repositorio. | sí |
| `KHALA_LANG` | el locale del sistema | Idioma de todo lo que el plugin te muestra: `en`, `pt-BR` o `es`. Consulta [Idioma](#idioma). | sí |
| `KHALA_SESSION_CONTEXT` | `compact` | Lo que el inicio de sesión entrega al modelo: `compact` (hasta 8 hechos recientes, máximo 1.200 caracteres), `none` o `full`. `none` también quita el recordatorio de preguntar por un documento. | sí |
| `KHALA_PROJECT_MAP` | configuración de tu org (desactivado) | `1` agrega un mapa del proyecto a lo que el inicio de sesión entrega al modelo: lo que exporta el repositorio, una línea por carpeta, leído de los archivos rastreados en tu máquina. `0` o `false` lo desactiva, sea cual sea la configuración de la org; otro valor deja la decisión a la org. | sí |
| `KHALA_PROJECT_MAP_CHARS` | `2000` | Tamaño del mapa del proyecto, en caracteres (300 a 8.000). | sí |
| `KHALA_SUBAGENT_CONTEXT` | activado | `0` deja de entregar a los subagentes los hechos que recibió la sesión (cada subagente paga por ellos una vez; con `KHALA_SESSION_CONTEXT=full`, la timeline completa). | sí |
| `KHALA_START_CONTEXT` | activado | Solo en el Terminal UI de Grok Build: `0` deja de dar al modelo los hechos del inicio de la sesión con el primer resultado de herramienta de la sesión (el TUI los descarta al inicio de la sesión). | sí |
| `KHALA_MEMORY_ANSWER` | lo que definió la org (activado) | `0` o `false` desactiva la respuesta desde la memoria en cada solicitud, sea cual sea la elección de la org; `1` o `true` la activa; otro valor lo deja a la org. | sí |
| `KHALA_MEMORY_ANSWER_SHARP` | `0.78` | Puntuación desde la cual se inyecta el hecho en sí. | sí |
| `KHALA_MEMORY_ANSWER_SPLIT` | igual a sharp (banda cerrada) | Puntuación desde la cual, por debajo de sharp, solo se inyecta un aviso para consultar `search_memory`. | sí |
| `KHALA_MEMORY_ANSWER_TIMEOUT_MS` | `3000` | Tiempo máximo de la consulta a la memoria. | sí |
| `KHALA_CONTEXT_ON_PROMPT` | configuración de tu org (desactivado) | `1` activa la búsqueda de fragmentos en cada solicitud y `0` la desactiva, sea cual sea la configuración de la org. | sí |
| `KHALA_CONTEXT_MIN_SCORE` | `0.85` | Relevancia mínima de un fragmento inyectado (0 a 1). | sí |
| `KHALA_CONTEXT_MAX_SNIPPETS` | `4` | Máximo de fragmentos por solicitud. | sí |
| `KHALA_CONTEXT_TIMEOUT_MS` | `3500` | Tiempo máximo de la búsqueda de fragmentos. | sí |
| `KHALA_READ_GATE` | configuración de tu org (activado) | `0` desactiva el resumen en lugar de la lectura de un archivo grande y `1` lo activa, sea cual sea la configuración de la org. | sí |
| `KHALA_READ_GATE_MIN_BYTES` | `32768` | El archivo más pequeño en que Prism actúa, en bytes. | sí |
| `KHALA_READ_GATE_SUBAGENTS` | desactivado | `1` aplica Prism también a los subagentes (no medido). | sí |
| `KHALA_READ_GATE_TIMEOUT_MS` | `2000` | Tiempo máximo de la consulta de Prism, como máximo `3000`: el hook tiene 5 s en total, contando el envío del ahorro. | sí |
| `KHALA_READ_GATE_CONTROL` | configuración de tu org (desactivado) | `1` activa el grupo de control de Prism: en cerca de una sesión de cada diez Prism no deniega, para medir lo que ahorra en el costo real. `0` lo desactiva, sea cual sea la configuración de la org. La sesión mantiene lo que decidió en la primera lectura de un archivo grande o en el primer reporte de uso. | sí |
| `KHALA_MEMORY_CONTROL` | configuración de tu org (activado) | El grupo de control de memoria: en cerca de una sesión de cada diez los hooks no le dan memoria al modelo (ninguna observación al inicio de la sesión, nada en cada solicitud, del recall de errores ni para subagentes), para que la consola mida lo que la memoria ahorra de verdad. Nada en la barra de la sesión dice en qué grupo está la sesión. Esa sesión no pide nada al inicio, así que los botones **alertas** y **skills nuevas** del admin no aparecen en ella. `0` o `false` lo desactiva, sea cual sea la configuración de la org; `1` o `true` lo activa; otro valor lo deja a la org. La sesión mantiene lo que decidió en su primer hook. | sí |
| `KHALA_COST_BY_BRANCH` | configuración de tu org (desactivado) | `1` agrega al reporte de uso el uso separado por branch de git, los commits que la sesión hizo en cada branch y el pull request que abrió: el nombre de las branches y esa dirección salen de la máquina. `0` lo desactiva, sea cual sea la configuración de la org. | sí |
| `KHALA_SMART_QUOTA` | configuración de tu org (desactivado, vista previa) | `1` pausa en los topes de la política de tu org, cuando hay una, y agrega al reporte de uso el uso separado por tipo de trabajo y por cuenta de Claude, que va como un código. Khala solo lo guarda para una org en la vista previa. `0` lo desactiva, sea cual sea la configuración de la org. | sí |
| `KHALA_ERROR_RECALL` | configuración de tu org (desactivado) | `1` activa el recall de correcciones para errores repetidos y `0` lo desactiva, sea cual sea la configuración de la org. | sí |
| `KHALA_SESSION_ALERTS` | configuración de tu org (desactivado) | `1` activa las [alertas de la sesión](#alertas-de-la-sesión) en esta máquina y `0` las desactiva, sea cual sea la configuración de la org. Con las de la org desactivadas, `1` te avisa solo a ti. | sí |
| `KHALA_WORK_RESUME` | `1` | `0` deja de guardar dónde se detuvo el trabajo y de ofrecer [retomarlo](#continúa-donde-lo-dejaste). | sí |
| `KHALA_MEETING_MINUTES` | `1` | `0` deja de escribir el [acta de reunión](#acta-de-reunión-con-tu-claude-code) que pides en la consola. | sí |
| `KHALA_ERROR_RECALL_SHARP` | `0.78` | Puntuación desde la cual se inyecta la corrección. `KHALA_ERROR_RECALL_MIN_SCORE` es el nombre antiguo. | sí |
| `KHALA_ERROR_RECALL_SPLIT` | `0.71` | Puntuación desde la cual, por debajo de sharp, solo se inyecta un aviso para consultar el MCP. | sí |
| `KHALA_ERROR_RECALL_TIMEOUT_MS` | `3000` | Tiempo máximo de la búsqueda de corrección. | sí |
| `KHALA_DISTILL_MODEL` | `haiku` | Alias de modelo que la destilación local pasa a `claude -p --model`. | sí |
| `KHALA_DISTILL_TIMEOUT_MS` | `45000` | Tiempo máximo de la destilación local; superado, la transcripción va al servidor. | sí |
| `KHALA_CAPTURE_PARTS` | configuración de tu org (desactivado) | `1` destila la sesión en partes mientras corre, al final de cada turno, y no solo en la compactación y al final. Cada destilación lee como máximo los últimos 48.000 caracteres que recibe, así que un tramo largo entre dos de ellas pierde el comienzo. `0` o `false` lo desactiva, sea cual sea la configuración de la org; otro valor deja la decisión a la org. | sí |
| `KHALA_AGENT_CAPTURE` | activado | Solo en los otros agentes (Codex, Devin, Copilot, Grok Build, Antigravity, OpenClaw): `0` o `false` deja de enviar su transcript a `POST /observations/infer`, donde el servidor destila. Activado por defecto e independiente de la captura por partes de la org: sin `claude -p` ahí, es la única captura. | sí |
| `KHALA_CAPTURE_PART_CHARS` | `30000` | Texto de conversación que forma una parte (4.000 a 40.000). | sí |
| `KHALA_CAPTURE_PART_MINUTES` | `15` | Pasados esos minutos, la parte se envía con al menos 2.000 caracteres (1 a 120). | sí |
| `KHALA_IDLE_MINUTES` | vacío | Para una app que abre el agente en cada mensaje: el fin de cada respuesta ya no cierra la sesión, y la conversación se lee entera cuando queda quieta esos minutos (1 a 120) o cuando una parte está lista. | no |
| `KHALA_AUDIT` | activado | `0` deja de escribir `~/.khala/audit.log`. | sí |
| `CLAUDE_CODE_PATH` | `~/.claude/local/claude`, luego el `claude` del `PATH` | Ruta del binario `claude` que ejecuta la destilación local. | no |
| `NO_COLOR` | ausente | Cualquier valor no vacío desactiva los colores del resumen en la terminal ([no-color.org](https://no-color.org)). | no |

Reglas de los valores:

- **Interruptores** solo se activan con el valor exacto indicado (`1`; `KHALA_PROJECT_ENV` acepta
  también `true`) y solo se desactivan con `0`.
- **Puntuaciones** van de 0 a 1; un sharp o split debe ser mayor que 0. Un split por encima de su
  sharp se rebaja al sharp. Una puntuación inválida vuelve al valor predeterminado.
- **Tiempos y conteos** (`*_TIMEOUT_MS`, `KHALA_CONTEXT_MAX_SNIPPETS`, `KHALA_READ_GATE_MIN_BYTES`)
  deben ser enteros positivos hasta 2.147.483.647. Cualquier otra cosa (vacío, `abc`, `0`,
  negativo) vuelve al valor predeterminado.
- **El archivo solo llena huecos.** Un archivo nunca sobrescribe una variable que define el entorno.
  El plugin solo lee ajustes de archivos cuando la clave no viene del entorno. La excepción es
  `KHALA_LANG`, una preferencia de visualización: un archivo la define siempre que el entorno no la
  define, venga la clave de donde venga. La barra de estado la lee solo de la credencial de la máquina
  (`~/.khala/credentials`).

### Idioma

Los idiomas soportados son inglés, portugués (Brasil) y español. El plugin elige el idioma según la
primera de `KHALA_LANG`, `LC_ALL`, `LC_MESSAGES` y `LANG` que nombre un idioma soportado. Un valor que
empieza con `pt` (`pt`, `pt-BR`, `pt_BR.UTF-8`) elige portugués de Brasil; uno que empieza con `en`
elige inglés; uno que empieza con `es` (`KHALA_LANG=es`, o un locale POSIX `es_*`, por ejemplo
`es_ES.UTF-8` o `es_MX.UTF-8`) elige español. `C`, `POSIX` y otros idiomas se ignoran. Sin ninguno, el
plugin habla inglés. Lo que lee el modelo siempre está en inglés.

```bash
export KHALA_LANG=es
```

### De dónde viene la credencial

El plugin usa la primera fuente que tiene clave. Una clave solo va a la URL de su propia fuente: el
plugin nunca junta la clave de un lugar con la `KHALA_URL` de otro (`hooks/env-fallback.js`). Las
herramientas MCP son la excepción: hablan solo con producción, con la clave del `/khala:login` cuando
ese login es de producción.

| Orden | Fuente | URL a la que va la clave |
| --- | --- | --- |
| 1 | `KHALA_API_KEY` en el entorno | La `KHALA_URL` del entorno, si no el valor predeterminado |
| 2 | El `.env` del proyecto abierto, **solo con `KHALA_PROJECT_ENV=1` en el entorno** | La `KHALA_URL` de ese archivo, si no el valor predeterminado |
| 3 | `~/.khala/credentials`, la credencial de la máquina escrita por `/khala:login` | La `KHALA_URL` de ese archivo, si no el valor predeterminado |
| 4 | Un `.env` en la raíz del plugin (solo en un checkout de desarrollo del plugin) | La `KHALA_URL` de ese archivo, si no el valor predeterminado |

Un placeholder `${...}` que Claude Code no sustituyó cuenta como ausente en todos los niveles.

> [!CAUTION]
> **Una clave en tu entorno va a la `KHALA_URL` de tu entorno, y un repositorio puede definir esa
> variable.** Claude Code une el bloque `env` del `.claude/settings.json` de un proyecto al entorno
> de los hooks. Si haces `export KHALA_API_KEY` en el shell y abres un repositorio clonado cuyo
> settings define `KHALA_URL`, tu clave, tus solicitudes y tus sesiones van al servidor que ese
> repositorio eligió. El mismo bloque `env` también puede activar `KHALA_PROJECT_ENV` y elegir el
> servidor con el que habla `/khala:login`.
>
> - Prefiere `/khala:login` (la credencial de la máquina) a exportar `KHALA_API_KEY`: una clave de la
>   credencial de la máquina solo va a la URL guardada junto con ella.
> - Antes de confiar en una carpeta, lee el bloque `env` de su `.claude/settings.json`.
> - Activa `KHALA_PROJECT_ENV` solo en repositorios que controlas.

## Problemas comunes

Empieza por `/khala debug`: una línea con la versión del plugin, de dónde vino la clave (nunca la
clave), contexto, caché y el último reinicio.

| Síntoma | Causa | Solución |
| --- | --- | --- |
| La barra muestra **khala · sin conexión** | No hay clave en la máquina. | Ejecuta `/khala:login`, o pulsa **conectar**. Las sesiones abiertas conectan en hasta 15 segundos. |
| `/mcp` muestra `khala` como **Failed to connect** | Sin login, clave revocada, login en un servidor distinto al de producción, o sesión abierta antes del login. | Ejecuta `/khala:login` si hace falta, luego reconecta `khala` en `/mcp` o abre una sesión nueva. |
| La instalación abre una pantalla **Configure khala** | Estás instalando la 0.7.2 o anterior. | Deja los campos vacíos y guarda, luego ejecuta `/plugin update khala@khala`. |
| La barra muestra **actualizar** con una versión | Hay una versión nueva del plugin. | Haz clic. En la terminal la sesión pasa sola a la versión nueva; en la app de escritorio y en los editores, escribe `/reload-plugins` después o abre una sesión nueva. |
| `/plugin update` dice que actualizó, pero nada cambió | El plugin se carga cuando empieza la sesión. | Reinicia Claude Code, o ejecuta `/reload-plugins`. |
| Ningún resumen al inicio de la sesión | Compartición desactivada (`/khala:share`), clave revocada o sin acceso al proyecto. Con la API caída, el último resumen aparece hasta por 7 días. | Ejecuta `/khala:share` para verificar la compartición, luego verifica la clave en la consola en **Chaves de API** (claves de API, `/api-keys`) y tu acceso al proyecto. |
| Las sesiones terminan pero nada nuevo aparece en Khala | La destilación local falló (límite de uso, `claude` no encontrado, timeout), el envío fue rechazado, o la sesión no tenía nada que valiera la pena guardar. | Ejecuta `/khala:audit`: cada línea dice en qué paso se detuvo la captura y por qué. |
| `zsh: no such file or directory: /plugin` | El `/plugin …` se escribió en el shell. | Escríbelo en Claude Code. En el shell, usa `claude plugin update khala@khala`. |

## Usar en Codex

La misma memoria funciona en [OpenAI Codex](https://learn.chatgpt.com/docs/hooks) (CLI, extensión de
IDE y app de escritorio). Codex ejecuta los hooks de Khala mediante `hooks/agent-hook.js --agent codex`,
que traduce los eventos de Codex a los que los hooks ya entienden. Necesitas Node.js 20 o más
reciente en la máquina.

**1. Instala los hooks.** Elige una de las dos formas, no las dos (los hooks correrían dos veces).

- **Como plugin de Codex** (app de escritorio; codex-cli 0.144.6 también lo cargó):

  ```bash
  codex plugin marketplace add protonss4fun/khala-plugin
  codex plugin add khala@khala
  ```

- **Como hooks propios** (CLI): clona el plugin y escribe `~/.codex/hooks.json` a partir de
  `.codex-plugin/hooks.json`. El comando reemplaza el archivo; si ya tienes uno, une las entradas de
  `hooks` a mano.

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
  mkdir -p ~/.codex
  sed "s#\${PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/.codex-plugin/hooks.json > ~/.codex/hooks.json
  ```

Después abre `/hooks` en Codex y confía en los hooks de Khala: Codex omite un hook hasta que lo
revisas.

**2. Inicia sesión.** Codex no tiene comandos de plugin, así que ejecuta el device flow en una
terminal. La clave va al mismo `~/.khala/credentials`: si ya iniciaste sesión desde Claude Code, omite
este paso.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Agrega el servidor MCP** a `~/.codex/config.toml`. El helper de headers envía la clave del
paso 2:

```toml
[mcp_servers.khala]
url = "https://console.khala.p4f.app/api/mcp"
http_headers_helper = 'node "$HOME/khala-plugin/hooks/mcp-headers.js" --agent codex'
```

`http_headers_helper` necesita una versión de Codex que lo tenga (codex-cli 0.144.6 lo ignora). En una
versión así, lee la clave de una variable de entorno que exportas antes de abrir Codex:

```toml
[mcp_servers.khala]
url = "https://console.khala.p4f.app/api/mcp"
bearer_token_env_var = "KHALA_API_KEY"
```

### Qué funciona en Codex

| Pieza | Evento de Codex | En Codex |
| --- | --- | --- |
| Memoria al inicio de la sesión | `SessionStart` | Sí. El modelo recibe los mismos hechos. Tu resumen no aparece: Codex muestra el `systemMessage` de un hook como aviso. |
| Contexto de los subagentes | `SubagentStart` | Sí. |
| Respuesta de la memoria, fragmentos por prompt | `UserPromptSubmit` | Sí. |
| Prism | `PreToolUse` (`Bash`) | Sí. Codex lee archivos por el shell (`cat`, `sed`...), que Prism ya cubre. |
| Recuerdo de errores | `PostToolUse` (`Bash`) | En parte. Codex no pasa al hook el código de salida del comando, así que solo se recuerda la falla impresa por un build o prueba con pipe (`npm test 2>&1 \| tail`). Desactivado por defecto (`KHALA_ERROR_RECALL=1`). |
| Alertas de la sesión | `PostToolUse` (`Bash`, MCP) | Sí, para un secreto en lo que responde la herramienta. El resto se busca en el servidor, en la conversación que envía la captura, y lo lees en el próximo inicio de sesión. Desactivadas por defecto (configuración de tu org). |
| Captura | `Stop`, `PreCompact`, `SessionEnd` | Sí, en el servidor. No hay destilación local (`claude -p`): el hook envía tus mensajes y las respuestas del agente, leídos del archivo de rollout de la sesión, a la inferencia del servidor, en partes de 30.000 caracteres o pasados 15 minutos, y lo que sobre al final. Codex dice que el formato de ese archivo no es estable. |
| Uso de la sesión | `PostModelRequest`, luego `Stop`, `PreCompact`, `SessionEnd` | Sí, en una versión de Codex que envíe `PostModelRequest` (codex-cli 0.144.6 no lo envía). La consola cuenta los tokens de los modelos de OpenAI, pero no tiene precio para ellos. |
| Respuestas del MCP frescas | ninguno | No. Codex hace fallar un hook que reescribe la respuesta de un MCP, y su otra salida (`decision: "block"`) cambia la respuesta por el mensaje del hook, así que el modelo leería un bloqueo en lugar de los hechos. Las respuestas del MCP llegan como las envió el servidor. |
| Seguimiento de Prism, grupo de control, costo por branch | ninguno | No. Leen el transcript de Claude Code. |
| Barra de sesión, comandos `/khala:*` | ninguno | No. Son funciones de Claude Code; inicia sesión con el script de arriba. |

En Codex la captura siempre pasa por el servidor: la conversación sale de la máquina (hasta 40.000
caracteres por parte), como en la fila "Transcripción de la sesión" de [Qué sale de tu máquina](#qué-sale-de-tu-máquina).
Sin credencial, todo hook de Codex queda mudo, como en Claude Code.

## Usar en Devin

La misma memoria funciona en [Devin CLI](https://docs.devin.ai/cli/extensibility/hooks/overview) y
en Devin Desktop (el antiguo Windsurf), cuyo agente local usa el mismo harness del CLI. Devin ejecuta
los hooks de Khala con `hooks/agent-hook.js --agent devin`, que traduce los eventos y los nombres
de herramienta de Devin (`read`, `exec`) a los que los hooks ya entienden. Necesitas Node.js 20 o más
reciente en la máquina. La configuración de abajo se probó con Devin CLI 3000.16.16, en `devin -p` y
con `devin acp`, el protocolo que usa el agente local de Devin Desktop; la captura, con Devin Desktop
3.18.2; el plugin, con Devin CLI 3000.18.2.

**1. Instala el plugin.**

```bash
devin plugins install protonss4fun/khala-plugin
```

El plugin trae solo los hooks de `hooks/agents/devin.hooks.v1.json` (su manifest,
`.devin-plugin/plugin.json`, carga solo esos, nunca el `hooks/hooks.json` de Claude Code), el servidor
MCP `khala` y la skill `/khala:documentation`, en la CLI y en Devin Desktop. Devin lo registra en tus
plugins personales; con `--local`, queda solo en esta máquina. `devin plugins update khala` trae una
versión nueva, y `devin plugins info khala` lista lo que ejecuta.

**Sin el plugin** (el plugin no se probó en Windows; o para ejecutar los hooks desde un clon tuyo), pon los hooks de
`hooks/agents/devin.hooks.v1.json` en la clave `hooks` de tu config de usuario,
`~/.config/devin/config.json`: se ejecutan en todo proyecto, y ningún archivo con la ruta de tu
máquina va a un commit. El comando conserva el resto del archivo y reemplaza la clave `hooks`: si ya
tienes hooks propios ahí, júntalos a mano.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node -e '
const fs = require("fs"), path = require("path"), os = require("os");
const root = path.join(os.homedir(), "khala-plugin");
const file = path.join(os.homedir(), ".config", "devin", "config.json");
const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks/agents/devin.hooks.v1.json"), "utf8").split("${PLUGIN_ROOT}").join(root));
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({ ...config, hooks }, null, 2) + "\n");'
```

En Windows, edita el archivo a mano y reemplaza `${PLUGIN_ROOT}` por la carpeta del clon. Usa un solo
camino: el plugin, la config de usuario o el `.devin/hooks.v1.json` de un proyecto. Con dos de ellos,
cada hook se ejecuta dos veces. Devin también carga, por defecto, hooks de los archivos de
configuración de Claude Code (`~/.claude/settings.json`, `.claude/settings.json`); si copiaste hooks
de Khala a uno de ellos, pon `"read_config_from": { "claude": false }` en la misma config para que no
se ejecuten también en Devin.

**Para pasar de la config de usuario al plugin:** borra la clave `hooks` de `~/.config/devin/config.json`
y quita el servidor que agregaste a mano, para que quede solo el `khala` del plugin:

```bash
devin mcp remove --scope user khala
```

**2. Inicia sesión.** El plugin no tiene comando de inicio de sesión en Devin, así que ejecuta el
device flow desde un clon de este repositorio (salta el clon si ya tienes uno). La clave va al mismo
`~/.khala/credentials`: si ya iniciaste sesión por Claude Code, Codex o Copilot, salta este paso.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
```

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Inicia sesión en el servidor MCP.** El servidor MCP de Khala acepta OAuth, que Devin soporta.
El plugin ya trae el servidor `khala`: inicia sesión una vez. Devin abre Khala en el navegador, se
registra y guarda el token, así que ninguna clave va a ningún archivo.

```bash
devin mcp login khala
```

Sin el plugin, agrega el servidor antes, sin clave:

```bash
devin mcp add --transport http --scope user khala https://console.khala.p4f.app/api/mcp
devin mcp login khala
```

Si prefieres la clave, Devin expande `${env:VAR}` en los headers de un servidor MCP al conectar, y la
config guarda solo el nombre de la variable. Exporta la clave donde abres Devin (los hooks también la
leen):

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
devin mcp add --transport http --scope user --header 'Authorization: Bearer ${env:KHALA_API_KEY}' \
  khala https://console.khala.p4f.app/api/mcp
```

Una variable que no existe se vuelve un header vacío, y el servidor responde 401. Nunca escribas la
clave misma en una config de MCP, menos aún en el `.devin/mcp_config.json` del proyecto, que va al
commit. Llama al servidor `khala`: la verificación de frescura de abajo solo actúa en las
herramientas `mcp__khala__*`.

### Qué funciona en Devin

| Pieza | Evento de Devin | En Devin |
| --- | --- | --- |
| Memoria al inicio de la sesión | `SessionStart` | Sí. El modelo recibe los mismos hechos. Tu resumen no aparece: Devin no muestra `systemMessage`. |
| Contexto de los subagentes | ninguno | No. Devin no tiene evento de subagente: omite `SubagentStart` como no soportado. |
| Respuesta de la memoria, fragmentos por prompt | `UserPromptSubmit` | Sí. |
| Prism | `PreToolUse` (`read`, `exec`, `shell_command`) | Sí. El shell (`cat`, `sed`...) y `read` (`file_path`; un fragmento con `offset`/`limit` pasa) se cubren como en Claude Code; la denegación sale como `decision: "block"`, y el modelo lee el mapa del archivo. Un subagente dispara los hooks en la sesión del padre, así que Prism actúa también en los subagentes (en Claude Code, solo con `KHALA_READ_GATE_SUBAGENTS=1`). |
| Recuerdo de errores | `PostToolUse` (`exec`, `shell_command`) | Sí, para el shell. Devin informa un comando que sale con código distinto de cero como éxito, con la salida terminada en `Exit code: <n>`: el hook lo recuerda por esa salida, y también la falla impresa por un build o prueba con pipe (`npm test 2>&1 \| tail`). Desactivado por defecto (`KHALA_ERROR_RECALL=1`). |
| Alertas de la sesión | `PostToolUse` (`read`, `exec`, `shell_command`, MCP) | Sí, para un secreto en lo que responde la herramienta. El resto se busca en el servidor, en la conversación que envía la captura, y lo lees en el próximo inicio de sesión. Desactivadas por defecto (configuración de tu org). |
| Respuestas del MCP frescas | `PostToolUse` (`mcp__khala__search_memory`, `mcp__khala__get_context`) | Sí, con `updatedToolOutput`. Devin corta la respuesta de una herramienta en unos 10.000 caracteres y señala un archivo con la respuesta completa: el hook lee ese archivo, quita los hechos vencidos y pone su aviso al principio, ya que Devin corta la respuesta nueva en el mismo tamaño (esta vez sin archivo). |
| Captura | `Stop`, `PreCompact`, `SessionEnd` | Sí, en el servidor. Devin no pasa transcript a los hooks, así que el hook lee la sesión de la base del propio Devin, `~/.local/share/devin/cli/sessions.db` (`DEVIN_SESSIONS_DIR` o `XDG_DATA_HOME` la cambian de lugar), solo para lectura, con el `node:sqlite` de Node o, en un Node más antiguo, con el `sqlite3` del sistema. Solo va lo que escribiste y las respuestas en texto del agente en la cadena principal de la conversación: nada del prompt de sistema, de la salida de herramientas, de un reintento abandonado ni de los turnos de un subagente. Se copian a `~/.khala/tmp/khala-devin-chat-<sesión>.jsonl` (0600, se borra tras una semana; los ids de los mensajes ya enviados quedan 90 días en `devin-sent-<sesión>.json`, y una sesión retomada después envía solo lo nuevo) y cada uno se envía una vez desde ahí a la inferencia del servidor, en partes de 30.000 caracteres o tras 15 minutos, y lo que quede en una compactación o al final de la sesión. El formato de la base es de Devin y no está documentado: una base con esquema fuera de 14 a 21, o sin una columna que el hook lee, no se lee, y el registro de auditoría dice `unknown schema`. Las sesiones ocultas y las sesiones en la nube no se capturan. En Devin Desktop, cerrar la pestaña de la sesión no la termina (`SessionEnd` solo se dispara cuando sales de la app), así que una sesión quieta durante 10 minutos envía lo pendiente: un worker de la captura por sesión se queda vigilándola, y un turno aún en curso lo retiene hasta su fin (hasta una hora). |
| Uso de la sesión | ninguno | No. Los hooks no reciben conteo de tokens; Devin los guarda en esa misma base. |
| Seguimiento de Prism, grupo de control, costo por branch | ninguno | No. Leen el transcript de Claude Code. |
| Barra de sesión, comandos `/khala:*` | ninguno | No. Son funciones de Claude Code; inicia sesión con el script de arriba. |

En Devin la captura siempre pasa por el servidor: la conversación sale de la máquina (hasta 40.000
caracteres por parte), como en la fila "Transcripción de la sesión" de
[Qué sale de tu máquina](#qué-sale-de-tu-máquina). Los hooks instalados antes de la 0.26.0 no tienen la
captura: vuelve a correr el paso 1. `KHALA_AGENT_CAPTURE=0` la desactiva. Sin credencial, todo hook de
Devin queda mudo, como en Claude Code.

## Usar en GitHub Copilot

La misma memoria funciona en [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference)
y en [VS Code](https://code.visualstudio.com/docs/copilot/customization/hooks), que ejecutan el mismo
harness de agente y leen los mismos archivos de hooks. Copilot ejecuta los hooks de Khala mediante
`hooks/agent-hook.js --agent copilot`, que traduce los eventos y las respuestas de Copilot a los que
los hooks ya entienden. Necesitas Node.js 20 o más reciente en la máquina. La configuración de abajo
sigue la documentación de Copilot y se probó en Copilot CLI 1.0.123 y en VS Code 1.149 (agente Copilot).

**1. Instala los hooks.** Clona el plugin y escribe `~/.copilot/hooks/khala.json` a partir de
`hooks/agents/copilot.hooks.json` (`$COPILOT_HOME/hooks/` si defines `COPILOT_HOME`). Copilot
CLI y VS Code leen esa carpeta.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
mkdir -p ~/.copilot/hooks
sed "s#\${PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/hooks/agents/copilot.hooks.json > ~/.copilot/hooks/khala.json
```

En Windows, copia el archivo y reemplaza `${PLUGIN_ROOT}` por la carpeta del clon a mano. No pongas el
mismo archivo también en el `.github/hooks/` de un repositorio: los hooks correrían dos veces, y el
archivo llevaría la ruta de tu máquina al commit.

La plantilla usa los eventos PascalCase de Copilot (`SessionStart`, `PreToolUse`...): con ellos
Copilot envía los campos en snake_case y los nombres de herramienta de Claude Code (`Bash`, `Read`)
que los hooks ya leen. `subagentStart` no tiene nombre PascalCase, así que queda en camelCase.

No instales este repositorio con `copilot plugin install`, ni como agent plugin en VS Code. Este
repositorio no tiene manifiesto de Copilot: Copilot CLI leería el `.claude-plugin/plugin.json` de
Claude Code y el `hooks/hooks.json` predeterminado, que es el de Claude Code (su formato, sin
`version: 1`, con `${CLAUDE_PLUGIN_ROOT}`). Copilot no documenta qué hace con ese archivo; si
ejecutara esos hooks, responderían en el `hookSpecificOutput` de Claude Code, que Copilot tampoco
documenta, y la captura llamaría a `claude -p` sobre un transcript en otro formato. El servidor
MCP del manifiesto envía la clave por un `headersHelper`, que Copilot no soporta, y los comandos
`/khala:*` no están declarados en él. Un manifiesto propio de Copilot no lo resolvería: Copilot no
dice si el campo `hooks` del manifiesto reemplaza el `hooks/hooks.json` predeterminado, así que aún
podría cargar los hooks de Claude Code.

**2. Inicia sesión.** Copilot no tiene comandos de Khala, así que ejecuta el device flow en una
terminal. La clave va al mismo `~/.khala/credentials`: si ya iniciaste sesión desde Claude Code, Codex
o Devin, omite este paso.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Agrega el servidor MCP.** El servidor MCP de Khala acepta OAuth: agrega el servidor sin
clave e inicia sesión una vez en el navegador. Khala guarda la autorización por conexión, revocable
en la consola (mira [Revocar el acceso](#revocar-el-acceso)), y ninguna clave va al config del MCP.
Los hooks siguen usando la clave del paso 2. En Copilot CLI:

```bash
copilot mcp add --transport http khala https://console.khala.p4f.app/api/mcp
```

Después, en una sesión de Copilot CLI, ejecuta `/mcp auth khala` y aprueba en el navegador. La
página de MCP de Copilot todavía no describe el inicio de sesión: el comando `/mcp auth` viene de su
changelog (1.0.116). En VS Code, ejecuta **MCP: Add Server**, elige HTTP, pega la misma URL y nómbralo
`khala`: VS Code abre Khala en el navegador en la primera conexión. Mantén el nombre `khala`, del que
depende el hook de respuestas frescas de abajo. Todavía sin probar con Khala en ninguno de los dos.

Si prefieres la clave, va en el header `Authorization`, leída de una variable de entorno.
Expórtala donde abras Copilot o VS Code (los hooks también la leen, y es la misma clave):

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

Después agrega el servidor a `~/.copilot/mcp-config.json`, que Copilot CLI y VS Code leen
(une a mano si el archivo ya tiene servidores):

```json
{
  "mcpServers": {
    "khala": {
      "type": "http",
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer ${KHALA_API_KEY}" },
      "tools": ["*"]
    }
  }
}
```

Copilot expande `${KHALA_API_KEY}` al conectar, así que el archivo guarda solo el nombre de la
variable; el mismo bloque puede ir en el `.mcp.json` o en el `.github/mcp.json` de un proyecto. Nunca
escribas la clave misma en ninguno de esos archivos. En VS Code puedes usar el `.vscode/mcp.json` del
propio editor, que pide la clave una vez y la guarda en el almacenamiento de secretos del editor
(Copilot CLI no lee ese archivo, y la documentación de VS Code llama a ese formato antiguo):

```json
{
  "inputs": [{ "type": "promptString", "id": "khala-key", "description": "Khala API key (p4f_live_...)", "password": true }],
  "servers": {
    "khala": {
      "type": "http",
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer ${input:khala-key}" }
    }
  }
}
```

Después de rotar o revocar la clave, inicia sesión de nuevo y exporta la nueva.

### Qué funciona en GitHub Copilot

| Pieza | Evento de Copilot | En Copilot CLI y en VS Code |
| --- | --- | --- |
| Memoria al inicio de la sesión | `SessionStart` | Sí. El modelo recibe los mismos hechos. Tu resumen no aparece: Copilot solo aprovecha el `additionalContext` de ese evento. |
| Contexto de los subagentes | `subagentStart` | Sí. |
| Respuesta de la memoria, fragmentos por prompt | `UserPromptSubmit` | Sí. La documentación de Copilot dice que la respuesta de un archivo de hooks se descarta aquí, pero el CLI y VS Code ponen el `additionalContext` plano al final de tu mensaje, donde el modelo lo lee. El prompt de un subagente, que Copilot envía por el mismo evento, no recibe nada. |
| Prism | `PreToolUse` (`Bash`, `Read`) | Sí. El shell (`bash` y PowerShell, ambos `Bash` para Copilot) y la herramienta `view` (`path`) se cubren como en Claude Code, y la negación sale como `permissionDecision: "deny"`. Un `view` con `forceReadLargeFiles`, que el modelo agrega después de que Copilot rechaza un archivo grande, es una lectura entera; un `view` con `view_range` es un fragmento y pasa. |
| Recuerdo de errores | `PostToolUseFailure`, `PostToolUse` (shell) | Sí. Una llamada que falló se recuerda por su `error`. Copilot da todo comando de shell como éxito, así que el hook lee el código de salida que Copilot agrega al final de la salida (`<shellId: N completed with exit code X>`): cualquier código distinto de 0 es una falla. Apagado por defecto (`KHALA_ERROR_RECALL=1`). |
| Alertas de la sesión | `PostToolUse`, `PostToolUseFailure` (shell, `view`, MCP) | Sí, para un secreto en lo que responde la herramienta. El resto se busca en el servidor, en la conversación que envía la captura, y lo lees en el próximo inicio de sesión. Desactivadas por defecto (configuración de tu org). |
| Respuestas del MCP frescas | `PostToolUse` (`khala-search_memory`, `khala-get_context`) | Sí, hasta 20 KB. Copilot nombra las herramientas de un servidor como `<servidor>-<herramienta>`, así que el servidor debe llamarse `khala` donde lo agregues; el hook reescribe la respuesta con `modifiedResult`. Una respuesta de más de 20 KB Copilot la guarda en un archivo y le entrega al hook solo un aviso, así que llega como el servidor la envió. |
| Captura | `Stop`, `PreCompact`, `SessionEnd` | Sí, en el servidor. El hook envía tus mensajes y las respuestas del agente, leídos del `events.jsonl` de la sesión (`user.message`, `assistant.message`), a la inferencia del servidor, en partes de 30.000 caracteres o después de 15 minutos, y lo que quede en una compactación o al final de la sesión. `SessionEnd` no trae la ruta del transcript, así que el hook toma el archivo de `$COPILOT_HOME/session-state/<sesión>/` (`~/.copilot` sin `COPILOT_HOME`). Los turnos de un subagente, que Copilot escribe en el mismo archivo, quedan fuera, y su `Stop` no captura nada. |
| Uso de la sesión | `Stop`, `PreCompact`, `SessionEnd` | Sí. El hook lee el uso de cada solicitud (`session.usage_record`) del `events.jsonl` y envía los totales de la sesión por día y modelo. Copilot da la escritura de caché en un solo número, contado como escritura de 5 minutos. |
| Seguimiento de Prism, grupo de control, costo por branch | ninguno | No. Leen el transcript de Claude Code. |
| Barra de sesión, comandos `/khala:*` | ninguno | No. Son funciones de Claude Code; inicia sesión con el script de arriba. |

En Copilot la captura siempre pasa por el servidor: la conversación sale de la máquina (hasta 40.000
caracteres por parte), como en la fila "Transcripción de la sesión" de
[Qué sale de tu máquina](#qué-sale-de-tu-máquina). Sin credencial, todo hook de Copilot queda
mudo, como en Claude Code.

## Usar en Grok Build

Cursor pasó a ser [Grok Build](https://docs.grok.com/build) el 30/11/2026. Tiene dos superficies, y
Khala llega a cada una mediante un adaptador propio:

- **Terminal UI** (`grok`): Grok ejecuta plugins de Claude Code, pero entrega a sus hooks sus propios
  nombres de herramienta y formatos, y descarta el contexto de algunos eventos. El manifiesto
  `.grok-plugin/` del plugin, que el TUI lee en lugar de `.claude-plugin/`, ejecuta los hooks con
  `hooks/agent-hook.js --agent grok-tui`, que los traduce. Probado en ejecuciones reales de `grok -p`
  (grok 2.0.15).
- **Agents Window** (la antigua app de Cursor, que aún lee `.cursor/`): Grok ejecuta los hooks de
  Khala con `hooks/agent-hook.js --agent grok`, que traduce sus eventos, nombres de herramienta y
  respuestas. Sigue la documentación de Grok Build y aún no se probó en la app.

Necesitas Node.js 20 o más reciente en la máquina.

### Terminal UI

**1. Instala el plugin.** Si Claude Code ya tiene Khala 0.8.3 o más reciente, omite este paso: el TUI
carga los plugins que Claude Code instaló, en la versión que Claude Code lista, y lee allí el
manifiesto `.grok-plugin/` de Khala. Si no, instálalo en Grok, desde GitHub o desde un clon:

```bash
grok plugin install protonss4fun/khala-plugin --trust
```

`/plugins` (o `grok inspect`) debería mostrar un único `khala`, con sus hooks de
`.grok-plugin/hooks.json`. No copies los hooks de Khala a `~/.claude/settings.json`,
`~/.grok/hooks/` ni a un `.cursor/hooks.json`: el TUI también lee esos archivos, y cada hook
correría dos veces.

**2. Inicia sesión.** El TUI no tiene comandos de Khala, así que ejecuta el device flow en una
terminal. La clave va al mismo `~/.khala/credentials`: si ya iniciaste sesión desde Claude Code u
otro agente, omite este paso.

```bash
node ~/khala-plugin/scripts/device-login.js
```

(Cualquier copia del plugin tiene el script: con el plugin instalado por Grok, queda en
`~/.grok/installed-plugins/`.)

**3. Servidor MCP.** Viene con el plugin. Su `headersHelper` envía la clave de
`~/.khala/credentials`, así que las herramientas MCP funcionan justo después del paso 2. Sin clave,
no envía nada, y Grok recurre al OAuth de Khala: `grok mcp doctor khala` informa entonces el inicio
de sesión que pide el servidor, y inicias sesión una vez en el navegador; Grok guarda el token en
`~/.grok/mcp_credentials.json`, y ninguna clave se escribe en archivos.

```bash
grok mcp login khala
```

Bajo una política MCP de la organización Grok no ejecuta ningún `headersHelper`, y ahí el inicio de
sesión OAuth es el camino.

#### Qué funciona en Terminal UI

| Pieza | Evento del TUI | En el TUI |
| --- | --- | --- |
| Memoria al inicio de la sesión | `SessionStart`, luego el primer `PostToolUse` | Sí, con un paso de retraso. El TUI te muestra el resumen del inicio de la sesión, pero no da al modelo nada del contexto de un hook `SessionStart`, así que el mismo texto llega al modelo con el primer resultado de herramienta de la sesión, y de nuevo después de una compactación o cuando reabres la sesión. Una vez entregado, una prueba de archivo en el comando del hook evita iniciar Node. `KHALA_START_CONTEXT=0` lo desactiva. |
| Contexto de los subagentes | ninguno | No. El `SubagentStart` del TUI no acepta contexto. |
| Respuesta de la memoria, fragmentos por prompt | ninguno | No. El TUI descarta lo que dice un hook `UserPromptSubmit`, así que esos hooks no están conectados: solo costarían una solicitud por prompt. |
| Prism | `PostToolUse` (`read_file`, `run_terminal_command`) | Sí, después de la lectura. El TUI corta el motivo de una denegación en 256 caracteres, lo que perdería el mapa, así que Prism deja pasar la lectura completa de un archivo grande y cambia lo que el modelo lee por la memoria y el mapa (`updatedToolOutput`). Las reglas son las de Claude Code: un fragmento (`offset`/`limit`) pasa, y repetir la lectura pasa. En la terminal la salida solo se reemplaza cuando todos los comandos de la línea solo leen (`wc -l big.js && cat big.js`) y la línea salió bien; las lecturas de un subagente pasan. |
| Recuerdo de errores | `PostToolUse` (`run_terminal_command`) | Sí. El TUI reporta un comando que termina con código distinto de cero como una llamada terminada con `exit_code`: el hook lo recuerda por la salida que el modelo leyó, y también la falla impresa por un build o prueba con pipe (`npm test 2>&1 \| tail`). Desactivado por defecto (`KHALA_ERROR_RECALL=1`). |
| Alertas de la sesión | `PostToolUse` (`read_file`, `run_terminal_command`, MCP) | Sí, para un secreto en lo que responde la herramienta. El resto se busca en el servidor, en la conversación que envía la captura, y lo lees en el próximo inicio de sesión. Desactivadas por defecto (configuración de tu org). |
| Respuestas del MCP frescas | `PostToolUse` (`khala__search_memory`, `khala__get_context`) | Sí. Los hechos viejos salen de la respuesta por `updatedToolOutput`. |
| Captura | `Stop`, `PreCompact`, `SessionEnd` | Sí, en el servidor. El hook envía tus mensajes y las respuestas del agente, leídos del transcript, a la inferencia del servidor, en partes de 30.000 caracteres o pasados 15 minutos, y lo que sobre al final. |
| Uso de la sesión | `Stop`, `PreCompact`, `SessionEnd` | Sí. Los hooks no reciben conteo de tokens, así que un worker lee el uso de cada turno en `agent-host/sessions/<session>/usage.json`. Grok no documenta ese archivo; `grok usage <session>` muestra los mismos números. |
| Seguimiento de Prism, grupo de control, costo por branch | ninguno | No. Leen el transcript de Claude Code. |
| Barra de sesión, comandos `/khala:*` | ninguno | No. Son funciones de Claude Code; inicia sesión con el script de arriba. |

En el TUI la captura siempre pasa por el servidor: la conversación sale de la máquina (hasta 40.000
caracteres por parte), como en la fila "Transcripción de la sesión" de
[Qué sale de tu máquina](#qué-sale-de-tu-máquina). Sin credencial, todo hook queda mudo, como en
Claude Code.

### Agents Window

**1. Instala los hooks.** Elige una de las dos formas, no las dos (los hooks correrían dos veces).

- **Como plugin local.** Clona el repositorio directamente en la carpeta de plugins locales (un
  symlink solo carga si el destino está dentro de esa carpeta), luego reinicia Grok Build o ejecuta
  **Developer: Reload Window** y verifica los hooks en **Customize**:

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/.cursor/plugins/local/khala
  ```

  El manifiesto, `.cursor-plugin/plugin.json`, apunta los hooks a `.cursor-plugin/hooks.json`, así que
  Agents Window nunca carga el `hooks/hooks.json` de Claude Code. En el plan Enterprise, el admin
  debe activar antes **Allow local plugin imports**.

- **Como hooks propios.** Clona el plugin y escribe `~/.cursor/hooks.json` a partir de
  `.cursor-plugin/hooks.json`. Los hooks de usuario corren desde `~/.cursor/`, así que el comando
  escribe la ruta absoluta del clon en lugar de `${CURSOR_PLUGIN_ROOT}`. Reemplaza el archivo; si ya
  tienes uno, une las entradas de `hooks` a mano.

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
  mkdir -p ~/.cursor
  sed "s#\${CURSOR_PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/.cursor-plugin/hooks.json > ~/.cursor/hooks.json
  ```

  No lo pongas en el `.cursor/hooks.json` de un proyecto: el archivo llevaría la ruta de tu máquina al
  commit, y el Terminal UI también lee ese archivo.

Tampoco copies los hooks de Khala de Claude Code a `.claude/settings.json`,
`.claude/settings.local.json` ni `~/.claude/settings.json`. Agents Window lee los hooks de esos
archivos y traduce las respuestas solo en parte: el mapa de Prism (`permissionDecisionReason`) se
convierte en un mensaje para ti, no para el modelo. Con esos hooks y este plugin, cada hook aún
correría dos veces.

**2. Inicia sesión.** Agents Window no tiene comandos de Khala, así que ejecuta el device flow en una
terminal. La clave va al mismo `~/.khala/credentials`: si ya iniciaste sesión desde Claude Code u otro
agente, omite este paso.

```bash
node ~/khala-plugin/scripts/device-login.js
```

(Con el plugin local, el script queda en `~/.cursor/plugins/local/khala/scripts/device-login.js`.)

**3. Agrega el servidor MCP.** El MCP de Khala acepta OAuth, y Agents Window documenta OAuth para
servidores remotos (se registra e inicia sesión por el navegador): agrega el servidor sin headers a
`~/.cursor/mcp.json` (une a mano si el archivo ya tiene servidores) e inicia sesión cuando Grok Build
lo pida. Aún no se probó en la app.

```json
{
  "mcpServers": {
    "khala": { "url": "https://console.khala.p4f.app/api/mcp" }
  }
}
```

Si prefieres la clave, va en el header `Authorization`, leída de una variable de entorno (Agents
Window no tiene `headersHelper`). Expórtala en la terminal desde la que abres Grok Build:

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

y agrega `"headers": { "Authorization": "Bearer ${env:KHALA_API_KEY}" }` al servidor de arriba. Grok
expande `${env:KHALA_API_KEY}` al conectar, así que el archivo guarda solo el nombre de la variable;
el mismo bloque sirve en el `.cursor/mcp.json` de un proyecto. Nunca escribas la clave en ninguno de
los dos. Después de rotar o revocar la clave, inicia sesión de nuevo y exporta la nueva.

#### Qué funciona en Agents Window

| Pieza | Evento de Agents Window | En Agents Window |
| --- | --- | --- |
| Memoria al inicio de la sesión | `sessionStart` | Sí. El modelo recibe los mismos hechos en `additional_context`. Tu resumen no aparece: el evento no tiene mensaje para ti. |
| Contexto de los subagentes | ninguno | No. `subagentStart` solo permite o deniega un subagente; no acepta contexto. |
| Respuesta de la memoria, fragmentos por prompt | ninguno | No. `beforeSubmitPrompt` solo bloquea un prompt; no acepta contexto. |
| Prism | `preToolUse` (`Shell`, `Read`) | En parte. El shell (`cat`, `sed`...) se cubre como en Claude Code, y la denegación sale como `permission: "deny"`, con el mapa en `agent_message` para el modelo. Grok no documenta los argumentos de la herramienta `Read`: el hook acepta `file_path`, `path` o `target_file` con `offset`/`limit` y deja pasar un `Read` con cualquier otro argumento, para nunca tomar un fragmento por una lectura completa. |
| Recuerdo de errores | `postToolUseFailure`, `postToolUse` (`Shell`) | Sí. Una llamada que falló se recuerda por el `error_message`; un shell que terminó con código distinto de cero, por la salida (Grok no dice cuál de los dos eventos dispara esa llamada, así que se cubren los dos); la falla impresa por un build o prueba con pipe (`npm test 2>&1 \| tail`), por la salida. Una llamada denegada (`failure_type: "permission_denied"`, incluidas las denegaciones del propio Prism) nunca se busca. Desactivado por defecto (`KHALA_ERROR_RECALL=1`). |
| Alertas de la sesión | `postToolUse`, `postToolUseFailure` (`Shell`, `Read`, MCP) | Sí, para un secreto en lo que responde la herramienta. El resto se busca en el servidor, en la conversación que envía la captura, y lo lees en el próximo inicio de sesión. Desactivadas por defecto (configuración de tu org). |
| Respuestas del MCP frescas | `postToolUse` (`MCP:search_memory`, `MCP:get_context`) | Sí, sin prueba real. Los hechos viejos salen de la respuesta por `updated_mcp_tool_output`. Grok no documenta el `tool_output` de una herramienta MCP: el hook lo lee como contenido MCP o como el texto de la herramienta, y deja cualquier otra cosa como vino. `MCP:<tool>` no indica el servidor, así que un `search_memory` de otro servidor pasa por la misma verificación, que solo quita hechos de este proyecto. En los agentes en la nube la salida llega enmascarada y se queda como vino. |
| Captura | `stop`, `preCompact`, `sessionEnd` | En parte, en el servidor, sin confirmación. El hook envía tus mensajes y las respuestas del agente, leídos del `transcript_path`, a la inferencia del servidor, en partes de 30.000 caracteres o pasados 15 minutos, y lo que sobre al final. Grok no documenta el formato del transcript: el parser acepta líneas JSONL con rol `user` o `assistant` y el texto de su contenido (el formato de los transcripts del Terminal UI, donde funciona), y un transcript en otro formato no envía nada. Con los transcripts desactivados, el `transcript_path` viene nulo y no se envía nada. |
| Uso de la sesión | ninguno | No. Los hooks no reciben conteo de tokens. |
| Seguimiento de Prism, grupo de control, costo por branch | ninguno | No. Leen el transcript de Claude Code. |
| Barra de sesión, comandos `/khala:*` | ninguno | No. Son funciones de Claude Code; inicia sesión con el script de arriba. |

En Agents Window la captura siempre pasa por el servidor: la conversación sale de la máquina (hasta
40.000 caracteres por parte), como en la fila "Transcripción de la sesión" de
[Qué sale de tu máquina](#qué-sale-de-tu-máquina). Los agentes en la nube solo cargan hooks de
proyecto, de equipo y enterprise, y omiten `sessionStart` y `sessionEnd`. Sin credencial, todo hook
queda mudo, como en Claude Code.

## Usar en Antigravity

La misma memoria funciona en [Antigravity](https://antigravity.google/docs/hooks) de Google: el CLI
`agy`, y también la App y el IDE, que corren los mismos hooks. Antigravity corre los hooks de Khala
con `hooks/agent-hook.js --agent antigravity`, que traduce los eventos y las herramientas de
Antigravity (`run_command`, `read_file`) a los que los hooks ya entienden. Necesitas Node.js 20 o más
nuevo en la máquina. La configuración de abajo se probó con el Antigravity CLI 1.5.26, en `agy -p`.

**1. Instala los hooks.** Clona el plugin y agrega el grupo `khala` de
`hooks/agents/antigravity.hooks.json` a tu archivo global de hooks, `~/.gemini/config/hooks.json`,
para que corran en todo workspace y ningún archivo con la ruta de tu máquina vaya a un commit. El
comando mantiene los otros grupos del archivo y cambia solo `khala`:

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node -e '
const fs = require("fs"), path = require("path"), os = require("os");
const root = path.join(os.homedir(), "khala-plugin");
const file = path.join(os.homedir(), ".gemini", "config", "hooks.json");
const { khala } = JSON.parse(fs.readFileSync(path.join(root, "hooks/agents/antigravity.hooks.json"), "utf8").split("${PLUGIN_ROOT}").join(root));
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({ ...config, khala }, null, 2) + "\n");'
```

En Windows, edita el archivo a mano y cambia `${PLUGIN_ROOT}` por la carpeta del clon. No pongas el
grupo también en el `.agents/hooks.json` de un workspace: los hooks correrían dos veces.

No instales este repositorio con `agy plugin install`. Un plugin de Antigravity guarda sus hooks en
un `hooks.json` en la raíz, y un archivo ahí lo leerían como propio Devin, el Copilot CLI y el
Agents Window de Grok Build; `agy plugin import claude` convierte los hooks de Claude Code, que no
sirven para los eventos y las herramientas de Antigravity.

**2. Inicia sesión.** Antigravity no tiene comandos de Khala, así que corre el device flow en una
terminal. La clave va al mismo `~/.khala/credentials`: si ya iniciaste sesión desde Claude Code u
otro agente, salta este paso.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Agrega el servidor MCP.** Agrégalo sin clave e inicia sesión desde el CLI: en `agy`, corre
`/mcp`, elige `khala` y usa **Authenticate**. Antigravity se registra en el OAuth de Khala y guarda
el token, así que ninguna clave va a un archivo. Este inicio de sesión aún no se completó en nuestras
pruebas.

```bash
agy mcp add --type http khala https://console.khala.p4f.app/api/mcp
```

La clave también funciona, y se probó: Antigravity no expande variables en un config de MCP común,
así que la clave queda escrita en `~/.gemini/config/mcp_config.json`. Mantenla en ese archivo del
usuario, nunca en el `.agents/mcp_config.json` de un workspace, que va a los commits:

```bash
agy mcp add --type http -H "Authorization: Bearer $(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)" \
  khala https://console.khala.p4f.app/api/mcp
```

### Qué funciona en Antigravity

| Parte | Evento de Antigravity | En Antigravity |
| --- | --- | --- |
| Memoria al inicio de la sesión | `SessionStart` | Sí. El modelo recibe los mismos hechos, como un paso de sistema inyectado en la conversación (`injectSteps`). |
| Contexto para subagentes | `SessionStart` de la conversación del subagente | Sí. Un subagente (`invoke_subagent`) corre en una conversación propia, bajo el `rootConversationId` de la principal: recibe el contexto de subagente, y los hooks de prompt, Prism, error y captura lo dejan fuera, como en Claude Code. |
| Respuesta de la memoria, fragmentos por prompt | `PreInvocation` | Sí. Antigravity no tiene evento de prompt: el hook corre antes de la solicitud al modelo cuando el `lastUserInput` del turno es nuevo, así que una vez por prompt. |
| Prism | `PreToolUse` (`run_command`, `read_file`) | Sí. El shell y el `read_file` entero se cubren como en Claude Code; un `read_file` con `StartLine`/`EndLine` es un fragmento y pasa. La negación sale como `decision: "deny"`, y el modelo lee el mapa del archivo. |
| Recuerdo de errores | `PostToolUse` (`run_command`) | Sí. Antigravity deja `error` vacío cuando un comando sale con un código distinto de 0, así que el hook lee el código en la salida que le entrega (`Command exited with code <n>`). El PostToolUse no responde nada, así que el aviso va al modelo antes de su siguiente solicitud. Desactivado por defecto (`KHALA_ERROR_RECALL=1`). |
| Alertas de la sesión | `PostToolUse` (`run_command`) | Sí, para un secreto en lo que responde la herramienta. El aviso va al modelo antes de su próxima solicitud. El resto se busca en el servidor, en la conversación que envía la captura, y lo lees en el próximo inicio de sesión. Desactivadas por defecto (configuración de tu org). |
| Respuestas del MCP actualizadas | ninguno | No. El `PostToolUse` de Antigravity no cambia la respuesta de una herramienta. |
| Captura | `Stop` | Sí, en el servidor. El hook envía tus mensajes y las respuestas del modelo, leídos del `transcript.jsonl` de la conversación, a la inferencia del servidor, en partes de 30.000 caracteres o tras 15 minutos. Antigravity no tiene fin de sesión: la última parte va en un `Stop` posterior. |
| Uso de la sesión | `Stop` | Sí. El hook lee el uso de cada solicitud en el transcript y envía los totales de la sesión por día y modelo. El transcript no trae los tokens de razonamiento por solicitud, y las solicitudes de un subagente quedan fuera. |
| Seguimiento de Prism, grupo de control, costo por branch | ninguno | No. Leen el transcript de Claude Code. |
| Barra de la sesión, comandos `/khala:*` | ninguno | No. Son funciones de Claude Code; inicia sesión con el script de arriba. |

En Antigravity la captura pasa siempre por el servidor: la conversación sale de la máquina (hasta
40.000 caracteres por parte), como en la fila "Transcripción de la sesión" de
[Qué sale de tu máquina](#qué-sale-de-tu-máquina). Sin credencial, todo hook se queda en silencio,
como en Claude Code.

## Usar en OpenClaw

[OpenClaw](https://docs.openclaw.ai) solo corre hooks de plugin nativo: el `hooks/hooks.json` de un
plugin de Claude Code se detecta pero no se ejecuta. Este repositorio también es un plugin nativo de
OpenClaw (`openclaw.plugin.json`, con el código en `hooks/agents/openclaw-plugin.js`), que corre los
hooks de Khala dentro del Gateway con `hooks/agent-hook.js --agent openclaw`. Necesitas Node.js 20 o
más nuevo. Probado con OpenClaw 2026.12.5 y el runtime `claude-cli`, en `openclaw agent exec` y por
el Gateway.

**1. Instala el plugin.** OpenClaw te pide aceptar que el plugin lea la conversación
(`conversationAccess`), lo que la captura necesita. Reinicia el Gateway después:

```bash
openclaw plugins install git:github.com/protonss4fun/khala-plugin
openclaw gateway restart
```

`openclaw plugins list` debe mostrar `khala` como plugin nativo. El plugin no tiene dependencias npm.

**2. Inicia sesión.** OpenClaw no tiene comandos de Khala, así que corre el device flow en una
terminal, con el usuario que corre el Gateway. La clave va a `~/.khala/credentials`: si ya iniciaste
sesión desde Claude Code u otro agente, salta este paso.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node ~/khala-plugin/scripts/device-login.js
```

**3. Agrega el servidor MCP.** El servidor MCP de Khala acepta OAuth, que OpenClaw soporta: agrega
el servidor sin clave en `~/.openclaw/openclaw.json` e inicia sesión una vez. OpenClaw se registra en
Khala, abre el inicio de sesión en tu navegador y guarda el token, que renueva él mismo, así que
ninguna clave va a un archivo. Probado: el inicio de sesión, una llamada de herramienta y la
renovación del token.

```json
{
  "mcp": {
    "servers": {
      "khala": {
        "url": "https://console.khala.p4f.app/api/mcp",
        "transport": "streamable-http",
        "auth": "oauth"
      }
    }
  }
}
```

```bash
openclaw mcp login khala
```

Inicia sesión siempre de la misma forma, con el Gateway corriendo o con él detenido: OpenClaw
registra la dirección de retorno de la que usó primero, y Khala rechaza la otra (dice que la dirección de
retorno del agente no es la que registró). `openclaw mcp logout khala` borra el registro, y el
siguiente inicio de sesión crea uno nuevo.

Si prefieres la clave, OpenClaw expande `${VAR}` en los headers de un servidor MCP, así que el config
guarda solo el nombre de la variable. Exporta la clave donde inicias el Gateway:

```json
{
  "mcp": {
    "servers": {
      "khala": {
        "url": "https://console.khala.p4f.app/api/mcp",
        "transport": "streamable-http",
        "headers": { "Authorization": "Bearer ${KHALA_API_KEY}" }
      }
    }
  }
}
```

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

OpenClaw llama a las herramientas `khala__search_memory` y `khala__get_context`.

### Qué funciona en OpenClaw

| Parte | Hook de OpenClaw | En OpenClaw |
| --- | --- | --- |
| Memoria al inicio de la sesión | `before_prompt_build` (primer turno de la sesión) | Sí, agregada antes del primer prompt (`prependContext`). |
| Contexto para subagentes | `subagent_spawned`, después `before_prompt_build` | Sí, según la documentación de OpenClaw: el primer turno de una sesión creada como subagente recibe el contexto que la sesión que la creó recibió al inicio, y ningún hook de prompt; sus hooks corren bajo esa sesión, y su conversación no se captura, como en Claude Code. Aún no probado con un subagente real. |
| Respuesta de la memoria, fragmentos por prompt | `before_prompt_build` | Sí. |
| Prism | `before_tool_call` (`read`, `exec`) | Sí. El shell y el `read` entero se cubren como en Claude Code; la llamada se bloquea con el mapa del archivo como motivo, que el modelo lee. |
| Recuerdo de errores | `after_tool_call` | Sí, en el turno siguiente: los hooks de OpenClaw no agregan nada al resultado de una herramienta, así que el aviso va con tu siguiente prompt. Desactivado por defecto (`KHALA_ERROR_RECALL=1`). |
| Alertas de la sesión | `after_tool_call` | Sí, para un secreto en lo que responde la herramienta. El aviso va con tu siguiente prompt. El resto se busca en el servidor, en la conversación que envía la captura, y lo lees en el próximo inicio de sesión. Desactivadas por defecto (configuración de tu org). |
| Respuestas del MCP actualizadas | ninguno | No. Con el runtime `claude-cli` ningún hook cambia el resultado de una herramienta. |
| Captura | `agent_end`, `session_end`, `before_compaction` | Sí, en el servidor. El plugin escribe tus mensajes y las respuestas del modelo como OpenClaw los guarda (`before_message_write`) en un transcript en `~/.khala/tmp`, que se borra tras una semana, y el hook lo envía a la inferencia del servidor en partes de 30.000 caracteres o tras 15 minutos, y lo que quede cuando la sesión termina (`/new`) o se compacta. |
| Uso de la sesión | `llm_output` | Sí. El uso de cada solicitud, con las escrituras de caché de 1 hora aparte. |
| Seguimiento de Prism, grupo de control, costo por branch | ninguno | No. Leen el transcript de Claude Code. |
| Barra de la sesión, comandos `/khala:*` | ninguno | No. Son funciones de Claude Code; inicia sesión con el script de arriba. |

Con el runtime `claude-cli`, OpenClaw deja fuera tus plugins y hooks de Claude Code en sus propios
turnos, así que Khala no corre dos veces. En OpenClaw la captura pasa siempre por el servidor: la
conversación sale de la máquina (hasta 40.000 caracteres por parte), como en la fila "Transcripción
de la sesión" de [Qué sale de tu máquina](#qué-sale-de-tu-máquina). Sin credencial, todo hook se
queda en silencio, como en Claude Code.

## Usar en Zed

El agente propio de Zed no tiene hooks: solo MCP y archivos de instrucciones. Otros agentes corren
dentro de Zed mediante el Agent Client Protocol (ACP), y lo que Khala hace allí depende del agente.

| Cómo usas Zed | Búsqueda en la memoria (MCP) | Hooks y captura |
|---|---|---|
| Agente propio de Zed | Funciona, configurado a mano (abajo) | Ninguno: Zed no documenta hooks |
| Claude Code por ACP ("Claude Agent") | Sus servidores MCP, y los de Zed pasados por ACP | **No probado.** La documentación de Zed no habla de hooks ni de plugins en modo ACP; ejecútalo una vez y verifica `~/.khala/audit.log` antes de contar con ello |
| Codex por ACP | Su `~/.codex/config.toml` (consulta [Usar en Codex](#usar-en-codex)) | No documentado para ACP; no probado |
| `claude` en la terminal de Zed | Funciona | Funciona: es el Claude Code normal |

**Servidor MCP para el agente de Zed.** El servidor MCP de Khala acepta OAuth, y Zed abre el inicio
de sesión OAuth del MCP para un servidor remoto sin header `Authorization`. Agrega el servidor solo
con la URL a las configuraciones **de usuario** (`zed: open settings file`;
`~/.config/zed/settings.json` en macOS y Linux), o en Settings → AI → MCP Servers → Add Server →
Add Remote Server:

```json
{
  "context_servers": {
    "khala": { "url": "https://console.khala.p4f.app/api/mcp" }
  }
}
```

Cuando Zed te pida autenticar el servidor `khala` (el botón **Authenticate** junto a él), aprueba en
el navegador; el servidor está listo cuando el punto se pone verde. Ninguna clave queda escrita en
un archivo. Todavía sin probar con Khala.

Si prefieres la clave, inicia sesión con `node ~/khala-plugin/scripts/device-login.js` y envíala en
el header:

```json
{
  "context_servers": {
    "khala": {
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer <tu clave de Khala>" }
    }
  }
}
```

Zed no documenta variables de entorno en `headers`, así que la clave queda escrita en ese archivo:
mantenla en las configuraciones de usuario, nunca en el `.zed/settings.json` de un proyecto, que va al
commit. El inicio de sesión de arriba deja la clave fuera del archivo.

**Instrucciones.** El agente de Zed lee solo el primer archivo de instrucciones que encuentra (`.rules`,
`.cursorrules`, ..., `AGENTS.md`, `CLAUDE.md`, ...). Una línea ahí pidiendo al modelo que llame a
`get_context` antes de explorar el repositorio es un consejo, no una regla: nada obliga al modelo a llamar.

## Otros clientes MCP

Estos clientes se conectan solo por el servidor MCP, sin adaptador de hooks (Devin web también; el Devin CLI lo tiene, en [Usar en Devin](#usar-en-devin)), y buscan en la memoria
(`search_memory`, `get_context`). Hacen OAuth: agrega el servidor sin clave y aprueba la
organización en el navegador. El paso a paso con la URL de tu entorno está en el portal, en
**Conectar agente**. Khala solo habla Streamable HTTP: SSE recibe 405, y la columna del medio trae
el campo que lo evita.

| Cliente | Configuración del servidor | Cuidado |
|---|---|---|
| Claude.ai, Desktop y Cowork | `claude.ai/customize/connectors` → **Add custom connector**, la URL, OAuth | una URL que termina en `/sse` elige SSE |
| Cline | `{ "mcpServers": { "khala": { "type": "streamableHttp", "url": "https://console.khala.p4f.app/api/mcp" } } }` | sin `type`, Cline usa SSE. Inicia sesión con `cline mcp` → **Authorize OAuth**; si tu versión no lo hace, usa una clave personal en el header |
| Kiro | `{ "mcpServers": { "khala": { "url": "https://console.khala.p4f.app/api/mcp", "oauthScopes": ["mcp", "offline_access"] } } }` en `~/.kiro/settings/mcp.json` | sin `oauthScopes`, Kiro pide `openid email profile` y Khala responde `invalid_scope` |
| opencode | `{ "mcp": { "servers": { "khala": { "type": "remote", "url": "https://console.khala.p4f.app/api/mcp" } } } }`, luego `opencode mcp auth khala` | el nombre del servidor va en `mcp.servers`, no directo en `mcp` |
| Muse Code | `{ "mcp_servers": { "khala": { "transport": "streamable_http", "url": "https://console.khala.p4f.app/api/mcp", "mode": "optional" } } }`, luego `muse mcp login khala` | con el `mode` por defecto, `required`, un fallo de Khala aborta la ejecución |
| Devin web | Customize → MCPs → **New MCP**, HTTP, la URL, OAuth | elige el acceso **Personal**: con Organization, una autorización vale para todos en la org de Devin, con tu rol en Khala |

El scope que pide el agente es `mcp`. El endpoint rechaza toda llamada con `Origin`, así que un
cliente que corre en el navegador (vscode.dev, MCP Inspector en modo directo) no se conecta.

## Desarrollar

El plugin instalado no tiene dependencias npm; el `package.json` trae solo herramientas de
desarrollo.

```bash
npm ci
npm test
npm run lint
```

Para probar la barra de sesión y validar el manifiesto, usa el CLI de Claude Code:

```bash
CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test .
claude plugin validate --strict .
```

> [!IMPORTANT]
> Todo PR que cambia lo que ejecuta el plugin instalado (`.claude-plugin/`, `hooks/`, `commands/`,
> `types/`, `scripts/device-login.js`, `scripts/khala-share.js`, `scripts/khala-audit.js`, `scripts/khala-doc.js`) sube la `version` de
> `.claude-plugin/plugin.json`. Sin eso, `claude plugin update` no entrega nada, y el CI rechaza
> el PR.

Los issues y pull requests son bienvenidos en
[protonss4fun/khala-plugin](https://github.com/protonss4fun/khala-plugin). Todo cambio viene con
pruebas, y el CI ejecuta lint, Jest con límites de cobertura, `claude plugin validate --strict` y
`claude plugin test`.

## Licencia

[MIT](LICENSE) © 2026 P4F
