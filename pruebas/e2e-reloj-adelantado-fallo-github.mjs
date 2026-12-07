#!/usr/bin/env node
// Ronda 10 (hallazgo 6): el reloj del móvil va DESFASE_MS por delante del de GitHub y la ejecución «push» que
// lanza la comprobación de cuenta falla en GitHub antes de llegar al bot (no escribe estado.json).
// ¿Lo detecta la app («falló la ejecución en GitHub») o se queda «Comprobando…» con «Comprobar ahora» bloqueado?
//   E2E_SIN_SANDBOX=1 node pruebas/e2e-reloj-adelantado-fallo-github.mjs   (los dos escenarios)
//   ESCENARIO=guardar   E2E_SIN_SANDBOX=1 node pruebas/e2e-reloj-adelantado-fallo-github.mjs   («Guardar y comprobar»)
//   ESCENARIO=comprobar E2E_SIN_SANDBOX=1 node pruebas/e2e-reloj-adelantado-fallo-github.mjs   («Comprobar ahora»)
// Variables: DESFASE_MS (por defecto 8000: el móvil va 8 s adelantado), RETRASO_RUN_MS (lo que tarda GitHub en crear
// la ejecución tras el commit, por defecto 1500), DURACION_FALLO_MS (lo que tarda en fallar, por defecto 4000).
// Las fechas de GitHub van al segundo (como la API de verdad). El reloj del móvil se simula parcheando Date en la
// página antes de que cargue la app. Todo local: GitHub falso por CDP Fetch (nada sale a internet; el resto de
// nombres no resuelven), Aulario falso y servidor de la app en 127.0.0.1.

import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
// Sin ESCENARIO, los dos, uno tras otro (cada uno con su Chrome)
if (!process.env.ESCENARIO) {
  let codigo = 0;
  for (const e of ['guardar', 'comprobar']) codigo ||= spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { stdio: 'inherit', env: { ...process.env, ESCENARIO: e } }).status ?? 1;
  process.exit(codigo);
}
const ESCENARIO = process.env.ESCENARIO;
const DESFASE_MS = Number(process.env.DESFASE_MS ?? 8000);
const RETRASO_RUN_MS = Number(process.env.RETRASO_RUN_MS ?? 1500);
const DURACION_FALLO_MS = Number(process.env.DURACION_FALLO_MS ?? 4000);
const OWNER = 'pareja-ejemplo';
const REPO = 'cabina-datos-prueba';
const TOKEN = ['github', 'pat', 'VRF10V6'.repeat(7)].join('_'); // falso
if (!existsSync(CHROME)) {
  console.log('No encuentro Chrome; prueba omitida.');
  process.exit(0);
}
setTimeout(() => {
  console.log('✖ La prueba tardó demasiado (más de 6 min)');
  process.exit(1);
}, 360000).unref();

const fallos = [];
const comprobar = (cond, texto) => {
  console.log(`${cond ? '✔' : '✖'} ${texto}`);
  if (!cond) fallos.push(texto);
  return cond;
};
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
console.log(`Escenario «${ESCENARIO}»: móvil ${DESFASE_MS / 1000} s adelantado; GitHub crea la ejecución ${RETRASO_RUN_MS} ms tras el commit y falla ${DURACION_FALLO_MS} ms después`);

// ---------------------------------------------------------------- GitHub falso (su reloj = el de este proceso)

const horaGitHub = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); // al segundo, como la API

await sodium.ready;
const par = sodium.crypto_box_keypair();
const clavePublica = sodium.to_base64(par.publicKey, sodium.base64_variants.ORIGINAL);
const sellarAqui = (t) => sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(t), par.publicKey), sodium.base64_variants.ORIGINAL);
const secretos = new Map(); // nombre → { valor, created_at, updated_at }
const abrirSecreto = (n) => (secretos.has(n) ? sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(secretos.get(n).valor, sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey)) : '');
const archivos = new Map([['.github/workflows/reservar.yml', { contenido: 'name: Reservar cabinas\n', sha: 'w0' }]]);
const variables = new Map();
const ejecuciones = [];
let nSha = 1;
let nRun = 100;
let modoPush = 'normal'; // 'normal' | 'falla'
const leerJSON = (ruta) => JSON.parse(archivos.get(ruta)?.contenido || '{}');
const ponerJSON = (ruta, o) => archivos.set(ruta, { contenido: JSON.stringify(o, null, 2), sha: `s${nSha++}` });
const commits = []; // { ruta, hora (ms de este proceso) }

const aul = await aularioFalso({ ahora: () => new Date() });

