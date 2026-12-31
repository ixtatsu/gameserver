# Online y Firebase · V101

## Qué entrega esta versión

El servicio conserva el protocolo utilizado por V100 y el servidor configurado por defecto. Añade cancelación por intento, validación de mensajes y personajes, cuotas por conexión/cuenta, límites de salida, disponibilidad diferenciada del proceso vivo y cierre ordenado. Las nuevas opciones de App Check, identidad recuperable y cuotas sociales requieren configuración explícita; sus controles remotos siguen desactivados en los valores por defecto.

**Clasificatoria es Beta.** Los clientes simulan los tableros y el servidor concilia sus informes para liquidar resultados y premios. El servidor comprueba identidad, formato, secuencia, límites y recibos. No reproduce todos los movimientos ni prueba que un personaje esté comprado o desbloqueado. Dos clientes alterados que acuerden un resultado no se detectan con una simulación autoritativa porque esa simulación no existe en esta versión. App Check y vincular una cuenta no cambian ese alcance.

## Configuración Android

Las propiedades pueden estar en un archivo Gradle local no compartido o suministrarse con `-P` al compilar. No incluyas secretos de servidor en el APK.

| Propiedad | Valor por defecto | Uso |
|---|---|---|
| `PUZZLE_ONLINE_URL` | `wss://gameserver-1-079v.onrender.com` | Endpoint de WebSocket; la API social utiliza el mismo host por HTTPS. Vacío permite elegir manualmente. |
| `PLAY_GAMES_WEB_CLIENT_ID` | vacío | ID OAuth de tipo web configurado para obtener acceso de servidor desde Play Games. No es una clave privada. |
| `APP_CHECK_ENABLED` | `false` | Instala el proveedor Play Integrity y adjunta su token a WebSocket y API social. |

Ejemplo de configuración local de compilación, sustituyendo los valores por los del proyecto:

```properties
PUZZLE_ONLINE_URL=wss://servidor-del-proyecto.example
PLAY_GAMES_WEB_CLIENT_ID=ID_WEB_DEL_PROYECTO.apps.googleusercontent.com
APP_CHECK_ENABLED=false
```

No se verificó ni se creó un proyecto Play Console/Firebase remoto durante este trabajo. `google-services.json`, el ID real de Play Games, certificados de firma y configuración de proveedores deben corresponder a la aplicación que se distribuya. Las muestras existentes permiten seguir compilando, pero no acreditan una integración activa.

## Identidad online recuperable

El botón de vinculación usa `PlayGamesAuthProvider` y `linkWithCredential` sobre el usuario anónimo actual. La vinculación conserva el UID y, por tanto, su código, amistades y puntos. Si la credencial pertenece a otra cuenta, se muestra la necesidad de recuperación; no se sustituye la identidad automáticamente.

La recuperación es una acción distinta y confirmada. Primero se debe completar la sincronización/restauración de campaña en la nube, sin conflicto pendiente. Esto preserva el saldo y los totales de recompensas ya acreditados. Después se cierra la sesión de escuchas, se inicia Firebase con la credencial Play Games y se cargan el código y las relaciones de esa identidad. Las listas sociales locales se reemplazan; **no hay fusión de campañas, inventarios, monedas ni dos UIDs**. Las callbacks de la identidad anterior se descartan por generación y UID.

Preparación manual:

1. Configurar el juego y los certificados en Play Games Services, incluyendo su credencial de servidor de tipo web.
2. Habilitar y configurar el proveedor Play Games en Firebase Authentication, siguiendo la correspondencia de proyectos y credenciales.
3. Añadir el ID web a `PLAY_GAMES_WEB_CLIENT_ID` y el ID de juego real a los recursos existentes.
4. Probar con cuentas de prueba y una compilación firmada: invitado → vinculado con el mismo UID; otra instalación → recuperación explícita después de restaurar la nube; cancelación de login; credencial de otra cuenta; fallo de red. No usar la cuenta personal de producción como fixture de pruebas.

