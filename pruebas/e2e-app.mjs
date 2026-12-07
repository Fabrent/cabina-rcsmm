#!/usr/bin/env node
// Prueba de punta a punta (manual): la app de verdad en Chrome sin ventana, tamaño móvil,
// con un GitHub falso y el bot de verdad contra el Aulario falso. Nada sale a internet:
// las llamadas a api.github.com se responden aquí mismo y el resto de nombres no resuelven.
//   node pruebas/e2e-app.mjs        (capturas en /tmp/cabina-e2e/)
//   Si Chrome se cuelga con «Failed to initialize sandbox»: E2E_SIN_SANDBOX=1 node pruebas/e2e-app.mjs
// Necesita Google Chrome (o la variable CHROME con su ruta).

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Aulario } from '../bot/aulario.js';
import { ejecutar } from '../bot/main.js';
import { crearServidor } from '../herramientas/servidor-local.js';
import * as P from '../lib/plan.js';
import sodium from '../terceros/libsodium-wrappers.js';
import { aularioFalso } from './aulario-falso.js';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CAPTURAS = '/tmp/cabina-e2e';
const OWNER = 'pareja-ejemplo';
const REPO = 'cabina-datos-prueba';
const TOKEN = ['github', 'pat', 'PRUEBA0'.repeat(7)].join('_'); // falso; se arma por partes para que ningún escáner lo tome por real
const USUARIO = 'lucia';
const CONTRASENA = 'buena';

if (!existsSync(CHROME)) {
  console.log('No encuentro Chrome; prueba omitida.');
  process.exit(0);
}

setTimeout(() => {
  console.log('✖ La prueba tardó demasiado (más de 5 min)');
  process.exit(1);
}, 300000).unref();

const fallos = [];
const comprobar = (cond, texto) => {
  console.log(`${cond ? '✔' : '✖'} ${texto}`);
  if (!cond) fallos.push(texto);
};
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- GitHub falso

await sodium.ready;
const par = sodium.crypto_box_keypair();
const clavePublica = sodium.to_base64(par.publicKey, sodium.base64_variants.ORIGINAL);
const archivos = new Map([['.github/workflows/reservar.yml', { contenido: 'name: Reservar cabinas\n', sha: 'w0' }]]);
const secretos = new Map();
const fechasSecretos = new Map(); // como la API de verdad: cuándo se guardó cada secreto (al segundo)
const variables = new Map();
const ejecuciones = [];
const urlsPedidas = [];
let nSha = 1;
let cola = Promise.resolve();
let variablesProhibidas = false; // simula un token sin el permiso «Variables»
let botRetenido = false; // simula una pasada que espera una apertura: lo nuevo se queda en cola
const retenidas = []; // lo que quedó en cola mientras tanto (soltarBot lo hace, en orden)
let botFalla = false; // simula una ejecución que falla en GitHub antes de llegar al bot (no escribe su estado)
let retrasoListado = 0; // ms que tarda GitHub en enseñar una ejecución nueva en la lista
let desfaseGitHub = 0; // ms que el reloj de GitHub va por delante del del móvil (fechas de las ejecuciones)
const horaGitHub = () => new Date(Date.now() + desfaseGitHub).toISOString();

const aul = await aularioFalso({ ahora: () => new Date() });
const abrirSecreto = (n) => (secretos.has(n) ? sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(secretos.get(n), sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey)) : '');

function lanzarBot(motivo) {
  const run = { id: ejecuciones.length + 1, status: 'queued', event: 'push', name: motivo, created_at: horaGitHub(), updated_at: horaGitHub(), visibleDesde: Date.now() + retrasoListado };
  ejecuciones.unshift(run);
  const acabar = (conclusion) => Object.assign(run, { status: 'completed', conclusion, updated_at: horaGitHub() });
  if (botFalla) {
    acabar('failure');
    return;
  }
  const trabajo = async () => {
    run.status = 'in_progress';
    const dir = await mkdtemp(path.join(tmpdir(), 'cabina-e2e-bot-'));
    try {
      const datos = path.join(dir, 'datos');
      await mkdir(datos);
      for (const [ruta, f] of archivos) if (ruta.startsWith('datos/')) await writeFile(path.join(dir, ruta), f.contenido);
      // Los secretos de la ejecución: los que hay al arrancar
      await ejecutar({ datos, evento: 'push', usuario: abrirSecreto('AULARIO_USUARIO'), contrasena: abrirSecreto('AULARIO_CONTRASENA'), cliente: new Aulario({ base: aul.base }), notificar: async () => {}, log: () => {} });
      archivos.set('datos/estado.json', { contenido: await readFile(path.join(datos, 'estado.json'), 'utf8'), sha: `s${nSha++}` });
    } finally {
      await rm(dir, { recursive: true, force: true });
      acabar('success');
    }
  };
  if (botRetenido) retenidas.push(trabajo);
  else cola = cola.then(trabajo);
}

/** Acaba la pasada que esperaba: lo que quedó en cola se hace, en orden. */
function soltarBot() {
  botRetenido = false;
  for (const t of retenidas.splice(0)) cola = cola.then(t);
  return cola;
}

const esperarBot = async () => {
  await cola;
  await esperar(300);
};

