#!/usr/bin/env node
// Ronda 10 (hallazgo 4): el reloj del móvil y «Guardar y comprobar», con la app de verdad en Chrome sin ventana:
// el reloj de la página (el «móvil») va DESFASE_MOVIL_MS por detrás del de GitHub (el de este proceso, con el que el
// GitHub falso fecha los secretos, al segundo). Recorrido S1:
//   1) Alta con la contraseña buena → «ok» (X).
//   2) «Cambiar usuario o contraseña» → contraseña mal escrita → «Guardar y comprobar» (A). Su pasada push no tiene
//      respuesta del Aulario (saturado) → la app: «No se pudo comprobar tu cuenta…», «Comprobar ahora» activo.
//   3) Arranca una pasada programada P2 (sus secretos: la mal escrita; COMPROBAR_ANTES = A) y espera una apertura.
//   4) Mientras espera, «Comprobar ahora» (W): su push queda en cola detrás de P2.
//   5) P2 se despierta («Releer los datos» → ve W) y hace lo suyo; luego la push de W.
// Lo correcto: UN solo login con la contraseña mal escrita y un solo aviso. (Con DESFASE_MOVIL_MS=0 es el control.)
//   E2E_SIN_SANDBOX=1 node pruebas/e2e-guardar-y-comprobar-reloj-movil.mjs            (móvil 2 s por detrás)
//   E2E_SIN_SANDBOX=1 DESFASE_MOVIL_MS=0 node pruebas/e2e-guardar-y-comprobar-reloj-movil.mjs   (control)
// Nada sale a internet: api.github.com se contesta aquí (CDP Fetch), el Aulario falso y la app escuchan en 127.0.0.1.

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
const REPO = 'cabina-datos-prueba';
const TOKEN = ['github', 'pat', 'VERIFC4'.repeat(7)].join('_'); // falso
const DESFASE = Number(process.env.DESFASE_MOVIL_MS ?? 2000); // ms que el móvil va por DETRÁS de GitHub
const AVISO_RECHAZO = '⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.';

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
  return cond;
};
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- GitHub falso (su reloj: el de este proceso)

await sodium.ready;
const par = sodium.crypto_box_keypair();
const clavePublica = sodium.to_base64(par.publicKey, sodium.base64_variants.ORIGINAL);
const archivos = new Map([['.github/workflows/reservar.yml', { contenido: 'name: Reservar cabinas\n', sha: 'w0' }]]);
const secretos = new Map();
const fechasSecretos = new Map();
const variables = new Map();
const ejecuciones = [];
let nSha = 1;
let cola = Promise.resolve();
let botRetenido = false;
const retenidas = [];
let aularioSaturado = false; // la próxima pasada push no tiene respuesta del Aulario
const abrirSecreto = (n) => (secretos.has(n) ? sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(secretos.get(n), sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey)) : '');
const leerJSON = (ruta) => JSON.parse(archivos.get(ruta)?.contenido || '{}');
const ponerJSON = (ruta, o) => archivos.set(ruta, { contenido: JSON.stringify(o), sha: `s${nSha++}` });

const aul = await aularioFalso({ ahora: () => new Date(), usuario: 'lucia', contrasena: 'buena' });
const avisos = [];
const sinRespuesta = async () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};
const deprisa = async () => {}; // los reintentos del cliente, sin esperar de verdad

