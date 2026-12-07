#!/usr/bin/env node
// Verificación H4 (ronda 11), de punta a punta: «Guardar y comprobar» guarda los dos secretos, pero GitHub falla justo
// después al dar la lista de secretos (GET /actions/secrets → 502). La app no pide la comprobación (sin la fecha de GitHub
// no puede escribir secretosEn) y avisa «…falta pedir que el bot los compruebe: escribe otra vez la contraseña y pulsa
// «Guardar y comprobar»». Lo que se mira es que lo que enseña la app después case con ese aviso:
//   (a) en el alta, el formulario (contraseña + «Guardar y comprobar») sigue en pantalla y el nombre escrito se guarda;
//   (b) en un cambio de contraseña, tras «Ahora no», Ajustes no dice «Comprobada» de una contraseña que nadie ha
//       comprobado, la pantalla principal lo dice con «Comprobar ahora», y ese «Comprobar ahora» prueba la contraseña
//       nueva una sola vez (y no vuelve a entrar con ella cuando el Aulario la rechaza).
// La app de verdad en Chrome sin ventana, tamaño móvil, con un GitHub falso y el bot de verdad contra el Aulario falso.
// Nada sale a internet: las llamadas a api.github.com se responden aquí mismo y el resto de nombres no resuelven.
//   node pruebas/e2e-guardar-sin-lista-secretos.mjs        (capturas en /tmp/cabina-e2e/)
//   Si Chrome se cuelga con «Failed to initialize sandbox»: E2E_SIN_SANDBOX=1 node pruebas/e2e-guardar-sin-lista-secretos.mjs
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
const CONTRASENA = 'buena'; // la que acepta el Aulario falso
const MAL = 'mal-escrita'; // la contraseña nueva, mal escrita (el Aulario la rechaza)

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
const fechasSecretos = new Map();
const variables = new Map();
const ejecuciones = [];
let nSha = 1;
let cola = Promise.resolve();
let fallarListaSecretos = 0; // las próximas N lecturas de la lista de secretos responden 502
let fallarPerfil = 0; // las próximas N escrituras de datos/perfil.json responden 502

const aul = await aularioFalso({ ahora: () => new Date(), usuario: USUARIO, contrasena: CONTRASENA });
const logins = () => aul.st.llamadas['login.php'] ?? 0;
const abrirSecreto = (n) => (secretos.has(n) ? sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(secretos.get(n), sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey)) : '');
const contrasenasProbadas = []; // la contraseña con la que arrancó cada pasada (los secretos se fijan al arrancar)

