# Job Tracker: Multi-Portal Scraper

Extensión de Chrome (Manifest V3) que extrae ofertas de empleo de **LinkedIn** y **Get on Board** desde tu propia sesión logueada, y las guarda como archivos `.json` para que un pipeline propio (local o externo) las consuma después. Sin paso de build, sin dependencias externas: JavaScript plano que el navegador carga tal cual.

## Qué hace

El popup te deja elegir un portal y, si es LinkedIn, una sección:

| Portal | Modo | Qué obtenés |
|---|---|---|
| LinkedIn | **Empleos** | Recolecta los links de la lista de resultados de búsqueda y extrae el detalle completo de cada vacante (título, empresa, ubicación, descripción) |
| LinkedIn | **Publicaciones** | Extrae los resultados de búsqueda filtrados por "Publicaciones" — posts que a veces traen una tarjeta de empleo embebida |
| LinkedIn | **Feed** | Escrolea el feed principal durante ~1 minuto, capturando publicaciones sin filtrar — la clasificación de qué es o no una oferta queda para tu propio pipeline |
| Get on Board | *(modo único)* | Recolecta la lista de resultados, filtra las que ya postulaste, y abre cada vacante en una pestaña de fondo para extraer la descripción completa |

Cada corrida descarga un archivo `.json` con marca de tiempo en `Descargas/JobTracker/`.

## Cómo lo hace (flujo de extracción de LinkedIn Empleos)

Es el modo más elaborado, así que vale la pena entender su flujo. La idea central: **evitar abrir una pestaña por cada vacante**. Abrir `linkedin.com/jobs/view/<id>/` carga el SPA completo de LinkedIn (JS, hidratación de React) solo para leer cuatro campos de texto — es lento y pesado. En cambio, se pide ese mismo detalle por `fetch` directo, leyendo un bloque de datos (`schema.org` JobPosting) que ya viene en el HTML crudo de la respuesta, sin necesidad de ejecutar nada.

```mermaid
flowchart TD
    A["Popup: click en\n'Extraer Empleos'"] --> B["content.js\n(inyectado en la pestaña activa)"]
    B --> C{"Recolectar links\nde la lista"}
    C -->|"scroll / paginado"| C
    C -->|"lista completa"| D["background.js\n(service worker)"]

    D --> E["Cola de vacantes\npersistida en storage"]
    E --> F["Pool de workers\n(hasta 5 en paralelo)"]

    F --> G{"1. Fetch autenticado\nJSON-LD de /jobs/view/id"}
    G -->|"éxito"| K["Oferta válida"]
    G -->|"falla"| H{"2. Fetch endpoint\nde invitado"}
    H -->|"éxito"| K
    H -->|"falla"| I{"3. Pestaña de fondo\n+ lectura del DOM"}
    I -->|"éxito"| K
    I -->|"falla"| J["Se registra el error\ny se sigue con la siguiente"]

    K --> L["Se guarda en storage\ncada 5 ofertas"]
    L --> E
    L --> M["Popup: progreso\nen vivo"]

    E -->|"cola vacía"| N["Descarga el .json\nfinal"]
    L -.->|"click en\n'Detener y guardar'"| O["Descarga lo extraído\nhasta ese momento"]

    P["Alarma cada 1 min +\nkeepalive del service worker"] -.->|"si el SW\nse reinicia a mitad"| E
    P -.->|"retoma solo,\nsin repetir lo ya guardado"| F
```

Puntos clave de ese diagrama:

- **Tres vías de extracción, en orden de preferencia.** Las dos primeras son `fetch` (rápidas, sin abrir pestaña); la pestaña de fondo es el último recurso, solo si las dos anteriores fallan para esa vacante puntual.
- **Vía 1 — fetch autenticado:** pide la página del empleo con tu propia sesión (`credentials: include`) y lee el bloque `<script type="application/ld+json">` que LinkedIn incluye para SEO. Es la fuente de datos preferida porque usa tu cuenta logueada.
- **Vía 2 — endpoint de invitado:** un endpoint público de LinkedIn pensado para visitantes sin sesión. Sirve como respaldo cuando la vía 1 no devuelve datos usables.
- **Vía 3 — pestaña de fondo:** el método original. Abre `/jobs/view/<id>/` en una pestaña oculta, inyecta un content script y lee el DOM ya renderizado. Es la más lenta, así que solo se usa cuando las dos vías de fetch fallan.
- **Ninguna oferta se guarda a medias.** Las tres vías pasan por el mismo filtro de validez (título + descripción de más de 100 caracteres); si no lo cumple, se prueba la siguiente vía.
- **Persistencia por lotes.** Cada 5 ofertas extraídas se escriben a `chrome.storage.local`, y la cola de vacantes pendientes se recorta al mismo tiempo. Esto es lo que hace posible:
  - **Detener y guardar lo extraído:** descarga inmediatamente lo que haya en disco en ese momento.
  - **Corridas reanudables:** si el service worker de Chrome se reinicia a mitad de una extracción larga (Chrome recicla estos procesos agresivamente), una alarma periódica lo detecta y retoma la extracción exactamente donde quedó — sin volver a descargar nada que ya esté guardado.
