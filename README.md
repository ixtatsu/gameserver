# Servidor online de Puzzle Legends (PVP y COOP)

Es un servidor pequeño que **empareja a dos jugadores con un código de sala** y les reenvía sus movimientos.
Cada teléfono simula la partida. El servidor valida el transporte y, en Clasificatoria, registra resultados, puntos y recibos en Firebase a partir de los informes de los clientes. Clasificatoria se presenta como **Beta**: no hay simulación autoritativa de los tableros.

Los cambios V101, sus límites y el orden de activación están en [V101_OPERACION.md](V101_OPERACION.md).

## Probarlo en tu red local (sin publicar nada)
1. Instala [Node.js](https://nodejs.org) 18 o más reciente.
2. En esta carpeta ejecuta:
   ```
   npm ci
   npm start
   ```
3. Averigua la IP de tu computador en la red Wi-Fi (por ejemplo `192.168.1.20`).
4. En los dos teléfonos (en la misma Wi-Fi), abre PVP o COOP y escribe como servidor: `ws://192.168.1.20:8080`.

## Publicarlo para jugar por internet (Render)
1. Sube la carpeta `servidor-online` a un repositorio de GitHub (en github.com: **New repository** y luego **Add file → Upload files**; no subas `node_modules`).
2. En [render.com](https://render.com) entra con tu cuenta de GitHub y pulsa **New → Web Service**. Elige ese repositorio.
3. Si te lo pide: Runtime **Node**, Build Command `npm ci --omit=dev`, Start Command `node server.js`, plan **Free** (o **Starter** para que no se duerma).
4. Pulsa **Deploy**. Al terminar, Render te da una dirección como `https://puzzle-legends-online.onrender.com`; ábrela en el navegador y debe devolver JSON de salud; `/readyz` debe responder 200 cuando el servicio esté listo.
5. Compila la app con `-PPUZZLE_ONLINE_URL=wss://puzzle-legends-online.onrender.com`. La dirección es configurable por entorno y conserva la anterior si no se proporciona la propiedad.

Notas:

- El alojamiento debe admitir WebSocket y conexiones de larga duración. Configura su región y su política de suspensión según la latencia y disponibilidad que observes; este repositorio no verifica planes ni precios de proveedores.
- El proceso usa `PORT`. Configura el chequeo de disponibilidad en `/readyz`; el chequeo de proceso vivo está en `/healthz`.

## Cómo se empareja la gente
**Automático (lo normal):** el jugador toca **PVP** o **COOP** y la app busca partida sola. El servidor mantiene una cola por modo: cuando llegan dos jugadores del mismo modo, los junta (el que llevaba más esperando es el anfitrión) y crea la sala. Nadie escribe nada.

La propiedad Gradle `PUZZLE_ONLINE_URL` proporciona la dirección común. Para pruebas locales puedes compilar con `-PPUZZLE_ONLINE_URL=ws://192.168.1.20:8080`; una compilación distribuida debe usar `wss://`. Una propiedad vacía conserva el selector manual y las preferencias existentes.

**Con un amigo:** en la pantalla de búsqueda, "Jugar con un amigo (código)": uno pulsa **Crear sala** y recibe un código de 4 letras; el otro lo escribe y pulsa **Unirme**.

## Qué pasa en una partida
1. Al emparejarse, eligen personaje y empiezan a la vez.
2. En **PVP** cada uno juega su tablero (1 contra 1). En **COOP** cada uno tiene su propio tablero y los dos pelean contra un jefe (CPU) con su propio tablero: los combos de ambos le mandan basura al jefe (se suma) y la basura del jefe cae en los dos tableros por igual. Cada uno elige su personaje.
3. Si un jugador se va: en PVP gana el otro; en COOP el otro sigue solo contra el jefe. Si uno cae en COOP, el otro sigue; el equipo pierde cuando caen los dos.

## Protocolo
Mensajes JSON por WebSocket. Cliente → servidor: `find`, `cancel`, `create`, `join`, `relay`. Servidor → cliente: `searching`, `matched`, `created`, `joined`, `peer`, `peerLeft`, `error`.
Los mensajes `relay` que superan la validación de estructura, tipos, tamaños, personajes y cuotas se reenvían al otro jugador (ahí viajan elección de personaje, semilla, movimientos y la medición de ping). Los detalles están en los comentarios de `server.js`.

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
Clasificatoria usa el servidor para conciliar los informes de los teléfonos y liquidar puntos una sola vez. **Los puntos solo los entrega el servidor**, después de comprobar la consistencia de esos informes y guardar el resultado en Firebase (las reglas de Firebase no dejan que ningún jugador escriba puntos).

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

Cada partida se registra una sola vez en `rankedMatches/{id}`. V18 guarda puntos, premios y recibo permanente por ID en una transacción privada en `rankedAccounts/{code}`. La clasificación `ranking` es una proyección pública de tamaño reducido. Si el servidor se cae entre registrar y entregar, el proceso de reparación termina el trabajo sin repetir montos. Resolución de premios: consulta ACTUALIZACION_V18.md. Actualiza las reglas de Firebase y el servidor conjuntamente; no ejecutes dos versiones con escrituras simultáneas.

**Límites que conviene conocer:**
- V97 conserva una partida iniciada durante una interrupción breve si ambos clientes negocian reconexión. Consulta los plazos más abajo; un reinicio completo no se recupera.
- Se conserva el inicio anónimo. V101 permite vincular ese UID a Play Games y recuperar una identidad ya vinculada cuando se configuran sus credenciales; no se fusionan campañas ni saldos.
- Un cierre ordenado drena las sesiones y anula las pendientes sin penalización. Un cierre forzado no reconstruye batallas en memoria; los resultados ya persistidos se reparan al reiniciar.
- El historial de parejas recientes está en memoria (se borra al reiniciar).

**Pruebas:** `npm ci` y `npm test` (no necesitan Firebase).

## Protocolo del Ranking
Cliente → servidor: `{"t":"find","mode":"ranked","token":"<ID token de Firebase>"}`, `{"t":"began"}`, `{"t":"result","w":"me"|"them"|"draw"}`, `{"t":"forfeit"}`, `{"t":"peerGoneAck"}`.
Servidor → cliente: `matched` (con `opponent`), `rankedResult` (`outcome`, `delta`, `points`, `matchId`, `reward` con desglose, `progress` con totales). El cliente solo muestra el recibo; las monedas se sincronizan desde el progreso privado de Firebase.

## V97: reconexión de Ranked

La reconexión se activa únicamente cuando ambos clientes envían `reconnect97: 1` al buscar Ranked. El servidor emite un `resumeTicket97` individual. Los tokens se mantienen sólo en memoria y no deben registrarse en logs. Los clientes anteriores siguen usando el protocolo anterior.

Durante una interrupción de una batalla ya iniciada se conservan la sala y la identidad de la partida. Hay 15 segundos compartidos por interrupción, un máximo de dos interrupciones y 30 segundos de presupuesto total. El plazo no se renueva cuando se desconecta el segundo cliente. La pausa se excluye del tiempo activo de las recompensas.

Los paquetes `relay/in` de esta modalidad incluyen `seq97`. El servidor conserva el paquete hasta recibir `inputReceived97` del destinatario; `inputAck97` confirma su recepción por el servidor. El cliente mantiene las acciones no confirmadas. `resume97` incluye el token y la última secuencia del rival recibida; después de `resumeAccepted97` y el replay se envían los pendientes y `resumeReady97`. Sólo `resumeContinue97` permite avanzar de nuevo los tableros. Las secuencias duplicadas no se ejecutan otra vez.

Si expira el plazo se aplican las reglas de desconexión/revisión existentes. Los recibos permanentes de Ranked siguen impidiendo puntos o monedas duplicados. La recuperación necesita que el proceso del cliente y la sala del servidor sigan vivos: un reinicio completo no reconstruye una partida online perdida.

`npm test` incluye el servicio, el controlador de reconexión y una integración con dos WebSockets reales en localhost y MemoryStore. `createServer97({store, port, host})` es un punto de inyección local para ese arnés; el servicio público no ofrece una ruta para seleccionar MemoryStore. `npm start` sigue ejecutando la configuración Firebase habitual.

## V134: validacion de codigos de regalo

`POST /v1/gifts/redeem` acepta `{ "code": "..." }` con encabezado
`Authorization: Bearer <Firebase ID Token>`. La validez, caducidad, limite de
usos y canje por usuario se resuelven exclusivamente contra Firebase Realtime
Database, usando transacciones atomicas. El resultado contiene `receiptId` y
`reward` para reflejar la recompensa en la economia local del cliente.

El endpoint esta habilitado cuando el servidor cuenta con Firebase Admin
(`FIREBASE_SERVICE_ACCOUNT` y `FIREBASE_DATABASE_URL`) y no se ha definido
`GIFT_API_ENABLED=false`. No existe un modo de canje offline.

Administracion (solo desde maquina segura con las variables de Firebase Admin):

```sh
node tools/gift-admin134.js create --gold 1000 --crystals 50 --tickets 10 --max-uses 100
node tools/gift-admin134.js status --code TU-CODIGO
node tools/gift-admin134.js disable --code TU-CODIGO
```

Para pruebas puras: `node --test test/giftService134.test.js`.
Las claves Firebase Admin nunca deben entrar en el repositorio Android.

### V144 - Ticket de Despertar Supremo mediante codigos de Firebase

Los regalos ahora pueden tener el campo `awakeningTickets` (0 a 10) ademas de
`gold`, `crystals` y `tickets`. Un codigo que solo entrega el ticket es valido.
Los codigos y su numero de canjes estan exclusivamente en Realtime Database,
`giftCodesV134/<SHA-256 del codigo normalizado>`; NO se guardan en el APK.

Para activar el codigo promocional solicitado **en TU Firebase real** (no basta
con compilar el APK), configura en la maquina del servidor las variables
`FIREBASE_SERVICE_ACCOUNT` y `FIREBASE_DATABASE_URL` y ejecuta una sola vez:

```
node tools/gift-admin134.js create --code WFUWW457854 --awakening-tickets 1 --max-uses 5000
```

La operacion rechaza un codigo existente; no lo sustituye ni reinicia los canjes.
Comprueba el estado con:

```
node tools/gift-admin134.js status --code WFUWW457854
```

Reinicia o redespliega el servidor online actualizado para que reconozca
`awakeningTickets`, y confirma que el endpoint de canje responda en Android.
Cada cuenta autenticada puede canjearlo una vez hasta el limite global.

Tras canjearlo, el jugador abre **Coleccion > Unidad reclutada de 4/5 estrellas
> Mejoras o Despertar**, y confirma el gasto de 1 ticket. La operacion local
sube al maximo todas las ramas disponibles y pone Despertar I + II, sin usar
oro, cristales ni piezas. Las unidades sin sistema de Despertar (1-3 estrellas)
no pueden gastar este ticket: se evita consumirlo sin otorgar dos despertares.
El ticket se gasta en UNA unidad, no en todas simultaneamente.

Atencion: el canje del codigo esta protegido por Firebase/Auth/transaccion;
las mejoras de la unidad siguen formando parte del guardado local, igual que
las mejoras ordinarias. No sustituye una contabilidad de inventario totalmente
autoritativa en el servidor ni la sincronizacion/cloud-save de esos progresos.
