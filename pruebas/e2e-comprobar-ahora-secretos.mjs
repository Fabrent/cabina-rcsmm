#!/usr/bin/env node
// Ronda 9 (C5), de punta a punta: «Guardar y comprobar» guarda los secretos nuevos pero no llega a escribir el perfil, y
// luego «Comprobar ahora» con una pasada programada (secretos viejos) esperando. La app de verdad en Chrome sin ventana,
// tamaño móvil, con un GitHub falso y el bot de verdad contra el Aulario falso. Nada sale a internet: las llamadas a
// api.github.com se responden aquí mismo y el resto de nombres no resuelven.
//   node pruebas/e2e-comprobar-ahora-secretos.mjs        (capturas en /tmp/cabina-e2e/)
//   Si Chrome se cuelga con «Failed to initialize sandbox»: E2E_SIN_SANDBOX=1 node pruebas/e2e-comprobar-ahora-secretos.mjs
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
const variables = new Map();
const ejecuciones = [];
const urlsPedidas = [];
let nSha = 1;
let cola = Promise.resolve();
let variablesProhibidas = false; // simula un token sin el permiso «Variables»
let botRetenido = false; // simula una pasada que espera una apertura: lo nuevo se queda en cola
const retenidas = []; // lo que quedó en cola mientras tanto (soltarBot lo hace, en orden)
let botFalla = false; // simula una ejecución que falla en GitHub antes de llegar al bot (no escribe su estado)

const aulViejo = await aularioFalso({ ahora: () => new Date(), contrasena: 'vieja' });
const aul = await aularioFalso({ ahora: () => new Date(), contrasena: 'buena' });
let aulActivo = aulViejo;
const fechasSecretos = new Map();
let fallarPerfil = 0; // las próximas N escrituras de datos/perfil.json responden 502
let fallarListaSecretos = 0; // las próximas N lecturas de la lista de secretos responden 502
const abrirSecreto = (n) => (secretos.has(n) ? sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(secretos.get(n), sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey)) : '');

