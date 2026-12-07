#!/usr/bin/env node
// Ronda 10 (hallazgos 3 y 5): la cadena de «Comprobar ahora», con la app de verdad en Chrome sin ventana,
// un GitHub falso aquí mismo (CDP Fetch: nada sale a internet; el resto de nombres no resuelven), el bot de verdad y el
// Aulario falso en 127.0.0.1. La app la sirve herramientas/servidor-local.js solo en 127.0.0.1.
//   E2E_SIN_SANDBOX=1 node pruebas/e2e-cadena-comprobar-ahora.mjs
// Recorrido: A («Guardar y comprobar» con la contraseña mal escrita) sin respuesta del Aulario → la app ofrece
// «Comprobar ahora». Una pasada programada P2 (ya leyó el perfil A) entra; justo entonces se pulsa «Comprobar ahora» (W).
// P2: el Aulario rechaza A. La push de W falla en GitHub antes del bot. ¿Qué enseña la app, qué HORAS_BOT publica, y qué
// pasa al pulsar otra vez «Comprobar ahora»?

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
const CAPTURAS = process.env.CAPTURAS || '/tmp/cabina-e2e';
const OWNER = 'pareja-ejemplo';
const REPO = 'cabina-datos-prueba';
const TOKEN = ['github', 'pat', 'VERIF3C'.repeat(7)].join('_'); // falso
if (!existsSync(CHROME)) {
  console.log('No encuentro Chrome; prueba omitida.');
  process.exit(0);
}
setTimeout(() => {
  console.log('✖ La prueba tardó demasiado (más de 6 min)');
  process.exit(1);
}, 360000).unref();

const fallos = [];
const hechos = {};
const comprobar = (cond, texto) => {
  console.log(`${cond ? '✔' : '✖'} ${texto}`);
  if (!cond) fallos.push(texto);
  return cond;
};
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- GitHub falso

await sodium.ready;
const par = sodium.crypto_box_keypair();
const clavePublica = sodium.to_base64(par.publicKey, sodium.base64_variants.ORIGINAL);
const sellarAqui = (t) => sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(t), par.publicKey), sodium.base64_variants.ORIGINAL);
const secretos = new Map();
const fechasSecretos = new Map();
const abrirSecreto = (n) => (secretos.has(n) ? sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(secretos.get(n), sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey)) : '');
const archivos = new Map([['.github/workflows/reservar.yml', { contenido: 'name: Reservar cabinas\n', sha: 'w0' }]]);
const variables = new Map();
const ejecuciones = [];
let nSha = 1;
let nRun = 0;
const leerJSON = (ruta) => JSON.parse(archivos.get(ruta)?.contenido || '{}');
const ponerJSON = (ruta, o) => archivos.set(ruta, { contenido: JSON.stringify(o, null, 2), sha: `s${nSha++}` });
const segundo = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

const aul = await aularioFalso({ ahora: () => new Date(), adelantoMin: 120 }); // lucia / buena
const avisosNtfy = [];
const loginsMalos = () => contrasenasLogin.filter((c) => c === 'mala').length;
const contrasenasLogin = [];
const fetchContado = (base = fetch) => async (url, op) => {
  const res = await base(url, op);
  if (String(url).endsWith('login.php')) contrasenasLogin.push(JSON.parse(op.body).contrasena);
  return res;
};

