#!/usr/bin/env node
// Ronda 10 (hallazgo 5): un 2.º «Comprobar ahora» tras un fallo de GitHub, con la app de verdad en Chrome sin ventana:
//  1) La cuenta guardada (A, contraseña mal escrita) quedó sin contestar (el Aulario no respondió): «No se pudo comprobar».
//  2) Una repesca programada P2 (COMPROBAR_ANTES = A) ya leyó el perfil y entra; entretanto se pulsa «Comprobar ahora» (W,
//     soloComprobar {W, A}: caso n.º 3 de la ronda 9). P2: el Aulario rechaza la contraseña.
//  3) La ejecución push de W (en cola detrás de P2) falla en GitHub antes de «Reservar».
//  ¿Qué enseña la app (también al volver a abrirla)? ¿HORAS_BOT? ¿Y un 2.º «Comprobar ahora»?
//   E2E_SIN_SANDBOX=1 node pruebas/e2e-segundo-comprobar-ahora.mjs
// Todo local: GitHub falso aquí mismo (CDP Fetch), Aulario falso en 127.0.0.1, servidor de la app en 127.0.0.1.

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
const OWNER = 'pareja-ejemplo';
const REPO = 'cabina-datos-v5';
const TOKEN = ['github', 'pat', 'VERIFV5'.repeat(7)].join('_'); // falso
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
const alSegundo = (t = Date.now()) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

// ---------------------------------------------------------------- GitHub falso

await sodium.ready;
const par = sodium.crypto_box_keypair();
const clavePublica = sodium.to_base64(par.publicKey, sodium.base64_variants.ORIGINAL);
const sellarAqui = (t) => sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(t), par.publicKey), sodium.base64_variants.ORIGINAL);
const abrirSecreto = (n) => (secretos.has(n) ? sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(secretos.get(n).valor, sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey)) : '');
const archivos = new Map([['.github/workflows/reservar.yml', { contenido: 'name: Reservar cabinas\n', sha: 'w0' }]]);
const secretos = new Map(); // nombre → { valor, fecha } (fecha al segundo, como updated_at de la API)
const variables = new Map();
const ejecuciones = [];
let nSha = 1;
let nRun = 0;
const leerJSON = (ruta) => JSON.parse(archivos.get(ruta)?.contenido || '{}');
const ponerJSON = (ruta, o) => archivos.set(ruta, { contenido: JSON.stringify(o, null, 2), sha: `s${nSha++}` });

const aul = await aularioFalso({ ahora: () => new Date(), adelantoMin: 120 }); // lucia / «buena»
const logins = () => aul.st.llamadas['login.php'] ?? 0;
const ntfy = [];
const sinRespuesta = async () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};

/** Copia de datos/ como la deja «Descargar los datos» / «Releer los datos» (lo que hay ahora en la rama). */
async function copiaDatos() {
  const dir = await mkdtemp(path.join(tmpdir(), 'v5e2e-bot-'));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  for (const [ruta, f] of archivos) if (ruta.startsWith('datos/')) await writeFile(path.join(dir, ruta), f.contenido);
  return { dir, datos };
}
/** «Reservar» + «Guardar el estado» sobre esa copia (solo estado.json vuelve a la rama). */
async function reservarYGuardar(copia, { evento, comprobarAntes, horasBot = null, fetchImpl = fetch }) {
  try {
    await ejecutar({
      datos: copia.datos,
      evento,
      usuario: abrirSecreto('AULARIO_USUARIO'),
      contrasena: abrirSecreto('AULARIO_CONTRASENA'),
      cliente: new Aulario({ base: aul.base, fetchImpl }),
      notificar: async (_t, m) => ntfy.push(...m),
      log: () => {},
      comprobarAntes,
      horasBot,
    });
    archivos.set('datos/estado.json', { contenido: await readFile(path.join(copia.datos, 'estado.json'), 'utf8'), sha: `s${nSha++}` });
  } finally {
    await rm(copia.dir, { recursive: true, force: true });
  }
}

