// Ronda 11, hallazgo H1: la ejecución push de un «Comprobar ahora» W encadenado a A (cadena [A]) arranca con A ya
// rechazada (la repesca la rechazó mientras se pulsaba W, o justo antes y la app aún no lo había releído). La app enseña
// el rechazo y abre «Tu cuenta del Aulario»; la persona escribe la buena y pulsa «Guardar y comprobar» (B) antes de que
// esa ejecución llegue a «Releer los datos»: sus PUT llegan con ella ya en marcha (sigue con los secretos de A) y GitHub
// no la cancela (grupo «reservas» sin cancel-in-progress). ¿Vuelve a entrar con la contraseña ya rechazada?
//
// Se sigue reservar.yml paso a paso: secretos y commit al arrancar el job → «Descargar los datos» (la rama al día) →
// «Planificar» DE VERDAD (node bot/main.js planificar --datos … --perfil-inicio <perfil del commit>, con su GITHUB_OUTPUT:
// de ahí sale COMPROBAR_ANTES) → «Esperar a la apertura» → «Releer los datos» → «Reservar» (ejecutar con ese
// COMPROBAR_ANTES, reloj simulado) → «Guardar el estado» (solo estado.json). La app escribe lo mismo que app.js
// (P.cambiosGuardarCuenta / P.cambiosComprobarAhora, con el updated_at de GitHub al segundo). Aulario falso en 127.0.0.1.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Aulario } from '../bot/aulario.js';
import { ejecutar, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const BOT = fileURLToPath(new URL('../bot/main.js', import.meta.url));
const RECHAZO = '⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.';
// Abre a las 22:00 de Madrid del 09-12 (21:00 UTC): 7 días de antelación, la víspera a las 22:00
const DIA = { id: 'h1dia1', fecha: '2026-12-17', desde: '10:00', hasta: '11:00', cabinas: [{ codigo: '102' }], alternativa: 'no' };

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

/** fetch de un Aulario saturado: no contesta. */
const sinRespuesta = async () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};