function github(req) {
  const u = new URL(req.url);
  const base = `/repos/${OWNER}/${REPO}`;
  const m = req.method;
  const cuerpo = req.postData ? JSON.parse(req.postData) : null;
  const auth = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
  if (auth !== `Bearer ${TOKEN}`) return [401, { message: 'Bad credentials' }];
  if (m === 'GET' && u.pathname === base) return [200, { full_name: `${OWNER}/${REPO}`, private: true, default_branch: 'main' }];
  if (u.pathname.startsWith(`${base}/contents/`)) {
    const ruta = decodeURIComponent(u.pathname.slice(`${base}/contents/`.length));
    const f = archivos.get(ruta);
    if (m === 'GET') return f ? [200, { type: 'file', sha: f.sha, encoding: 'base64', content: Buffer.from(f.contenido).toString('base64') }] : [404, { message: 'Not Found' }];
    if (m === 'PUT') {
      if ((f && cuerpo.sha !== f.sha) || (!f && cuerpo.sha)) return [409, { message: 'sha does not match' }];
      const sha = `s${nSha++}`;
      archivos.set(ruta, { contenido: Buffer.from(cuerpo.content, 'base64').toString('utf8'), sha });
      if (ruta === 'datos/perfil.json' || ruta === 'datos/solicitudes.json') lanzarBot(cuerpo.message);
      return [f ? 200 : 201, { content: { path: ruta, sha } }];
    }
  }
  if (m === 'GET' && u.pathname === `${base}/actions/secrets/public-key`) return [200, { key_id: 'clave-1', key: clavePublica }];
  if (m === 'GET' && u.pathname === `${base}/actions/secrets`) return [200, { total_count: secretos.size, secrets: [...secretos.keys()].map((name) => ({ name, created_at: fechasSecretos.get(name), updated_at: fechasSecretos.get(name) })) }];
  if (m === 'PUT' && u.pathname.startsWith(`${base}/actions/secrets/`)) {
    if (cuerpo.key_id !== 'clave-1') return [422, { message: 'bad key' }];
    const nombre = decodeURIComponent(u.pathname.split('/').pop());
    secretos.set(nombre, cuerpo.encrypted_value);
    fechasSecretos.set(nombre, horaGitHub().replace(/\.\d{3}Z$/, 'Z'));
    return [201, {}];
  }
  if (u.pathname.startsWith(`${base}/actions/variables`)) {
    if (variablesProhibidas) return [403, { message: 'Resource not accessible by personal access token' }];
    const nombre = decodeURIComponent(u.pathname.split('/actions/variables')[1].replace(/^\//, ''));
    if (m === 'GET') return variables.has(nombre) ? [200, { name: nombre, value: variables.get(nombre) }] : [404, { message: 'Not Found' }];
    if (m === 'PATCH') return variables.has(nombre) ? (variables.set(nombre, cuerpo.value), [204, null]) : [404, { message: 'Not Found' }];
    if (m === 'POST') return (variables.set(cuerpo.name, cuerpo.value), [201, {}]);
  }
  if (m === 'GET' && u.pathname === `${base}/actions/runs`) {
    const visibles = ejecuciones.filter((r) => !(r.visibleDesde > Date.now())).map(({ visibleDesde, ...r }) => r);
    return [200, { total_count: visibles.length, workflow_runs: visibles.slice(0, 5) }];
  }
  return [404, { message: 'Not Found' }];
}

// ---------------------------------------------------------------- Chrome por tubería (sin puertos)

const servidor = crearServidor();
await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
const URL_APP = `http://127.0.0.1:${servidor.address().port}/`;
const perfilChrome = await mkdtemp(path.join(tmpdir(), 'cabina-e2e-chrome-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--remote-debugging-pipe',
    `--user-data-dir=${perfilChrome}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    // Solo si Chrome no puede crear su sandbox (p. ej. dentro de otro entorno aislado). Aquí solo se cargan
    // los archivos de la propia app y la red está cortada, pero no lo actives para navegar por otras webs.
    ...(process.env.E2E_SIN_SANDBOX === '1' ? ['--no-sandbox'] : []),
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
);

let nMsg = 0;
const pendientes = new Map();
const oyentes = [];
let resto = '';
chrome.stdio[4].on('data', (trozo) => {
  resto += trozo.toString('utf8');
  let i;
  while ((i = resto.indexOf('\0')) >= 0) {
    const msg = JSON.parse(resto.slice(0, i));
    resto = resto.slice(i + 1);
    if (DEPURAR) console.log('←', msg.id || msg.method, msg.error ? JSON.stringify(msg.error) : '');
    if (msg.id && pendientes.has(msg.id)) {
      const { ok, ko } = pendientes.get(msg.id);
      pendientes.delete(msg.id);
      msg.error ? ko(new Error(`${msg.error.message}`)) : ok(msg.result);
    } else if (msg.method) for (const f of oyentes) f(msg);
  }
});
const DEPURAR = !!process.env.DEPURAR;
const cdp = (method, params = {}, sessionId) =>
  new Promise((ok, ko) => {
    const id = ++nMsg;
    if (DEPURAR) console.log('→', id, method);
    pendientes.set(id, { ok, ko });
    chrome.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });

const errores = [];
const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
const S = (method, params) => cdp(method, params, sessionId);

oyentes.push(async (msg) => {
  if (msg.sessionId !== sessionId) return;
  if (msg.method === 'Fetch.requestPaused') {
    const { requestId, request } = msg.params;
    urlsPedidas.push(`${request.method} ${request.url}`);
    const cors = [
      { name: 'Access-Control-Allow-Origin', value: '*' },
      { name: 'Access-Control-Allow-Headers', value: 'Authorization, Content-Type, Accept, X-GitHub-Api-Version' },
      { name: 'Access-Control-Allow-Methods', value: 'GET, POST, PUT, PATCH, DELETE' },
    ];
    if (request.method === 'OPTIONS') return S('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: cors });
    if (!request.url.startsWith('https://api.github.com/')) return S('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: cors, body: '' });
    const [codigo, datos] = github(request);
    return S('Fetch.fulfillRequest', {
      requestId,
      responseCode: codigo,
      responseHeaders: [...cors, { name: 'Content-Type', value: 'application/json; charset=utf-8' }],
      ...(datos == null ? {} : { body: Buffer.from(JSON.stringify(datos)).toString('base64') }),
    });
  }
  if (msg.method === 'Runtime.exceptionThrown') errores.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errores.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
    const { text, url = '' } = msg.params.entry;
    // Leer un archivo que aún no existe da 404 a propósito (la app lo trata como «vacío»)
    const esperado =
      (/status of 404/.test(text) && /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/(contents\/datos\/|actions\/variables\/)/.test(url)) ||
      (variablesProhibidas && /status of 403/.test(text) && /\/actions\/variables\//.test(url)); // provocado a propósito
    if (!esperado) errores.push(`${text} ${url}`);
  }
  if (msg.method === 'Page.javascriptDialogOpening') S('Page.handleJavaScriptDialog', { accept: true });
});

await S('Page.enable');
await S('Runtime.enable');
await S('Log.enable');
await S('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

const evaluar = async (expr) => {
  const r = await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const hasta = async (expr, texto, ms = 30000) => {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await evaluar(expr).catch(() => false)) return true;
    await esperar(250);
  }
  comprobar(false, `${texto} (tiempo agotado)`);
  return false;
};
const textoApp = () => evaluar("document.getElementById('app').innerText");
const pulsarEn = (titulo, texto) =>
  evaluar(
    `(() => { const sec = [...document.querySelectorAll('section')].find((x) => x.querySelector('h2')?.textContent.includes(${JSON.stringify(titulo)})); const b = sec && [...sec.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(texto)} && !x.disabled); if (!b) return false; b.click(); return true; })()`,
  );
const hastaNodo = async (cond, texto, ms = 20000) => {
  const fin = Date.now() + ms;
  while (Date.now() < fin && !cond()) await esperar(200);
  comprobar(cond(), texto);
};
const pulsar = (selector, texto) =>
  evaluar(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.includes(${JSON.stringify(texto)}) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const escribir = (etiqueta, valor) =>
  evaluar(`(() => { const l = [...document.querySelectorAll('label.campo')].find((x) => x.textContent.includes(${JSON.stringify(etiqueta)})); const i = l?.querySelector('input'); if (!i) return false; i.focus(); i.value = ${JSON.stringify(valor)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur(); return true; })()`);
/** Clic de verdad (ratón) en el centro del elemento que encuentra `js` (una expresión que devuelve el elemento). */
async function clicReal(js, texto) {
  const r = await evaluar(`(() => { const el = (${js}); if (!el) return null; el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); const x = b.left + b.width / 2, y = b.top + b.height / 2; const en = document.elementFromPoint(x, y); return { x, y, acierta: !!en && (en === el || el.contains(en)) }; })()`);
  if (!r?.acierta) return comprobar(false, `pulsa ${texto}`);
  await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
  await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  await esperar(60);
  await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  return true;
}
/** Desde ahora, apunta en window.__toasts cada aviso que sale (hasta la próxima recarga). */
const apuntarToasts = () =>
  evaluar(
    "(() => { window.__toasts = []; const t = document.getElementById('toast'); new MutationObserver(() => { if (t.className.includes('visible') && window.__toasts.at(-1) !== t.textContent) window.__toasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true }); return true; })()",
  );
const algunToast = (t) => evaluar(`window.__toasts.some((x) => x.includes(${JSON.stringify(t)}))`);
const campoJS = (etiqueta) => `[...document.querySelectorAll('label.campo')].find((x) => x.textContent.includes(${JSON.stringify(etiqueta)}))?.querySelector('input')`;
const botonJS = (texto) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(texto)})`;
await mkdir(CAPTURAS, { recursive: true });
const captura = async (nombre) => {
  const { data } = await S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(CAPTURAS, `${nombre}.png`), Buffer.from(data, 'base64'));
};

// ---------------------------------------------------------------- recorrido

try {
  const enlace = Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: REPO, t: TOKEN, n: 'Lucía' })).toString('base64url');
  await S('Page.navigate', { url: `${URL_APP}#acceso=${enlace}` });

  await hasta("document.body.innerText.includes('Tu cuenta del Aulario')", 'entra con el enlace y pide la cuenta del Aulario');
  comprobar(!(await evaluar('location.hash')), 'el token desaparece de la barra de direcciones');
  comprobar((await evaluar("localStorage.getItem('cabina-rcsmm:v1') || ''")).includes(REPO), 'recuerda el espacio en este móvil');
  comprobar(variables.get('HORAS_BOT') === '|ninguna|', 'sin días pedidos el bot no gasta pasadas (HORAS_BOT)');
  await captura('1-cuenta');

  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe el usuario');
  comprobar(await escribir('Contraseña', CONTRASENA), 'escribe la contraseña');
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar»');
  await hasta('document.body.innerText.includes("1 · ¿Qué días?")', 'el bot comprueba la cuenta y aparece la pantalla de reservar', 45000);
  comprobar(abrirSecreto('AULARIO_CONTRASENA') === CONTRASENA && abrirSecreto('AULARIO_USUARIO') === USUARIO, 'la contraseña viaja cifrada y solo se abre con la clave del repositorio');
  comprobar(!urlsPedidas.some((u) => u.includes(CONTRASENA) || u.includes(TOKEN)), 'ni el token ni la contraseña aparecen en ninguna URL');
  await hasta("document.querySelectorAll('.cabina').length === 4", 'muestra las 4 salas del Aulario');
  await captura('2-reservar');

  const hoy = P.fechaMadrid(new Date());
  const dias = [P.sumarDias(hoy, 2), P.sumarDias(hoy, 3), P.sumarDias(hoy, 14)];
  for (const f of dias) {
    if (f.slice(0, 7) !== hoy.slice(0, 7)) await pulsar('.calendario .mes button', '›');
    comprobar(await pulsar('.dia', String(+f.slice(8))), `elige el día ${f}`);
    if (f.slice(0, 7) !== hoy.slice(0, 7)) await pulsar('.calendario .mes button', '‹');
  }
  comprobar(await pulsar('.cabina', 'Cabina 2'), 'elige Cabina 2 como 1.ª');
  comprobar(await pulsar('.cabina', 'Cabina 1'), 'elige Cabina 1 como 2.ª');
  comprobar((await textoApp()).includes('Programar 3 días'), 'botón «Programar 3 días»');
  await captura('3-elegido');
  comprobar(await pulsar('button', 'Programar 3 días'), 'programa los 3 días');

  await hasta("document.body.innerText.includes('Próximos días')", 'pasa a «Mis días»');
  await hasta("[...document.querySelectorAll('.sol.ok')].filter((x) => /Cabina 2/.test(x.innerText) && /Reservada/.test(x.innerText)).length === 2", 'el bot reserva los dos días cercanos en Cabina 2', 60000);
  await hasta("document.body.innerText.includes('Se abre')", 'el día lejano queda esperando a la apertura', 30000);
  const propias = aul.st.reservas.filter((r) => r.propia);
  comprobar(propias.length === 2 && propias.every((r) => r.aula === '102' && r.desde === '16:00' && r.hasta === '18:00'), 'en el Aulario hay justo 2 reservas, Cabina 2, 16:00–18:00');
  const hb = variables.get('HORAS_BOT') || '';
  comprobar(/\|52 \d+ \* \* \*\|/.test(hb) && hb !== '|ninguna|', `HORAS_BOT con pasadas concretas (${hb})`);
  await captura('4-mis-dias');

  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta("document.body.innerText.includes('Normas del conservatorio')", 'muestra las normas del Aulario');
  comprobar((await textoApp()).includes('Developed by superbaby'), 'firma «Developed by superbaby» en Ajustes');
  await captura('5-ajustes');

  comprobar(await pulsar('.pestanas button', 'Mis días'), 'vuelve a Mis días');
  comprobar(await pulsar('.sol.ok button', 'Anular'), 'pulsa «Anular» en una reserva');
  const fin = Date.now() + 45000;
  while (Date.now() < fin && aul.st.reservas.filter((r) => r.propia).length !== 1) await esperar(300);
  comprobar(aul.st.reservas.filter((r) => r.propia).length === 1, 'la anulación llega al Aulario');
  await hasta("document.body.innerText.includes('Anteriores y descartados (1)')", 'el día anulado pasa a «Anteriores y descartados»', 30000);
  comprobar(!(await evaluar("document.getElementById('app').hasAttribute('aria-live')")), 'la app no se anuncia entera en cada repintado');

  // Ajuste manual de la apertura: el interruptor solo abre el formulario; se guarda con «Guardar»
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'vuelve a Ajustes');
  await hasta("!!document.querySelector('[data-foco=\"sw:apertura\"]')", 'muestra «Ajustarlo a mano»');
  const perfilAntes = archivos.get('datos/perfil.json')?.contenido;
  comprobar(await evaluar(`(() => { const i = document.querySelector('[data-foco="sw:apertura"]'); i.click(); return i.checked; })()`), 'activa «Ajustarlo a mano»');
  await hasta("document.body.innerText.includes('Aún no está guardado')", 'abre el formulario sin guardar nada');
  comprobar(archivos.get('datos/perfil.json')?.contenido === perfilAntes, 'activar el interruptor no cambia el espacio');
  comprobar(await pulsarEn('¿Cuándo se abren', 'Guardar'), 'pulsa «Guardar» del ajuste de apertura');
  const manual = () => JSON.parse(archivos.get('datos/perfil.json')?.contenido || '{}').apertura?.modo === 'manual';
  await hastaNodo(manual, 'guarda el ajuste manual (22:00 de la víspera por defecto)');
  comprobar(JSON.parse(archivos.get('datos/perfil.json').contenido).apertura.hora === '22:00', 'hora por defecto: 22:00');
  await hasta("document.body.innerText.includes('Ajustado a mano')", 'explica el ajuste manual');
  await esperarBot();
  comprobar(await evaluar(`(() => { const i = document.querySelector('[data-foco="sw:apertura"]'); i.click(); return !i.checked; })()`), 'desactiva «Ajustarlo a mano»');
  await hastaNodo(() => !manual(), 'vuelve al modo automático');
  await esperarBot();

  // Token sin permiso de variables: aviso claro y sin «próxima pasada» inventada
  variablesProhibidas = true;
  await S('Page.reload');
  await hasta("!!document.querySelector('.pestanas button') && !document.body.innerText.includes('Cargando')", 'recarga la app');
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes sin permiso de variables');
  await hasta("document.body.innerText.includes('Al token le falta el permiso «Variables: Read and write»')", 'avisa de que falta el permiso de variables');
  comprobar(!(await textoApp()).includes('próxima:'), 'no enseña una «próxima pasada» que no conoce');
  variablesProhibidas = false;
  const volverALaApp = () => evaluar("document.dispatchEvent(new Event('visibilitychange')), true");
  await volverALaApp();
  await hasta("!document.body.innerText.includes('Al token le falta el permiso')", 'con el permiso ya arreglado, el aviso se va sin reabrir la app');

  // Otro móvil cambia los días: las horas del bot se calculan con lo último del espacio y contra la variable de verdad
  const leerJSON = (ruta) => JSON.parse(archivos.get(ruta)?.contenido || '{}');
  const ponerJSON = (ruta, o) => archivos.set(ruta, { contenido: JSON.stringify(o), sha: `s${nSha++}` });
  const horasCorrectas = () =>
    P.calcularHorasBot({ ...P.normalizarDoc(leerJSON('datos/solicitudes.json')), estado: leerJSON('datos/estado.json'), perfil: P.normalizarPerfil(leerJSON('datos/perfil.json')), ahora: new Date() });
  const solic = leerJSON('datos/solicitudes.json');
  ponerJSON('datos/solicitudes.json', { ...solic, solicitudes: solic.solicitudes.filter((x) => x.fecha !== dias[2]) }); // quita el día que esperaba su apertura
  const sinEseDia = horasCorrectas();
  comprobar(sinEseDia !== hb, `sin ese día cambian las horas (${hb} → ${sinEseDia})`);
  await volverALaApp();
  await hastaNodo(() => variables.get('HORAS_BOT') === sinEseDia, 'al volver a la app, HORAS_BOT sale de los días del espacio');
  // …y si la variable la cambió otro (o se quedó mal), se corrige aunque este móvil crea que ya estaba bien
  variables.set('HORAS_BOT', '|52 3 * * *|');
  await volverALaApp();
  await hastaNodo(() => variables.get('HORAS_BOT') === sinEseDia, 'compara con la variable de verdad, no con la que recuerda');
  // Al guardar algo del perfil (pausa y reanudar), también con los días de otro móvil y no con los que tenía en memoria
  const otro = { id: 'otro01', fecha: P.sumarDias(hoy, 20), desde: '10:00', hasta: '11:00', cabinas: [{ codigo: '103' }], alternativa: 'no' };
  const s2 = leerJSON('datos/solicitudes.json');
  ponerJSON('datos/solicitudes.json', { ...s2, solicitudes: [...s2.solicitudes, otro] });
  const pausa = (activo) => evaluar(`(() => { const i = document.querySelector('[data-foco="sw:pausa"]'); if (!i || i.disabled || i.checked === ${activo}) return false; i.click(); return true; })()`);
  comprobar(await pausa(false), 'pausa el bot');
  await hastaNodo(() => leerJSON('datos/perfil.json').pausado === true, 'guarda la pausa');
  await esperarBot();
  await hasta(`!!document.querySelector('[data-foco="sw:pausa"]') && !document.querySelector('[data-foco="sw:pausa"]').disabled`, 'el interruptor vuelve a estar libre');
  comprobar(await pausa(true), 'reanuda el bot');
  await hastaNodo(() => leerJSON('datos/perfil.json').pausado === false, 'guarda la reanudación');
  await esperarBot();
  const horasOtro = P.aperturasDe(otro, leerJSON('datos/estado.json').reglas, null).lista.map((t) => `|${P.cronDeHora(P.horaCronUTC(t))}|`);
  await hastaNodo(() => horasOtro.length > 0 && horasOtro.every((x) => (variables.get('HORAS_BOT') || '').includes(x)), 'al reanudar, HORAS_BOT incluye las aperturas del día puesto desde otro móvil');

  // Contraseña rechazada: solo «Cambiar usuario o contraseña» (no «Comprobar ahora», que repetiría la misma)
  const estado = JSON.parse(archivos.get('datos/estado.json').contenido);
  estado.credenciales = { ...estado.credenciales, estado: 'error', motivo: 'credenciales', mensaje: 'El Aulario rechaza tu usuario o contraseña' };
  archivos.set('datos/estado.json', { contenido: JSON.stringify(estado), sha: `s${nSha++}` });
  await S('Page.reload');
  await hasta("document.body.innerText.includes('Tu cuenta del Aulario') && [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Ahora no')", 'con la contraseña rechazada pide cambiarla');
  comprobar(await pulsar('button', 'Ahora no'), 'pulsa «Ahora no»');
  await hasta("document.body.innerText.includes('El bot no lo vuelve a intentar hasta que los cambies')", 'avisa de que el bot no insiste');
  comprobar(!(await evaluar("[...document.querySelectorAll('button')].some((b) => b.textContent.includes('Comprobar ahora') && !b.disabled)")), 'no ofrece «Comprobar ahora» activo');
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes con la contraseña rechazada');
  comprobar(await evaluar("[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Comprobar ahora'))?.disabled === true"), '«Comprobar ahora» desactivado en Ajustes');
  await captura('6-contrasena-rechazada');

  // Contraseña rechazada pero ya hay otra guardada y sin contestar (p. ej. el bot esperaba una apertura): «Comprobando…»
  ponerJSON('datos/perfil.json', { ...leerJSON('datos/perfil.json'), comprobar: new Date().toISOString() });
  await S('Page.reload');
  await hasta("!!document.querySelector('.pestanas button') && !document.body.innerText.includes('Cargando')", 'recarga con la comprobación nueva pendiente');
  await hasta("document.body.innerText.includes('Comprobando tu cuenta')", 'enseña «Comprobando tu cuenta…» y no el rechazo de la contraseña vieja');
  const txt = await textoApp();
  comprobar(!txt.includes('El bot no lo vuelve a intentar') && !txt.includes('El Aulario rechaza tu usuario'), 'no repite el rechazo viejo');
  comprobar(!txt.includes('Guardar y comprobar'), 'no vuelve a pedir la contraseña');
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes con la comprobación pendiente');
  comprobar(await evaluar("[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Comprobar ahora'))?.disabled === true"), '«Comprobar ahora» desactivado mientras tanto');
  await hasta("document.body.innerText.includes('Comprobando la cuenta nueva')", 'Ajustes dice que comprueba la cuenta nueva');
  await captura('7-comprobando-cuenta');

  // La pasada que tenía que comprobarla acabó sin poder (p. ej. sin red): no se queda «Comprobando…»; lo dice y se puede repetir
  const marcaFallida = leerJSON('datos/perfil.json').comprobar;
  const est8 = leerJSON('datos/estado.json');
  ponerJSON('datos/estado.json', { ...est8, ultimaEjecucion: { ...est8.ultimaEjecucion, peticion: marcaFallida, resultado: 'error', error: 'Sin respuesta del Aulario', fin: new Date().toISOString() } });
  const otraEnMarcha = { id: 900, status: 'in_progress', event: 'schedule', name: 'Reservar cabinas', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  ejecuciones.unshift(otraEnMarcha); // aunque haya otra pasada en marcha
  await S('Page.reload');
  await hasta("!!document.querySelector('.pestanas button') && !document.body.innerText.includes('Cargando')", 'recarga con la comprobación fallida');
  await hasta("document.body.innerText.includes('No se pudo comprobar tu cuenta')", 'dice que no se pudo comprobar la cuenta (no «Comprobando…» durante 2 h)');
  const txt8 = await textoApp();
  comprobar(txt8.includes('Sin respuesta del Aulario'), 'explica por qué');
  comprobar(!txt8.includes('Comprobando tu cuenta') && !txt8.includes('El Aulario rechaza tu usuario'), 'ni «Comprobando…» ni el rechazo de la contraseña vieja');
  comprobar(!txt8.includes('Guardar y comprobar'), 'no vuelve a pedir la contraseña');
  Object.assign(otraEnMarcha, { status: 'completed', conclusion: 'success' });
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes con la comprobación fallida');
  comprobar(await evaluar("[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Comprobar ahora'))?.disabled === false"), '«Comprobar ahora» activo para repetirla');
  await captura('8-comprobacion-fallida');
  comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > marcaFallida, 'pide otra comprobación');
  await esperarBot();
  await hasta("document.body.innerText.includes('Comprobada') && !document.body.innerText.includes('No se pudo comprobar tu cuenta')", 'el bot la comprueba y la app lo enseña', 45000);
  comprobar(leerJSON('datos/estado.json').credenciales?.estado === 'ok', 'cuenta comprobada (ok)');

  // Cuenta nueva guardada con el bot ocupado (otra pasada espera una apertura): el sondeo de la cuenta acaba sin respuesta
  // y, después, quitar un día (otro sondeo) no vuelve a abrir la pantalla de la cuenta
  const est9 = leerJSON('datos/estado.json');
  ponerJSON('datos/estado.json', { ...est9, credenciales: { ...est9.credenciales, estado: 'error', motivo: 'credenciales', mensaje: 'El Aulario rechaza tu usuario o contraseña' } });
  botRetenido = true;
  await S('Page.reload');
  await hasta("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Guardar y comprobar')", 'con la contraseña rechazada pide cambiarla');
  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe el usuario');
  comprobar(await escribir('Contraseña', CONTRASENA), 'escribe la contraseña nueva');
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'guarda la cuenta nueva');
  await hasta("document.body.innerText.includes('Comprobando con el Aulario')", 'mira si el bot contesta, en la pantalla de la cuenta');
  await evaluar('(() => { const real = Date.now; Date.now = () => real() + 5 * 60e3; return true; })()'); // da por pasados los 4 min del sondeo
  await hasta("!!document.querySelector('.pestanas button')", 'al acabar el sondeo sin respuesta, vuelve a la app', 20000);
  comprobar((await textoApp()).includes('Comprobando tu cuenta'), 'sigue diciendo «Comprobando tu cuenta…»');
  comprobar(await pulsar('.pestanas button', 'Mis días'), 'abre Mis días');
  comprobar(await pulsar('.sol button', 'Quitar'), 'quita un día (arranca otro sondeo)');
  await hastaNodo(() => !leerJSON('datos/solicitudes.json').solicitudes.some((x) => x.id === 'otro01'), 'guarda el día quitado');
  await esperar(1500);
  const txt9 = await textoApp();
  comprobar(!txt9.includes('Guardar y comprobar') && txt9.includes('Próximos días'), 'quitar un día no vuelve a abrir la pantalla de la cuenta');

  // Otro móvil guarda otra cuenta y el bot la contesta: este deja de decir «Comprobando…» aunque haya pasadas en cola
  const m10 = new Date().toISOString();
  ponerJSON('datos/perfil.json', { ...leerJSON('datos/perfil.json'), comprobar: m10 });
  ponerJSON('datos/estado.json', { ...leerJSON('datos/estado.json'), credenciales: { estado: 'ok', mensaje: '', comprobado: m10, peticion: m10, nombre: 'Lucía' } });
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta("document.body.innerText.includes('Comprobada') && !document.body.innerText.includes('Comprobando')", 'con la cuenta contestada desde otro móvil, deja de decir «Comprobando…»');
  await soltarBot(); // acaba la pasada que esperaba y se hace lo que quedó en cola
  await esperarBot();

  // La ejecución de GitHub falla antes de llegar al bot (p. ej. no arranca): no se queda «Comprobando…» 2 h
  const enApp = (t) => `document.getElementById('app').innerText.includes(${JSON.stringify(t)})`;
  await S('Page.reload');
  await hasta("!!document.querySelector('.pestanas button') && !document.body.innerText.includes('Cargando')", 'recarga con la cuenta comprobada');
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(enApp('Comprobada'), 'Ajustes: cuenta comprobada');
  const antes11 = leerJSON('datos/perfil.json').comprobar;
  // Desde aquí, el reloj de GitHub va 30 s por delante del del móvil: una ejecución que acaba de fallar queda «después»
  // de la petición siguiente (más que los 5 s de margen)
  desfaseGitHub = 30_000;
  botFalla = true;
  comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > antes11, 'pide la comprobación');
  const p11 = leerJSON('datos/perfil.json');
  comprobar(p11.soloComprobar?.marca === p11.comprobar && p11.soloComprobar?.antes === antes11, '«Comprobar ahora» dice que la contraseña no cambió (y a qué petición sustituye)');
  await hasta(`${enApp('No se pudo comprobar tu cuenta')} && ${enApp('falló la ejecución en GitHub')}`, 'dice que falló la ejecución en GitHub (no «Comprobando…» durante 2 h)', 20000);
  comprobar(await evaluar("[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Comprobar ahora'))?.disabled === false"), '«Comprobar ahora» activo para repetirla');
  await captura('9-ejecucion-fallida');
  botFalla = false;
  // GitHub tarda en enseñar la ejecución nueva y el bot aún no ha empezado: la que acaba de fallar no cuenta para esta
  botRetenido = true;
  retrasoListado = 9000;
  await apuntarToasts();
  comprobar(await pulsar('button', 'Comprobar ahora'), 'la vuelve a pedir');
  await esperar(8000); // pasa el primer vistazo del sondeo, con solo la ejecución que falló en la lista
  comprobar(!(await algunToast('falló')) && !(await evaluar(enApp('falló la ejecución en GitHub'))), 'la ejecución que ya había fallado no cuenta para la nueva petición');
  retrasoListado = 0;
  await soltarBot();
  await esperarBot();
  await hasta(`${enApp('Comprobada')} && !${enApp('No se pudo comprobar')}`, 'esta vez el bot la comprueba', 45000);
  comprobar(await algunToast('Comprobado'), 'y lo dice');
  comprobar(leerJSON('datos/perfil.json').soloComprobar?.antes === p11.comprobar, 'la 2.ª sustituye a la que falló');

  // «Guardar y comprobar» justo cuando llega el «¡Listo!» de la cuenta anterior, con el foco en un campo: guarda lo escrito
  const est12 = leerJSON('datos/estado.json');
  ponerJSON('datos/estado.json', { ...est12, credenciales: { ...est12.credenciales, estado: 'error', motivo: 'credenciales', mensaje: 'El Aulario rechaza tu usuario o contraseña' } });
  botRetenido = true;
  await S('Page.reload');
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, 'con la contraseña rechazada pide cambiarla');
  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe el usuario');
  comprobar(await escribir('Contraseña', CONTRASENA), 'escribe la contraseña');
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'guarda la cuenta (el bot está ocupado)');
  await hasta("document.body.innerText.includes('Comprobando con el Aulario')", 'mira si el bot contesta');
  const m12 = leerJSON('datos/perfil.json').comprobar;
  comprobar(leerJSON('datos/perfil.json').soloComprobar == null, '«Guardar y comprobar» no dice «sin contraseña nueva»');
  await evaluar('(() => { const real = Date.now; Date.now = () => real() + 5 * 60e3; return true; })()'); // pasan los 4 min del sondeo
  await hasta("!!document.querySelector('.pestanas button')", 'al acabar el sondeo vuelve a la app', 20000);
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(`!!(${botonJS('Cambiar usuario o contraseña')})`, 'Ajustes con «Cambiar usuario o contraseña»');
  await clicReal(botonJS('Cambiar usuario o contraseña'), '«Cambiar usuario o contraseña»');
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, 'pantalla de la cuenta');
  await clicReal(campoJS('Usuario del Aulario'), 'el campo del usuario');
  await S('Input.insertText', { text: 'pablo' });
  await soltarBot(); // mientras escribe, el bot acepta la anterior…
  await esperarBot();
  await volverALaApp(); // …y la app se entera
  await hasta("document.getElementById('toast').textContent.includes('¡Listo')", 'llega el «¡Listo!» de la anterior');
  await clicReal(campoJS('Contraseña'), 'el campo de la contraseña');
  await S('Input.insertText', { text: 'clave-de-pablo' });
  await clicReal(botonJS('Guardar y comprobar'), '«Guardar y comprobar»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > m12, 'guarda la cuenta escrita y pide comprobarla');
  comprobar(abrirSecreto('AULARIO_USUARIO') === 'pablo' && abrirSecreto('AULARIO_CONTRASENA') === 'clave-de-pablo', 'guarda el usuario y la contraseña escritos');
  await esperarBot();
  const cred12 = () => leerJSON('datos/estado.json').credenciales || {};
  await hastaNodo(() => cred12().peticion === leerJSON('datos/perfil.json').comprobar && cred12().estado === 'error', 'el bot contesta la cuenta nueva (el Aulario falso no la acepta)');
  await hasta(`!!(${botonJS('Guardar y comprobar')}) && !document.body.innerText.includes('Comprobando')`, 'y la app vuelve a pedir la cuenta', 30000);
  // …y si al guardar otra la ejecución de GitHub falla: lo dice enseguida (no «No hace falta repetirlo» a los 4 min)
  botFalla = true;
  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe el usuario');
  comprobar(await escribir('Contraseña', CONTRASENA), 'escribe la contraseña');
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'guarda la cuenta');
  await hasta("document.getElementById('toast').textContent.includes('falló la ejecución en GitHub')", 'dice enseguida que falló la ejecución en GitHub', 20000);
  await hasta(`${enApp('No se pudo comprobar tu cuenta')} && !${enApp('Comprobando')}`, 'y no «Comprobando…»');
  // …y ya no sigue mirando: a los 4 min no dice «El bot aún no ha respondido… No hace falta repetirlo»
  await apuntarToasts();
  await evaluar('(() => { const real = Date.now; Date.now = () => real() + 5 * 60e3; return true; })()');
  await esperar(7000);
  comprobar(!(await algunToast('aún no ha respondido')), 'no dice después que el bot aún no ha respondido');
  botFalla = false;
  // …y si la vuelve a guardar enseguida (GitHub aún no enseña la ejecución nueva), la que acaba de fallar no cuenta
  botRetenido = true;
  retrasoListado = 9000;
  await apuntarToasts();
  // (tras el fallo la app vuelve a lo suyo y dice «No se pudo comprobar tu cuenta»: se vuelve por Ajustes)
  if (!(await evaluar(`!!(${botonJS('Guardar y comprobar')})`))) {
    comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
    await hasta(`!!(${botonJS('Cambiar usuario o contraseña')})`, 'Ajustes con «Cambiar usuario o contraseña»');
    comprobar(await pulsar('button', 'Cambiar usuario o contraseña'), 'pulsa «Cambiar usuario o contraseña»');
    await hasta(`!!(${botonJS('Guardar y comprobar')})`, 'pantalla de la cuenta');
  }
  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe otra vez el usuario');
  comprobar(await escribir('Contraseña', CONTRASENA), 'escribe otra vez la contraseña');
  const m13 = leerJSON('datos/perfil.json').comprobar;
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'la vuelve a guardar');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > m13, 'pide otra comprobación');
  await esperar(8000); // pasa el primer vistazo del sondeo, con solo la ejecución que falló en la lista
  comprobar(!(await algunToast('falló')) && !(await evaluar(enApp('falló la ejecución en GitHub'))), 'la ejecución que acaba de fallar no cuenta para la cuenta guardada otra vez');
  retrasoListado = 0;
  await soltarBot();
  await esperarBot();
  await hasta(`window.__toasts.some((t) => t.includes('¡Listo')) && !(${botonJS('Guardar y comprobar')})`, 'esta vez el bot la acepta: «¡Listo!» y deja la pantalla de la cuenta', 45000);
  // «Guardar y comprobar» guarda en el perfil la fecha que GitHub dio a los secretos (su reloj, 30 s por delante del
  // móvil), con la que «Comprobar ahora» sabrá si siguen siendo esos
  const fechaGitHub = new Date(Math.max(...['AULARIO_USUARIO', 'AULARIO_CONTRASENA'].map((n) => Date.parse(fechasSecretos.get(n))))).toISOString();
  const p13 = leerJSON('datos/perfil.json');
  comprobar(p13.secretosEn === fechaGitHub && p13.secretosEn > p13.comprobar, `«Guardar y comprobar» guarda la fecha de GitHub de los secretos (${p13.secretosEn}; la marca del móvil: ${p13.comprobar})`);

  // Una pasada programada acaba de fallar en GitHub y la app aún no la ha visto (su lista es de antes). Al pulsar
  // «Comprobar ahora», con GitHub tardando en enseñar la ejecución nueva, esa no cuenta: la app relee la lista antes
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(`!!(${botonJS('Comprobar ahora')}) && ${enApp('Comprobada')}`, 'Ajustes con «Comprobar ahora»');
  botRetenido = true;
  retrasoListado = 9000;
  await apuntarToasts();
  ejecuciones.unshift({ id: ejecuciones.length + 1, status: 'completed', conclusion: 'failure', event: 'schedule', name: 'Reservar cabinas', created_at: horaGitHub(), updated_at: horaGitHub() });
  const m14 = leerJSON('datos/perfil.json').comprobar;
  comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > m14, 'pide la comprobación');
  await esperar(8000); // pasa el primer vistazo del sondeo, con solo la ejecución que falló en la lista
  comprobar(!(await algunToast('falló')) && !(await evaluar(enApp('falló la ejecución en GitHub'))), 'una ejecución que acababa de fallar sin que la app la viera no cuenta para la nueva petición');
  retrasoListado = 0;
  await soltarBot();
  await esperarBot();
  await hasta(`window.__toasts.some((t) => t.includes('Comprobado'))`, 'el bot la comprueba y lo dice', 45000);

  // Lo mismo con «Guardar y comprobar» (cambia la contraseña): otra pasada programada acaba de fallar sin que la app la
  // viera y GitHub tarda en enseñar la ejecución nueva. Esa no cuenta para la cuenta guardada: la app también relee la
  // lista justo antes de tomar la foto de las que ya había (sin releerla, a los 6 s diría «falló la ejecución en GitHub»)
  await hasta(`!!(${botonJS('Cambiar usuario o contraseña')})`, 'Ajustes con «Cambiar usuario o contraseña»');
  comprobar(await pulsar('button', 'Cambiar usuario o contraseña'), 'pulsa «Cambiar usuario o contraseña»');
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, 'pantalla de la cuenta');
  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe el usuario');
  comprobar(await escribir('Contraseña', CONTRASENA), 'escribe la contraseña');
  botRetenido = true;
  retrasoListado = 9000;
  await apuntarToasts();
  const haceGitHub = (ms) => new Date(Date.now() + desfaseGitHub - ms).toISOString(); // (arrancó hace 20 s y falló hace 5 s)
  ejecuciones.unshift({ id: ejecuciones.length + 1, status: 'completed', conclusion: 'failure', event: 'schedule', name: 'Reservar cabinas', created_at: haceGitHub(20e3), updated_at: haceGitHub(5e3) });
  const m15 = leerJSON('datos/perfil.json').comprobar;
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > m15, 'guarda la cuenta y pide comprobarla');
  await esperar(8000); // pasa el primer vistazo del sondeo, con solo la ejecución que falló en la lista
  const avisos15 = await evaluar('window.__toasts.slice()');
  comprobar(!avisos15.some((t) => t.includes('falló')) && !(await evaluar(enApp('falló la ejecución en GitHub'))), `una ejecución que acababa de fallar sin que la app la viera no cuenta para la cuenta guardada (avisos: ${JSON.stringify(avisos15)})`);
  retrasoListado = 0;
  await soltarBot();
  await esperarBot();
  await hasta(`window.__toasts.some((t) => t.includes('¡Listo')) && !(${botonJS('Guardar y comprobar')})`, 'el bot la acepta: «¡Listo!» y deja la pantalla de la cuenta', 45000);

  // Sin la lista de ejecuciones de este móvil (la pidió otro móvil; GitHub aún no enseña su ejecución), una que ya había
  // acabado mal un rato antes de pedirla no cuenta, aunque entre en el minuto de margen (el reloj de GitHub va 30 s por
  // delante: creada hace 80 s y acabada hace 50 s, de verdad). Las de antes, como si fueran de 5 min antes
  const atras = (iso) => new Date(Date.parse(iso) - 300_000).toISOString();
  for (const r of ejecuciones) Object.assign(r, { created_at: atras(r.created_at), updated_at: atras(r.updated_at) });
  ejecuciones.unshift({ id: ejecuciones.length + 1, status: 'completed', conclusion: 'failure', event: 'schedule', name: 'Reservar cabinas', created_at: new Date(Date.now() + desfaseGitHub - 80_000).toISOString(), updated_at: new Date(Date.now() + desfaseGitHub - 50_000).toISOString() });
  ponerJSON('datos/perfil.json', { ...leerJSON('datos/perfil.json'), comprobar: new Date().toISOString(), soloComprobar: null });
  await S('Page.reload');
  await hasta("!!document.querySelector('.pestanas button') && !document.body.innerText.includes('Cargando')", 'recarga la app');
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(enApp('Comprobando la cuenta nueva'), 'dice «Comprobando la cuenta nueva…» (la pidió el otro móvil)');
  comprobar(!(await evaluar(enApp('falló la ejecución en GitHub'))), 'y no que falló en GitHub (esa ejecución ya había acabado antes de pedirla)');
  comprobar(errores.length === 0, `sin errores en la consola${errores.length ? `: ${errores.join(' | ')}` : ''}`);
} catch (e) {
  comprobar(false, `excepción: ${e.stack || e}`);
} finally {
  chrome.kill();
  servidor.close();
  await aul.cerrar();
  await rm(perfilChrome, { recursive: true, force: true }).catch(() => {});
}

console.log(fallos.length ? `\n${fallos.length} fallo(s)` : `\nTodo bien. Capturas en ${CAPTURAS}`);
process.exitCode = fallos.length ? 1 : 0;
