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
2. En **PVP** cada uno juega su tablero (1 contra 1). En **COOP** cada uno tiene su propio tablero y los dos pelean contra un jefe (CPU) con su propio tablero: los combos de ambos le mandan basura al jefe (se suma) y la basura del jefe cae en los dos tableros por igual. Cada uno elige su personaje.
3. Si un jugador se va: en PVP gana el otro; en COOP el otro sigue solo contra el jefe. Si uno cae en COOP, el otro sigue; el equipo pierde cuando caen los dos.

## Protocolo
Mensajes JSON por WebSocket. Cliente → servidor: `find`, `cancel`, `create`, `join`, `relay`. Servidor → cliente: `searching`, `matched`, `created`, `joined`, `peer`, `peerLeft`, `error`.
Los mensajes `relay` se reenvían tal cual al otro jugador (ahí viajan elección de personaje, semilla, movimientos y la medición de ping). Los detalles están en los comentarios de `server.js`.

## Latencia (por qué se siente lento y qué mirar)
Cada teléfono simula **su propio tablero en tiempo real**: tus movimientos se ejecutan al instante, sin esperar a la red. El tablero del otro
jugador lo ves con un pequeño atraso (lo que tarda en llegar lo que hace). En la partida online aparecen dos datos junto al modo:
- **PING**: lo que tarda un mensaje en ir al otro jugador y volver, pasando por este servidor. Si los dos jugadores están en el mismo país,
  casi todo ese tiempo es el viaje de ida y vuelta al servidor (el mensaje va jugador → servidor → jugador).
- **RIVAL**: cuánto va por detrás, en milisegundos, el tablero del otro jugador respecto al tuyo (aprox. la mitad del ping).

Si la red se corta más de ~0,27 s, tu tablero espera un instante a que lleguen los datos del otro y luego recupera el tiempo perdido.
Para bajar el ping: aloja el servidor en la región más cercana a tus jugadores (en Render se elige al crear el servicio y no se puede cambiar
después), usa el plan que no se duerme y prefiere Wi-Fi o buena cobertura 4G/5G a una señal débil.

## COOP por jefe
En COOP el cliente envía `"boss"` (p. ej. `MANTIS`) en el mensaje `find`. El servidor mantiene una cola por jefe (`coop:MANTIS`) y solo
empareja a quienes eligieron el mismo. **Tras actualizar este `server.js` hay que volver a desplegarlo en Render** (push al repositorio).

## Modo Ranking (PVP con puntos)
El Ranking usa este servidor como **árbitro**: los teléfonos simulan la partida, pero **los puntos solo los entrega el servidor** cuando valida el resultado y lo guarda en Firebase (las reglas de Firebase no dejan que ningún jugador escriba puntos).

**Activarlo (una vez):**
1. En la consola de Firebase: **Configuración del proyecto → Cuentas de servicio → Generar nueva clave privada**. Se descarga un archivo `.json`.
2. En Render, en tu servicio: **Environment** y agrega dos variables:
   - `FIREBASE_SERVICE_ACCOUNT` = el contenido completo de ese `.json`
   - `FIREBASE_DATABASE_URL` = la dirección de tu Realtime Database (`https://…firebaseio.com`)
3. Publica las reglas nuevas de `firebase/database.rules.json` (`firebase deploy --only database`) y vuelve a desplegar este servidor.

Sin esas variables el servidor funciona igual, pero el Ranking responde "no está disponible" (no hay puntos sin validar). Nunca subas el `.json` al repositorio.

**Puntos:** victoria +25 · derrota −15 · abandono −25 · desconexión sin volver −25 · empate 0. Nunca bajan de cero. Sin multiplicadores.

**Rangos:** Bronce 0–499, Plata 500–999, Oro 1000–1499, Platino 1500–1999, Diamante 2000–2499 (cada uno con divisiones III, II y I de 167 puntos aproximadamente), Maestro 2500–2999 y Gran Maestro 3000+. Todos empiezan en Bronce III con 0 puntos y no hay protección de rango.

**Emparejamiento (`ranked.js`):** primero rivales a ±100 puntos; cada 10 s de espera el margen crece 100 más. Entre los posibles se prefiere el de menor diferencia, y se penaliza (como si estuviera más lejos) a quien tiene mala conexión (>350 ms) o ya se enfrentó con ese rival hace poco. La misma pareja no se enfrenta más de 2 veces por hora y una cuenta nunca juega contra sí misma. Una cuenta solo puede tener una búsqueda o partida a la vez.

**Cómo se valida cada partida:**
| Situación | Resultado |
|---|---|
| Los dos teléfonos cuentan lo mismo (uno ganó, otro perdió, o empate) | Se aplican los puntos, una sola vez |
| Los dos dicen que ganaron | Suspendida y a revisión (`rankedMatches`, sin cambiar puntos) |
| Uno abandona (sale de la partida sin terminar) | −25 para él, +25 para el otro |
| Uno cierra la app o pierde la conexión | −25 (o su derrota normal si el otro ya había dicho que ganó) |
| Los dos se caen casi a la vez (<5 s) | Suspendida y a revisión |
| Uno dice que ganó y el otro nunca confirma (30 s) | A revisión; si dice que perdió, vale |
| Falla Firebase al registrar la partida | Anulada por error del servidor: nadie cambia |
| Se rompe antes de empezar a jugar (eligiendo personaje) | No cuenta |

Cada partida se registra una sola vez en `rankedMatches/{id}` y a cada jugador se le anotan las últimas 30 partidas aplicadas, así que ni un reintento ni un mensaje repetido suman dos veces. Si el servidor se cae entre registrar y entregar los puntos, lo termina al reiniciar o en el siguiente minuto.

**Límites que conviene conocer:**
- No hay reconexión a una partida en curso: perder la conexión cuenta como desconexión.
- El inicio de sesión de Firebase es anónimo: una persona puede crear otra cuenta. Vincular cuentas a un correo o a Google Play Games sería el siguiente paso contra eso.
- Si el servidor se reinicia en plena partida, esa partida desaparece sin cambiar puntos.
- El historial de parejas recientes está en memoria (se borra al reiniciar).

**Pruebas:** `npm install` y `npm test` (no necesitan Firebase).

## Protocolo del Ranking
Cliente → servidor: `{"t":"find","mode":"ranked","token":"<ID token de Firebase>"}`, `{"t":"began"}`, `{"t":"result","w":"me"|"them"|"draw"}`, `{"t":"forfeit"}`, `{"t":"peerGoneAck"}`.
Servidor → cliente: `matched` (con `opponent`), `rankedResult` (`outcome`, `delta`, `points`).