- **Control de velocidad ante bloqueos.** Si LinkedIn responde con un 429 (demasiadas solicitudes), la extensión hace una pausa con espera creciente y reintenta sola; vas a ver un aviso de "LinkedIn pidió pausa" en el popup.

## Instalación

1. Cloná o descargá este repositorio.
2. Abrí `chrome://extensions` en Chrome.
3. Activá el **Modo de desarrollador** (interruptor arriba a la derecha).
4. Hacé clic en **Cargar descomprimida** y seleccioná la carpeta del proyecto.
5. Fijá la extensión para acceder rápido (ícono de rompecabezas en la barra de herramientas → fijar "Job Tracker").

No hay paso de compilación: cualquier cambio en el código fuente solo necesita recargarse desde la tarjeta de la extensión en `chrome://extensions`.

## Uso

### LinkedIn — Empleos

1. Andá a `linkedin.com/jobs/search` y hacé tu búsqueda.
2. Abrí el popup de la extensión → **LinkedIn** → **Extraer Empleos**.
3. La extensión recolecta los links de la lista (escroleando o paginando, según el layout que LinkedIn te esté mostrando) y después extrae el detalle de cada vacante con las tres vías explicadas arriba.
4. Podés cerrar el popup — la extracción sigue en segundo plano. Al reabrirlo, ves el progreso actual.
5. El botón **"Detener y guardar lo extraído"** aparece recién cuando empieza la fase de extracción de detalles (antes no hay nada que guardar todavía). Al presionarlo, se descarga de inmediato lo extraído hasta ese momento como `..._parcial.json`.
6. Si la extracción se corta sola por algún reinicio interno de Chrome, se retoma automáticamente sin volver a descargar lo ya guardado.

### LinkedIn — Publicaciones

1. Buscá en LinkedIn y filtrá los resultados por **Publicaciones**.
2. Abrí el popup → **LinkedIn** → **Extraer Publicaciones**.
3. Extrae el texto completo de cada post y, cuando trae una tarjeta de empleo embebida ("Ver empleo"), también su título/empresa/ubicación/link.

### LinkedIn — Feed