function lanzarBot(motivo) {
  const comprobarAntes = P.normalizarPerfil(JSON.parse(archivos.get('datos/perfil.json')?.contenido || '{}')).comprobar || '';
  const run = { id: ejecuciones.length + 1, status: 'queued', event: 'push', name: motivo, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  ejecuciones.unshift(run);
  const acabar = (conclusion) => Object.assign(run, { status: 'completed', conclusion, updated_at: new Date().toISOString() });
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
      await ejecutar({ datos, evento: 'push', usuario: abrirSecreto('AULARIO_USUARIO'), contrasena: abrirSecreto('AULARIO_CONTRASENA'), comprobarAntes, cliente: new Aulario({ base: aulActivo.base }), notificar: async () => {}, log: () => {} });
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
      if (ruta === 'datos/perfil.json' && fallarPerfil > 0) {
        fallarPerfil--;
        return [502, { message: 'Server Error' }];
      }
      if ((f && cuerpo.sha !== f.sha) || (!f && cuerpo.sha)) return [409, { message: 'sha does not match' }];
      const sha = `s${nSha++}`;
      archivos.set(ruta, { contenido: Buffer.from(cuerpo.content, 'base64').toString('utf8'), sha });
      if (ruta === 'datos/perfil.json' || ruta === 'datos/solicitudes.json') lanzarBot(cuerpo.message);
      return [f ? 200 : 201, { content: { path: ruta, sha } }];
    }
  }
  if (m === 'GET' && u.pathname === `${base}/actions/secrets/public-key`) return [200, { key_id: 'clave-1', key: clavePublica }];
  if (m === 'GET' && u.pathname === `${base}/actions/secrets` && fallarListaSecretos > 0) {
    fallarListaSecretos--;
    return [502, { message: 'Server Error' }];
  }
  if (m === 'GET' && u.pathname === `${base}/actions/secrets`) return [200, { total_count: secretos.size, secrets: [...secretos.keys()].map((name) => ({ name, created_at: fechasSecretos.get(name), updated_at: fechasSecretos.get(name) })) }];
  if (m === 'PUT' && u.pathname.startsWith(`${base}/actions/secrets/`)) {
    if (cuerpo.key_id !== 'clave-1') return [422, { message: 'bad key' }];
    secretos.set(decodeURIComponent(u.pathname.split('/').pop()), cuerpo.encrypted_value);
    fechasSecretos.set(decodeURIComponent(u.pathname.split('/').pop()), new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
    return [201, {}];
  }
  if (u.pathname.startsWith(`${base}/actions/variables`)) {
    if (variablesProhibidas) return [403, { message: 'Resource not accessible by personal access token' }];
    const nombre = decodeURIComponent(u.pathname.split('/actions/variables')[1].replace(/^\//, ''));
    if (m === 'GET') return variables.has(nombre) ? [200, { name: nombre, value: variables.get(nombre) }] : [404, { message: 'Not Found' }];
    if (m === 'PATCH') return variables.has(nombre) ? (variables.set(nombre, cuerpo.value), [204, null]) : [404, { message: 'Not Found' }];
    if (m === 'POST') return (variables.set(cuerpo.name, cuerpo.value), [201, {}]);
  }
  if (m === 'GET' && u.pathname === `${base}/actions/runs`) return [200, { total_count: ejecuciones.length, workflow_runs: ejecuciones.slice(0, 5) }];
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
const campoJS = (etiqueta) => `[...document.querySelectorAll('label.campo')].find((x) => x.textContent.includes(${JSON.stringify(etiqueta)}))?.querySelector('input')`;
const botonJS = (texto) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(texto)})`;
await mkdir(CAPTURAS, { recursive: true });
const captura = async (nombre) => {
  const { data } = await S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(CAPTURAS, `${nombre}.png`), Buffer.from(data, 'base64'));
};

// ---------------------------------------------------------------- recorrido (verificación C5)
// «Guardar y comprobar» guarda los secretos nuevos pero no llega a escribir el perfil (502); la persona sale con «Ahora no»
// y pulsa «Comprobar ahora» mientras una pasada programada con los secretos de antes (R1) espera una apertura.

const leerJSON = (ruta) => JSON.parse(archivos.get(ruta)?.contenido || '{}');
const ponerJSON = (ruta, o) => archivos.set(ruta, { contenido: JSON.stringify(o), sha: `s${nSha++}` });
const enApp = (t) => `document.getElementById('app').innerText.includes(${JSON.stringify(t)})`;
const toastTxt = () => evaluar("document.getElementById('toast')?.textContent || ''");
const volverALaApp = () => evaluar("document.dispatchEvent(new Event('visibilitychange')), true");

try {
  const enlace = Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: REPO, t: TOKEN, n: 'Lucía' })).toString('base64url');
  await S('Page.navigate', { url: `${URL_APP}#acceso=${enlace}` });
  await hasta("document.body.innerText.includes('Tu cuenta del Aulario')", 'entra con el enlace y pide la cuenta del Aulario');

  // 0) Alta normal con la contraseña de entonces («vieja»): el bot la comprueba «ok» (petición X)
  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe el usuario');
  comprobar(await escribir('Contraseña', 'vieja'), 'escribe la contraseña de entonces');
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar»');
  await hasta('document.body.innerText.includes("1 · ¿Qué días?")', 'el bot comprueba la cuenta (ok)', 45000);
  await esperarBot();
  const X = leerJSON('datos/perfil.json').comprobar;
  comprobar(leerJSON('datos/estado.json').credenciales?.estado === 'ok' && leerJSON('datos/estado.json').credenciales?.peticion === X, `cuenta «ok» con la petición X (${X})`);

  // Un día ya abierto pendiente de reservar (lo intentará la pasada programada R1)
  const hoy = P.fechaMadrid(new Date());
  const dia = { id: 'dia001', fecha: P.sumarDias(hoy, 3), desde: '16:00', hasta: '18:00', cabinas: [{ codigo: '101' }], alternativa: 'no' };
  ponerJSON('datos/solicitudes.json', { version: 1, solicitudes: [dia], anular: [] });

  // 1) Más adelante (en la vida real, días; aquí basta con cambiar de segundo: GitHub da la fecha de los secretos al
  //    segundo), la persona cambia la contraseña en la web del Aulario: desde ahora solo vale «buena»
  await esperar(1500);
  aulActivo = aul;

  // 2) R1: pasada programada que ya arrancó (sus secretos y su COMPROBAR_ANTES se fijan ahora) y espera la apertura.
  //    Lo que se lance mientras tanto queda en cola detrás de ella (grupo «reservas»)
  const r1 = { usuario: abrirSecreto('AULARIO_USUARIO'), contrasena: abrirSecreto('AULARIO_CONTRASENA'), comprobarAntes: leerJSON('datos/perfil.json').comprobar };
  const runR1 = { id: 500, status: 'in_progress', event: 'schedule', name: 'Reservar cabinas', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  ejecuciones.unshift(runR1);
  botRetenido = true;
  comprobar(r1.contrasena === 'vieja' && r1.comprobarAntes === X, 'R1 tiene la contraseña vieja y COMPROBAR_ANTES = X');

  await S('Page.reload');
  await hasta("!!document.querySelector('.pestanas button') && !document.body.innerText.includes('Cargando')", 'recarga la app');

  // 3) Ajustes → «Cambiar usuario o contraseña» → la nueva → «Guardar y comprobar»: los secretos se guardan, el perfil no (502)
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(`!!(${botonJS('Cambiar usuario o contraseña')})`, 'Ajustes con «Cambiar usuario o contraseña»');
  comprobar(await pulsar('button', 'Cambiar usuario o contraseña'), 'pulsa «Cambiar usuario o contraseña»');
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, 'pantalla de la cuenta');
  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe el usuario');
  comprobar(await escribir('Contraseña', 'buena'), 'escribe la contraseña nueva');
  const nEjec = ejecuciones.length;
  fallarPerfil = 1;
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar»');
  await hasta("document.getElementById('toast').textContent.includes('GitHub no responde')", 'GitHub falla al escribir el perfil: lo dice');
  comprobar(abrirSecreto('AULARIO_CONTRASENA') === 'buena', 'los secretos sí se guardaron (contraseña nueva)');
  comprobar(leerJSON('datos/perfil.json').comprobar === X && ejecuciones.length === nEjec, 'el perfil sigue con X y no se lanzó ninguna pasada');

  // 4) «Ahora no» y, en Ajustes, «Comprobar ahora»
  await hasta(`!!(${botonJS('Ahora no')})`, 'ofrece «Ahora no»');
  comprobar(await pulsar('button', 'Ahora no'), 'pulsa «Ahora no»');
  await hasta("!!document.querySelector('.pestanas button')", 'vuelve a la app');
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(`!!(${botonJS('Comprobar ahora')})`, 'Ajustes con «Comprobar ahora»');
  comprobar(await evaluar(`(${botonJS('Comprobar ahora')})?.disabled === false`), '«Comprobar ahora» activo');
  comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > X, 'pide la comprobación (commit → pasada W en cola)');
  const pW = leerJSON('datos/perfil.json');
  const W = pW.comprobar;
  console.log(`  perfil tras «Comprobar ahora»: comprobar=${W} soloComprobar=${JSON.stringify(pW.soloComprobar ?? null)}`);
  console.log(`  secretos: ${JSON.stringify(Object.fromEntries(fechasSecretos))}`);

  // 5) R1 se despierta: «Releer los datos» (ve W) y reserva con SUS secretos (los viejos)
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-verif6-r1-'));
  try {
    const datos = path.join(dir, 'datos');
    await mkdir(datos);
    for (const [ruta, f] of archivos) if (ruta.startsWith('datos/')) await writeFile(path.join(dir, ruta), f.contenido);
    await ejecutar({ datos, evento: 'schedule', usuario: r1.usuario, contrasena: r1.contrasena, comprobarAntes: r1.comprobarAntes, cliente: new Aulario({ base: aulActivo.base }), notificar: async () => {}, log: () => {} });
    archivos.set('datos/estado.json', { contenido: await readFile(path.join(datos, 'estado.json'), 'utf8'), sha: `s${nSha++}` });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  Object.assign(runR1, { status: 'completed', conclusion: 'success', updated_at: new Date().toISOString() });
  const trasR1 = leerJSON('datos/estado.json');
  console.log(`  tras R1: credenciales=${JSON.stringify(trasR1.credenciales)} resultado=${trasR1.ultimaEjecucion?.resultado}`);

  // 6) Acaba R1 y arranca la pasada W (secretos de ahora: la contraseña nueva, buena; COMPROBAR_ANTES = W)
  await soltarBot();
  await esperarBot();
  const fin = leerJSON('datos/estado.json');
  // La app se entera (sondeo de «Comprobar ahora», cada 6 s)
  await hasta(`!${enApp('Comprobando')}`, 'la app deja de decir «Comprobando…»', 30000);
  await esperar(7000);
  const txt = await textoApp();
  const toast = await toastTxt();
  const horas = variables.get('HORAS_BOT');
  console.log(`  tras W: credenciales=${JSON.stringify(fin.credenciales)} resultado=${fin.ultimaEjecucion?.resultado} peticion=${fin.ultimaEjecucion?.peticion}`);
  console.log(`  logins al Aulario nuevo: ${aul.st.llamadas['login.php'] ?? 0} · reservas propias: ${JSON.stringify(aul.st.reservas.filter((r) => r.propia).map((r) => r.fecha))} · HORAS_BOT ${horas}`);
  console.log(`  toast: «${toast}»`);
  console.log(`  app: «${txt.replace(/\s+/g, ' ').slice(0, 300)}»`);
  await captura('c5-final');

  // Lo esperado: la contraseña guardada (la nueva) es buena → «ok», el día se reserva, y la app no dice que la rechaza
  comprobar(fin.credenciales?.estado === 'ok', `la cuenta acaba «ok» (está: ${fin.credenciales?.estado}, petición ${fin.credenciales?.peticion})`);
  comprobar(aul.st.reservas.some((r) => r.propia && r.fecha === dia.fecha), 'el día pendiente se reserva');
  comprobar(!/no acepta|rechaza/i.test(txt) && !/no acepta|rechaza/i.test(toast), 'la app no dice que el Aulario rechaza la contraseña guardada');
  comprobar(horas !== '|ninguna|', `el bot sigue trabajando (HORAS_BOT ${horas})`);

  // 7) «Comprobar ahora» sin poder leer la lista de secretos (GitHub falla): lo dice y no pide nada (sin sus fechas no se
  //    sabe si son los de la petición anterior, y con una contraseña ya rechazada se volvería a entrar con ella)
  if (!(await evaluar(`!!(${botonJS('Comprobar ahora')})`))) comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(`!!(${botonJS('Comprobar ahora')}) && (${botonJS('Comprobar ahora')}).disabled === false`, 'Ajustes con «Comprobar ahora» activo');
  const p7 = leerJSON('datos/perfil.json');
  const n7 = ejecuciones.length;
  fallarListaSecretos = 1;
  comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora» (GitHub no da la lista de secretos)');
  await hasta("document.getElementById('toast').textContent.includes('GitHub no responde')", 'dice que GitHub no responde');
  await esperar(1500);
  comprobar(leerJSON('datos/perfil.json').comprobar === p7.comprobar && ejecuciones.length === n7, 'y no pide la comprobación (el perfil sigue igual y no se lanza ninguna pasada)');

  // 8) «Guardar y comprobar» y GitHub falla justo después, al dar la lista de secretos: se guardaron, pero no se pide la
  //    comprobación sin su fecha (lo dice); al repetirlo, sí, con la fecha que GitHub les dio
  comprobar(await pulsar('button', 'Cambiar usuario o contraseña'), 'pulsa «Cambiar usuario o contraseña»');
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, 'pantalla de la cuenta');
  comprobar(await escribir('Usuario del Aulario', USUARIO), 'escribe el usuario');
  comprobar(await escribir('Contraseña', 'buena'), 'escribe la contraseña');
  const p8 = leerJSON('datos/perfil.json');
  const n8 = ejecuciones.length;
  const f8 = fechasSecretos.get('AULARIO_CONTRASENA');
  await esperar(1100); // (GitHub da la fecha al segundo)
  fallarListaSecretos = 1;
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar» (GitHub falla al dar la lista de secretos)');
  await hasta("document.getElementById('toast').textContent.includes('falta pedir que el bot los compruebe')", 'dice que se guardaron pero falta pedir la comprobación');
  comprobar(fechasSecretos.get('AULARIO_CONTRASENA') > f8, 'los secretos sí se guardaron');
  await esperar(1500);
  comprobar(leerJSON('datos/perfil.json').comprobar === p8.comprobar && ejecuciones.length === n8, 'y no se pide la comprobación');
  comprobar(await evaluar(`!!(${botonJS('Guardar y comprobar')})`), 'sigue en la pantalla de la cuenta');
  comprobar(await escribir('Contraseña', 'buena'), 'escribe otra vez la contraseña');
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa otra vez «Guardar y comprobar»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > p8.comprobar, 'esta vez pide la comprobación');
  const fechaGitHub = new Date(Math.max(...['AULARIO_USUARIO', 'AULARIO_CONTRASENA'].map((n) => Date.parse(fechasSecretos.get(n))))).toISOString();
  comprobar(leerJSON('datos/perfil.json').secretosEn === fechaGitHub, `con la fecha que GitHub dio a los secretos (${leerJSON('datos/perfil.json').secretosEn})`);
  await esperarBot();
  await hasta("window.__toasts ? window.__toasts.some((t) => t.includes('¡Listo')) : document.getElementById('toast').textContent.includes('¡Listo')", 'el bot la acepta: «¡Listo!»', 45000);
} catch (e) {
  comprobar(false, `excepción: ${e.stack || e}`);
} finally {
  chrome.kill();
  servidor.close();
  await aul.cerrar();
  await aulViejo.cerrar();
  await rm(perfilChrome, { recursive: true, force: true }).catch(() => {});
}

console.log(fallos.length ? `\n${fallos.length} fallo(s)` : '\nTodo bien.');
process.exitCode = fallos.length ? 1 : 0;
