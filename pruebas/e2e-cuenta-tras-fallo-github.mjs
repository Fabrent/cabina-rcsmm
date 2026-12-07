#!/usr/bin/env node
// Ronda 9: «Cambiar usuario o contraseña» → «Guardar y comprobar» → la ejecución push de
// GitHub falla antes de llegar al bot (no escribe estado.json) → más tarde una pasada PROGRAMADA (la repesca, con
// COMPROBAR_ANTES = perfil.comprobar del commit y HORAS_BOT) la contesta «ok». ¿Qué enseña la app que sigue abierta?
//   E2E_SIN_SANDBOX=1 node pruebas/e2e-cuenta-tras-fallo-github.mjs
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
const CAPTURAS = process.env.CAPTURAS || '/tmp/ver9v-5-capturas';
const OWNER = 'pareja-ejemplo';
const REPO = 'cabina-datos-prueba';
const TOKEN = ['github', 'pat', 'VERIF05'.repeat(7)].join('_'); // falso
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

// ---------------------------------------------------------------- GitHub falso

await sodium.ready;
const par = sodium.crypto_box_keypair();
const clavePublica = sodium.to_base64(par.publicKey, sodium.base64_variants.ORIGINAL);
const sellarAqui = (t) => sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(t), par.publicKey), sodium.base64_variants.ORIGINAL);
const abrirSecreto = (n) => (secretos.has(n) ? sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(secretos.get(n), sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey)) : '');
const archivos = new Map([['.github/workflows/reservar.yml', { contenido: 'name: Reservar cabinas\n', sha: 'w0' }]]);
const secretos = new Map();
const fechasSecretos = new Map();
const alSegundo = (t = Date.now()) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
const variables = new Map();
const ejecuciones = [];
let nSha = 1;
let nRun = 0;
let modoPush = 'normal'; // 'normal' | 'falla' (la ejecución acaba en «failure» sin llegar al bot: no escribe estado.json)
const leerJSON = (ruta) => JSON.parse(archivos.get(ruta)?.contenido || '{}');
const ponerJSON = (ruta, o) => archivos.set(ruta, { contenido: JSON.stringify(o, null, 2), sha: `s${nSha++}` });

const aul = await aularioFalso({ ahora: () => new Date() });

/** Una pasada del bot de verdad con los datos y secretos de ahora (como el job «Reservar» de reservar.yml). */
async function pasadaBot({ evento, comprobarAntes = null, horasBot = null }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ver9v5-bot-'));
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
  const t = new Date().toISOString();
  const run = { id: ++nRun, status: 'queued', event, name: 'Reservar cabinas', created_at: t, updated_at: t };
  ejecuciones.unshift(run);
  return run;
}
const acabar = (run, conclusion) => Object.assign(run, { status: 'completed', conclusion, updated_at: new Date().toISOString() });

