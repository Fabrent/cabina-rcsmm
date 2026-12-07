#!/usr/bin/env node
// ¿Se llega a VER el aviso que saca conectar() (y el error del enlace) o lo borra abrir() en el acto?
// La app de verdad en Chrome sin ventana, con un GitHub falso aquí mismo (nada sale a internet; el servidor de la
// app solo escucha en 127.0.0.1). Un MutationObserver puesto antes de que cargue la página apunta cada cambio de
// #toast (sin perder los que se deshacen en la misma tarea) y un bucle de requestAnimationFrame apunta lo que de
// verdad llega a pintarse en pantalla.
//   E2E_SIN_SANDBOX=1 node pruebas/e2e-aviso-al-conectar.mjs
//   APP_DIR=/otra/copia E2E_SIN_SANDBOX=1 node pruebas/e2e-aviso-al-conectar.mjs   (prueba la app de otra copia)

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sodium from '../terceros/libsodium-wrappers.js';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const RAIZ = path.resolve(process.env.APP_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
if (!existsSync(CHROME)) {
  console.log('No encuentro Chrome; prueba omitida.');
  process.exit(0);
}
setTimeout(() => {
  console.log('✖ La prueba tardó demasiado');
  process.exit(1);
}, 180000).unref();

const fallos = [];
const comprobar = (cond, texto) => {
  console.log(`${cond ? '✔' : '✖'} ${texto}`);
  if (!cond) fallos.push(texto);
  return cond;
};
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- GitHub falso (dos espacios)

await sodium.ready;
const clave = sodium.to_base64(sodium.crypto_box_keypair().publicKey, sodium.base64_variants.ORIGINAL);
const OWNER = 'pareja-ejemplo';
const token = (s) => ['github', 'pat', s.repeat(Math.ceil(40 / s.length)).slice(0, 40)].join('_'); // falsos, por partes
const repos = new Map([
  ['cabina-datos-lucia', { token: token('LUCIA0'), archivos: new Map(), variables: new Map() }],
  ['cabina-datos-pablo', { token: token('PABLO0'), archivos: new Map(), variables: new Map() }],
]);
const BOT = '.github/workflows/reservar.yml';
const TOKEN_CADUCADO = token('CADUCA');

function github(req) {
  const u = new URL(req.url);
  const auth = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1] || '';
  const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(u.pathname);
  if (!m || m[1] !== OWNER || !repos.has(m[2])) return [404, { message: 'Not Found' }];
  const r = repos.get(m[2]);
  if (auth !== `Bearer ${r.token}`) return [401, { message: 'Bad credentials' }]; // caducado o revocado
  const resto = m[3] || '';
  const metodo = req.method;
  const cuerpo = req.postData ? JSON.parse(req.postData) : null;
  if (metodo === 'GET' && resto === '') return [200, { full_name: `${OWNER}/${m[2]}`, private: true, default_branch: 'main' }];
  if (resto.startsWith('/contents/')) {
    const ruta = decodeURIComponent(resto.slice('/contents/'.length));
    const f = r.archivos.get(ruta);
    if (metodo === 'GET') return f ? [200, { type: 'file', sha: f.sha, encoding: 'base64', content: Buffer.from(f.contenido).toString('base64') }] : [404, { message: 'Not Found' }];
    if (metodo === 'PUT') {
      const sha = `s${Math.random().toString(36).slice(2)}`;
      r.archivos.set(ruta, { contenido: Buffer.from(cuerpo.content, 'base64').toString('utf8'), sha });
      return [f ? 200 : 201, { content: { path: ruta, sha } }];
    }
  }
  if (metodo === 'GET' && resto === '/actions/secrets/public-key') return [200, { key_id: 'k1', key: clave }];
  if (metodo === 'GET' && resto === '/actions/secrets') return [200, { total_count: 0, secrets: [] }];
  if (resto.startsWith('/actions/variables')) {
    const nombre = decodeURIComponent(resto.slice('/actions/variables'.length).replace(/^\//, ''));
    if (metodo === 'GET') return r.variables.has(nombre) ? [200, { name: nombre, value: r.variables.get(nombre) }] : [404, { message: 'Not Found' }];
    if (metodo === 'PATCH') return r.variables.has(nombre) ? (r.variables.set(nombre, cuerpo.value), [204, null]) : [404, { message: 'Not Found' }];
    if (metodo === 'POST') return (r.variables.set(cuerpo.name, cuerpo.value), [201, {}]);
  }
  if (metodo === 'GET' && resto === '/actions/runs') return [200, { total_count: 0, workflow_runs: [] }];
  return [404, { message: 'Not Found' }];
}

// ---------------------------------------------------------------- la app, servida solo en 127.0.0.1

const PERMITIDOS = /^\/(?:index\.html|app\.(?:js|css)|github\.js|sello\.js|sw\.js|manifest\.webmanifest|lib\/[\w-]+\.js|terceros\/[\w.-]+\.(?:js|txt)|iconos\/[\w.-]+\.(?:svg|png))$/;
const TIPOS = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const servidor = createServer(async (req, res) => {
  try {
    let ruta = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (ruta === '/') ruta = '/index.html';
    const f = path.join(RAIZ, ruta);
    if (req.method !== 'GET' || !PERMITIDOS.test(ruta) || !f.startsWith(RAIZ + path.sep)) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': TIPOS[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(await readFile(f));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
const URL_APP = `http://127.0.0.1:${servidor.address().port}/`;
console.log(`(app de ${RAIZ})`);

// ---------------------------------------------------------------- Chrome por tubería (sin puertos)

const perfilChrome = await mkdtemp(path.join(tmpdir(), 'ver9v-4-chrome-'));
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
let n = 0;
const espera = new Map();
const oyentes = [];
let buf = '';
chrome.stdio[4].on('data', (trozo) => {
  buf += trozo.toString('utf8');
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.id && espera.has(msg.id)) {
      const { ok, ko } = espera.get(msg.id);
      espera.delete(msg.id);
      msg.error ? ko(new Error(msg.error.message)) : ok(msg.result);
    } else if (msg.method) for (const f of oyentes) f(msg);
  }
});
const cdp = (method, params = {}, sessionId) =>
  new Promise((ok, ko) => {
    const id = ++n;
    espera.set(id, { ok, ko });
    chrome.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
const S = (method, params) => cdp(method, params, sessionId);
const excepciones = [];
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
    if (!request.url.startsWith('https://api.github.com/')) return S('Fetch.fulfillRequest', { requestId, responseCode: 404, responseHeaders: cors, body: '' });
    const [codigo, datos] = github(request);
    return S('Fetch.fulfillRequest', {
      requestId,
      responseCode: codigo,
      responseHeaders: [...cors, { name: 'Content-Type', value: 'application/json; charset=utf-8' }],
      ...(datos == null ? {} : { body: Buffer.from(JSON.stringify(datos)).toString('base64') }),
    });
  }
  if (msg.method === 'Runtime.exceptionThrown') excepciones.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
  if (msg.method === 'Page.javascriptDialogOpening') S('Page.handleJavaScriptDialog', { accept: true });
});
await S('Page.enable');
await S('Runtime.enable');
await S('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

// El registro de #toast: antes de que cargue la app, en cada documento
await S('Page.addScriptToEvaluateOnNewDocument', {
  source: `(() => {
    const t0 = performance.now();
    const ya = () => Math.round(performance.now() - t0);
    const reg = (window.__toast = { t0, cambios: [], pintados: [], fotogramas: 0 });
    new MutationObserver((recs) => {
      const t = ya();
      for (const r of recs) {
        if (r.target.id !== 'toast') continue;
        if (r.type === 'attributes') reg.cambios.push({ t, tipo: 'clase', antes: r.oldValue ?? '' });
        else if (r.type === 'childList') reg.cambios.push({ t, tipo: 'texto', valor: [...r.addedNodes].map((x) => x.textContent).join('') });
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    const fotograma = () => {
      reg.fotogramas++;
      const el = document.getElementById('toast');
      if (el && el.classList.contains('visible')) {
        const t = ya();
        const ult = reg.pintados.at(-1);
        if (ult && ult.texto === el.textContent && t - ult.hasta < 250) ult.hasta = t;
        else reg.pintados.push({ texto: el.textContent, desde: t, hasta: t });
      }
      requestAnimationFrame(fotograma);
    };
    requestAnimationFrame(fotograma);
  })();`,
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
    await esperar(100);
  }
  return comprobar(false, `${texto} (tiempo agotado)`);
};
const pulsar = (selector, texto) =>
  evaluar(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.includes(${JSON.stringify(texto)}) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const enlace = (repo, t, nombre) => `${URL_APP}#acceso=${Buffer.from(JSON.stringify({ v: 1, o: OWNER, r: repo, t, n: nombre })).toString('base64url')}`;
const cargado = `(() => { const t = document.getElementById('app').innerText; return t.includes('Tu cuenta del Aulario') && !t.includes('Cargando') && !t.includes('Comprobando el enlace'); })()`;
const persona = () => evaluar("document.querySelector('button.persona')?.textContent || ''");

/** Lo que pasó con el aviso que contiene `texto`: si se puso, cuánto tiempo siguió puesto y cuánto se pintó. */
async function historia(texto) {
  const { cambios, pintados, fotogramas, ahora, clase } = await evaluar(
    "(() => { const r = window.__toast; const el = document.getElementById('toast'); return { ...r, ahora: Math.round(performance.now() - r.t0), clase: el.className }; })()",
  );
  // Clase tras cada cambio de clase = la «antes» del siguiente (o la de ahora para el último)
  const clases = cambios.filter((c) => c.tipo === 'clase');
  let k = 0;
  let cur = { clase: clases[0]?.antes ?? clase, texto: '' };
  const pasos = [];
  for (const c of cambios) {
    if (c.tipo === 'texto') cur = { ...cur, texto: c.valor };
    else cur = { ...cur, clase: clases[++k]?.antes ?? clase };
    pasos.push({ t: c.t, ...cur });
  }
  let desde = null;
  let mejor = 0;
  let puesto = false;
  for (const p of pasos) {
    const vale = p.clase.split(/\s+/).includes('visible') && p.texto.includes(texto);
    if (vale) puesto = true;
    if (vale && desde == null) desde = p.t;
    if (!vale && desde != null) {
      mejor = Math.max(mejor, p.t - desde);
      desde = null;
    }
  }
  if (desde != null) mejor = Math.max(mejor, ahora - desde); // aún puesto
  const pintado = pintados.filter((x) => x.texto.includes(texto)).reduce((m, x) => Math.max(m, x.hasta - x.desde), 0);
  const vecesPintado = pintados.filter((x) => x.texto.includes(texto)).length;
  return { puesto, aLaVista: mejor, pintado, vecesPintado, fotogramas, pasos: pasos.filter((p) => p.texto.includes(texto) || p.clase === '').slice(-6) };
}

const lucia = repos.get('cabina-datos-lucia');
const pablo = repos.get('cabina-datos-pablo');

try {
  // A) Móvil sin espacios; se abre el enlace de Lucía, cuyo repositorio (recién montado) no tiene aún el archivo del bot
  await S('Page.navigate', { url: enlace('cabina-datos-lucia', lucia.token, 'Lucía') });
  await hasta(cargado, 'A: entra con el enlace de Lucía');
  await esperar(3000);
  let h = await historia('falta el archivo del bot');
  console.log('   A:', JSON.stringify(h));
  comprobar(h.fotogramas > 30, `(Chrome pinta fotogramas: ${h.fotogramas})`);
  comprobar(h.puesto, 'A: conectar() pone «Espacio conectado, pero falta el archivo del bot…»');
  comprobar(h.aLaVista >= 2500, `A: ese aviso sigue a la vista al menos 2,5 s (sale para 10 s): ${h.aLaVista} ms`);
  comprobar(h.vecesPintado > 0 && h.pintado >= 2000, `A: y llega a verse en pantalla: ${h.vecesPintado} vez/veces, ${h.pintado} ms`);

  // B) Con el espacio de Lucía guardado, se abre el enlace de Pablo, cuyo token caducó (GitHub: 401)
  lucia.archivos.set(BOT, { contenido: 'name: Reservar cabinas\n', sha: 'w0' });
  await S('Page.navigate', { url: 'about:blank' });
  await esperar(200);
  await S('Page.navigate', { url: enlace('cabina-datos-pablo', TOKEN_CADUCADO, 'Pablo') });
  await hasta(cargado, 'B: tras el enlace que no vale, abre el espacio que ya había');
  comprobar((await persona()).includes('Lucía'), `B: el espacio abierto es el de Lucía («${(await persona()).trim()}»)`);
  await esperar(3000);
  h = await historia('El acceso ya no vale');
  console.log('   B:', JSON.stringify(h));
  comprobar(h.puesto, 'B: conectar() pone «El acceso ya no vale (token caducado o revocado). Pide un enlace nuevo.»');
  comprobar(h.aLaVista >= 2500, `B: ese aviso sigue a la vista al menos 2,5 s (sale para 9 s): ${h.aLaVista} ms`);
  comprobar(h.vecesPintado > 0 && h.pintado >= 2000, `B: y llega a verse en pantalla: ${h.vecesPintado} vez/veces, ${h.pintado} ms`);

  // C) Mismo móvil; el enlace de Pablo bueno: «Espacio conectado» (sale para 2,8 s)
  pablo.archivos.set(BOT, { contenido: 'name: Reservar cabinas\n', sha: 'w0' });
  await S('Page.navigate', { url: 'about:blank' });
  await esperar(200);
  await S('Page.navigate', { url: enlace('cabina-datos-pablo', pablo.token, 'Pablo') });
  await hasta(`${cargado} && document.querySelector('button.persona')?.textContent.includes('Pablo')`, 'C: entra con el enlace de Pablo');
  await esperar(1200);
  h = await historia('Espacio conectado');
  console.log('   C:', JSON.stringify(h));
  comprobar(h.aLaVista >= 1000, `C: «Espacio conectado» sigue a la vista al menos 1 s (sale para 2,8 s): ${h.aLaVista} ms`);

  // D) U3, lo que sí debe seguir haciendo abrir(): al cambiar de persona con «Usar», el aviso de la otra se quita
  await esperar(2500); // que acabe el de C
  comprobar(await pulsar('button', 'Guardar y comprobar'), 'D: (Pablo) «Guardar y comprobar» con los campos vacíos');
  await hasta("document.getElementById('toast').className.includes('visible') && document.getElementById('toast').textContent.includes('Escribe tu usuario')", 'D: sale «Escribe tu usuario y tu contraseña» (de Pablo)');
  comprobar(await pulsar('button.persona', 'Pablo'), 'D: abre la lista de personas');
  comprobar(await pulsar('button', 'Usar'), 'D: «Usar» el espacio de Lucía');
  await hasta(`${cargado} && document.querySelector('button.persona')?.textContent.includes('Lucía')`, 'D: abre el de Lucía');
  comprobar(!(await evaluar("document.getElementById('toast').className.includes('visible')")), 'D: el aviso de Pablo ya no se ve en el espacio de Lucía');
  comprobar(excepciones.length === 0, `sin excepciones en la página${excepciones.length ? `: ${excepciones.join(' | ')}` : ''}`);
} catch (e) {
  comprobar(false, `excepción: ${e.stack || e}`);
} finally {
  chrome.kill();
  servidor.close();
  await rm(perfilChrome, { recursive: true, force: true }).catch(() => {});
}
console.log(fallos.length ? `\n${fallos.length} fallo(s)` : '\nTodo bien.');
process.exitCode = fallos.length ? 1 : 0;
