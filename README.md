# Bot de stickers con audio para WhatsApp

Convierte **imágenes, GIFs y videos** en stickers. Los stickers pueden llevar **audio** (la función nueva de WhatsApp): se tocan para escuchar el sonido.

- Mándale **varios archivos a la vez**. El bot los identifica (imagen, GIF, video con o sin sonido, audio) y te muestra una lista.
- Tú eliges **cuáles van con audio y cuáles no**.
- A una imagen o GIF le puedes poner el sonido de un audio, una nota de voz o un video que mandes en el mismo lote.

## Requisitos

- **Node.js 20 o superior** (tienes la 24).
- **FFmpeg "full"** en el PATH (con `libwebp` y `libopus`). Ya lo tienes instalado. Si algún día falta: `winget install Gyan.FFmpeg`.
- Una cuenta de WhatsApp para vincular el bot como dispositivo (igual que WhatsApp Web).

## Cómo arrancarlo

```powershell
npm install
```

```powershell
npm start
```

La primera vez aparece un **QR** en la terminal. En el teléfono: **WhatsApp → Dispositivos vinculados → Vincular dispositivo** y escanéalo. La sesión se guarda en la carpeta `auth/`, así que las siguientes veces conecta solo.

¿Prefieres un código en vez del QR? Pon tu número con código de país, sin `+`:

```powershell
npm start -- --codigo 5215512345678
```

Y en el teléfono elige **"Vincular con número de teléfono"**.

## Dejarlo prendido

El bot solo responde mientras está abierto. Lo más cómodo es abrir **`iniciar-bot.bat`** con doble clic:

- Corre en su propia ventana, aparte de cualquier otra app.
- Si se cae, lo vuelve a abrir solo a los 10 segundos.
- No se reinicia cuando no tiene sentido: si WhatsApp cerró la sesión, si ya hay otro bot abierto o si falta FFmpeg. En esos casos muestra el motivo y espera.
- Para detenerlo, cierra la ventana.

Todo lo que pasa queda en **`datos/bot.log`**: conexiones, archivos recibidos, stickers enviados, `!config` y errores. Si algo no funciona, mira ahí.

Los mensajes que te mandan mientras el bot está apagado no se procesan cuando vuelve a abrirse. Hay que mandarlos otra vez.

### Usar el bot desde la terminal

La ventana del bot (la de `iniciar-bot.bat`) también sirve para usarlo:

- **Comandos:** escribe lo mismo que en tu chat "Tú" y pulsa Enter. Por ejemplo `ayuda`, `!tiktok estado`, `!tiktok vigilar Juan`, `!config ver`, `para grupo Familia`. Las respuestas del bot aparecen en la ventana.
- **Hacer stickers:** arrastra uno o varios archivos (imágenes, GIFs, videos, audios) a la ventana y pulsa Enter. El bot muestra la lista ahí mismo, le respondes (`todos`, `1,3`…) y los stickers **te llegan a WhatsApp**: a "Tú" o al destino que hayas elegido con `para …` o `!config destino`.
- **`salir`** cierra el bot. Ctrl+C también.

### El bot no responde

1. **¿Está abierto?** Cada vez que arranca, te escribe "🤖 Bot de stickers encendido" en tu chat "Tú". Si no hay ventana del bot, ábrelo con `iniciar-bot.bat`.
2. **Mira `datos/bot.log`.** Cada mensaje que llega a "Tú" o a un chat activado deja una línea `TRAZA`.
   - **Si tu mensaje no aparece**, WhatsApp no se lo está entregando al bot. Pasa sobre todo si el bot estuvo muchos días apagado. Hay que volver a vincularlo:
     1. Cierra la ventana del bot.
     2. En el celular, en **Dispositivos vinculados**, cierra la sesión del bot (aparece como *Chrome (Windows)*).
     3. Cambia el nombre de la carpeta `auth` (por ejemplo, a `auth-anterior`).
     4. Abre `iniciar-bot.bat` y escanea el QR nuevo.

     Tus contactos y la configuración de `!config` se conservan, porque están en `datos/`.
   - **Si aparece "no pude leer" con tus mensajes**, es un problema de cifrado y se arregla igual, volviendo a vincular.