Documentación oficial: [Firebase con Play Games](https://firebase.google.com/docs/auth/android/play-games), [acceso de servidor en Play Games](https://developer.android.com/games/pgs/android/server-access) y [vinculación de proveedores en Firebase](https://firebase.google.com/docs/auth/android/account-linking).

## App Check gradual

La app inicializa Play Integrity antes de usar Firebase y solicita el token al conectar. La cabecera del recurso personalizado es `X-Firebase-AppCheck`. El servidor comprueba una vez la atestación del transporte; la identidad de la cuenta sigue verificándose por separado mediante Firebase Authentication.

| `APP_CHECK_MODE` del servidor | Conducta |
|---|---|
| `off` | Valor inicial. Permite clientes anteriores sin token. |
| `monitor` | Comprueba y cuenta tokens válidos/inválidos sin rechazarlos. |
| `enforce` | Rechaza transportes/API social sin una atestación válida. Requiere Admin Firebase configurado. |

Secuencia: registrar y configurar Play Integrity/App Check en Firebase, distribuir una compilación con `APP_CHECK_ENABLED=true`, observar `monitor`, verificar las métricas y compatibilidad de la población activa, y solo entonces elegir `enforce`. Activar `enforce` antes de esa migración bloquearía clientes antiguos. La exigencia de App Check en Realtime Database se administra separadamente en su consola; el código no la activa. No se instala un proveedor debug en una versión pública.

Documentación oficial: [Play Integrity para Android](https://firebase.google.com/docs/app-check/android/play-integrity-provider/), [envío a recursos personalizados](https://firebase.google.com/docs/app-check/android/custom-resource) y [verificación en backend](https://firebase.google.com/docs/app-check/custom-resource-backend/).

## Cuotas sociales y compatibilidad

El nuevo servicio expone `POST /v1/social` con Firebase ID token en `Authorization: Bearer …`. La identidad se toma del token verificado; un UID en el JSON no selecciona otra cuenta. Las operaciones de creación se limitan a 100 amigos, 20 solicitudes salientes, 100 entrantes y 10 envíos/aceptaciones por minuto. La cuota por UID se guarda de forma transaccional en `socialRate101`. Las dos mitades de una amistad o solicitud se escriben en una actualización de múltiples rutas.

El servicio serializa las mutaciones que comparten cualquiera de los dos códigos. **Solo se admite un proceso escritor social** con este esquema. Antes de añadir réplicas escritoras hacen falta bloqueos/serialización distribuidos; los bloqueos actuales están en memoria. El servidor no debe solaparse con otro despliegue que escriba cuotas o amistades por un camino sin esta coordinación.

Activación manual, sin saltar pasos:

1. Desplegar el servidor con Firebase Admin configurado y `SOCIAL_API_ENABLED=true`; comprobar la API con cuentas de prueba y mantener un único escritor.
2. Publicar las reglas V101 y distribuir la app compatible. Mantener `serviceConfig101/socialApiOnly` ausente o `false` durante esta fase.
3. Después de comprobar la migración, un administrador configura `serviceConfig101/socialApiOnly=true`. Solo entonces se bloquean nuevas escrituras sociales directas y los clientes V101 usan la API.
4. La cancelación, eliminación y lectura autorizadas siguen funcionando. Los clientes anteriores necesitarán actualizarse para enviar o aceptar nuevas solicitudes una vez activada la bandera. Volver la bandera a `false` restaura el flujo anterior, con sus cuotas solo en cliente.

No se activó esa bandera ni se desplegaron reglas remotas. Con los valores entregados se conserva el comportamiento existente.

## Disponibilidad, límites y cierre

| Opción del servidor | Valor inicial | Efecto |
|---|---|---|
| `PORT` | `8080` | Puerto HTTP/WebSocket. |
| `FIREBASE_SERVICE_ACCOUNT` / `FIREBASE_DATABASE_URL` | sin credenciales añadidas | Habilitan el almacenamiento y validación de identidad. Mantenerlos en secretos del alojamiento. |
| `REQUIRE_RANKED` | `false` | Si es `true`, `/readyz` exige que Clasificatoria esté preparada. |
| `SOCIAL_API_ENABLED` | `false` | Expone la API social, además de la bandera de migración RTDB. |
| `MAX_CONNECTIONS` | `512` | Conexiones simultáneas por proceso. |
| `MAX_CONNECTIONS_PER_IP` | `64` | Conexiones por dirección observada. Considerar redes NAT y proxy en la configuración del alojamiento. |
| `MAX_BUFFERED_BYTES` | `262144` | Máximo de cola de salida tolerado antes de cerrar un cliente lento. |
| `MESSAGES_PER_SECOND` / `MESSAGE_BURST` | `120` / `240` | Presupuesto por conexión; además hay presupuesto global y controles de búsqueda. |
| `TRUST_PROXY` | `false` | Solo activar si el proxy controlado limpia/establece `X-Forwarded-For`. |
| `RANKED_LEDGER_METRICS` | `false` | Mide tamaño, número de recibos y duración de la transacción. |

Los mensajes se limitan a 8 KiB y su JSON debe tener tipos, comandos, personajes y versión compatibles. `protocol101:1` es opcional para conservar clientes anteriores. La lista `heroes101.json` debe actualizarse junto con el enum Android al incorporar personajes. Solo el anfitrión de una sala puede enviar el inicio. Hay cuotas por UID de búsqueda y por conexión, y se descartan solicitudes asíncronas canceladas aunque la autenticación finalice tarde.

`/healthz` informa que el proceso responde. `/readyz` comunica si puede aceptar el trabajo configurado y deja de responder 200 durante el drenaje. `/readyz/ranked` exige también almacenamiento/reparación de Clasificatoria preparados. La respuesta expone contadores y alcance `client-report`, sin tokens ni identidades. `render.yaml` usa `npm ci --omit=dev` y `/readyz`; no garantiza por sí mismo la configuración del alojamiento.

`SIGTERM`/`SIGINT` detienen nuevas búsquedas. El servicio ofrece hasta 30 segundos a las sesiones activas, anula las clasificatorias aún abiertas sin penalizar a los jugadores y espera sus liquidaciones antes de cerrar. La espera de operaciones de almacenamiento depende del SDK y del alojamiento: no se afirma un plazo duro de salida de 30 segundos cuando Firebase no responde. Un cierre forzado no recupera tableros en memoria; los registros de resultados persistidos conservan su reparación idempotente.

## Recibos y observabilidad

Los recibos permanentes por partida se conservan en `rankedAccounts/{code}/receipts`. V101 **no los recorta ni los elimina** para reducir tamaño. Las métricas opcionales contienen `durationMs`, `receiptCount` y `accountBytes`, sin ID de cuenta, token ni datos de perfil. La proyección pública sigue siendo pequeña y protegida por revisión. Una estrategia de archivo futuro deberá conservar una prueba durable de deduplicación antes de retirar material; no se ha aplicado tal migración.

La reconexión V97 sigue siendo negociada y en memoria: 15 segundos por interrupción, como máximo dos interrupciones y 30 segundos totales; el replay/ACK evita ejecutar entradas duplicadas. Cambiar de proceso servidor o reiniciar totalmente la app no reconstruye una batalla en curso.

## Verificación reproducible

```sh
cd servidor-online
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

Incluye protocolo, cancelación durante autenticación, cuotas, backpressure, App Check por modos, endpoint social autenticado, readiness, drenaje sin penalización, recibos y reconexión real con dos WebSockets en localhost. `MemoryStore` solo se inyecta en el arnés; no hay una ruta pública para seleccionar ese almacenamiento.

```sh
cd firebase
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

El segundo comando de tests necesita Java y un JAR del emulador ya instalado; no descarga ni consulta Firebase CLI. Las 20 pruebas de reglas se ejecutan únicamente en `127.0.0.1:9000`, con una guardia que bloquea otros sockets. Ver [README de Firebase](../firebase/README.md) para el requisito del JAR, el bloqueo de MOTD resuelto y la extensión de pruebas transaccionales planificada.

En Android, `AsyncIntent101Test` verifica que una autenticación tardía no abra un transporte cancelado ni reemplace una búsqueda posterior, y que los eventos de un socket retirado no afecten su sustituto. La validación integral de compilación y recursos se registra por separado en `PuzzleLegends/docs/validacion_v101`.