function lanzarBot(motivo) {
  const comprobarAntes = P.normalizarPerfil(JSON.parse(archivos.get('datos/perfil.json')?.contenido || '{}')).comprobar || '';
  const run = { id: ejecuciones.length + 1, status: 'queued', event: 'push', name: motivo, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  ejecuciones.unshift(run);
  const acabar = (conclusion) => Object.assign(run, { status: 'completed', conclusion, updated_at: new Date().toISOString() });
  const trabajo = async () => {
    run.status = 'in_progress';
    const dir = await mkdtemp(path.join(tmpdir(), 'cabina-e2e-bot-'));
    try {
      const datos = path.join(dir, 'datos');
      await mkdir(datos);
      for (const [ruta, f] of archivos) if (ruta.startsWith('datos/')) await writeFile(path.join(dir, ruta), f.contenido);
      const usuario = abrirSecreto('AULARIO_USUARIO');
      const contrasena = abrirSecreto('AULARIO_CONTRASENA');
      const antes = logins();
      await ejecutar({ datos, evento: 'push', usuario, contrasena, comprobarAntes, cliente: new Aulario({ base: aul.base }), notificar: async () => {}, log: () => {} });
      if (logins() > antes) contrasenasProbadas.push(contrasena);
      archivos.set('datos/estado.json', { contenido: await readFile(path.join(datos, 'estado.json'), 'utf8'), sha: `s${nSha++}` });
    } finally {
      await rm(dir, { recursive: true, force: true });
      acabar('success');
    }
  };
  cola = cola.then(trabajo);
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
    const nombre = decodeURIComponent(u.pathname.split('/').pop());
    secretos.set(nombre, cuerpo.encrypted_value);
    fechasSecretos.set(nombre, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')); // GitHub da la fecha al segundo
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
  if (msg.method === 'Page.javascriptDialogOpening') S('Page.handleJavaScriptDialog', { accept: true });
});

await S('Page.enable');
await S('Runtime.enable');
await S('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
// Todos los avisos (toasts) que enseña la app, en orden: uno nuevo tapa al anterior
await S('Page.addScriptToEvaluateOnNewDocument', {
  source: `window.__toasts = []; document.addEventListener('DOMContentLoaded', () => { const el = document.getElementById('toast'); if (el) new MutationObserver(() => el.textContent && window.__toasts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true }); });`,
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
  comprobar(cond(), texto);
  return cond();
};
const textoApp = () => evaluar("document.getElementById('app').innerText");
const pulsar = (selector, texto) =>
  evaluar(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.includes(${JSON.stringify(texto)}) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const escribir = (etiqueta, valor) =>
  evaluar(`(() => { const l = [...document.querySelectorAll('label.campo')].find((x) => x.textContent.includes(${JSON.stringify(etiqueta)})); const i = l?.querySelector('input'); if (!i) return false; i.focus(); i.value = ${JSON.stringify(valor)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur(); return true; })()`);
const campoJS = (etiqueta) => `[...document.querySelectorAll('label.campo')].find((x) => x.textContent.includes(${JSON.stringify(etiqueta)}))?.querySelector('input')`;
const botonJS = (texto) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(texto)})`;
const seccionJS = (titulo) => `[...document.querySelectorAll('section')].find((x) => x.querySelector('h2')?.textContent.includes(${JSON.stringify(titulo)}))`;
const toasts = () => evaluar('window.__toasts || []');
const hayToast = (t) => `(window.__toasts || []).some((x) => x.includes(${JSON.stringify(t)}))`;
await mkdir(CAPTURAS, { recursive: true });
const captura = async (nombre) => {
  const { data } = await S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(CAPTURAS, `${nombre}.png`), Buffer.from(data, 'base64'));
};
const leerJSON = (ruta) => JSON.parse(archivos.get(ruta)?.contenido || '{}');
const fechaGitHub = () => new Date(Math.max(...['AULARIO_USUARIO', 'AULARIO_CONTRASENA'].map((n) => Date.parse(fechasSecretos.get(n))))).toISOString();
const lineasCuenta = async () =>
  (await textoApp())
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /Comprobad|comprobado|comprobar|Comprobando|No se pudo|rechaz|acept|falta pedir/i.test(l));
const AVISO = 'falta pedir que el bot los compruebe';

try {
  // ------------------------------------------------------------ (a) alta: espacio recién conectado, sin estado ni secretos
  const enlace = Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: REPO, t: TOKEN, n: 'Lucía' })).toString('base64url');
  await S('Page.navigate', { url: `${URL_APP}#acceso=${enlace}` });
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, '(a) entra con el enlace y pide la cuenta del Aulario');
  comprobar(await escribir('Tu nombre', 'Marta'), '(a) escribe su nombre (Marta)');
  comprobar(await escribir('Usuario del Aulario', USUARIO), '(a) escribe el usuario');
  comprobar(await escribir('Contraseña', CONTRASENA), '(a) escribe la contraseña');
  const nA = ejecuciones.length;
  fallarListaSecretos = 1;
  comprobar(await pulsar('button', 'Guardar y comprobar'), '(a) pulsa «Guardar y comprobar» (GitHub falla al dar la lista de secretos)');
  await hasta(hayToast(AVISO), '(a) avisa: «…se guardaron, pero falta pedir que el bot los compruebe…»');
  await esperar(1500);
  comprobar(abrirSecreto('AULARIO_USUARIO') === USUARIO && abrirSecreto('AULARIO_CONTRASENA') === CONTRASENA, '(a) los dos secretos sí se guardaron');
  comprobar(!leerJSON('datos/perfil.json').comprobar && ejecuciones.length === nA, '(a) y no se pidió la comprobación (sin perfil.comprobar ni ejecución nueva)');
  const formA = await evaluar(`!!(${campoJS('Contraseña')}) && !!(${botonJS('Guardar y comprobar')})`);
  console.log(`   pantalla tras el aviso: ${JSON.stringify(await lineasCuenta())}`);
  await captura('h4-alta-tras-aviso');
  comprobar(formA, '(a) el aviso dice «escribe otra vez la contraseña y pulsa «Guardar y comprobar»»: sigue en pantalla el formulario (Contraseña + «Guardar y comprobar»)');
  if (formA) {
    comprobar(await escribir('Contraseña', CONTRASENA), '(a) hace lo que dice el aviso: escribe otra vez la contraseña');
    comprobar(await pulsar('button', 'Guardar y comprobar'), '(a) y pulsa «Guardar y comprobar»');
    await hastaNodo(() => !!leerJSON('datos/perfil.json').comprobar, '(a) esta vez pide la comprobación');
    comprobar(leerJSON('datos/perfil.json').secretosEn === fechaGitHub(), `(a) con la fecha que GitHub dio a los secretos (${leerJSON('datos/perfil.json').secretosEn})`);
  } else {
    // La única salida que se ve: «Comprobar ahora» (la cuenta sigue sin pedir; sin esto no se puede seguir con (b))
    comprobar(await pulsar('button', 'Comprobar ahora'), '(a) [sin formulario] pulsa el «Comprobar ahora» que sí está en pantalla');
    await hastaNodo(() => !!leerJSON('datos/perfil.json').comprobar, '(a) [sin formulario] «Comprobar ahora» pide la comprobación');
  }
  await esperarBot();
  await hastaNodo(() => leerJSON('datos/estado.json').credenciales?.estado === 'ok', '(a) el bot da la cuenta por buena', 30000);
  await hasta("document.body.innerText.includes('1 · ¿Qué días?')", '(a) la app pasa a la pantalla principal', 30000);
  comprobar(leerJSON('datos/perfil.json').nombre === 'Marta', `(a) el nombre que escribió se guarda (perfil.nombre = ${JSON.stringify(leerJSON('datos/perfil.json').nombre ?? null)})`);

  // ------------------------------------------------------------ (b) cambio de contraseña con la cuenta «ok»
  await esperar(1500);
  comprobar(await pulsar('.pestanas button', 'Ajustes'), '(b) abre Ajustes');
  await hasta(`(${seccionJS('Tu cuenta del Aulario')})?.innerText.includes('Comprobada')`, '(b) Ajustes: «Comprobada»');
  comprobar(await pulsar('button', 'Cambiar usuario o contraseña'), '(b) pulsa «Cambiar usuario o contraseña»');
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, '(b) pantalla de la cuenta');
  comprobar(await escribir('Usuario del Aulario', USUARIO), '(b) escribe el usuario');
  comprobar(await escribir('Contraseña', MAL), '(b) escribe una contraseña nueva (mal escrita)');
  await esperar(1100); // (GitHub da la fecha de los secretos al segundo)
  const X = leerJSON('datos/perfil.json').comprobar;
  const nB = ejecuciones.length;
  const loginsB = logins();
  fallarListaSecretos = 1;
  const nToasts = (await toasts()).length;
  comprobar(await pulsar('button', 'Guardar y comprobar'), '(b) pulsa «Guardar y comprobar» (GitHub falla al dar la lista de secretos)');
  await hasta(`(window.__toasts || []).slice(${nToasts}).some((x) => x.includes(${JSON.stringify(AVISO)}))`, '(b) avisa: «…falta pedir que el bot los compruebe…»');
  await esperar(1500);
  comprobar(abrirSecreto('AULARIO_CONTRASENA') === MAL, '(b) la contraseña nueva sí se guardó en GitHub');
  comprobar(leerJSON('datos/perfil.json').comprobar === X && ejecuciones.length === nB, '(b) y no se pidió la comprobación (perfil.comprobar igual, sin ejecución nueva)');
  comprobar(await evaluar(`!!(${campoJS('Contraseña')}) && !!(${botonJS('Guardar y comprobar')})`), '(b) sigue en la pantalla de la cuenta');
  comprobar(await pulsar('button', 'Ahora no'), '(b) pulsa «Ahora no»');
  await hasta("!!document.querySelector('.pestanas button')", '(b) vuelve a la app');
  // Pantalla principal: algo tiene que decir que la contraseña nueva está sin comprobar, con «Comprobar ahora»
  comprobar(await pulsar('.pestanas button', 'Reservar'), '(b) pestaña Reservar');
  await esperar(800);
  const principal = await lineasCuenta();
  console.log(`   pantalla principal tras «Ahora no»: ${JSON.stringify(principal)}`);
  await captura('h4-cambio-principal');
  comprobar(await evaluar(`!!(${botonJS('Comprobar ahora')})`), '(b) la pantalla principal avisa de la contraseña sin comprobar, con «Comprobar ahora»');
  comprobar(await pulsar('.pestanas button', 'Ajustes'), '(b) abre Ajustes');
  await esperar(800);
  const cuentaAjustes = (await evaluar(`(${seccionJS('Tu cuenta del Aulario')})?.innerText || ''`)).replace(/\s+/g, ' ').trim();
  console.log(`   Ajustes → «Tu cuenta del Aulario»: «${cuentaAjustes}»`);
  await captura('h4-cambio-ajustes');
  comprobar(!/Comprobada/.test(cuentaAjustes), '(b) Ajustes no dice «Comprobada» de una contraseña que nadie ha comprobado');
  comprobar(/falta pedir/.test(cuentaAjustes), '(b) Ajustes dice que falta pedir la comprobación');
  comprobar(await evaluar(`(${botonJS('Comprobar ahora')})?.disabled === false`), '(b) «Comprobar ahora» activo');
  comprobar(logins() === loginsB, '(b) hasta aquí nadie ha entrado en el Aulario con la contraseña nueva');

  // Al volver a abrir la app (de cero: sin nada en memoria, como otro móvil): lo dicen las fechas de GitHub (los secretos
  // de ahora son posteriores a perfil.secretosEn), no «Comprobada»
  await S('Page.navigate', { url: URL_APP });
  await hasta("!!document.querySelector('.pestanas button')", '(b) vuelve a abrir la app', 30000);
  await esperar(1500);
  comprobar(await pulsar('.pestanas button', 'Ajustes'), '(b) al volver: abre Ajustes');
  await esperar(800);
  const cuentaVuelta = (await evaluar(`(${seccionJS('Tu cuenta del Aulario')})?.innerText || ''`)).replace(/\s+/g, ' ').trim();
  console.log(`   al volver, Ajustes → «Tu cuenta del Aulario»: «${cuentaVuelta}»`);
  comprobar(!/Comprobada/.test(cuentaVuelta) && /falta pedir/.test(cuentaVuelta), '(b) al volver a abrirla, Ajustes sigue diciendo que falta pedir la comprobación (no «Comprobada»)');
  comprobar(await evaluar(`(${botonJS('Comprobar ahora')})?.disabled === false`), '(b) al volver: «Comprobar ahora» activo');

  // «Comprobar ahora»: la pasada que lanza ese commit tiene los secretos de ahora (la nueva) y la prueba una vez
  comprobar(await pulsar('button', 'Comprobar ahora'), '(b) pulsa «Comprobar ahora»');
  await hastaNodo(() => (leerJSON('datos/perfil.json').comprobar || '') > X, '(b) pide la comprobación');
  const pM = leerJSON('datos/perfil.json');
  console.log(`   perfil: comprobar=${pM.comprobar} soloComprobar=${JSON.stringify(pM.soloComprobar ?? null)} secretosEn=${pM.secretosEn}`);
  comprobar(pM.soloComprobar == null, '(b) sin soloComprobar (los secretos cambiaron después de secretosEn): la contesta la pasada con la contraseña nueva');
  comprobar(pM.secretosEn === fechaGitHub(), '(b) secretosEn = la fecha de GitHub de los secretos de ahora');
  await esperarBot();
  await hasta(`${hayToast('no acepta')} || document.getElementById('app').innerText.includes('no acepta')`, '(b) la app dice que el Aulario no acepta la contraseña nueva', 30000);
  comprobar(leerJSON('datos/estado.json').credenciales?.estado === 'error' && leerJSON('datos/estado.json').credenciales?.peticion === pM.comprobar, '(b) el bot la contesta: rechazada');
  comprobar(logins() === loginsB + 1 && contrasenasProbadas.at(-1) === MAL, `(b) entra una sola vez con la contraseña nueva (logins: ${logins() - loginsB})`);
  await esperar(7000);
  comprobar(logins() === loginsB + 1 && ejecuciones.length === nB + 1, '(b) y no vuelve a entrar con la contraseña rechazada');
  if (!(await evaluar(`!!(${botonJS('Comprobar ahora')})`))) await pulsar('.pestanas button', 'Ajustes');
  comprobar(await evaluar(`(${botonJS('Comprobar ahora')})?.disabled !== false`), '(b) con la contraseña rechazada, «Comprobar ahora» no se puede pulsar');
  console.log(`   avisos: ${JSON.stringify(await toasts())}`);

  // ------------------------------------------------------------ (c) alta otra vez: la lista sí, pero falla al escribir el perfil
  // (lo mismo que (a) por el otro camino: secretos guardados y sin pedir la comprobación → el formulario se queda)
  for (const r of ['datos/perfil.json', 'datos/estado.json']) archivos.delete(r);
  secretos.clear();
  fechasSecretos.clear();
  await esperarBot();
  await S('Page.navigate', { url: URL_APP });
  await hasta(`!!(${botonJS('Guardar y comprobar')})`, '(c) espacio vacío otra vez: pide la cuenta del Aulario', 30000);
  comprobar(await escribir('Tu nombre', 'Marta'), '(c) escribe su nombre');
  comprobar(await escribir('Usuario del Aulario', USUARIO), '(c) escribe el usuario');
  comprobar(await escribir('Contraseña', CONTRASENA), '(c) escribe la contraseña');
  fallarPerfil = 1;
  const nToastsC = (await toasts()).length;
  comprobar(await pulsar('button', 'Guardar y comprobar'), '(c) pulsa «Guardar y comprobar» (GitHub falla al escribir el perfil)');
  await hasta(`(window.__toasts || []).slice(${nToastsC}).length > 0`, '(c) avisa del fallo');
  await esperar(1500);
  comprobar(abrirSecreto('AULARIO_CONTRASENA') === CONTRASENA && !leerJSON('datos/perfil.json').comprobar, '(c) los secretos se guardaron y la comprobación no se pidió');
  comprobar(await evaluar(`!!(${campoJS('Contraseña')}) && !!(${botonJS('Guardar y comprobar')})`), '(c) sigue en pantalla el formulario (no la pantalla principal)');
  comprobar((await textoApp()).includes(AVISO), '(c) y dice que falta pedir la comprobación');
  comprobar(await escribir('Contraseña', CONTRASENA), '(c) escribe otra vez la contraseña');
  comprobar(await pulsar('button', 'Guardar y comprobar'), '(c) y pulsa «Guardar y comprobar»');
  await hastaNodo(() => !!leerJSON('datos/perfil.json').comprobar, '(c) esta vez pide la comprobación');
  await esperarBot();
  await hasta("document.body.innerText.includes('1 · ¿Qué días?')", '(c) el bot la da por buena y la app pasa a la pantalla principal', 30000);
  comprobar(!errores.length, `sin errores de JavaScript${errores.length ? `: ${errores.join(' | ')}` : ''}`);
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