let cola = Promise.resolve();
function alPush(perfilDelCommit) {
  const run = nuevaEjecucion('push');
  if (modoPush === 'falla') {
    // p. ej. «Comprobar que este repositorio es privado» no obtuvo respuesta de la API → exit 1, antes de «Reservar»
    setTimeout(() => acabar(run, 'failure'), 800);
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
      const contenido = Buffer.from(cuerpo.content, 'base64').toString('utf8');
      archivos.set(ruta, { contenido, sha });
      if (ruta === 'datos/perfil.json' || ruta === 'datos/solicitudes.json') alPush(leerJSON('datos/perfil.json'));
      return [f ? 200 : 201, { content: { path: ruta, sha } }];
    }
  }
  if (m === 'GET' && u.pathname === `${base}/actions/secrets/public-key`) return [200, { key_id: 'clave-1', key: clavePublica }];
  // (como la API de verdad: cuándo se guardó cada secreto, al segundo)
  if (m === 'GET' && u.pathname === `${base}/actions/secrets`) return [200, { total_count: secretos.size, secrets: [...secretos.keys()].map((name) => ({ name, created_at: fechasSecretos.get(name), updated_at: fechasSecretos.get(name) })) }];
  if (m === 'PUT' && u.pathname.startsWith(`${base}/actions/secrets/`)) {
    if (cuerpo.key_id !== 'clave-1') return [422, { message: 'bad key' }];
    secretos.set(decodeURIComponent(u.pathname.split('/').pop()), cuerpo.encrypted_value);
    fechasSecretos.set(decodeURIComponent(u.pathname.split('/').pop()), alSegundo());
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

// ---------------------------------------------------------------- estado inicial: cuenta ya comprobada por el bot

const T0 = new Date(Date.now() - 26 * 3600e3).toISOString(); // se guardó y comprobó ayer
secretos.set('AULARIO_USUARIO', sellarAqui('lucia'));
secretos.set('AULARIO_CONTRASENA', sellarAqui('buena'));
for (const n of secretos.keys()) fechasSecretos.set(n, alSegundo(Date.now() - 26 * 3600e3));
ponerJSON('datos/perfil.json', { version: 1, nombre: 'Lucía', comprobar: T0 });
ponerJSON('datos/solicitudes.json', { version: 1, solicitudes: [], anular: [] });
{
  const run = nuevaEjecucion('push');
  Object.assign(run, { created_at: T0, updated_at: T0 });
  await pasadaBot({ evento: 'push', comprobarAntes: T0 });
  acabar(run, 'success');
  run.updated_at = new Date(Date.parse(T0) + 60e3).toISOString();
}
const est0 = leerJSON('datos/estado.json');
comprobar(est0.credenciales?.estado === 'ok' && est0.credenciales?.peticion === T0, `estado inicial: cuenta comprobada por el bot (${JSON.stringify(est0.credenciales)})`);
variables.set('HORAS_BOT', P.calcularHorasBot({ solicitudes: [], anular: [], estado: est0, perfil: P.normalizarPerfil(leerJSON('datos/perfil.json')), ahora: new Date() }));

// ---------------------------------------------------------------- Chrome por tubería

const servidor = crearServidor();
await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
const URL_APP = `http://127.0.0.1:${servidor.address().port}/`;
const perfilChrome = await mkdtemp(path.join(tmpdir(), 'ver9v5-chrome-'));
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
// Antes de que cargue la app: apunta todos los avisos (toasts) que se enseñen
await S('Page.addScriptToEvaluateOnNewDocument', {
  source: `window.__toasts = []; window.__nFallo = 0; document.addEventListener('DOMContentLoaded', () => { const el = document.getElementById('toast'); new MutationObserver((ms) => { if (ms.some((m) => m.type === 'childList') && el.textContent.includes('No se pudo comprobar tu cuenta')) window.__nFallo++; if (el.className.includes('visible')) { const t = el.textContent; if (window.__toasts.at(-1) !== t) window.__toasts.push(t); } }).observe(el, { attributes: true, childList: true, characterData: true, subtree: true }); });`,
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
const enCredenciales = `(!!document.querySelector('main h1') && document.querySelector('main h1').textContent === 'Tu cuenta del Aulario' && [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Guardar y comprobar'))`;
await mkdir(CAPTURAS, { recursive: true });
const captura = async (nombre) => {
  const { data } = await S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(CAPTURAS, `${nombre}.png`), Buffer.from(data, 'base64'));
};

// ---------------------------------------------------------------- recorrido

try {
  const enlace = Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: REPO, t: TOKEN, n: 'Lucía' })).toString('base64url');
  await S('Page.navigate', { url: `${URL_APP}#acceso=${enlace}` });
  await hasta(`${enApp('1 · ¿Qué días?')}`, 'abre la app con la cuenta ya comprobada (pantalla de reservar)', 30000);
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(enApp('Comprobada'), 'Ajustes dice «Comprobada»');

  // 1) Ajustes → «Cambiar usuario o contraseña» → escribe → «Guardar y comprobar»; la ejecución push falla en GitHub
  comprobar(await pulsar('button', 'Cambiar usuario o contraseña'), 'pulsa «Cambiar usuario o contraseña»');
  await hasta(enCredenciales, 'pantalla «Tu cuenta del Aulario»');
  comprobar(await escribir('Usuario del Aulario', 'lucia'), 'escribe el usuario');
  comprobar(await escribir('Contraseña', 'buena'), 'escribe la contraseña');
  modoPush = 'falla';
  const antesComprobar = leerJSON('datos/perfil.json').comprobar;
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar» (la ejecución push fallará en GitHub)');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > antesComprobar, 'guarda perfil.comprobar nuevo');
  const marca = leerJSON('datos/perfil.json').comprobar;
  const avisoFallo = await hasta("window.__toasts.some((t) => t.includes('falló la ejecución en GitHub'))", 'aviso «falló la ejecución en GitHub»', 20000, { informar: false });
  if (!avisoFallo) {
    // (app de r8: no detecta el fallo de GitHub; su sondeo sigue 4 min → se adelanta el reloj del sondeo para acabarlo)
    console.log('   (sin aviso de fallo de GitHub: app sin ejecucionFallidaTras; se acaba el sondeo adelantando Date.now)');
    await evaluar('(() => { const real = Date.now; Date.now = () => real() + 5 * 60e3; return true; })()');
    await hasta("window.__toasts.some((t) => t.includes('aún no ha respondido'))", 'acaba el sondeo de 4 min', 20000);
  }
  modoPush = 'normal';
  await esperar(1500);
  // Al volver a la app (se relee todo) no lo repite: ya lo dijo
  for (let i = 0; i < 2; i++) {
    await evaluar("document.dispatchEvent(new Event('visibilitychange')), true");
    await esperar(2500);
  }
  const nFallo = await evaluar('window.__nFallo');
  comprobar(nFallo === 1, `el fallo se avisa una sola vez (${nFallo})`);
  const tras1 = await textoApp();
  console.log(`   tras el fallo: en la pantalla de la cuenta = ${await evaluar(enCredenciales)}; alerta = ${JSON.stringify(tras1.split('\n').find((l) => /No se pudo|Comprobando/.test(l)) || '')}`);
  await captura('a-tras-fallo-github');

  // 2) La persona sale de la app sin tocar nada. La app ha publicado HORAS_BOT con las repescas (la cuenta sigue pedida)
  const hb = variables.get('HORAS_BOT') || '';
  const repescasUTC = P.HORAS_REINTENTO.map((r) => P.instanteMadrid(P.fechaMadrid(new Date()), r).getUTCHours());
  comprobar(repescasUTC.every((hUTC) => hb.includes(`|${P.cronDeHora(hUTC)}|`)), `HORAS_BOT incluye las repescas 08:52/14:52/20:52 (${hb})`);

  // 3) Llega la repesca programada: COMPROBAR_ANTES = perfil.comprobar del último commit (la marca), HORAS_BOT de ahora
  const run = nuevaEjecucion('schedule');
  run.status = 'in_progress';
  await pasadaBot({ evento: 'schedule', comprobarAntes: leerJSON('datos/perfil.json').comprobar, horasBot: hb });
  acabar(run, 'success');
  const cred = leerJSON('datos/estado.json').credenciales;
  comprobar(cred?.estado === 'ok' && cred?.peticion === marca, `la repesca contesta «ok» a la cuenta guardada (${JSON.stringify(cred)})`);

  // 4a) Con la app abierta: su refresco de cada minuto ve la ejecución nueva y relee (sin eventos simulados)
  const vioRefresco = await hasta(`!${enApp('No se pudo comprobar')} && !${enApp('Comprobando')}`, 'la app se entera de la respuesta con su refresco de cada minuto', 75000);
  await esperar(1500);
  const t4a = await textoApp();
  const ts4a = await toasts();
  console.log(`   refresco de cada minuto (${vioRefresco ? 'visto' : 'no visto'}): toasts = ${JSON.stringify(ts4a)}`);
  console.log(`   pantalla: ${JSON.stringify(t4a.slice(0, 260))}`);
  await captura('b-tras-respuesta-ok-refresco');
  const listo4a = ts4a.some((t) => t.includes('¡Listo'));
  const formulario4a = await evaluar(enCredenciales);

  // 4b) Y al «volver a la app» (visibilitychange → recargar)
  await evaluar("document.dispatchEvent(new Event('visibilitychange')), true");
  await esperar(3000);
  const ts4b = await toasts();
  const formulario4b = await evaluar(enCredenciales);
  const t4b = await textoApp();
  const avisos4b = t4b.split('\n').filter((l) => /No se pudo|Comprobando|rechaza|Comprobada/.test(l));
  await captura('c-tras-volver');
  console.log(`   tras volver: en la pantalla de la cuenta = ${formulario4b}; avisos en pantalla = ${JSON.stringify(avisos4b)}; toasts = ${JSON.stringify(ts4b)}`);

  comprobar(listo4a || ts4b.some((t) => t.includes('¡Listo')), 'con la cuenta ya comprobada «ok», dice «¡Listo…!»');
  comprobar(!formulario4a && !formulario4b, 'con la cuenta ya comprobada «ok», no se queda en el formulario de usuario y contraseña');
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