3. **`datos/whatsapp.log`** guarda los errores internos de la conexión. Los "failed to decrypt" de **grupos** son normales después de estar desconectado y se arreglan solos.
4. **No lo dejes apagado más de ~2 semanas.** WhatsApp desactiva los dispositivos vinculados que no se conectan por mucho tiempo.

## Cómo se usa

Con el modo por defecto (`personal`), el bot solo responde en **tu chat contigo mismo** ("Tú" / "Mensaje a ti mismo"). Así no le contesta a tus contactos aunque esté en tu número.

1. Mándate uno o varios archivos (imágenes, GIFs, videos, audios o notas de voz; también como documento).
2. A los 5 segundos del último archivo, el bot responde con la lista:

   ```
   📦 Recibí 5 archivos:

   1. 🖼️ Imagen
   2. 🎬 Video · 0:12 · 🔊 con audio (se usan los primeros 10 s)
   3. 🎞️ GIF · 0:02
   4. 🎬 Video · 0:03 · 🔇 sin audio
   5. 🎵 Audio «cancion.mp3» · 0:06 (sonido para otro sticker)

   ¿Cuáles quieres con audio?
   ```

3. Contesta:

| Respuesta | Qué hace |
|---|---|
| `todos` | Todos los que puedan llevar audio lo llevan. Los videos usan su propio sonido. Si mandaste **un solo** audio suelto, las imágenes y GIFs llevan ese audio. |
| `ninguno` | Todos sin audio. |
| `2` o `2,5` | Solo esos con audio, el resto sin audio. |
| `1-3` | Del 1 al 3 con audio. |
| `1+5` | El sticker 1 con el sonido del archivo 5 (sirve un audio, una nota de voz u otro video). |
| `todos menos 2` | Todos con audio menos el 2, que va sin audio. |
| `-4` o `quitar 4` | No hacer sticker del 4. |
| `lista` | Volver a mostrar la lista. |
| `cancelar` | Descartar los archivos. |
| `ayuda` | Ver las instrucciones. |

Puedes combinarlas: `todos -4 3+5`.

Si ningún archivo puede llevar audio (por ejemplo, solo mandaste fotos), el bot no pregunta y hace los stickers directamente.

### Stickers de TikTok

**De los comentarios de un video.** Pega el link de un TikTok en tu chat "Tú" (en un grupo activado: `!tiktok <link>`). El bot:
1. lee los comentarios y sus respuestas (hasta unos 400),
2. saca los stickers y las imágenes que puso la gente,
3. quita los repetidos, los ordena por likes y te manda los primeros 20.

Escribe `más` para recibir los siguientes. La cantidad por tanda se cambia con `tiktokMaximo` en `config.json`.

**De tus chats de TikTok** (solo desde tu chat "Tú"):

| Comando | Qué hace |
|---|---|
| `!tiktok login` | Abre una ventana normal de Edge con TikTok. Inicias sesión ahí una sola vez; conviene usar **"Usar código QR"** con la app. El bot nunca ve tu contraseña: la sesión queda guardada en `datos/tiktok-navegador`. |
| `!tiktok chats` | Lista tus conversaciones de TikTok. |
| `!tiktok vigilar Juan` | **Modo vigilancia**: deja ese chat abierto en segundo plano. Cada sticker nuevo que alguien mande ahí te llega solo, al instante, como sticker de WhatsApp. Lo que ya estaba en el chat no se manda. |
| `!tiktok vigilar Juan para grupo Stickers` | Lo mismo, y elige a dónde van los stickers en el mismo mensaje. |
| `!tiktok destino grupo Stickers` | Cambia a dónde van los stickers del chat vigilado (grupo, contacto o número). `!tiktok destino aquí` los vuelve a mandar a "Tú". |
| `!tiktok estado` | Muestra qué chat estás vigilando, a dónde van los stickers y cuántos mandó. |
| `!tiktok parar` | Deja de vigilar el chat. |
| `!tiktok chat Juan` | Una sola vez: trae los stickers recientes que ya hay en ese chat. |
| `!tiktok salir` | Cierra la sesión de TikTok del bot y borra su ventana. |
| `!tiktok` | Muestra esta ayuda. |

