# Cabina RCSMM

App para el móvil que **reserva sola las cabinas de estudio del RCSMM** en el Aulario de CÓDEX.
Marcas los días, la hora y las cabinas que quieres, y un bot lo reserva en cuanto se abre el plazo,
aunque tengas el móvil apagado.

- Cada persona usa **su propio usuario y contraseña del Aulario**. Los escribe ella en la app, se cifran en su móvil y solo los usa el bot.
- Eliges **qué días** (calendario), **qué horario** (de 15 en 15 min) y **qué cabinas** (hasta 3, por orden de preferencia), y qué hacer si están ocupadas.
- Gratis: la app se publica en GitHub Pages y el bot funciona con GitHub Actions.

## Cómo funciona

```
 móvil (app)  ──escribe──▶  repositorio PRIVADO de la persona  ◀──lee/escribe──  bot (GitHub Actions)  ──▶  Aulario de CÓDEX
               «quiero el día X, de 16 a 18, Cabina 2»         estado: «reservada»                       la reserva de verdad
```

- **Repositorio público `cabina-rcsmm`** (este): la app y el código del bot. No contiene datos de nadie.
- **Un repositorio privado por persona** (su «espacio»): lo que pide, el estado de sus reservas y, como *secreto* cifrado de GitHub, su usuario y contraseña del Aulario.
- El bot mira las normas del Aulario (p. ej. «7 días de antelación»), se pone en marcha unos minutos antes de que se abra el plazo (en el RCSMM, a las 22:00 de la víspera, hora de Madrid: el lunes a las 22:00 se abre el martes de la semana siguiente), dispara **en el instante exacto de la apertura** ([la volea](#la-apertura-de-las-2200-la-volea)), sigue intentándolo unos dos minutos y, si no lo consigue, repite a las 08:52, 14:52 y 20:52 por si alguien anula. Si a las 22:00 el Aulario aún no deja (o no enseña cabinas), sigue mirando cada 30 s hasta las 22:10, y si tampoco, lo prueba a las 00:00. Para que la apertura no dependa de que GitHub lance a tiempo su pasada programada, monta el [despertador](#5-despertador-para-las-2200-muy-recomendado) (paso 5).
- Respeta el **máximo de reservas** del conservatorio (por día y en total): la app avisa al programar si lo pedido pasa del máximo, y lo que no quepa solo se consigue si se libera hueco.

### La apertura de las 22:00 («la volea»)

A las 22:00 hay mucha gente (y otros bots) pidiendo a la vez y las cabinas vuelan en el primer segundo. Por eso, en la apertura de cada día:

- El bot espera despierto desde 2 minutos antes y mide la hora del Aulario con sus propias respuestas: dispara a las 22:00 **del Aulario**, aunque su reloj no vaya igual que el de GitHub. Si a esa hora el Aulario va tan atascado que no deja entrar, lo sigue intentando hasta un minuto después de abrir; si ni así, te avisa para que mires tú.
- La reserva de tu 1.ª cabina sale para llegar justo al abrirse, con un par de intentos que llegan unas décimas antes por si abre un pelo antes (antes de hora el Aulario los rechaza sin más). Si 6 segundos antes el Aulario ya enseña cabinas libres, prueba una reserva en ese momento (y, si no entra, lo de las 22:00 sigue igual). Si el Aulario va lento, pide también la siguiente cabina de tu lista, sin pasarse nunca del máximo de reservas del día.
- Si entran dos para la misma franja, se queda con la mejor (la de más arriba en tu lista) y anula la otra en el momento. Solo anula las que sabe seguro que hizo él: no toca las que hayas hecho tú en la app oficial ni las que no sabe de quién son (p. ej. si el Aulario no contestó); de esas te avisa para que anules tú la que sobre. Si el Aulario no le confirma una anulación, te lo dice y lo mira otra vez en la siguiente pasada.
- Con tope: como mucho 10 peticiones por segundo y 140 en toda la apertura. Si el Aulario frena (responde 403 o 429), el bot se calla unos segundos (o lo que pida el Aulario, hasta un minuto) antes de volver a intentarlo, para no alargar el bloqueo; si solo frena las búsquedas, las reservas siguen sin esperar y las búsquedas vuelven en cuanto pasa su freno.
- Lo que no se resuelva así (p. ej. si el Aulario no contesta) sigue por el camino de siempre: intentos cada pocos segundos hasta unos 2,5 minutos después de abrir.
- Después, solo mirando, cuenta cuántas cabinas quedan libres en las horas de tus franjas al minuto, a los 2 y a los 3 minutos de abrir, si para entonces esa pasada ya no tiene nada más que hacer en el Aulario (una búsqueda por franja; no toca tus reservas). El aviso al móvil sale en cuanto acaba lo suyo; la app ve el resultado cuando acaba la pasada, unos 3 minutos después de abrir (hasta entonces dice que el bot está trabajando). Si guardas algo en la app desde unos minutos antes de abrir (otro día, una anulación, «Comprobar ahora»…), se salta lo que quede por contar, para que el bot lo atienda enseguida.
- En la pestaña *Actions*, las líneas `[volea]` cuentan disparo a disparo qué pasó; `datos/estado.json` guarda el resumen de las 2 últimas aperturas (`aperturas`, con lo que contó después en `llenado`) y el desfase medido del reloj del Aulario (`aulario.desfase`).
- **Para volver al modo anterior**: en el repositorio privado, en `datos/perfil.json`, añade `"volea": false,` debajo de la primera línea (`{`), como en el paso 5.4.

---

## Montaje (se hace una vez; unos 20 minutos)

Necesitas una cuenta de GitHub (gratis): <https://github.com/signup>. En los pasos, `TU_USUARIO` es tu usuario de GitHub.

### 1. Publicar la app

1. Crea un repositorio **público** llamado exactamente `cabina-rcsmm`: <https://github.com/new> → *Repository name* `cabina-rcsmm` → *Public* → **Create repository**.
2. Sube todos los archivos de esta carpeta. `git` no acepta tu contraseña de GitHub: antes, `brew install gh` y `gh auth login` (GitHub.com → HTTPS → «Authenticate Git with your GitHub credentials»: Yes). Después, desde un terminal, dentro de la carpeta:
   ```bash
   git init
   git add .
   git commit -m "Cabina RCSMM"
   git branch -M main
   git remote add origin https://github.com/TU_USUARIO/cabina-rcsmm.git
   git push -u origin main
   ```
   (Sin terminal: en la página del repositorio, *uploading an existing file* y arrastra el contenido de la carpeta.)
3. En el repositorio: **Settings → Pages** → *Build and deployment* → *Source*: **Deploy from a branch** → *Branch*: `main` y carpeta `/ (root)` → **Save**.
4. En uno o dos minutos la app está en **`https://TU_USUARIO.github.io/cabina-rcsmm/`**.

### 2. Crear el espacio privado de cada persona

Repite este paso y los dos siguientes para cada persona que vaya a usar la app.

1. <https://github.com/new> → *Repository name*: `cabina-datos-NOMBRE` (p. ej. `cabina-datos-lucia`) → marca **Private** → marca **Add a README file** → **Create repository**.
2. En ese repositorio: **Add file → Create new file**.
   - Nombre del archivo, escrito tal cual: `.github/workflows/reservar.yml`
   - Contenido: copia y pega entero el archivo [`plantilla-datos/reservar.yml`](plantilla-datos/reservar.yml) de este repositorio.
   - **Commit changes…** → **Commit changes**.
3. Solo si tu repositorio público **no** es `TU_USUARIO/cabina-rcsmm` (otro nombre u otra cuenta): en ese mismo archivo, cambia la línea `repository:` del paso «Descargar el bot» por `TU_USUARIO/nombre-del-repo`. Es una línea del archivo y no una variable a propósito: el token de la app puede cambiar variables, y quien elige el código del bot podría leer la contraseña.

### 3. Crear el token de acceso de ese espacio

El token deja a la app leer y escribir **solo** en ese repositorio privado.

1. <https://github.com/settings/personal-access-tokens/new> (o *Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token*).
2. Rellena:
   - **Token name**: `Cabina NOMBRE`
   - **Expiration**: la que quieras (p. ej. 1 año). Cuando caduque, se crea otro y se comparte un enlace nuevo.
   - **Repository access**: **Only select repositories** → elige `cabina-datos-NOMBRE`.
   - **Permissions → Repository permissions** (los cuatro; sin «Variables», la app no puede decirle al bot a qué horas trabajar y el bot puede saltarse aperturas):

     | Permiso | Nivel |
     |---|---|
     | Actions | Read-only |
     | Contents | Read and write |
     | Secrets | Read and write |
     | Variables | Read and write |
     | Metadata | Read-only (sale solo) |
3. **Generate token** y copia el token (empieza por `github_pat_`). GitHub no lo vuelve a enseñar.

### 4. Conectar y pasarle la app a la persona

1. Abre `https://TU_USUARIO.github.io/cabina-rcsmm/` → despliega **«Lo monto yo (configuración inicial)»** → escribe tu usuario de GitHub, el repositorio (`cabina-datos-NOMBRE`), el token y el nombre de la persona → **Conectar**.
2. Aparece «Tu cuenta del Aulario». Dos opciones:
   - Si es tu propio espacio, o la persona está a tu lado con su móvil: que escriba ella su usuario y contraseña del Aulario → **Guardar y comprobar**.
   - Si no: pulsa **Compartir su enlace de acceso** y mándaselo por un canal privado. Lo abre en su móvil, escribe su usuario y contraseña y pulsa **Guardar y comprobar**. Tú nunca ves su contraseña.
3. En uno o dos minutos sale «¡Listo!». Ya puede programar días.

Para tener la app en la pantalla de inicio:
- **Android (Chrome)**: botón **Instalar** de la app, o menú ⋮ → *Añadir a pantalla de inicio*.
- **iPhone (Safari)**: botón Compartir → **Añadir a pantalla de inicio**. La app instalada en iPhone no comparte datos con Safari: la primera vez que se abra desde el icono, hay que pegar otra vez el enlace de acceso (en *Ajustes → Compartir mi enlace de acceso* se puede copiar).

### 5. Despertador para las 22:00 (muy recomendado)

GitHub no garantiza sus tareas programadas: puede lanzarlas tarde o no lanzarlas (el 07-12-2026 no lanzó ninguna en todo el día y se perdió la apertura). Un despertador externo y gratuito le pide a GitHub que arranque el bot cada día unos minutos antes de las 22:00; esa petición GitHub la atiende al momento. El bot, arrancado así entre las 21:50 y las 22:00, espera solo hasta la apertura y reserva a las 22:00. Si la pasada programada de GitHub también arranca, la del despertador va detrás y no hace nada (no se reserva dos veces).

1. Crea **otro** token (el de la app no sirve: no puede arrancar el bot). En <https://github.com/settings/personal-access-tokens/new>: *Token name* `Cabina despertador` · *Expiration* 1 año · *Only select repositories* → `cabina-datos-NOMBRE` · *Repository permissions* → **Actions: Read and write** (nada más). Si se escapa, solo deja arrancar o parar el bot: ni la contraseña ni las reservas.
2. Crea una cuenta gratis en <https://cron-job.org> y una tarea (*cronjob*):
   - **URL**: `https://api.github.com/repos/TU_USUARIO/cabina-datos-NOMBRE/actions/workflows/reservar.yml/dispatches`
   - **Horario**: todos los días a las **21:53**; en *Advanced*, *Time zone* **Europe/Madrid**.
   - *Advanced* → *Request method* **POST** · *Request body* `{"ref":"main"}`
   - *Headers*: `Authorization` = `Bearer ` + el token · `Accept` = `application/vnd.github+json` · `X-GitHub-Api-Version` = `2022-11-28` · `Content-Type` = `application/json`
   - **Guarda** la tarea (la prueba funciona aunque no esté guardada) y haz una prueba: tiene que salir **204**, y en la pestaña *Actions* del repositorio privado aparece una ejecución «workflow_dispatch».
3. Repite el paso 2 con otra tarea igual a las **21:56**, por si la primera llamada falla. Opcional: otra a las **23:53**, para que el intento de las 00:00 (si a las 22:00 aún no dejaba) tampoco dependa de GitHub.
4. En el repositorio privado, abre `datos/perfil.json`, pulsa el lápiz y, justo debajo de la primera línea (`{`), añade esta línea **con su coma al final** (las mismas horas que tus tareas):
   `"despertador": ["21:53", "21:56"],` (con la de las 23:53: `["21:53", "21:56", "23:53"]`)
   Guarda con *Commit changes*. Si el archivo aún no existe (no se ha pulsado «Guardar y comprobar» en la app), créalo con `{ "despertador": ["21:53", "21:56"] }`. Así la app enseña esas horas como la próxima pasada del bot. Ojo: si el archivo queda mal escrito, el bot no lo puede leer y trabaja como si no hubiera perfil (por ejemplo, reserva aunque esté en pausa). Si cambias las horas en cron-job.org, cámbialas también aquí.

Cuando caduque el token, crea otro y cámbialo en las dos tareas.

---

## Uso diario

- **Reservar**: toca los días, elige *Desde* y *Hasta*, toca hasta 3 cabinas por orden de preferencia y elige qué hacer si están ocupadas:
  - *Probar otra parecida*: del mismo tipo y con los mismos servicios que tu 1.ª (p. ej. otra cabina con piano vertical).
  - *Cualquier cabina libre*.
  - *Solo las que he elegido*: si están ocupadas, lo vuelve a intentar en las repescas por si alguien anula.
  
  Después, **Programar**.
- **Mis días**: el estado de cada día (*Se abre… · el bot estará atento*, *Reservada*, *Sin cabina libre por ahora*…). **Anular** libera la reserva en el conservatorio; **Quitar** deja de intentarlo.
- **Ajustes**: pausar el bot, «Comprobar ahora», cambiar usuario o contraseña, avisos al móvil, normas del conservatorio y el enlace de acceso.

**Avisos (opcional)**: en *Ajustes → Avisos en el móvil → Activar avisos*, instala la app gratuita **ntfy** y suscríbete al tema que aparece. Te llega una notificación cuando el bot reserva, cuando al abrirse el plazo no queda cabina (una vez; sigue intentándolo por si alguien anula), cuando no lo consigue a tiempo o si el Aulario rechaza la contraseña. El tema funciona como una contraseña: no lo compartas.

---

## Seguridad y privacidad

- **Contraseña del Aulario**: se cifra en el propio móvil con la clave pública del repositorio privado (cifrado *sealed box* de libsodium, el que exige GitHub) y se guarda como *secreto* de GitHub Actions. Nadie puede volver a leerla desde la web ni con el token; solo la recibe el bot cuando se ejecuta en ese repositorio.
- **Quien administra la app y el espacio** (quien lo monta) podría, en teoría, cambiar el código de la app o del bot para leerla: igual que con cualquier app, la persona tiene que confiar en quien lo monta. Si no quiere depender de nadie, mira [Independencia total](#independencia-total).
- **El enlace de acceso es una llave**: quien lo tenga puede ver y cambiar los días pedidos y anular reservas de esa persona, pero no leer su contraseña ni cambiar el código del bot (el token no tiene permiso sobre `.github/workflows`, y el repositorio del bot está escrito en ese archivo, no en una variable). Compártelo solo por privado. Si se escapa: borra el token en <https://github.com/settings/personal-access-tokens>, crea otro y conecta de nuevo.
- **Datos**: lo que pide cada persona, sus reservas y su nombre de pila están solo en su repositorio privado. El bot se niega a funcionar si el repositorio deja de ser privado.
- **Conexiones**: la app solo habla con `api.github.com` (y con `ntfy.sh` si activas avisos). El bot solo habla con el Aulario (`informaticacentros.com`) y con `ntfy.sh` si hay avisos. No hay servidor propio ni analítica.
- **GitHub Pages comparte origen** entre todas las webs de tu cuenta (`TU_USUARIO.github.io`): no publiques en ella páginas con código de terceros, porque podrían leer los tokens guardados en el navegador.
- **Uso responsable**: el bot hace lo mismo que la app oficial, unas pocas veces al día (en la apertura, una ráfaga corta y con tope: [la volea](#la-apertura-de-las-2200-la-volea)), y solo reserva lo que pides dentro de las normas del centro (duración máxima, antelación). Si consigue dos cabinas para la misma franja, anula al momento la que sobra. Anula lo que no vayas a usar para que lo aproveche otra persona.

### Independencia total

Para que nadie más pueda tocar el código que usa tu contraseña, todo tiene que estar en **tu propia cuenta** de GitHub:

1. Crea tu cuenta y haz un **Fork** de este repositorio (botón *Fork*, mismo nombre `cabina-rcsmm`).
2. En tu fork, activa Pages (paso 1.3). Tu app queda en `https://TU_CUENTA.github.io/cabina-rcsmm/`.
3. Crea tu espacio privado y tu token desde tu cuenta (pasos 2 y 3). Como el fork está en tu cuenta, el bot usa tu copia sin tocar nada.
4. Entra siempre por **tu** dirección de la app (paso 4).

Las mejoras del original no llegan solas: en tu fork, *Sync fork* cuando quieras traerlas (mira antes qué cambia). Si en la mejora cambia `plantilla-datos/reservar.yml`, cópialo otra vez a tu espacio privado (el token de la app no puede tocar ese archivo). Para fijar una versión concreta del bot, añade en tu `reservar.yml`, debajo de `repository:`, la línea `ref:` con el identificador completo (40 caracteres) del commit que hayas revisado.

## Coste

Gratis con una cuenta GitHub Free: los repositorios privados incluyen **2.000 minutos de Actions al mes**, por cuenta (compartidos entre todos los repositorios privados de esa cuenta). Si se acaban, GitHub para las ejecuciones (sin método de pago) y ningún bot de esa cuenta reserva hasta el mes siguiente. Cada pasada del bot gasta ~1 minuto y la de la apertura unos 13 (espera desde las 21:52 y, tras la volea, unos 3 minutos contando cómo se llenan las cabinas; si a las 22:00 aún no deja, otros ~10 a las 23:52). Con días pedidos a diario salen unos 400–550 minutos al mes por persona, así que alcanzan para unas 3 o 4 personas activas. Mientras haya reservas próximas, pasa 3 veces al día para comprobar que siguen ahí (~90 minutos al mes); también mientras quede por hacer una comprobación de la cuenta (p. ej. si la pasada que la hacía no pudo). Sin días pendientes casi no gasta, pero el bot no puede cambiar sus propias horas: hasta que se vuelve a abrir la app, sigue pasando unas 5 veces al día (~150 minutos al mes) sin hacer nada. Si se programan días antes de que el bot haya comprobado la cuenta, pasa cada hora (~720 minutos al mes) hasta que se vuelve a abrir la app. Con antelación en horas (no en días), la pasada de una apertura puede quedarse hasta ~50 minutos más, esperando a otras aperturas de esa misma hora; y si GitHub se salta la pasada programada de una apertura, la que lanza la app al guardar algo puede quedarse esperándola hasta ~1 hora. El despertador (paso 5) añade 1–2 minutos al día. El consumo se ve en <https://github.com/settings/billing>. A partir de unas 4 personas, mejor que cada una tenga su espacio en su propia cuenta.

## Problemas frecuentes

| Lo que ves | Qué hacer |
|---|---|
| «El Aulario rechaza tu usuario o contraseña» | *Ajustes → Cambiar usuario o contraseña*. Con una contraseña rechazada el bot no insiste (para no bloquear la cuenta) hasta que la cambias. |
| «No encuentro el RCSMM en el Aulario» | En el repositorio privado: *Settings → Secrets and variables → Actions → Variables* → `AULARIO_CENTRO` = el nombre exacto del centro tal como sale en la app oficial. |
| «El Aulario aún no deja reservarlo» | El plazo se abre de otra forma de la esperada. El bot lo reintenta a las 00:00 y después cada día a las 22:00 y a las 00:00 (y en las repescas); si sabes cuándo abre, ponlo en *Ajustes → ¿Cuándo se abren las reservas? → Ajustarlo a mano* → **Guardar** (entonces prueba solo a esa hora). |
| «Comprobando tu cuenta…» durante mucho rato | La comprueba la siguiente pasada del bot que ya tiene la contraseña nueva. Si en ese momento había otra pasada esperando una apertura, va detrás de ella (puede tardar hasta una hora). No hace falta repetirlo. Si a las 2 horas no ha contestado, la app pasa a decir «No se pudo comprobar tu cuenta». |
| «No se pudo comprobar tu cuenta» | La pasada que tenía que comprobarla no pudo (el Aulario no respondió, la ejecución de GitHub falló antes de llegar al bot…); entre paréntesis sale el motivo si se sabe. No es que rechace la contraseña. El bot lo reintenta en su próxima pasada; si quieres antes, pulsa **Comprobar ahora**. Si se repite, mira la pestaña **Actions** del repositorio privado. |
| «…falta pedir que el bot los compruebe» | Tu usuario y contraseña se guardaron, pero no se llegó a pedir que el bot los compruebe (GitHub no respondió justo después, o se cambiaron a mano en GitHub). Escribe otra vez la contraseña y pulsa **Guardar y comprobar**; si ya saliste con «Ahora no», pulsa **Comprobar ahora** (en *Ajustes*; con la contraseña anterior rechazada, vuelve a guardarlos en *Cambiar usuario o contraseña*). |
| «Comprobando si la reserva entró» | El Aulario respondió de forma rara al reservar (la reserva pudo entrar igualmente). Para no reservar dos veces, el bot no prueba otra cabina en esa pasada: en la siguiente mira tu lista de reservas y, si no está, lo vuelve a intentar (una pasada más tarde si esa cabina sale ocupada justo en tu horario). No hay que hacer nada. |
| «No se pudo confirmar si entró» | Llegó la hora sin poder comprobarlo. Mira en la app oficial del Aulario si tienes la reserva. |
| «Se cruza con otra reserva tuya» | Ya tienes en el Aulario otra reserva que pisa ese horario. Anúlala o cambia la hora pedida. |
| «Al token le falta el permiso…» | Edita el token (<https://github.com/settings/personal-access-tokens>) y revisa la tabla del paso 3. Sin «Variables: Read and write» el bot sigue con las últimas horas que se guardaron y puede saltarse aperturas. |
| «Anulación pedida: el bot la hará en cuanto pueda» | Cuando la pediste, el bot ya estaba en plena pasada (p. ej. esperando una apertura). Si esa pasada aún tiene que esperar, relee lo que guardas un poco antes de la apertura y la hace entonces (si da tiempo) o justo después; si no, la hace la siguiente pasada, en cuanto acabe esa. Si corre prisa, anúlala también en la app oficial. |
| «Anulación pendiente» | El Aulario no confirmó la anulación; el bot la reintenta en cada pasada. Si corre prisa, anúlala también en la app oficial. |
| «El acceso ya no vale» | El token caducó o se borró: crea otro (paso 3) y conecta de nuevo. |
| El bot no hace nada | En el repositorio privado, pestaña **Actions**: mira la última ejecución de «Reservar cabinas». Si no hay ninguna, revisa que el archivo esté en `.github/workflows/reservar.yml`. |
| A las 22:00 no hizo nada | Mira en cron-job.org el historial de las tareas del despertador (paso 5): tiene que salir 204 a las 21:53 y 21:56. Un 401 es el token caducado o borrado; un 403, que le falta *Actions: Read and write*; un 404, la URL. Sin despertador, el bot depende de que GitHub lance a tiempo su pasada programada. |

**Limitación de horario**: GitHub no garantiza la hora exacta de las tareas programadas; en momentos de mucha carga puede arrancarlas con algunos minutos de retraso. El bot arranca a las :52 y espera hasta la apertura, pero si GitHub lo lanza tarde, lo intenta en cuanto arranca.

## Para desarrollo

```bash
npm test                       # pruebas: planificador, bot contra un Aulario simulado y cifrado
npm run local                  # la app en http://127.0.0.1:8137/ (solo este ordenador)
node pruebas/e2e-app.mjs       # recorrido completo en Chrome sin ventana (GitHub y Aulario simulados)
for f in pruebas/e2e-*.mjs; do node "$f" || break; done  # ese y los casos sueltos, igual de simulados (cuenta, avisos, relojes)
# (si Chrome se cuelga con «Failed to initialize sandbox»: E2E_SIN_SANDBOX=1 delante de cada node)
python3 herramientas/iconos.py # vuelve a generar los iconos
```

| Carpeta / archivo | Qué es |
|---|---|
| `index.html`, `app.js`, `app.css`, `sw.js`, `manifest.webmanifest` | La app (sin dependencias ni compilación) |
| `github.js`, `sello.js` | Acceso al repositorio privado y cifrado de la contraseña |
| `lib/plan.js` | Lógica compartida app ↔ bot: horas de Madrid, apertura, validación, elección de cabina |
| `bot/` | El bot: `aulario.js` (cliente del Aulario), `main.js` (qué hacer en cada pasada), `volea.js` (la apertura de las 22:00), `avisos.js` (ntfy) |
| `plantilla-datos/reservar.yml` | El flujo de GitHub Actions que va en cada repositorio privado |
| `terceros/` | libsodium.js 0.8.4 (licencia ISC) para el cifrado |
| `pruebas/` | Pruebas automáticas |

El cliente del Aulario reproduce las mismas llamadas que hace la app web oficial (`selcentro.php`, `login.php`, `addpre.php`, `gestionpre.php`). Si la lista de centros (`selcentro.php`) contesta, pero con algo que no sirve (un texto que no es JSON o sin centros), el bot pide solo la ficha del RCSMM (IDCentro 20), como la app oficial al arrancar con el centro guardado en su cookie, y entra con esos datos si el Aulario confirma la ficha; sin esa confirmación no manda la contraseña (con un error HTTP o sin respuesta, lo de siempre). Desde el 12-12-2026 esa lista responde con un error de la base de datos de otro centro. Las pruebas lo comprueban contra un Aulario simulado; contra el real solo se puede comprobar con una cuenta real, así que **la primera reserva de verdad es la prueba definitiva**: mira *Mis días* y la pestaña *Actions* del repositorio privado. Si CÓDEX cambia su Aulario, el bot puede dejar de funcionar y la app lo mostrará como error.

Licencia MIT.

---

<sub>Developed by superbaby</sub>