function nuevaEjecucion(event, creada = new Date().toISOString()) {
  const run = { id: 1000 + ++nRun, status: 'queued', event, name: 'Reservar cabinas', created_at: creada, updated_at: creada };
  ejecuciones.unshift(run);
  ejecuciones.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return run;
}
const acabar = (run, conclusion) => Object.assign(run, { status: 'completed', conclusion, updated_at: new Date().toISOString() });

// Ejecuciones push: 'normal' (el bot corre en cuanto acaba la de delante) | 'cola' (se quedan en cola; las mueve la prueba)
let modoPush = 'normal';
const enCola = [];
let cola = Promise.resolve();
function alPush() {
  const perfilDelCommit = leerJSON('datos/perfil.json'); // COMPROBAR_ANTES: el perfil del commit que la lanza
  const run = nuevaEjecucion('push');
  if (modoPush === 'cola') {
    enCola.push({ run, perfilDelCommit });
    return;
  }
  cola = cola.then(async () => {
    run.status = 'in_progress';
    try {
      await reservarYGuardar(await copiaDatos(), { evento: 'push', comprobarAntes: perfilDelCommit?.comprobar || '' });
      acabar(run, 'success');
    } catch {
      acabar(run, 'failure');
    }
  });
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
    return [200, { total_count: secretos.size, secrets: [...secretos].map(([name, s]) => ({ name, created_at: s.fecha, updated_at: s.fecha })) }];
  if (m === 'PUT' && u.pathname.startsWith(`${base}/actions/secrets/`)) {
    if (cuerpo.key_id !== 'clave-1') return [422, { message: 'bad key' }];
    secretos.set(decodeURIComponent(u.pathname.split('/').pop()), { valor: cuerpo.encrypted_value, fecha: alSegundo() });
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

// ---------------------------------------------------------------- historia previa (con el bot de verdad)

const ahora0 = Date.now();
const DIA = { id: 'v5e2e1', fecha: P.sumarDias(P.fechaMadrid(new Date(ahora0)), 12), desde: '10:00', hasta: '11:00', cabinas: [{ codigo: '102' }], alternativa: 'no' };
ponerJSON('datos/solicitudes.json', { version: 1, solicitudes: [DIA], anular: [] });
// Ayer: cuenta «buena» comprobada (X)
const X = new Date(ahora0 - 26 * 3600e3).toISOString();
secretos.set('AULARIO_USUARIO', { valor: sellarAqui('lucia'), fecha: alSegundo(Date.parse(X) - 2000) });
secretos.set('AULARIO_CONTRASENA', { valor: sellarAqui('buena'), fecha: alSegundo(Date.parse(X) - 2000) });
ponerJSON('datos/perfil.json', { version: 1, nombre: 'Lucía', comprobar: X, avisos: { ntfy: 'cabina-prueba-e2e' } });
{
  const run = nuevaEjecucion('push', X);
  await reservarYGuardar(await copiaDatos(), { evento: 'push', comprobarAntes: X });
  Object.assign(run, { status: 'completed', conclusion: 'success', updated_at: new Date(Date.parse(X) + 60e3).toISOString() });
}
// Hace 40 min: «Guardar y comprobar» con la contraseña mal escrita (secretos y luego perfil.comprobar = A); su pasada push
// no obtuvo respuesta del Aulario → A sin contestar
const guardados = ahora0 - 40 * 60e3;
secretos.set('AULARIO_USUARIO', { valor: sellarAqui('lucia'), fecha: alSegundo(guardados) });
secretos.set('AULARIO_CONTRASENA', { valor: sellarAqui('mala'), fecha: alSegundo(guardados) });
const A = new Date(guardados + 1300).toISOString();
// (lo que escribe «Guardar y comprobar»: su marca y la fecha de GitHub de esos secretos)
ponerJSON('datos/perfil.json', { ...leerJSON('datos/perfil.json'), comprobar: A, soloComprobar: null, secretosEn: new Date(Date.parse(alSegundo(guardados))).toISOString() });
{
  const run = nuevaEjecucion('push', new Date(guardados + 2000).toISOString());
  await reservarYGuardar(await copiaDatos(), { evento: 'push', comprobarAntes: A, fetchImpl: sinRespuesta });
  Object.assign(run, { status: 'completed', conclusion: 'success', updated_at: new Date(guardados + 120e3).toISOString() });
}
const est1 = leerJSON('datos/estado.json');
comprobar(est1.ultimaEjecucion?.peticion === A && !!est1.ultimaEjecucion?.fin && est1.credenciales?.peticion === X, `antes: A sin contestar (${est1.ultimaEjecucion?.error}); credenciales de X`);
variables.set('HORAS_BOT', P.calcularHorasBot({ solicitudes: [DIA], anular: [], estado: est1, perfil: P.normalizarPerfil(leerJSON('datos/perfil.json')), ahora: new Date() }));
console.log(`   HORAS_BOT antes = ${variables.get('HORAS_BOT')}; logins = ${logins()}`);

// ---------------------------------------------------------------- Chrome por tubería

const servidor = crearServidor();
await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
const URL_APP = `http://127.0.0.1:${servidor.address().port}/`;
const perfilChrome = await mkdtemp(path.join(tmpdir(), 'v5e2e-chrome-'));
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
const hasta = async (expr, texto, ms = 30000) => {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await evaluar(expr).catch(() => false)) return true;
    await esperar(250);
  }
  comprobar(false, `${texto} (tiempo agotado)`);
  return false;
};
const hastaNodo = async (cond, texto, ms = 20000) => {
  const fin = Date.now() + ms;
  while (Date.now() < fin && !cond()) await esperar(200);
  return comprobar(cond(), texto);
};
const pulsar = (selector, texto) =>
  evaluar(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.trim() === ${JSON.stringify(texto)} && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const textoApp = () => evaluar("document.getElementById('app').innerText");
const enApp = (t) => `document.getElementById('app').innerText.includes(${JSON.stringify(t)})`;
const barra = () => evaluar("document.querySelector('.bot')?.innerText || ''");
const toasts = () => evaluar('window.__toasts.slice()');
const botonActivo = (t) => evaluar(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(t)}); return b ? !b.disabled : null; })()`);
const lineasCuenta = async () => (await textoApp()).split('\n').filter((l) => /No se pudo comprobar|rechaz|no acepta|no la acepta|Comprobando|reintentará/i.test(l));

const enCredenciales = `(!!document.querySelector('main h1') && document.querySelector('main h1').textContent === 'Tu cuenta del Aulario' && [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Guardar y comprobar'))`;
const RE_RECHAZO = /rechaz|no acepta|no la acepta/i;

/** Qué enseña la app sobre la cuenta (pantalla de la cuenta si la pide, barra, Ajustes, botón) y si es coherente con
 *  HORAS_BOT. Devuelve si «Comprobar ahora» está activo en Ajustes. */
async function revisar(cuando) {
  await esperar(500);
  const formulario = await evaluar(enCredenciales);
  let lineasForm = [];
  if (formulario) {
    lineasForm = (await textoApp()).split('\n').filter((l) => /No se pudo comprobar|rechaz|no acepta|Comprobando|reintentará/i.test(l));
    console.log(`   ${cuando}: pide la cuenta («Tu cuenta del Aulario»): ${JSON.stringify(lineasForm)}`);
    comprobar(await pulsar('button', 'Ahora no'), `${cuando}: pulsa «Ahora no»`);
    await esperar(500);
  }
  comprobar(await pulsar('.pestanas button', 'Ajustes'), `${cuando}: abre Ajustes`);
  await hasta(enApp('Tu cuenta del Aulario'), `${cuando}: Ajustes`);
  await esperar(500);
  const b = await barra();
  const lineas = await lineasCuenta();
  const activo = await botonActivo('Comprobar ahora');
  const hb = variables.get('HORAS_BOT');
  console.log(`   ${cuando}: barra = ${JSON.stringify(b)}`);
  console.log(`   ${cuando}: Ajustes = ${JSON.stringify(lineas)}`);
  console.log(`   ${cuando}: «Comprobar ahora» activo = ${activo}; HORAS_BOT = ${hb}; próxima pasada = ${P.proximaPasada(hb)?.toISOString() ?? 'ninguna'}`);
  const promete = [b, ...lineas, ...lineasForm].some((l) => l.includes('reintentará'));
  comprobar(!(promete && P.proximaPasada(hb) == null), `${cuando}: no promete «El bot lo reintentará en su próxima pasada» sin próxima pasada (HORAS_BOT ${hb})`);
  comprobar([b, ...lineas, ...lineasForm].some((l) => RE_RECHAZO.test(l)), `${cuando}: dice que el Aulario rechaza la contraseña (lo que contestaría W)`);
  comprobar(activo === false, `${cuando}: «Comprobar ahora» desactivado (volvería a probar la contraseña rechazada)`);
  return activo;
}

// ---------------------------------------------------------------- recorrido

try {
  const enlace = Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: REPO, t: TOKEN, n: 'Lucía' })).toString('base64url');
  await S('Page.navigate', { url: `${URL_APP}#acceso=${enlace}` });
  await hasta("!!document.querySelector('.pestanas')", 'abre la app', 30000);
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(enApp('No se pudo comprobar tu cuenta'), 'Ajustes: «No se pudo comprobar tu cuenta» (A sin respuesta)');
  comprobar((await botonActivo('Comprobar ahora')) === true, '«Comprobar ahora» activo (precondición del caso n.º 3)');

  // 2) P2 (programada, creada hace 1 min) ya hizo «Releer los datos» con el perfil A y entra en el Aulario
  const p2 = nuevaEjecucion('schedule', new Date(Date.now() - 60e3).toISOString());
  p2.status = 'in_progress';
  const copiaP2 = await copiaDatos();
  // …y en ese momento se pulsa «Comprobar ahora» (W). Su ejecución push espera en cola (concurrency «reservas»)
  modoPush = 'cola';
  comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora» (W) mientras P2 entra');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > A, 'guarda W');
  const perfilW = leerJSON('datos/perfil.json');
  const W = perfilW.comprobar;
  comprobar(perfilW.soloComprobar?.marca === W && perfilW.soloComprobar?.antes === A, `W: soloComprobar = ${JSON.stringify(perfilW.soloComprobar)} (caso n.º 3)`);
  await hastaNodo(() => enCola.length === 1, 'la ejecución push de W, en cola');

  // P2 entra con «mala» (leyó A): rechazo → credenciales {error, A}; guarda su estado y acaba
  await reservarYGuardar(copiaP2, { evento: 'schedule', comprobarAntes: A, horasBot: variables.get('HORAS_BOT') });
  acabar(p2, 'success');
  const est2 = leerJSON('datos/estado.json');
  comprobar(est2.credenciales?.estado === 'error' && est2.credenciales?.peticion === A, `P2: el Aulario rechaza la contraseña (${JSON.stringify({ estado: est2.credenciales?.estado, peticion: est2.credenciales?.peticion === A ? 'A' : est2.credenciales?.peticion })})`);
  console.log(`   logins = ${logins()}; ntfy = ${JSON.stringify(ntfy)}`);

  // (el aviso que cierra el sondeo de «Comprobar ahora»: el primero después de «Pedido…»)
  const trasPedido = "window.__toasts.slice(window.__toasts.findIndex((t) => t.startsWith('Pedido')) + 1)";
  // Con el rechazo de A ya en estado.json, la respuesta a W ya se sabe (mismos secretos): la app lo dice en su siguiente
  // vuelta, sin esperar a la ejecución de W (aún en cola: podría ir detrás de una pasada que espera una apertura)
  await hasta(`window.__toasts.some((t) => t.startsWith('Pedido')) && ${trasPedido}.length > 0`, 'acaba el sondeo de W en cuanto se sabe el rechazo (la ejecución de W sigue en cola)', 20000);
  comprobar(RE_RECHAZO.test((await evaluar(trasPedido))[0] || '') && ejecuciones.every((r) => r.conclusion !== 'failure'), 'y su aviso es el rechazo (aún sin ninguna ejecución fallida)');

  // 3) Arranca la de W y falla en GitHub antes de «Reservar» (p. ej. «Comprobar que este repositorio es privado» sin respuesta)
  const { run: runW } = enCola.shift();
  runW.status = 'in_progress';
  await esperar(1500);
  acabar(runW, 'failure');
  modoPush = 'normal';
  await esperar(7000); // una vuelta más del sondeo de la app (cada 6 s), si aún siguiera
  const avisoFin = (await evaluar(trasPedido))[0] || '';
  console.log(`   toasts = ${JSON.stringify(await toasts())}`);
  comprobar(!(avisoFin.includes('reintentará') && P.proximaPasada(variables.get('HORAS_BOT')) == null), `el aviso al acabar no promete un reintento sin próxima pasada (${JSON.stringify(avisoFin)}; HORAS_BOT ${variables.get('HORAS_BOT')})`);
  await revisar('con la app abierta');

  // 4) Vuelve a abrir la app más tarde (de cero: sin nada en memoria)
  await S('Page.navigate', { url: URL_APP });
  await hasta(`!!document.querySelector('.pestanas') || ${enCredenciales}`, 'vuelve a abrir la app', 30000);
  await esperar(2500);
  const pantalla = await textoApp();
  console.log(`   al volver: pantalla de la cuenta = ${pantalla.includes('Guardar y comprobar')}; inicio = ${JSON.stringify((await lineasCuenta()).slice(0, 2))}`);
  const activo = await revisar('al volver a abrirla');

  // 5) Hace caso («también puedes pedirlo con «Comprobar ahora»»): W2
  const logins4 = logins();
  const ntfy4 = ntfy.length;
  if (activo) {
    comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora» otra vez (W2)');
    await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > W, 'guarda W2');
    const pW2 = leerJSON('datos/perfil.json');
    console.log(`   W2: soloComprobar = ${JSON.stringify({ marca: pW2.soloComprobar?.marca === pW2.comprobar ? 'W2' : pW2.soloComprobar?.marca, antes: pW2.soloComprobar?.antes === W ? 'W' : pW2.soloComprobar?.antes === A ? 'A' : pW2.soloComprobar?.antes })}`);
    await hastaNodo(() => ejecuciones[0].status === 'completed' && Date.parse(ejecuciones[0].created_at) >= Date.parse(pW2.comprobar) - 5e3, 'acaba la ejecución push de W2', 30000);
    await cola;
    await hasta("window.__toasts.some((t) => t.includes('no acepta') || t.includes('no aceptó') || t.includes('Comprobado'))", 'la app recibe la respuesta de W2', 40000);
  }
  const est5 = leerJSON('datos/estado.json');
  console.log(`   tras W2: credenciales = ${JSON.stringify({ estado: est5.credenciales?.estado })}; logins nuevos = ${logins() - logins4}; avisos nuevos = ${JSON.stringify(ntfy.slice(ntfy4))}`);
  comprobar(logins() - logins4 === 0, `no se vuelve a entrar en el Aulario con la contraseña rechazada (logins nuevos: ${logins() - logins4})`);
  comprobar(ntfy.length === 1, `un solo aviso «no acepta tu usuario o contraseña» (${ntfy.length})`);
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