/** El job «Reservar» de reservar.yml con los datos `archivosDeLaPasada` (lo que descargó/releyó) y los secretos de ahora. */
async function pasadaBot({ evento, comprobarAntes, horasBot = null, fetchImpl = fetch, desde = archivos }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-e2e-bot-'));
  try {
    const datos = path.join(dir, 'datos');
    await mkdir(datos);
    for (const [ruta, f] of desde) if (ruta.startsWith('datos/')) await writeFile(path.join(dir, ruta), f.contenido);
    await ejecutar({
      datos,
      evento,
      usuario: abrirSecreto('AULARIO_USUARIO'),
      contrasena: abrirSecreto('AULARIO_CONTRASENA'),
      cliente: new Aulario({ base: aul.base, fetchImpl: fetchContado(fetchImpl) }),
      notificar: async (_t, m) => avisosNtfy.push(...m),
      log: () => {},
      comprobarAntes,
      horasBot,
    });
    // «Guardar el estado»: solo datos/estado.json, encima de lo que haya en la rama
    archivos.set('datos/estado.json', { contenido: await readFile(path.join(datos, 'estado.json'), 'utf8'), sha: `s${nSha++}` });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function nuevaEjecucion(event, status = 'queued') {
  const t = segundo();
  const run = { id: 1000 + ++nRun, status, event, name: 'Reservar cabinas', created_at: t, updated_at: t, run_started_at: t };
  ejecuciones.unshift(run);
  return run;
}
const acabar = (run, conclusion) => Object.assign(run, { status: 'completed', conclusion, updated_at: segundo() });

// Pushes: con P2 en marcha se quedan en cola (una sola pendiente: la nueva cancela la anterior)
let p2EnMarcha = false;
let pendiente = null; // { run, comprobarAntes }
let modoPush = 'normal'; // 'normal' | 'falla' (acaba en «failure» antes de «Reservar»: no escribe estado.json)
let cola = Promise.resolve();
function alPush() {
  const comprobarAntes = P.normalizarPerfil(leerJSON('datos/perfil.json')).comprobar || '';
  const run = nuevaEjecucion('push');
  if (p2EnMarcha) {
    if (pendiente) acabar(pendiente.run, 'cancelled');
    pendiente = { run, comprobarAntes };
    return;
  }
  lanzar(run, comprobarAntes);
}
function lanzar(run, comprobarAntes) {
  cola = cola.then(async () => {
    run.status = 'in_progress';
    if (modoPush === 'falla') {
      await esperar(500);
      acabar(run, 'failure');
      return;
    }
    try {
      await pasadaBot({ evento: 'push', comprobarAntes });
    } finally {
      acabar(run, 'success');
    }
  });
  return cola;
}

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
      if (ruta === 'datos/perfil.json' || ruta === 'datos/solicitudes.json') alPush();
      return [f ? 200 : 201, { content: { path: ruta, sha } }];
    }
  }
  if (m === 'GET' && u.pathname === `${base}/actions/secrets/public-key`) return [200, { key_id: 'clave-1', key: clavePublica }];
  if (m === 'GET' && u.pathname === `${base}/actions/secrets`)
    return [200, { total_count: secretos.size, secrets: [...secretos.keys()].map((name) => ({ name, created_at: '2026-01-01T00:00:00Z', updated_at: fechasSecretos.get(name) })) }];
  if (m === 'PUT' && u.pathname.startsWith(`${base}/actions/secrets/`)) {
    if (cuerpo.key_id !== 'clave-1') return [422, { message: 'bad key' }];
    const n = decodeURIComponent(u.pathname.split('/').pop());
    secretos.set(n, cuerpo.encrypted_value);
    fechasSecretos.set(n, segundo());
    return [201, {}];
  }
  if (u.pathname.startsWith(`${base}/actions/variables`)) {
    const nombre = decodeURIComponent(u.pathname.split('/actions/variables')[1].replace(/^\//, ''));
    if (m === 'GET') return variables.has(nombre) ? [200, { name: nombre, value: variables.get(nombre) }] : [404, { message: 'Not Found' }];
    if (m === 'PATCH') return variables.has(nombre) ? (variables.set(nombre, cuerpo.value), [204, null]) : [404, { message: 'Not Found' }];
    if (m === 'POST') return (variables.set(cuerpo.name, cuerpo.value), [201, {}]);
  }
  if (m === 'GET' && u.pathname === `${base}/actions/runs`) return [200, { total_count: ejecuciones.length, workflow_runs: ejecuciones.slice(0, 5) }];
  return [404, { message: 'Not Found' }];
}

// ---------------------------------------------------------------- estado inicial

// X: la cuenta de ayer, «ok». Un día ya abierto y reservado no: uno pendiente que abre más adelante
const X = new Date(Date.now() - 26 * 3600e3).toISOString();
secretos.set('AULARIO_USUARIO', sellarAqui('lucia'));
secretos.set('AULARIO_CONTRASENA', sellarAqui('buena'));
fechasSecretos.set('AULARIO_USUARIO', segundo(new Date(Date.parse(X) - 2000)));
fechasSecretos.set('AULARIO_CONTRASENA', segundo(new Date(Date.parse(X) - 2000)));
ponerJSON('datos/perfil.json', { version: 1, nombre: 'Lucía', comprobar: X, avisos: { ntfy: 'cabina-prueba-e2e' } });
const hoy = P.fechaMadrid(new Date());
const dia = { id: 'v3e001', fecha: P.sumarDias(hoy, 20), desde: '16:00', hasta: '17:00', cabinas: [{ codigo: '101' }], alternativa: 'no' };
ponerJSON('datos/solicitudes.json', { version: 1, solicitudes: [dia], anular: [] });
{
  const run = nuevaEjecucion('push', 'in_progress');
  Object.assign(run, { created_at: segundo(new Date(Date.parse(X) + 1000)) });
  await pasadaBot({ evento: 'push', comprobarAntes: X });
  acabar(run, 'success');
}
comprobar(leerJSON('datos/estado.json').credenciales?.estado === 'ok', 'X: cuenta «ok»');

// A (hace 40 min): «Guardar y comprobar» con la contraseña mal escrita; su push no obtuvo respuesta del Aulario
const A = new Date(Date.now() - 40 * 60e3).toISOString();
secretos.set('AULARIO_USUARIO', sellarAqui('lucia'));
secretos.set('AULARIO_CONTRASENA', sellarAqui('mala'));
fechasSecretos.set('AULARIO_USUARIO', segundo(new Date(Date.parse(A) - 2000)));
fechasSecretos.set('AULARIO_CONTRASENA', segundo(new Date(Date.parse(A) - 1000)));
// (lo que escribe «Guardar y comprobar»: su marca y la fecha de GitHub de esos secretos)
ponerJSON('datos/perfil.json', { ...leerJSON('datos/perfil.json'), comprobar: A, soloComprobar: null, secretosEn: new Date(Math.max(...[...fechasSecretos.values()].map(Date.parse))).toISOString() });
{
  const run = nuevaEjecucion('push', 'in_progress');
  Object.assign(run, { created_at: segundo(new Date(Date.parse(A) + 1000)) });
  await pasadaBot({
    evento: 'push',
    comprobarAntes: A,
    fetchImpl: async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    },
  });
  acabar(run, 'success');
}
const est1 = leerJSON('datos/estado.json');
comprobar(est1.ultimaEjecucion?.peticion === A && !!est1.ultimaEjecucion?.fin && est1.credenciales?.peticion === X, `A sin contestar (${est1.ultimaEjecucion?.error})`);
variables.set('HORAS_BOT', P.calcularHorasBot({ solicitudes: [dia], anular: [], estado: est1, perfil: P.normalizarPerfil(leerJSON('datos/perfil.json')), ahora: new Date() }));
console.log(`   HORAS_BOT con A pendiente: ${variables.get('HORAS_BOT')}`);

