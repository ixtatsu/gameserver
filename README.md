# Servidor online de Puzzle Legends (PVP y COOP)

Es un servidor pequeño que **empareja a dos jugadores con un código de sala** y les reenvía sus movimientos.
No guarda cuentas ni partidas, y no conoce las reglas del juego: cada teléfono simula la partida y aquí solo viajan los movimientos.

## Probarlo en tu red local (sin publicar nada)
1. Instala [Node.js](https://nodejs.org) 18 o más reciente.
2. En esta carpeta ejecuta:
   ```
   npm install
   npm start
   ```
3. Averigua la IP de tu computador en la red Wi-Fi (por ejemplo `192.168.1.20`).
4. En los dos teléfonos (en la misma Wi-Fi), abre PVP o COOP y escribe como servidor: `ws://192.168.1.20:8080`.

## Publicarlo para jugar por internet (Render)
1. Sube la carpeta `servidor-online` a un repositorio de GitHub (en github.com: **New repository** y luego **Add file → Upload files**; no subas `node_modules`).
2. En [render.com](https://render.com) entra con tu cuenta de GitHub y pulsa **New → Web Service**. Elige ese repositorio.
3. Si te lo pide: Runtime **Node**, Build Command `npm install`, Start Command `node server.js`, plan **Free** (o **Starter** para que no se duerma).
4. Pulsa **Deploy**. Al terminar, Render te da una dirección como `https://puzzle-legends-online.onrender.com`; ábrela en el navegador y debe decir "salas abiertas: 0".
5. En la app, en `OnlineFlow.kt`, pon `const val ONLINE_SERVER_URL = "wss://puzzle-legends-online.onrender.com"` (con `wss://` y tu dirección), compila y publica la app.

Notas:
- **Plan gratuito:** el servidor se duerme tras ~15 minutos sin conexiones y tarda cerca de un minuto en despertar. Para un juego con emparejamiento es incómodo: quien entre primero espera, y si nadie más entra, nada. El plan de pago más barato (Starter) lo mantiene siempre encendido.
- **Otros alojamientos** válidos (Node.js con WebSocket): Railway, Fly.io, Koyeb o un VPS. Usan la variable `PORT`, que el servidor ya lee.
- Los dos jugadores deberían tener menos de ~150 ms de latencia con el servidor; elige una región cercana a tus jugadores.

## Cómo se empareja la gente
**Automático (lo normal):** el jugador toca **PVP** o **COOP** y la app busca partida sola. El servidor mantiene una cola por modo: cuando llegan dos jugadores del mismo modo, los junta (el que llevaba más esperando es el anfitrión) y crea la sala. Nadie escribe nada.

Para que los jugadores no tengan que escribir la dirección del servidor, pon la tuya una sola vez en el código de la app: en `OnlineFlow.kt`, la línea
```
const val ONLINE_SERVER_URL = "wss://TU-SERVIDOR.onrender.com"
```
Mientras siga siendo la de ejemplo, la app muestra un campo para escribirla (sirve para probar en casa).

**Con un amigo:** en la pantalla de búsqueda, "Jugar con un amigo (código)": uno pulsa **Crear sala** y recibe un código de 4 letras; el otro lo escribe y pulsa **Unirme**.

## Qué pasa en una partida
1. Al emparejarse, eligen personaje y empiezan a la vez.
2. En **PVP** cada uno juega su tablero (1 contra 1). En **COOP** los dos manejan el mismo tablero contra la CPU; el personaje del equipo es el del anfitrión.
3. Si un jugador se va: en PVP gana el otro; en COOP el otro sigue solo contra la CPU.

## Protocolo
Mensajes JSON por WebSocket. Cliente → servidor: `find`, `cancel`, `create`, `join`, `relay`. Servidor → cliente: `searching`, `matched`, `created`, `joined`, `peer`, `peerLeft`, `error`.
Los mensajes `relay` se reenvían tal cual al otro jugador (ahí viajan elección de personaje, semilla y movimientos). Los detalles están en los comentarios de `server.js`.