1. Andá a `linkedin.com/feed` (tu feed principal).
2. Abrí el popup → **LinkedIn** → **Extraer Feed (1 min)**.
3. La extensión escrolea el feed durante aproximadamente un minuto, extrayendo publicaciones a medida que cargan. Podés cerrar el popup — sigue corriendo en la pestaña y descarga automáticamente al terminar.
4. Como no está filtrado por palabra clave, la salida usa un formato distinto al de los otros modos (ver [Formatos de salida](#formatos-de-salida)) — decidir si un post es realmente una oferta de empleo queda para tu propio pipeline.

### Get on Board

1. Andá a tus resultados de búsqueda de empleo en Get on Board (por ejemplo `getonbrd.com/myjobs`).
2. Abrí el popup → **Get on Board**.
3. La extensión primero recolecta la lista visible (haciendo clic en "Cargar más empleos" para recorrer todos los resultados), y después abre cada vacante en una pestaña de fondo (varias a la vez) para extraer la descripción completa. Las vacantes que ya postulaste, o que no coinciden con tu país, se excluyen automáticamente. Podés cerrar el popup durante esta fase — sigue corriendo y descarga al terminar.

## Formatos de salida

**LinkedIn Empleos, Publicaciones y Get on Board** comparten la misma estructura:

```json
{
  "titulo": "Frontend Developer (Vue.js)",
  "empresa": "Affinity",
  "ubicacion": "Lisboa, Portugal (Híbrido)",
  "descripcion": "Texto completo de la descripción...",
  "link": "https://www.linkedin.com/jobs/view/4436364834/",
  "extraido_en": "2026-07-03T15:00:00.000Z"
}
```

**LinkedIn Feed** usa un formato distinto y sin clasificar a propósito — el feed mezcla ofertas reales con todo lo demás, así que nada acá afirma "esto es un empleo":

```json
{
  "fuente": "linkedin_feed",
  "autor": "Gabriela Gómez Rodríguez",
  "autor_perfil": "https://www.linkedin.com/in/gabriela-gomez-rodriguez-.../",
  "descripcion": "Texto completo del post...",
  "tiene_tarjeta_empleo": true,
  "tarjeta_empleo": {
    "titulo": "Senior Infrastructure Engineer",
    "empresa": "Experis Colombia",
    "ubicacion": "Bogotá (Híbrido)",
    "link": "https://www.linkedin.com/jobs/view/4436741833/"
  },
  "imagenes": [],
  "extraido_en": "2026-07-03T16:51:25.121Z"
}
```

`tarjeta_empleo` es `null` cuando el post no trae una tarjeta de empleo embebida. `imagenes` siempre es un array de URLs de imágenes (vacío si el post no tiene ninguna).

## Rendimiento y límites de velocidad

LinkedIn Empleos extrae la mayoría de los detalles por `fetch` directo en vez de abrir una pestaña por vacante, lo que lo hace considerablemente más rápido y liviano. Algunas cosas a tener en cuenta:

- Si LinkedIn responde con un 429 (límite de solicitudes), la extensión hace una pausa con espera creciente y reintenta sola — vas a ver el aviso "LinkedIn pidió pausa" en el popup mientras espera.
- La concurrencia está limitada (un puñado de solicitudes en paralelo, menos pestañas de fondo simultáneas todavía) específicamente para no disparar ese límite. Si ves 429 repetidos en la consola del service worker de la extensión, bajarla más es la opción más segura.
- Aun así, usalo con moderación — ver la nota de abajo.

## Tests

Aunque es una extensión de Chrome sin build step, sí tiene una capa de tests que corre con Node (nunca dentro del navegador). La idea: las partes que se pueden aislar de `chrome.*` —parseo de HTML, extracción de links del DOM, la cola/reanudación de una corrida— se testean directo, sin abrir Chrome ni tocar LinkedIn.

```
npm install   # una sola vez, trae jsdom como dependencia de desarrollo
npm test
```

Qué cubre cada carpeta:

- `tests/unit/` — funciones puras: `htmlToText` (conversión de HTML a texto) y los parsers de las dos vías de fetch (`parseGuestEndpointHtml`, `parseJsonLdFromHtml`), contra fixtures HTML recortados a mano en `tests/fixtures/` (nunca las páginas completas de LinkedIn — pesan y tienen datos de personas).
- `tests/state/` — la cola de vacantes pendientes y su poda, con un `chrome.storage.local` simulado en memoria. Es la prueba de que retomar una corrida cortada no vuelve a descargar lo ya guardado.
- `tests/dom/` — `content.js` (el que recolecta los links de la lista) ejecutado contra un DOM armado con `jsdom`, igual que lo vería en una pestaña real de LinkedIn.

Esto no reemplaza probar contra LinkedIn de verdad — si LinkedIn cambia su HTML, los tests siguen en verde porque los fixtures no cambiaron con él. Lo que sí garantizan es que un cambio en el código no rompa lo que ya funcionaba.

## Una nota sobre el riesgo

Esta extensión automatiza clics y scroll dentro de tu propia sesión logueada del navegador — no llama a ninguna API privada ni corre en modo headless. Dicho esto, cualquier tipo de scraping automatizado va en contra de los términos de servicio de LinkedIn y de Get on Board, sin importar la técnica o la frecuencia. Usalo con moderación (un par de corridas al día, no en bucles continuos) para mantenerte del lado más conservador de ese riesgo.

## Estructura del proyecto

```
manifest.json                    Manifiesto de la extensión (permisos, íconos, popup, service worker)
popup.html / popup.js            UI del popup: selector de portal/modo, orquesta cada corrida
background.js                    Service worker: descargas de archivos, extracción de detalle por
                                  fetch, y los pipelines de LinkedIn Empleos y Get on Board
                                  (cola, reintentos, corridas reanudables)
content.js                       Scraper de LinkedIn Empleos — recolecta los links de la lista
linkedin-detail-content.js       Scraper de detalle de LinkedIn Empleos (respaldo: corre en una
                                  pestaña de fondo, solo cuando el fetch directo en background.js falla)
posts-content.js                 Scraper de LinkedIn Publicaciones
linkedin-feed-content.js         Scraper del feed principal de LinkedIn
getonbrd-list-content.js         Scraper de la lista de resultados de Get on Board
getonbrd-detail-content.js       Scraper de detalle por vacante de Get on Board (pestañas de fondo)
styles/popup.css                 Estilos del popup
icons/                           Íconos de la extensión
```