async function montar() {
  let t = Date.parse('2026-12-09T07:30:00.000Z'); // reloj de GitHub, de sus ejecuciones y del móvil
  const reloj = {
    ahora: () => new Date(t),
    dormir: async (ms) => void (t += Math.max(0, ms)),
    avanzar: (ms) => void (t += ms),
    ir: (iso) => void (t = Math.max(t, Date.parse(iso))),
  };
  const aul = await aularioFalso({ ahora: reloj.ahora, adelantoMin: 120 }); // lucia / «buena»
  limpiar.push(aul.cerrar);
  const raiz = await mkdtemp(path.join(tmpdir(), 'cubierta-rechazo-'));
  limpiar.push(() => rm(raiz, { recursive: true, force: true }));

  // El repositorio privado: lo que hay ahora y el perfil de cada commit de la app (el de una ejecución: --perfil-inicio)
  const repo = new Map();
  const commits = [];
  const leer = (n) => JSON.parse(repo.get(n) || '{}');
  const commitApp = (n, o) => {
    repo.set(n, JSON.stringify(o));
    commits.push(repo.get('perfil.json') || '{}');
    return commits.length - 1;
  };
  commitApp('solicitudes.json', { version: 1, solicitudes: [DIA], anular: [] });

  // Secretos de GitHub: su valor (lo recibe una ejecución al arrancar) y su updated_at (reloj de GitHub, al segundo)
  const secretos = new Map();
  const alSegundo = () => new Date(Math.floor(t / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const ida = 150; // ms de cada viaje entre el móvil y GitHub
  const putSecreto = (n, valor) => {
    reloj.avanzar(3 * ida); // GET public-key y el PUT llega
    secretos.set(n, { valor, updated_at: alSegundo() });
    reloj.avanzar(ida);
  };
  const getSecretos = () => {
    reloj.avanzar(ida);
    const lista = [...secretos].map(([name, s]) => ({ name, created_at: s.updated_at, updated_at: s.updated_at }));
    reloj.avanzar(ida);
    return lista;
  };

  // La app: lo que escriben guardarCredenciales y comprobarAhora (app.js)
  const app = {
    guardarYComprobar(contrasena) {
      putSecreto('AULARIO_USUARIO', 'lucia');
      putSecreto('AULARIO_CONTRASENA', contrasena);
      const fechas = getSecretos();
      const marca = reloj.ahora().toISOString();
      const commit = commitApp('perfil.json', { ...leer('perfil.json'), version: 1, nombre: 'Lucía', avisos: { ntfy: 'cabina-h1prueba' }, ...P.cambiosGuardarCuenta(marca, fechas) });
      reloj.avanzar(2 * ida);
      return { marca, commit };
    },
    comprobarAhora() {
      const fechas = getSecretos();
      const marca = reloj.ahora().toISOString();
      const p = leer('perfil.json');
      const commit = commitApp('perfil.json', { ...p, version: 1, ...P.cambiosComprobarAhora(p, marca, fechas) });
      reloj.avanzar(2 * ida);
      return { marca, commit };
    },
  };

  const contrasenas = []; // lo que recibe login.php del Aulario, en orden
  const avisos = [];
  let n = 0;
  /** Una ejecución de reservar.yml: sus secretos y el commit que la lanzó se fijan al arrancar el job. */
  const arrancar = ({ evento, commit = commits.length - 1, horasBot = null }) => ({
    evento,
    horasBot,
    commit,
    usuario: secretos.get('AULARIO_USUARIO')?.valor || '',
    contrasena: secretos.get('AULARIO_CONTRASENA')?.valor || '',
    dir: path.join(raiz, `r${++n}`),
  });
  const copiar = async (job) => {
    const datos = path.join(job.dir, 'espacio', 'datos');
    await mkdir(datos, { recursive: true });
    for (const [k, c] of repo) await writeFile(path.join(datos, k), c);
    return datos;
  };
  /** «Descargar los datos» + «Planificar» (la línea de órdenes, como reservar.yml: su GITHUB_OUTPUT da COMPROBAR_ANTES). */
  async function planificarYml(job) {
    job.datos = await copiar(job);
    const inicio = path.join(job.dir, 'perfil-inicio.json');
    const salida = path.join(job.dir, 'salida.txt');
    await writeFile(inicio, commits[job.commit]);
    await writeFile(salida, '');
    const env = { PATH: process.env.PATH, GITHUB_OUTPUT: salida, GITHUB_EVENT_NAME: job.evento, ...(job.horasBot != null ? { HORAS_BOT: job.horasBot } : {}) };
    await new Promise((ok, mal) => execFile(process.execPath, [BOT, 'planificar', '--datos', job.datos, '--perfil-inicio', inicio], { env }, (err) => (err ? mal(err) : ok())));
    const out = Object.fromEntries(
      (await readFile(salida, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    assert.ok('comprobar' in out && 'espera' in out, JSON.stringify(out));
    job.comprobarAntes = out.comprobar; // env COMPROBAR_ANTES: ${{ steps.plan.outputs.comprobar }}
    // (la línea de órdenes usa la hora real; la espera, con el reloj simulado: la misma llamada y el mismo COMPROBAR_ANTES)
    job.espera = await planificar({ datos: job.datos, evento: job.evento, ahora: reloj.ahora(), horasBot: job.horasBot, comprobarAntes: job.comprobarAntes });
    return job;
  }
  /** «Esperar a la apertura» + «Releer los datos» (git pull). */
  async function releer(job) {
    reloj.avanzar(job.espera * 1000);
    await copiar(job);
  }
  /** «Reservar» (con sus secretos y COMPROBAR_ANTES) + «Guardar el estado». `durante`: lo que pasa mientras entra. */
  async function reservar(job, { fetchImpl = fetch, durante = null } = {}) {
    let hecho = false;
    const f = async (url, op) => {
      const login = String(url).endsWith('login.php');
      if (login && durante && !hecho) {
        hecho = true;
        await durante();
      }
      const res = await fetchImpl(url, op);
      if (login) contrasenas.push(JSON.parse(op.body).contrasena);
      return res;
    };
    const est = await ejecutar({
      datos: job.datos,
      evento: job.evento,
      usuario: job.usuario,
      contrasena: job.contrasena,
      comprobarAntes: job.comprobarAntes,
      horasBot: job.horasBot,
      ahora: reloj.ahora,
      dormir: reloj.dormir,
      cliente: new Aulario({ base: aul.base, dormir: reloj.dormir, fetchImpl: f }),
      notificar: async (_tema, m) => avisos.push(...m),
      log: () => {},
    });
    repo.set('estado.json', await readFile(path.join(job.datos, 'estado.json'), 'utf8'));
    return est;
  }
  const correr = async (job, opciones) => {
    await planificarYml(job);
    await releer(job);
    return reservar(job, opciones);
  };
  return { reloj, app, leer, arrancar, planificarYml, releer, reservar, correr, contrasenas, avisos };
}

/** Hasta el rechazo de A por la repesca (P2) y el «Comprobar ahora» W que la sustituye (cadena [A]).
 *  `w`: 'durante' = mientras P2 entra (ya pasó su «Releer»); 'despues' = justo después de que P2 guarde el rechazo,
 *  con la app aún enseñando A «fallida» (relee el estado cada minuto). */
async function hastaElRechazo({ w }) {
  const r = await montar();
  // X: la cuenta de antes (buena), comprobada por la mañana
  const X = r.app.guardarYComprobar('buena');
  r.reloj.avanzar(15_000);
  const eX = await r.correr(r.arrancar({ evento: 'push', commit: X.commit }));
  assert.equal(eX.credenciales.estado, 'ok');
  assert.equal(eX.credenciales.peticion, X.marca);

  // A (21:40 de Madrid): «Guardar y comprobar» con la contraseña nueva mal escrita. Su push no llega al Aulario
  r.reloj.ir('2026-12-09T20:40:00.250Z');
  const A = r.app.guardarYComprobar('mala');
  r.reloj.avanzar(15_000);
  const jA = await r.planificarYml(r.arrancar({ evento: 'push', commit: A.commit }));
  assert.equal(jA.comprobarAntes, A.marca);
  await r.releer(jA);
  const eA = await r.reservar(jA, { fetchImpl: sinRespuesta });
  assert.equal(eA.ultimaEjecucion.peticion, A.marca);
  assert.ok(eA.ultimaEjecucion.fin);
  assert.equal(eA.credenciales.peticion, X.marca); // la app: «No se pudo comprobar tu cuenta…» + «Comprobar ahora»

  // P2: la pasada programada de las 20:52 UTC (la de la apertura de las 22:00), secretos «mala», commit A
  const horas = P.calcularHorasBot({ solicitudes: [DIA], estado: eA, perfil: P.normalizarPerfil(r.leer('perfil.json')), ahora: r.reloj.ahora() });
  assert.ok(horas.includes('|52 20 * * *|'), horas);
  r.reloj.ir('2026-12-09T20:52:40Z');
  const p2 = await r.planificarYml(r.arrancar({ evento: 'schedule', horasBot: horas }));
  assert.equal(p2.contrasena, 'mala');
  assert.equal(p2.comprobarAntes, A.marca);
  assert.equal(p2.espera, 395);
  await r.releer(p2);
  let W = null;
  const e2 = await r.reservar(p2, {
    durante:
      w === 'durante'
        ? async () => {
            W = r.app.comprobarAhora();
          }
        : null,
  });
  assert.equal(e2.credenciales.estado, 'error');
  assert.equal(e2.credenciales.peticion, A.marca);
  if (w === 'despues') {
    r.reloj.avanzar(4_000);
    W = r.app.comprobarAhora();
  }
  assert.deepEqual(r.leer('perfil.json').soloComprobar, { marca: W.marca, antes: A.marca, cadena: [A.marca] });
  assert.deepEqual(r.contrasenas, ['buena', 'mala']);
  assert.deepEqual(r.avisos, [RECHAZO]);
  // Lo que enseña la app (cuentaPedida() = null): el rechazo, y abre «Tu cuenta del Aulario»
  assert.equal(P.comprobacionYaRechazada(P.normalizarPerfil(r.leer('perfil.json')), e2), true);
  return { r, A, W };
}

/** Lo que queda al final: nunca otro login con la contraseña rechazada; B (la buena) contestada y la apertura hecha. */
function comprobarFinal(r, eB, B, diag) {
  assert.equal(r.contrasenas.filter((c) => c === 'mala').length, 1, `vuelve a entrar con la contraseña ya rechazada: ${diag}`);
  assert.deepEqual(
    r.avisos.filter((a) => a === RECHAZO),
    [RECHAZO],
    diag,
  );
  assert.equal(eB.credenciales.estado, 'ok', diag);
  assert.equal(eB.credenciales.peticion, B.marca, diag);
  assert.equal(eB.solicitudes[DIA.id].estado, 'reservada', `la apertura de las 22:00 se pierde: ${diag}`);
}

describe('H1: «Guardar y comprobar» B con la push de W (encadenada a A, ya rechazada) en marcha', () => {
  for (const w of ['durante', 'despues']) {
    const cuando = w === 'durante' ? 'W pulsado mientras la repesca entra' : 'W pulsado justo tras el rechazo (la app aún no lo había releído)';
    test(`${cuando}; B antes de su «Releer los datos»: no vuelve a entrar con la contraseña rechazada`, async () => {
      const { r, A, W } = await hastaElRechazo({ w });
      // R_W: la push de W arranca al acabar P2, con los secretos de ahora («mala»)
      r.reloj.avanzar(10_000);
      const jW = r.arrancar({ evento: 'push', commit: W.commit });
      assert.equal(jW.contrasena, 'mala');
      r.reloj.avanzar(6_000); // privacidad, descargas, setup-node
      await r.planificarYml(jW);
      assert.equal(jW.espera, 0);
      // La persona ya ve el rechazo y escribe la buena: «Guardar y comprobar» B (con R_W en marcha: no la cancela)
      r.reloj.avanzar(2_000);
      const B = r.app.guardarYComprobar('buena');
      r.reloj.avanzar(1_000);
      await r.releer(jW); // trae B
      const eW = await r.reservar(jW);
      // R_B: la push de B (secretos «buena»)
      r.reloj.avanzar(8_000);
      const jB = r.arrancar({ evento: 'push', commit: B.commit });
      assert.equal(jB.contrasena, 'buena');
      const eB = await r.correr(jB);
      const diag = JSON.stringify({
        A: A.marca,
        W: W.marca,
        B: B.marca,
        COMPROBAR_ANTES_de_RW: jW.comprobarAntes,
        tras_RW: { credenciales: eW.credenciales.estado, peticion: eW.credenciales.peticion, resultado: eW.ultimaEjecucion.resultado },
        login_php: r.contrasenas,
        avisos: r.avisos,
      });
      console.log(`   [H1 ${w}] ${diag}`);
      comprobarFinal(r, eB, B, diag);
    });
  }

  test('B ya en el repositorio al descargar R_W (sus PUT, después de que arrancase): tampoco vuelve a entrar', async () => {
    const { r, A, W } = await hastaElRechazo({ w: 'durante' });
    r.reloj.avanzar(10_000);
    const jW = r.arrancar({ evento: 'push', commit: W.commit });
    r.reloj.avanzar(1_500);
    const B = r.app.guardarYComprobar('buena');
    r.reloj.avanzar(4_000);
    await r.planificarYml(jW); // descarga el perfil B; --perfil-inicio = el de W
    const esperaW = jW.espera;
    await r.releer(jW);
    const eW = await r.reservar(jW);
    r.reloj.avanzar(8_000);
    const eB = await r.correr(r.arrancar({ evento: 'push', commit: B.commit }));
    const diag = JSON.stringify({ A: A.marca, W: W.marca, B: B.marca, COMPROBAR_ANTES_de_RW: jW.comprobarAntes, esperaW, tras_RW: eW.credenciales, login_php: r.contrasenas });
    console.log(`   [H1 B al descargar] ${diag}`);
    assert.equal(esperaW, 0, diag);
    comprobarFinal(r, eB, B, diag);
  });
});

describe('(controles)', () => {
  test('sin B: la push de W copia el rechazo de A sin entrar ni avisar otra vez', async () => {
    const { r, W } = await hastaElRechazo({ w: 'durante' });
    r.reloj.avanzar(10_000);
    const eW = await r.correr(r.arrancar({ evento: 'push', commit: W.commit }));
    assert.equal(eW.credenciales.estado, 'error');
    assert.equal(eW.credenciales.peticion, W.marca);
    assert.deepEqual(r.contrasenas, ['buena', 'mala']);
    assert.deepEqual(r.avisos, [RECHAZO]);
  });

  test('B guardada (PUT) justo antes de que arranque R_W: R_W lleva la buena; nunca otro login con «mala» y la apertura se hace', async () => {
    const { r, W } = await hastaElRechazo({ w: 'durante' });
    // Los PUT de B llegan justo antes de que arranque R_W y su perfil justo después (si el perfil llegase con R_W aún en
    // cola, la push de B la cancelaría); R_W descarga ya el perfil B
    r.reloj.avanzar(9_000);
    const B = r.app.guardarYComprobar('buena'); // (PUT + PUT + GET + commit del perfil en ~1,5 s)
    const jW = r.arrancar({ evento: 'push', commit: W.commit }); // arrancó entre los PUT y el commit del perfil
    assert.equal(jW.contrasena, 'buena');
    r.reloj.avanzar(6_000);
    await r.planificarYml(jW);
    await r.releer(jW);
    await r.reservar(jW);
    r.reloj.avanzar(8_000);
    const eB = await r.correr(r.arrancar({ evento: 'push', commit: B.commit }));
    comprobarFinal(r, eB, B, JSON.stringify({ W: W.marca, B: B.marca, login_php: r.contrasenas }));
  });
});

test('planificar (línea de órdenes): COMPROBAR_ANTES de un «Comprobar ahora» ya rechazado es la petición rechazada de su cadena', async () => {
  const A = '2026-12-09T20:40:01.750Z';
  const W = '2026-12-09T20:59:15.300Z';
  const Y = '2026-12-09T21:30:00.000Z';
  const raiz = await mkdtemp(path.join(tmpdir(), 'cubierta-cli-'));
  limpiar.push(() => rm(raiz, { recursive: true, force: true }));
  const datos = path.join(raiz, 'datos');
  await mkdir(datos);
  const inicio = path.join(raiz, 'perfil-inicio.json');
  const salida = path.join(raiz, 'salida.txt');
  const correr = async (perfilInicio, credenciales, perfilDescargado = perfilInicio) => {
    await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfilDescargado));
    await writeFile(path.join(datos, 'estado.json'), JSON.stringify({ credenciales }));
    await writeFile(inicio, JSON.stringify(perfilInicio));
    await writeFile(salida, '');
    await new Promise((ok, mal) =>
      execFile(process.execPath, [BOT, 'planificar', '--datos', datos, '--perfil-inicio', inicio], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: salida, GITHUB_EVENT_NAME: 'push' } }, (err) => (err ? mal(err) : ok())),
    );
    return readFile(salida, 'utf8');
  };
  const pW = { comprobar: W, soloComprobar: { marca: W, antes: A, cadena: [A] } };
  // W (cadena [A]) con A ya rechazada: la rechazada, aunque la app ya haya guardado otra cuenta (Y, sin cadena)
  assert.equal(await correr(pW, { estado: 'error', peticion: A }), `espera=0\ncomprobar=${A}\n`);
  assert.equal(await correr(pW, { estado: 'error', peticion: A }, { comprobar: Y }), `espera=0\ncomprobar=${A}\n`);
  // W aún sin respuesta, o un rechazo de otros secretos (no es de su cadena): la de W, como antes
  assert.equal(await correr(pW, { estado: 'ok', peticion: '2026-12-09T07:30:00.000Z' }), `espera=0\ncomprobar=${W}\n`);
  assert.equal(await correr(pW, { estado: 'error', peticion: '2026-12-09T20:00:00.000Z' }), `espera=0\ncomprobar=${W}\n`);
  // «Guardar y comprobar» (secretos nuevos, sin cadena) con la cuenta en error: la suya (la puede contestar: «cubierta»)
  assert.equal(await correr({ comprobar: Y }, { estado: 'error', peticion: A }), `espera=0\ncomprobar=${Y}\n`);
});