/** Una ejecución del workflow con sus secretos y su COMPROBAR_ANTES (fijados al arrancar), sobre los datos de ahora. */
async function correrBot({ evento, usuario, contrasena, comprobarAntes, saturado = false }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-e2e-bot-'));
  try {
    const datos = path.join(dir, 'datos');
    await mkdir(datos);
    for (const [ruta, f] of archivos) if (ruta.startsWith('datos/')) await writeFile(path.join(dir, ruta), f.contenido);
    await ejecutar({
      datos,
      evento,
      usuario,
      contrasena,
      comprobarAntes,
      dormir: deprisa,
      cliente: new Aulario({ base: aul.base, dormir: deprisa, ...(saturado ? { fetchImpl: sinRespuesta } : {}) }),
      notificar: async (_tema, m) => avisos.push(...m),
      log: () => {},
    });
    archivos.set('datos/estado.json', { contenido: await readFile(path.join(datos, 'estado.json'), 'utf8'), sha: `s${nSha++}` });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function lanzarBot(motivo) {
  // Lo que fija GitHub al crear la ejecución (el commit) y al arrancar el job (los secretos)
  const comprobarAntes = P.normalizarPerfil(leerJSON('datos/perfil.json')).comprobar || '';
  const saturado = aularioSaturado;
  aularioSaturado = false;
  const run = { id: ejecuciones.length + 1, status: 'queued', event: 'push', name: motivo, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  ejecuciones.unshift(run);
  const trabajo = async () => {
    run.status = 'in_progress';
    try {
      await correrBot({ evento: 'push', usuario: abrirSecreto('AULARIO_USUARIO'), contrasena: abrirSecreto('AULARIO_CONTRASENA'), comprobarAntes, saturado });
    } finally {
      Object.assign(run, { status: 'completed', conclusion: 'success', updated_at: new Date().toISOString() });
    }
  };
  if (botRetenido) retenidas.push(trabajo);
  else cola = cola.then(trabajo);
}
function soltarBot() {
  botRetenido = false;
  for (const t of retenidas.splice(0)) cola = cola.then(t);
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
      if (ruta === 'datos/perfil.json' || ruta === 'datos/solicitudes.json') lanzarBot(cuerpo.message);
      return [f ? 200 : 201, { content: { path: ruta, sha } }];
    }
  }
  if (m === 'GET' && u.pathname === `${base}/actions/secrets/public-key`) return [200, { key_id: 'clave-1', key: clavePublica }];
  if (m === 'GET' && u.pathname === `${base}/actions/secrets`) {
    return [200, { total_count: secretos.size, secrets: [...secretos.keys()].map((name) => ({ name, created_at: fechasSecretos.get(name), updated_at: fechasSecretos.get(name) })) }];
  }
  if (m === 'PUT' && u.pathname.startsWith(`${base}/actions/secrets/`)) {
    if (cuerpo.key_id !== 'clave-1') return [422, { message: 'bad key' }];
    const n = decodeURIComponent(u.pathname.split('/').pop());
    secretos.set(n, cuerpo.encrypted_value);
    fechasSecretos.set(n, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')); // reloj de GitHub, al segundo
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
  if (msg.method === 'Page.javascriptDialogOpening') S('Page.handleJavaScriptDialog', { accept: true });
});

await S('Page.enable');
await S('Runtime.enable');
await S('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
// El reloj del «móvil»: DESFASE ms por detrás del de GitHub (new Date() y Date.now(); el resto de Date igual)
await S('Page.addScriptToEvaluateOnNewDocument', {
  source: `(() => { const R = Date; const off = ${DESFASE}; class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() - off); } static now() { return R.now() - off; } } globalThis.Date = D; })();`,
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
  evaluar(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.includes(${JSON.stringify(texto)}) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const escribir = (etiqueta, valor) =>
  evaluar(`(() => { const l = [...document.querySelectorAll('label.campo')].find((x) => x.textContent.includes(${JSON.stringify(etiqueta)})); const i = l?.querySelector('input'); if (!i) return false; i.focus(); i.value = ${JSON.stringify(valor)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur(); return true; })()`);
const botonJS = (texto) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(texto)})`;
const toastTxt = () => evaluar("document.getElementById('toast')?.textContent || ''");
const logins = () => aul.st.llamadas['login.php'] ?? 0;

try {
  const enlace = Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: REPO, t: TOKEN, n: 'Lucía' })).toString('base64url');
  await S('Page.navigate', { url: `${URL_APP}#acceso=${enlace}` });
  await hasta("document.body.innerText.includes('Tu cuenta del Aulario')", 'entra con el enlace y pide la cuenta del Aulario');
  const d = await evaluar('Date.now()');
  console.log(`  reloj de la página: ${Date.now() - d} ms por detrás del de GitHub (pedido: ${DESFASE})`);

  // 1) Alta con la contraseña buena → «ok» (X)
  comprobar(await escribir('Usuario del Aulario', 'lucia'), 'escribe el usuario');
  comprobar(await escribir('Contraseña', 'buena'), 'escribe la contraseña buena');
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar»');
  await hasta('document.body.innerText.includes("1 · ¿Qué días?")', 'el bot comprueba la cuenta (ok)', 45000);
  await cola;
  const X = leerJSON('datos/perfil.json').comprobar;
  comprobar(leerJSON('datos/estado.json').credenciales?.estado === 'ok', `cuenta «ok» (X = ${X})`);
  const loginsBuena = logins();
  // Avisos al móvil (ntfy), como si se hubieran activado en Ajustes
  ponerJSON('datos/perfil.json', { ...leerJSON('datos/perfil.json'), avisos: { ntfy: 'cabina-prueba-e2e' } });
  await esperar(1200); // otro segundo en GitHub

  await S('Page.reload');
  await hasta("!!document.querySelector('.pestanas button') && !document.body.innerText.includes('Cargando')", 'recarga la app');

  // 2) «Cambiar usuario o contraseña» → la nueva, mal escrita → «Guardar y comprobar» (A). El Aulario no contesta a su pasada
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(`!!(${botonJS('Cambiar usuario o contraseña')})`, 'Ajustes con «Cambiar usuario o contraseña»');
  comprobar(await pulsar('button', 'Cambiar usuario o contraseña'), 'pulsa «Cambiar usuario o contraseña»');
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, 'pantalla de la cuenta');
  comprobar(await escribir('Usuario del Aulario', 'lucia'), 'escribe el usuario');
  comprobar(await escribir('Contraseña', 'mala'), 'escribe la contraseña nueva, mal escrita');
  aularioSaturado = true;
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'pulsa «Guardar y comprobar»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > X, 'pide la comprobación A');
  const A = leerJSON('datos/perfil.json').comprobar;
  const fechasA = Object.fromEntries(fechasSecretos);
  console.log(`  A = ${A} (reloj del móvil) · secretos updated_at = ${JSON.stringify(fechasA)} (reloj de GitHub)`);
  await cola;
  const estA = leerJSON('datos/estado.json');
  comprobar(estA.ultimaEjecucion?.peticion === A && !!estA.ultimaEjecucion?.fin && estA.credenciales?.peticion !== A, `la pasada de A acaba sin respuesta (${estA.ultimaEjecucion?.error})`);
  await hasta("document.getElementById('toast').textContent.includes('No se pudo comprobar tu cuenta')", 'la app dice «No se pudo comprobar tu cuenta…»', 30000);

  // 3) P2: pasada programada que arranca ahora (secretos: la mal escrita; COMPROBAR_ANTES = A) y espera una apertura
  const p2 = { usuario: abrirSecreto('AULARIO_USUARIO'), contrasena: abrirSecreto('AULARIO_CONTRASENA'), comprobarAntes: P.normalizarPerfil(leerJSON('datos/perfil.json')).comprobar };
  comprobar(p2.contrasena === 'mala' && p2.comprobarAntes === A, 'P2 tiene la contraseña mal escrita y COMPROBAR_ANTES = A');
  const runP2 = { id: 500, status: 'in_progress', event: 'schedule', name: 'Reservar cabinas', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  ejecuciones.unshift(runP2);
  botRetenido = true;

  // 4) Mientras P2 espera: «Ahora no» y, en Ajustes, «Comprobar ahora» (W)
  await hasta(`!!(${botonJS('Ahora no')})`, 'ofrece «Ahora no»');
  comprobar(await pulsar('button', 'Ahora no'), 'pulsa «Ahora no»');
  await hasta("!!document.querySelector('.pestanas button')", 'vuelve a la app');
  comprobar(await pulsar('.pestanas button', 'Ajustes'), 'abre Ajustes');
  await hasta(`(${botonJS('Comprobar ahora')})?.disabled === false`, '«Comprobar ahora» activo (la app lo sugiere)');
  comprobar(await pulsar('button', 'Comprobar ahora'), 'pulsa «Comprobar ahora»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > A, 'pide la comprobación W (su push queda en cola detrás de P2)');
  const pW = leerJSON('datos/perfil.json');
  const W = pW.comprobar;
  console.log(`  W = ${W} · soloComprobar = ${JSON.stringify(pW.soloComprobar ?? null)} · secretos = ${JSON.stringify(Object.fromEntries(fechasSecretos))}`);

  // 5) P2 se despierta: «Releer los datos» (ve W) y reserva/comprueba con SUS secretos; luego la push de W
  await esperar(500);
  await correrBot({ evento: 'schedule', ...p2 });
  Object.assign(runP2, { status: 'completed', conclusion: 'success', updated_at: new Date().toISOString() });
  const tras2 = leerJSON('datos/estado.json');
  const loginsP2 = logins() - loginsBuena;
  console.log(`  tras P2: credenciales = ${JSON.stringify({ estado: tras2.credenciales?.estado, peticion: tras2.credenciales?.peticion })} · logins con «mala» = ${loginsP2}`);
  await soltarBot();
  await cola;
  const fin = leerJSON('datos/estado.json');
  const loginsMala = logins() - loginsBuena;
  console.log(`  tras la push de W: credenciales = ${JSON.stringify({ estado: fin.credenciales?.estado, peticion: fin.credenciales?.peticion })} · resultado = ${fin.ultimaEjecucion?.resultado}`);
  console.log(`  logins con «mala» = ${loginsMala} · avisos = ${JSON.stringify(avisos)}`);
  await hasta(`!document.getElementById('app').innerText.includes('Comprobando')`, 'la app deja de decir «Comprobando…»', 30000);
  await esperar(7000);
  console.log(`  toast: «${await toastTxt()}»`);

  comprobar(loginsMala === 1, `un solo login con la contraseña mal escrita (hubo ${loginsMala})`);
  comprobar(avisos.filter((m) => m === AVISO_RECHAZO).length === 1, `un solo aviso de contraseña rechazada (hubo ${avisos.filter((m) => m === AVISO_RECHAZO).length})`);
  comprobar(fin.credenciales?.estado === 'error' && fin.credenciales?.peticion === W, 'W queda contestada con el rechazo');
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