// ---------------------------------------------------------------- Chrome por tubería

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
    if (msg.id && pendientes.has(msg.id)) {
      const { ok, ko } = pendientes.get(msg.id);
      pendientes.delete(msg.id);
      msg.error ? ko(new Error(`${msg.error.message}`)) : ok(msg.result);
    } else if (msg.method) for (const f of oyentes) f(msg);
  }
});
const cdp = (method, params = {}, sessionId) =>
  new Promise((ok, ko) => {
    const id = ++nMsg;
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
    const esperado = /status of 404/.test(text) && /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/(contents\/datos\/|actions\/variables\/)/.test(url);
    if (!esperado) errores.push(`${text} ${url}`);
  }
  if (msg.method === 'Page.javascriptDialogOpening') S('Page.handleJavaScriptDialog', { accept: true });
});
await S('Page.enable');
await S('Runtime.enable');
await S('Log.enable');
await S('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await S('Page.addScriptToEvaluateOnNewDocument', {
  source: `window.__toasts = []; document.addEventListener('DOMContentLoaded', () => { const el = document.getElementById('toast'); new MutationObserver(() => { if (el.className.includes('visible')) { const t = el.textContent; if (window.__toasts.at(-1) !== t) window.__toasts.push(t); } }).observe(el, { attributes: true, childList: true, characterData: true, subtree: true }); });`,
});
const evaluar = async (expr) => {
  const r = await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const hasta = async (expr, texto, ms = 30000, { informar = true } = {}) => {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await evaluar(expr).catch(() => false)) return true;
    await esperar(250);
  }
  if (informar) comprobar(false, `${texto} (tiempo agotado)`);
  return false;
};
const hastaNodo = async (cond, texto, ms = 20000) => {
  const fin = Date.now() + ms;
  while (Date.now() < fin && !cond()) await esperar(200);
  return comprobar(cond(), texto);
};
const enApp = (t) => `document.getElementById('app').innerText.includes(${JSON.stringify(t)})`;
const textoApp = () => evaluar("document.getElementById('app').innerText");
const toasts = () => evaluar('window.__toasts.slice()');
/** El botón «Comprobar ahora» de la sección «Ahora mismo» de Ajustes: ¿está y está activo? */
const botonComprobar = () =>
  evaluar(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Comprobar ahora'); return b ? (b.disabled ? 'deshabilitado' : 'activo') : 'no está'; })()`);
const pulsarComprobar = () =>
  evaluar(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Comprobar ahora' && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const pulsar = (selector, texto) =>
  evaluar(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.includes(${JSON.stringify(texto)}) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
await mkdir(CAPTURAS, { recursive: true });
const captura = async (nombre) => {
  const { data } = await S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(CAPTURAS, `${nombre}.png`), Buffer.from(data, 'base64'));
};
const barra = () => evaluar("document.querySelector('.bot')?.innerText || ''");

// ---------------------------------------------------------------- recorrido

try {
  const enlace = Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: REPO, t: TOKEN, n: 'Lucía' })).toString('base64url');
  await S('Page.navigate', { url: `${URL_APP}#acceso=${enlace}` });
  await hasta(enApp('Reservar'), 'abre la app', 30000);
  await esperar(1500);
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(enApp('No se pudo comprobar tu cuenta'), 'Ajustes: «No se pudo comprobar tu cuenta» (A sin respuesta)');
  comprobar((await botonComprobar()) === 'activo', `«Comprobar ahora» activo con A «fallida» (${await botonComprobar()})`);

  // 1) P2: la pasada programada arranca (descargó el perfil A y los secretos «mala»). Mientras entra, se pulsa
  const p2 = nuevaEjecucion('schedule', 'in_progress');
  p2EnMarcha = true;
  const datosP2 = new Map(archivos); // lo que P2 ya leyó (perfil A)
  const horasP2 = variables.get('HORAS_BOT');
  await esperar(7000); // la app ve P2 «in_progress» en su refresco (o no: da igual) y pasan unos segundos
  comprobar(await pulsarComprobar(), 'pulsa «Comprobar ahora» mientras P2 entra');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > A, 'la app guarda la petición W');
  const W = leerJSON('datos/perfil.json').comprobar;
  hechos.soloComprobarW = leerJSON('datos/perfil.json').soloComprobar;
  comprobar(hechos.soloComprobarW?.marca === W && hechos.soloComprobarW?.antes === A, `W sustituye a A sin secretos nuevos (${JSON.stringify(hechos.soloComprobarW)})`);
  // P2 acaba: el Aulario rechaza la contraseña de A
  await pasadaBot({ evento: 'schedule', comprobarAntes: A, horasBot: horasP2, desde: datosP2 });
  acabar(p2, 'success');
  p2EnMarcha = false;
  const est2 = leerJSON('datos/estado.json');
  comprobar(est2.credenciales?.estado === 'error' && est2.credenciales?.peticion === A, `P2: el Aulario rechaza A (${JSON.stringify(est2.credenciales)})`);
  comprobar(loginsMalos() === 1 && avisosNtfy.length === 1, `1 login con la contraseña mala y 1 aviso (${loginsMalos()}, ${JSON.stringify(avisosNtfy)})`);

  // 2) La push de W (pendiente detrás de P2) falla en GitHub antes de «Reservar» (no escribe estado.json)
  modoPush = 'falla';
  const pw = pendiente;
  pendiente = null;
  comprobar(pw?.comprobarAntes === W, 'la push de W estaba pendiente detrás de P2');
  await lanzar(pw.run, pw.comprobarAntes);
  modoPush = 'normal';
  const vioFallo = await hasta("window.__toasts.some((t) => t.includes('falló la ejecución en GitHub'))", 'aviso «falló la ejecución en GitHub»', 30000, { informar: false });
  await esperar(2500);
  hechos.toasts1 = await toasts();
  hechos.horasTrasFallo = variables.get('HORAS_BOT');
  hechos.barra1 = await barra();
  hechos.ajustes1 = (await textoApp()).split('\n').filter((l) => /cuenta|Comprobar|rechaz|reintentar|acept/i.test(l));
  hechos.boton1 = await botonComprobar();
  await captura('1-tras-fallo-push-W');
  console.log(`   toasts: ${JSON.stringify(hechos.toasts1)}`);
  console.log(`   HORAS_BOT tras el fallo: ${hechos.horasTrasFallo}`);
  console.log(`   barra: ${JSON.stringify(hechos.barra1)}`);
  console.log(`   Ajustes: ${JSON.stringify(hechos.ajustes1)}`);
  console.log(`   «Comprobar ahora»: ${hechos.boton1}`);
  console.log(`   (aviso de fallo de GitHub visto: ${vioFallo})`);

  // 3) Al volver a la app más tarde (recargar)
  await evaluar("document.dispatchEvent(new Event('visibilitychange')), true");
  await esperar(3000);
  hechos.barra2 = await barra();
  hechos.ajustes2 = (await textoApp()).split('\n').filter((l) => /cuenta|Comprobar|rechaz|reintentar|acept/i.test(l));
  hechos.boton2 = await botonComprobar();
  hechos.horas2 = variables.get('HORAS_BOT');
  console.log(`   tras volver: barra ${JSON.stringify(hechos.barra2)} · botón ${hechos.boton2} · HORAS_BOT ${hechos.horas2}`);
  console.log(`   tras volver, Ajustes: ${JSON.stringify(hechos.ajustes2)}`);
  await captura('2-tras-volver');

  // 4) Si se pulsa «Comprobar ahora» (lo que la app ofrece)
  let tras4 = null;
  if (hechos.boton2 === 'activo') {
    comprobar(await pulsarComprobar(), 'pulsa «Comprobar ahora» otra vez');
    await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > W, 'la app guarda la petición W2');
    const W2 = leerJSON('datos/perfil.json').comprobar;
    hechos.soloComprobarW2 = leerJSON('datos/perfil.json').soloComprobar;
    await cola;
    await hasta(`window.__toasts.some((t) => /no acepta|no aceptó|Comprobado|rechaz/i.test(t))`, 'la app recibe la respuesta de W2', 40000, { informar: false });
    tras4 = { W2, soloComprobar: hechos.soloComprobarW2, cred: leerJSON('datos/estado.json').credenciales, malos: loginsMalos(), avisos: avisosNtfy.slice() };
    console.log(`   tras pulsar: ${JSON.stringify(tras4)}`);
    await captura('3-tras-W2');
  }

  // ---------------------------------------------------------------- veredicto
  const promete = /reintentará en su próxima pasada/.test(hechos.barra1 + hechos.ajustes1.join(' '));
  const ninguna = hechos.horasTrasFallo === P.HORAS_NINGUNA;
  const ocultaRechazo = !/rechaza|no acepta|no aceptó/i.test(hechos.barra2 + hechos.ajustes2.join(' '));
  const reentra = !!tras4 && tras4.malos > 1;
  console.log(`\n   RESUMEN: promete reintento = ${promete}; HORAS_BOT «ninguna» = ${ninguna}; oculta el rechazo (tras volver) = ${ocultaRechazo}; botón = ${hechos.boton2}; vuelve a entrar con la mala = ${reentra} (logins malos ${tras4?.malos ?? loginsMalos()}, avisos ${tras4?.avisos?.length ?? avisosNtfy.length})`);
  comprobar(!(promete && ninguna), 'no promete un reintento que no va a llegar');
  comprobar(!ocultaRechazo && hechos.boton2 !== 'activo', 'enseña el rechazo y no ofrece «Comprobar ahora»');
  comprobar(!reentra && loginsMalos() === 1 && avisosNtfy.length === 1, 'un solo login con la contraseña mala y un solo aviso');
  comprobar(errores.length === 0, `sin errores en la consola${errores.length ? `: ${errores.join(' | ')}` : ''}`);
} catch (e) {
  comprobar(false, `excepción: ${e.stack || e}`);
} finally {
  chrome.kill();
  servidor.close();
  await aul.cerrar();
  await rm(perfilChrome, { recursive: true, force: true }).catch(() => {});
}

console.log(fallos.length ? `\n${fallos.length} fallo(s)` : '\nTodo bien.');
process.exitCode = fallos.length ? 1 : 0;