Sobre el modo vigilancia:
- Vigila **un chat a la vez**. La vigilancia sigue activa aunque reinicies el bot: al arrancar, la retoma sola.
- Edge queda abierto **fuera de la pantalla**, así que no lo ves. Solo aparece su ícono en la barra de tareas. Cuando cierras el bot, se cierra con él.
- Detecta los stickers **de los dos lados** del chat: los que mandas tú y los que te mandan.
- **A dónde van:** primero al destino que elegiste con `!tiktok destino`; si no elegiste ninguno, al destino fijo de "Tú" (`!config destino`); y si tampoco hay, a "Tú".
- **Stickers "no disponibles":** algunos stickers, por ejemplo los personalizados, la web de TikTok no los muestra. En el chat aparecen como "no disponible" y el bot no los puede convertir. Cuando llega uno, te avisa en "Tú". Si lo guardas como imagen o video y se lo mandas al bot, lo hace sticker.
- Cuenta **cada mensaje**: si alguien manda 5 veces el mismo sticker, llegan los 5.
- El bot recuerda qué mensajes ya vio de ese chat. Si lo reinicias o estuvo apagado, al volver **manda los stickers que llegaron mientras tanto** (hasta 20). Cuando empiezas a vigilar un chat nuevo, lo que ya había no se manda.
- Si la sesión de TikTok se cierra, el bot te avisa en "Tú". Después de `!tiktok login`, retoma la vigilancia solo.

A tener en cuenta:
- Usa el Edge que ya tienes instalado (o Chrome, si no hay Edge). No descarga ningún navegador. Lo abre como un navegador normal, sin modo automatización, porque TikTok bloquea el inicio de sesión en navegadores automatizados.
- La web de TikTok cambia seguido. Si el bot no encuentra un chat o sus stickers, guarda una captura en `datos/tiktok-debug` para poder ajustarlo.
- Leer TikTok de forma automática va contra sus condiciones de uso. Úsalo con moderación, porque TikTok podría notar la automatización en tu cuenta.

### Que otras personas usen el bot (`!config`)

El bot corre en tu cuenta, así que para que otros lo usen lo activas en un grupo (o en el chat privado con alguien). Escribe estos comandos **en ese chat**. Solo funcionan si los escribes tú, desde tu cuenta:

| Comando | Qué hace |
|---|---|
| `!config` | Muestra cómo está configurado ese chat. |
| `!config activar` | El bot empieza a responder en ese chat. |
| `!config desactivar` | Deja de responder ahí. |
| `!config quien todos` | Cualquiera del chat puede mandar archivos (es lo que queda al activar). |
| `!config quien yo` | Solo tú puedes usarlo en ese chat. |
| `!config destino aquí` | Los stickers quedan en ese mismo chat. |
| `!config destino Stickers` | Los stickers se mandan a otro grupo o contacto. También acepta un número. |
| `!config ver` | Lista todos los chats donde está activo y a dónde manda cada uno. |

Ejemplo: tus amigos mandan videos al grupo "Pedidos" y los stickers salen en el grupo "Stickers". En "Pedidos" escribes:

```
!config activar
!config destino Stickers
```