async function pasadaBot({ evento, comprobarAntes = null, horasBot = null }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-e2e-bot-'));
  try {
    const datos = path.join(dir, 'datos');
    await mkdir(datos);
    for (const [ruta, f] of archivos) if (ruta.startsWith('datos/')) await writeFile(path.join(dir, ruta), f.contenido);
    await ejecutar({ datos, evento, usuario: abrirSecreto('AULARIO_USUARIO'), contrasena: abrirSecreto('AULARIO_CONTRASENA'), cliente: new Aulario({ base: aul.base }), notificar: async () => {}, log: () => {}, comprobarAntes, horasBot });
    archivos.set('datos/estado.json', { contenido: await readFile(path.join(datos, 'estado.json'), 'utf8'), sha: `s${nSha++}` });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function nuevaEjecucion(event) {
  const t = horaGitHub();
  const run = { id: ++nRun, status: 'queued', event, name: 'Reservar cabinas', created_at: t, updated_at: t, run_started_at: t };
  ejecuciones.unshift(run);
  return run;
}
const acabar = (run, conclusion) => Object.assign(run, { status: 'completed', conclusion, updated_at: horaGitHub() });

let cola = Promise.resolve();
function alPush(perfilDelCommit) {
  const modo = modoPush;
  setTimeout(() => {
    const run = nuevaEjecucion('push');
    if (modo === 'falla') {
      // p. ej. «Comprobar que este repositorio es privado» sin respuesta de la API → exit 1, antes de «Reservar»
      run.status = 'in_progress';
      setTimeout(() => acabar(run, 'failure'), DURACION_FALLO_MS);
      return;
    }
    cola = cola.then(async () => {
      run.status = 'in_progress';
      try {
        await pasadaBot({ evento: 'push', comprobarAntes: perfilDelCommit?.comprobar || '' });
      } finally {
        acabar(run, 'success');
      }
    });
  }, RETRASO_RUN_MS);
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
      commits.push({ ruta, hora: Date.now() });
      if (ruta === 'datos/perfil.json' || ruta === 'datos/solicitudes.json') alPush(leerJSON('datos/perfil.json'));
      return [f ? 200 : 201, { content: { path: ruta, sha } }];
    }
  }
  if (m === 'GET' && u.pathname === `${base}/actions/secrets/public-key`) return [200, { key_id: 'clave-1', key: clavePublica }];
  if (m === 'GET' && u.pathname === `${base}/actions/secrets`) {
    const lista = [...secretos].map(([name, s]) => ({ name, created_at: s.created_at, updated_at: s.updated_at }));
    return [200, { total_count: lista.length, secrets: lista }];
  }
  if (m === 'PUT' && u.pathname.startsWith(`${base}/actions/secrets/`)) {
    if (cuerpo.key_id !== 'clave-1') return [422, { message: 'bad key' }];
    const nombre = decodeURIComponent(u.pathname.split('/').pop());
    const t = horaGitHub();
    secretos.set(nombre, { valor: cuerpo.encrypted_value, created_at: secretos.get(nombre)?.created_at || t, updated_at: t });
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

// ---------------------------------------------------------------- estado inicial: cuenta comprobada ayer, todo «ok»

const ayer = (ms) => new Date(Date.now() - 26 * 3600e3 + ms).toISOString();
const T0 = ayer(0);
secretos.set('AULARIO_USUARIO', { valor: sellarAqui('lucia'), created_at: ayer(-5000).replace(/\.\d{3}Z$/, 'Z'), updated_at: ayer(-5000).replace(/\.\d{3}Z$/, 'Z') });
secretos.set('AULARIO_CONTRASENA', { valor: sellarAqui('buena'), created_at: ayer(-4000).replace(/\.\d{3}Z$/, 'Z'), updated_at: ayer(-4000).replace(/\.\d{3}Z$/, 'Z') });
ponerJSON('datos/perfil.json', { version: 1, nombre: 'Lucía', comprobar: T0 });
ponerJSON('datos/solicitudes.json', { version: 1, solicitudes: [], anular: [] });
{
  const run = nuevaEjecucion('push');
  await pasadaBot({ evento: 'push', comprobarAntes: T0 });
  acabar(run, 'success');
  Object.assign(run, { created_at: ayer(1000).replace(/\.\d{3}Z$/, 'Z'), run_started_at: ayer(1000).replace(/\.\d{3}Z$/, 'Z'), updated_at: ayer(60000).replace(/\.\d{3}Z$/, 'Z') });
}
const est0 = leerJSON('datos/estado.json');
comprobar(est0.credenciales?.estado === 'ok' && est0.credenciales?.peticion === T0, `estado inicial: cuenta «ok» (${JSON.stringify(est0.credenciales)})`);
variables.set('HORAS_BOT', P.calcularHorasBot({ solicitudes: [], anular: [], estado: est0, perfil: P.normalizarPerfil(leerJSON('datos/perfil.json')), ahora: new Date() }));

// ---------------------------------------------------------------- Chrome por tubería, con el reloj del móvil adelantado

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
const pendientesCdp = new Map();
const oyentes = [];
let resto = '';
chrome.stdio[4].on('data', (trozo) => {
  resto += trozo.toString('utf8');
  let i;
  while ((i = resto.indexOf('\0')) >= 0) {
    const msg = JSON.parse(resto.slice(0, i));
    resto = resto.slice(i + 1);
    if (msg.id && pendientesCdp.has(msg.id)) {
      const { ok, ko } = pendientesCdp.get(msg.id);
      pendientesCdp.delete(msg.id);
      msg.error ? ko(new Error(`${msg.error.message}`)) : ok(msg.result);
    } else if (msg.method) for (const f of oyentes) f(msg);
  }
});
const cdp = (method, params = {}, sessionId) =>
  new Promise((ok, ko) => {
    const id = ++nMsg;
    pendientesCdp.set(id, { ok, ko });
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
// El reloj del móvil: Date (new Date() y Date.now()) va DESFASE_MS por delante. window.__adelantar(ms) lo mueve más
// (solo para acabar antes el sondeo de 4 min). Y apunta todos los avisos (toasts).
await S('Page.addScriptToEvaluateOnNewDocument', {
  source: `(() => {
    const D = Date;
    let desfase = ${JSON.stringify(DESFASE_MS)};
    window.__adelantar = (ms) => { desfase += ms; return desfase; };
    function Movil(...a) {
      if (!new.target) return new D(D.now() + desfase).toString();
      return a.length ? new D(...a) : new D(D.now() + desfase);
    }
    Movil.prototype = D.prototype;
    Movil.now = () => D.now() + desfase;
    Movil.parse = D.parse;
    Movil.UTC = D.UTC;
    window.Date = Movil;
  })();
  window.__toasts = []; document.addEventListener('DOMContentLoaded', () => { const el = document.getElementById('toast'); new MutationObserver(() => { if (el.className.includes('visible')) { const t = el.textContent; if (window.__toasts.at(-1) !== t) window.__toasts.push(t); } }).observe(el, { attributes: true, childList: true, characterData: true, subtree: true }); });`,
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
const pulsar = (selector, texto) =>
  evaluar(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.includes(${JSON.stringify(texto)}) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const escribir = (etiqueta, valor) =>
  evaluar(`(() => { const l = [...document.querySelectorAll('label.campo')].find((x) => x.textContent.includes(${JSON.stringify(etiqueta)})); const i = l?.querySelector('input'); if (!i) return false; i.focus(); i.value = ${JSON.stringify(valor)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur(); return true; })()`);
const textoApp = () => evaluar("document.getElementById('app').innerText");
const enApp = (t) => `document.getElementById('app').innerText.includes(${JSON.stringify(t)})`;
const toasts = () => evaluar('window.__toasts.slice()');
const botonComprobarAhora = () => evaluar("(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Comprobar ahora'); return b ? { visible: true, activo: !b.disabled } : { visible: false, activo: false }; })()");
const enCredenciales = `(!!document.querySelector('main h1') && document.querySelector('main h1').textContent === 'Tu cuenta del Aulario')`;

// ---------------------------------------------------------------- recorrido

try {
  const enlace = Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: REPO, t: TOKEN, n: 'Lucía' })).toString('base64url');
  await S('Page.navigate', { url: `${URL_APP}#acceso=${enlace}` });
  await hasta(enApp('1 · ¿Qué días?'), 'abre la app con la cuenta ya comprobada', 30000);
  const desfaseVisto = await evaluar('Date.now()') - Date.now();
  comprobar(Math.abs(desfaseVisto - DESFASE_MS) < 1500, `el reloj de la página va ${Math.round(desfaseVisto / 100) / 10} s por delante (pedido: ${DESFASE_MS / 1000} s)`);
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(enApp('Comprobada'), 'Ajustes dice «Comprobada»');
  // Que la app haya visto ya las ejecuciones de antes (como al abrirla)
  await esperar(1000);

  const antesComprobar = leerJSON('datos/perfil.json').comprobar;
  const nAntes = ejecuciones.length;
  if (ESCENARIO === 'guardar') {
    comprobar(await pulsar('button', 'Cambiar usuario o contraseña'), 'pulsa «Cambiar usuario o contraseña»');
    await hasta(enCredenciales, 'pantalla «Tu cuenta del Aulario»');
    comprobar(await escribir('Usuario del Aulario', 'lucia'), 'escribe el usuario');
    comprobar(await escribir('Contraseña', 'buena'), 'escribe la contraseña');
    modoPush = 'falla';
    comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar» (la ejecución push fallará en GitHub)');
  } else {
    modoPush = 'falla';
    comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora» (la ejecución push fallará en GitHub)');
  }
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > antesComprobar, 'se guarda perfil.comprobar nuevo');
  const marca = leerJSON('datos/perfil.json').comprobar;
  await hastaNodo(() => ejecuciones.length > nAntes && ejecuciones[0].status === 'completed', 'la ejecución push nueva acaba (failure)', 20000);
  modoPush = 'normal';
  const run = ejecuciones[0];
  console.log(`   marca (reloj del móvil) = ${marca}; ejecución ${run.id}: created_at = ${run.created_at}, updated_at = ${run.updated_at}, ${run.conclusion}`);
  console.log(`   created_at − marca = ${(Date.parse(run.created_at) - Date.parse(marca)) / 1000} s (la app solo la cuenta si es ≥ −5 s)`);

  // ¿Lo dice? (el sondeo mira cada 6 s)
  const aviso = await hasta("window.__toasts.some((t) => t.includes('falló la ejecución en GitHub'))", 'avisa «falló la ejecución en GitHub»', 25000, { informar: false });
  const pantalla1 = (await textoApp()).split('\n').filter((l) => /No se pudo comprobar|Comprobando/.test(l));
  console.log(`   ~25 s después: aviso de fallo = ${aviso}; en pantalla: ${JSON.stringify(pantalla1)}`);
  if (!aviso) {
    // Se acaba el sondeo de 4 min adelantando el reloj del móvil 4,5 min (muy lejos de las 2 h del «fallida» por tiempo)
    await evaluar('window.__adelantar(270000)');
    await hasta("window.__toasts.some((t) => /aún no ha (respondido|terminado)/.test(t))", 'acaba el sondeo (4 min) sin respuesta', 20000);
  }
  await esperar(1500);
  // A Ajustes (si estaba en la pantalla de la cuenta, «Ahora no» o la pestaña)
  if (await evaluar(enCredenciales)) await pulsar('button', 'Ahora no');
  await pulsar('.pestanas button', 'Ajustes');
  await esperar(1000);
  const lineas = (await textoApp()).split('\n').filter((l) => /No se pudo comprobar|Comprobando|Ya hay una comprobación|Comprobada/.test(l));
  const b = await botonComprobarAhora();
  const ts = await toasts();
  console.log(`   Ajustes: ${JSON.stringify(lineas)}; «Comprobar ahora» ${JSON.stringify(b)}`);
  console.log(`   avisos: ${JSON.stringify(ts)}`);
  comprobar(aviso, 'la app dice que la ejecución falló en GitHub');
  comprobar(!lineas.some((l) => /Comprobando la cuenta nueva|Ya hay una comprobación pedida/.test(l)), 'Ajustes no se queda en «Comprobando…» / «Ya hay una comprobación pedida»');
  comprobar(b.visible && b.activo, '«Comprobar ahora» se puede volver a pulsar');
  comprobar(!ts.some((t) => /No hace falta repetirlo/.test(t)), 'no dice «No hace falta repetirlo» con la ejecución ya fallida');

  // Y tras recargar la app (ya no sabe qué ejecuciones había al pedirla)
  await S('Page.reload');
  await hasta("!!document.querySelector('.pestanas button') && !document.body.innerText.includes('Cargando')", 'recarga la app');
  if (await evaluar(enCredenciales)) await pulsar('button', 'Ahora no');
  await pulsar('.pestanas button', 'Ajustes');
  await esperar(1500);
  const lineasR = (await textoApp()).split('\n').filter((l) => /No se pudo comprobar|Comprobando|Ya hay una comprobación|Comprobada/.test(l));
  const bR = await botonComprobarAhora();
  console.log(`   tras recargar, Ajustes: ${JSON.stringify(lineasR)}; «Comprobar ahora» ${JSON.stringify(bR)}`);
  comprobar(lineasR.some((l) => l.includes('falló la ejecución en GitHub')) && bR.activo, 'tras recargar: dice que falló en GitHub y deja «Comprobar ahora»');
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