Cómo funciona en un grupo:
- **Cada persona tiene su propia lista.** Si Ana y Beto mandan videos a la vez, el bot le pregunta a cada uno por separado y cada uno responde la suya.
- **No se mete en la conversación.** En un grupo solo contesta a quien tiene archivos pendientes, y solo si lo que escribe parece una respuesta (`todos`, `1,3`…). La ayuda en grupos es `!ayuda`, y `para …` ahí se toma como charla normal.
- Los avisos ("⏳ Ana, haciendo…") van al chat donde se mandaron los archivos, y los stickers al destino.
- En grupos, si el destino es un contacto, no se muestra su número completo, solo los últimos 4 dígitos.
- En tu chat "Tú", `!config destino` deja un destino fijo. `para …` lo cambia por un rato y `para mí` vuelve a "Tú".
- La configuración se guarda en `datos/salas.json` y se mantiene aunque reinicies el bot.

### Mandar los stickers a otro chat

Por defecto los stickers llegan a tu chat "Tú". Para que vayan a otro chat, escríbelo en tu chat "Tú":

| Escribes | Qué hace |
|---|---|
| `para Juan` | Los próximos stickers van al contacto Juan. |
| `para grupo Familia` | Van al grupo Familia. |
| `para 5493811234567` | Van a ese número (si es de tu mismo país, puedes omitir el código). |
| `todos para Juan` | Responde la lista y elige el chat en el mismo mensaje. |
| `para mí` | Vuelven a llegar a tu chat "Tú". |
| `destino` | Muestra a dónde van ahora. |

- Si hay varios chats parecidos (por ejemplo, dos "Juan"), el bot te muestra una lista y respondes `para 1`, `para 2`…
- El chat elegido **se mantiene** hasta que escribas `para mí`. Si pasan 30 min sin usar el bot, vuelve solo a "Tú", para que no mandes stickers a alguien sin darte cuenta.
- La lista de archivos siempre muestra a dónde se van a mandar. Los avisos ("⏳ Haciendo…", "✅ Listo") siempre llegan a tu chat "Tú"; al otro chat solo llegan los stickers.
- Solo funciona desde tu chat "Tú". En modo público, los demás usuarios no pueden mandar stickers a otros chats desde tu cuenta.
- La primera vez que se conecta, el bot descarga los nombres de tu agenda y los guarda en `datos/contactos.json`, solo en tu computadora. También recuerda el nombre de perfil de quien te escribe. Los grupos se buscan directamente en WhatsApp.

### Qué sale de cada archivo

| Archivo | Sin audio | Con audio |
|---|---|---|
| Imagen | Sticker estático | Sticker animado que dura lo que el audio |
| GIF | Sticker animado | Sticker animado + sonido (el GIF se repite hasta cubrir el audio) |
| Video | Sticker animado (primeros 10 s) | Sticker animado + su sonido u otro |
| Audio / nota de voz | – | Se usa como sonido de otro sticker |

**Fluidez:** el bot intenta primero 24 o 20 fps a 512 px. Si el sticker no entra en el peso máximo, baja primero la calidad, después la resolución (448 y 384 px) y los fps solo al final. Nunca usa más fps que el video original. Un clip de 3 a 5 s sale mucho más fluido que uno de 10 s: con el mismo peso, tiene menos cuadros que repartir. En la terminal, cada sticker enviado muestra con qué fps, tamaño y peso salió.

**Sincronía:** al tocar el sonido, WhatsApp reinicia la animación y repite audio y animación 3 veces. Para que no se desfasen:
- los stickers con audio duran **segundos enteros**: un video de 5,5 s queda de 5 s;
- la animación y el audio duran exactamente lo mismo;
- todos los cuadros duran igual;
- si el audio del video arranca un poco después que la imagen (pasa con algunos celulares), el bot lo corrige.

## Configuración (`config.json`)

Se crea solo la primera vez, con los valores de `config.example.json`. Reinicia el bot después de cambiarlo. `config.json` no se sube al repositorio, porque puede tener números de teléfono.

| Opción | Por defecto | Para qué sirve |
|---|---|---|
| `modo` | `"personal"` | `"personal"`: solo en tu chat contigo mismo. `"publico"`: responde a quien le escriba por privado. Úsalo con un número dedicado al bot. |
| `numerosPermitidos` | `[]` | En modo público, limita quién lo puede usar. Ejemplo: `["5215512345678"]`. Vacío = cualquiera. |
| `permitirGrupos` | `false` | En modo público, también responder en grupos. Cada persona tiene su propia lista. |
| `paquete` / `autor` | | Nombre del paquete y autor que se ven en el sticker. |
| `encuadre` | `"ajustar"` | `"ajustar"`: imagen completa con bordes transparentes. `"recortar"`: llena el cuadro y recorta lo que sobra. |
| `segundosMaximos` | `10` | Duración máxima del sticker y del audio. Cuanto más corto, más fluido sale. |
| `pesoMaximoKB` | `1000` | Peso máximo de los stickers animados. Con más peso caben más fps y calidad. Si a alguien no le aparecen los stickers, bájalo a `500`. |
| `esperaSegundos` | `5` | Cuánto espera tras el último archivo antes de mostrar la lista. |
| `minutosParaExpirar` | `15` | Si no respondes en ese tiempo, descarta los archivos. |
| `maxMBPorArchivo` | `64` | Tamaño máximo por archivo. |
| `numeroParaCodigo` | `""` | Igual que `--codigo`: vincular con código en vez de QR. |
| `debug` | `false` | Muestra los registros internos de la conexión. |

## Pruebas

```powershell
npm test
```

Genera imágenes, GIFs, videos y audios de prueba con FFmpeg y prueba sin conectarse a WhatsApp:
- la lectura de las respuestas,
- la identificación de archivos,
- una conversación completa con un WhatsApp simulado,
- el formato del sticker con audio.

## Cómo funciona el audio (detalles técnicos)

WhatsApp manda los stickers con sonido en un campo nuevo del protocolo. Baileys, la librería de WhatsApp Web, todavía no lo trae ([issue #2932](https://github.com/WhiskeySockets/Baileys/issues/2932)):

```
Message.134 (FutureProofMessage)
  └─ message.stickerMessage (WebP animado)
       └─ campo 26: audioMessage (Ogg/Opus mono 48 kHz, "audio/ogg; codecs=opus")
```

`src/sound-sticker.js` arma esos bytes y engancha la codificación de Baileys solo para estos mensajes. El resto de mensajes no cambia. El formato salió de proyectos que lo descifraron por ingeniería inversa, no de una documentación oficial.

**Importante:**
- La función de stickers con audio de WhatsApp **todavía está llegando poco a poco**. Si a alguien le aparece vacío o sin sonido, tiene que actualizar WhatsApp.
- Como es un formato no oficial, una actualización de WhatsApp lo podría romper. La versión de Baileys está fijada (`7.0.0-rc14`) para que no cambie sola.
- Esto usa WhatsApp Web de forma no oficial. Úsalo con moderación y mejor con un número que no sea tu principal si lo vas a abrir al público.

## Archivos

```
src/index.js          conexión con WhatsApp (QR / código) y filtro de mensajes
src/bot.js            lotes de archivos, lista, selección y envío
src/selection.js      interpreta "todos", "1,3", "1+4", "-2"…
src/directory.js      contactos y grupos para "para Juan" / "para grupo Familia"
src/admin.js          comando !config y configuración por chat (datos/salas.json)
src/tiktok.js         stickers de los comentarios de un TikTok (por link)
src/tiktok-chats.js   stickers de tus chats de TikTok y modo vigilancia (Edge con tu sesión)
src/terminal.js       usar el bot desde su ventana (comandos y archivos arrastrados)
src/media.js          identifica archivos (ffprobe) y los convierte (ffmpeg)
src/webp.js           metadatos del sticker (paquete/autor)
src/sound-sticker.js  envío de stickers con audio
src/texts.js          todos los mensajes del bot
src/config.js         lee config.json
scripts/test.js       pruebas
iniciar-bot.bat       abre el bot en su ventana y lo reinicia si se cae
datos/                contactos, configuración de chats (!config) y bot.log
```
