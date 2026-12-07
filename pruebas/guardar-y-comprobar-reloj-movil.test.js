// «Comprobar ahora» justo después de un «Guardar y comprobar» cuya contraseña nueva está mal (ronda 10, hallazgo 4). La
// marca de «Guardar y comprobar» la pone el MÓVIL (new Date() al acabar los PUT de los secretos) y el updated_at de los
// secretos lo pone GITHUB (su reloj, al segundo). Comparar los dos fallaba con el móvil un poco por detrás (soloComprobar
// null y el bot volvía a entrar con la contraseña que el Aulario ya rechazó): ahora se compara con la fecha de GitHub que
// guardó «Guardar y comprobar» (perfil.secretosEn).
//
// Aquí: reloj simulado (el de GitHub y sus ejecuciones) y el del móvil = ese menos `desfaseMovilMs`; un «GitHub» mínimo
// que guarda los secretos con su updated_at (truncado al segundo, como GET /actions/secrets); la app imitada con las
// mismas funciones que usa app.js (P.cambiosGuardarCuenta y P.cambiosComprobarAhora); el bot de verdad
// (planificar + ejecutar) contra el Aulario falso en 127.0.0.1. Nada sale fuera.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { ejecutar, normalizarPerfil, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

const AVISO_RECHAZO = '⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.';
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
// Abre el 09-12 a las 22:00 de Madrid (21:00 UTC)
const SOL = { id: 'vvv444', fecha: '2026-12-17', desde: '16:00', hasta: '18:00', cabinas: [{ codigo: '101' }], alternativa: 'no' };
const X = '2026-12-01T18:00:00.000Z'; // la última comprobación de cuenta («ok», con la contraseña de entonces)
const HORAS = '|52 20 * * *|';

/** Lo que pide el móvil a GitHub y lo que GitHub contesta, con dos relojes. */
async function montar({ desfaseMovilMs, inicio }) {
  let t = Date.parse(inicio); // reloj de GitHub (y de sus ejecuciones)
  const reloj = {
    ahora: () => new Date(t),
    dormir: async (ms) => void (t += ms),
    ir: (iso) => void (t = Math.max(t, Date.parse(iso))),
    avanzar: (ms) => void (t += ms),
  };
  const movil = () => new Date(t - desfaseMovilMs); // new Date() en el móvil
  const aul = await aularioFalso({ ahora: reloj.ahora, adelantoMin: 120, usuario: 'lucia', contrasena: 'buena' });
  limpiar.push(aul.cerrar);
  const dir = await mkdtemp(path.join(tmpdir(), 'guardar-reloj-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  const rp = path.join(datos, 'perfil.json');
  const leerPerfil = async () => JSON.parse(await readFile(rp, 'utf8'));
  const ponerPerfil = (p) => writeFile(rp, JSON.stringify(p));
  await ponerPerfil({ version: 1, nombre: 'Lucía', comprobar: X, avisos: { ntfy: 'cabina-reloj4' } });
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ version: 1, solicitudes: [SOL], anular: [] }));
  await writeFile(
    path.join(datos, 'estado.json'),
    JSON.stringify({
      credenciales: { estado: 'ok', mensaje: '', comprobado: X, peticion: X, nombre: 'Lucía' },
      reglas: REGLAS,
      reservasActualizado: '2026-12-09T20:00:00Z',
      catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] },
    }),
  );

  // GitHub: secretos con su valor (para la ejecución) y su updated_at (su reloj, al segundo)
  const secretos = new Map([
    ['AULARIO_USUARIO', { valor: 'lucia', updated_at: '2026-11-20T10:00:00Z' }],
    ['AULARIO_CONTRASENA', { valor: 'vieja-buena', updated_at: '2026-11-20T10:00:00Z' }],
  ]);
  const alSegundo = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const ida = 100; // ms de cada viaje (ida o vuelta) entre el móvil y GitHub
  const putSecreto = (n, valor) => {
    reloj.avanzar(2 * ida); // GET public-key
    reloj.avanzar(ida); // PUT: llega a GitHub, que lo guarda con su hora
    secretos.set(n, { valor, updated_at: alSegundo(t) });
    reloj.avanzar(ida); // y vuelve la respuesta
  };
  const getSecretos = () => {
    reloj.avanzar(ida);
    const lista = [...secretos].map(([name, s]) => ({ name, created_at: s.updated_at, updated_at: s.updated_at }));
    reloj.avanzar(ida);
    return lista;
  };
  /** Lo que tiene una ejecución: sus secretos y COMPROBAR_ANTES se fijan al empezar el job. */
  const job = async () => ({ usuario: secretos.get('AULARIO_USUARIO').valor, contrasena: secretos.get('AULARIO_CONTRASENA').valor, comprobarAntes: normalizarPerfil(await leerPerfil()).comprobar });

  // La app (app.js): guardarCredenciales y comprobarAhora, con lo que de verdad escriben en el perfil
  const app = {
    async guardarYComprobar(contrasena) {
      putSecreto('AULARIO_USUARIO', 'lucia');
      putSecreto('AULARIO_CONTRASENA', contrasena);
      // (la app lee además las fechas que GitHub les puso)
      const vistos = getSecretos();
      const marca = movil().toISOString();
      const cambios = P.cambiosGuardarCuenta(marca, vistos);
      await ponerPerfil({ ...(await leerPerfil()), version: 1, nombre: 'Lucía', ...cambios });
      reloj.avanzar(2 * ida);
      return marca;
    },
    async comprobarAhora() {
      const vistos = getSecretos();
      const marca = movil().toISOString();
      const p = await leerPerfil();
      await ponerPerfil({ ...p, version: 1, ...P.cambiosComprobarAhora(p, marca, vistos) });
      reloj.avanzar(2 * ida);
      return marca;
    },
  };

  const avisos = [];
  const pasada = ({ evento, usuario, contrasena, comprobarAntes, horasBot = null, fetchImpl = fetch }) =>
    ejecutar({
      datos,
      evento,
      usuario,
      contrasena,
      comprobarAntes,
      horasBot,
      ahora: reloj.ahora,
      dormir: reloj.dormir,
      cliente: new Aulario({ base: aul.base, dormir: reloj.dormir, fetchImpl }),
      notificar: async (_tema, m) => avisos.push(...m),
      log: () => {},
    });
  return { reloj, aul, datos, app, job, pasada, avisos, leerPerfil, secretos, logins: () => aul.st.llamadas['login.php'] ?? 0 };
}

/** fetch de un Aulario saturado: no contesta. */
const sinRespuesta = async () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};
/** fetch que, justo cuando la pasada pide login.php, deja que la app haga algo antes. */
const alEntrar = (antes) => {
  let hecho = false;
  return async (url, op) => {
    if (!hecho && String(url).endsWith('login.php')) {
      hecho = true;
      await antes();
    }
    return fetch(url, op);
  };
};

const CASOS = [
  { nombre: 'control: relojes iguales', desfaseMovilMs: 0 },
  { nombre: 'móvil 0,8 s por detrás de GitHub', desfaseMovilMs: 800 },
  { nombre: 'móvil 2 s por detrás de GitHub', desfaseMovilMs: 2000 },
  { nombre: 'móvil 5 s por detrás de GitHub', desfaseMovilMs: 5000 },
];

describe('S1: «Comprobar ahora» mientras la pasada programada espera la apertura (la app lo sugiere tras «No se pudo comprobar…»)', () => {
  for (const caso of CASOS) {
    test(`${caso.nombre}: un solo login con la contraseña mal escrita y un solo aviso`, async () => {
      const e = await montar({ desfaseMovilMs: caso.desfaseMovilMs, inicio: '2026-12-09T20:40:00.250Z' });
      // A (21:40 Madrid): «Guardar y comprobar» con la contraseña nueva mal escrita
      const A = await e.app.guardarYComprobar('mala');
      // R_A: la push de A. La apertura (21:00 UTC) queda a más de 10 min: no espera. El Aulario, saturado, no contesta
      e.reloj.avanzar(15_000);
      const rA = await e.job();
      assert.equal(rA.comprobarAntes, A);
      assert.equal(await planificar({ datos: e.datos, evento: 'push', ahora: e.reloj.ahora(), comprobarAntes: rA.comprobarAntes }), 0);
      const estA = await e.pasada({ evento: 'push', ...rA, fetchImpl: sinRespuesta });
      assert.equal(estA.ultimaEjecucion.peticion, A);
      assert.ok(estA.ultimaEjecucion.fin);
      assert.notEqual(estA.credenciales.peticion, A); // sin contestar → la app: «No se pudo comprobar…» + «Comprobar ahora»
      assert.equal(e.logins(), 0);

      // P2: la pasada programada de las 20:52 UTC (secretos «mala», COMPROBAR_ANTES = A) duerme hasta 45 s antes de las 22:00
      e.reloj.ir('2026-12-09T20:52:40Z');
      const p2 = await e.job();
      assert.equal(p2.contrasena, 'mala');
      assert.equal(p2.comprobarAntes, A);
      const espera = await planificar({ datos: e.datos, evento: 'schedule', ahora: e.reloj.ahora(), horasBot: HORAS, comprobarAntes: p2.comprobarAntes });
      assert.equal(espera, 395);
      const despierta = e.reloj.ahora().getTime() + espera * 1000;

      // 20:55 UTC, mientras P2 duerme: «Comprobar ahora» (W). Su commit lanza la push R_W, en cola detrás de P2
      e.reloj.ir('2026-12-09T20:55:00.000Z');
      const W = await e.app.comprobarAhora();
      const perfilW = await e.leerPerfil();
      const fechas = [...e.secretos.values()].map((s) => s.updated_at);

      // P2 se despierta, «Releer los datos» (ya ve W) y sigue con SUS secretos
      e.reloj.ir(new Date(despierta).toISOString());
      const est2 = await e.pasada({ evento: 'schedule', ...p2, horasBot: HORAS });
      const tras2 = e.logins();

      // R_W: arranca al acabar P2 (mismos secretos: «Comprobar ahora» no los cambia; COMPROBAR_ANTES = W)
      e.reloj.avanzar(20_000);
      const rW = await e.job();
      assert.equal(rW.comprobarAntes, W);
      const esperaW = await planificar({ datos: e.datos, evento: 'push', ahora: e.reloj.ahora(), comprobarAntes: rW.comprobarAntes });
      e.reloj.avanzar(esperaW * 1000);
      const estW = await e.pasada({ evento: 'push', ...rW });

      const diag = JSON.stringify({
        A,
        W,
        secretos_updated_at: fechas,
        soloComprobar: perfilW.soloComprobar ?? null,
        tras_P2: { credenciales: est2.credenciales.estado, peticion: est2.credenciales.peticion, logins: tras2 },
        tras_RW: { credenciales: estW.credenciales.estado, peticion: estW.credenciales.peticion, resultado: estW.ultimaEjecucion.resultado },
        logins_con_mala: e.logins(),
        avisos: e.avisos,
      });
      console.log(`  [S1 ${caso.nombre}] ${diag}`);
      assert.equal(e.logins(), 1, `vuelve a entrar con la contraseña ya rechazada: ${diag}`);
      assert.deepEqual(e.avisos, [AVISO_RECHAZO], diag);
      assert.equal(estW.credenciales.estado, 'error', diag);
      assert.equal(estW.credenciales.peticion, W, diag);
    });
  }
});

describe('S2: «Comprobar ahora» mientras la repesca ya está entrando (el caso de la ronda 9 n.º 3)', () => {
  for (const caso of CASOS) {
    test(`${caso.nombre}: la push de W copia el rechazo sin entrar ni avisar otra vez`, async () => {
      const e = await montar({ desfaseMovilMs: caso.desfaseMovilMs, inicio: '2026-12-09T20:51:00.300Z' });
      const A = await e.app.guardarYComprobar('mala');
      // R_A: la push de A espera a la apertura de las 22:00 (menos de 10 min) y el Aulario no contesta
      e.reloj.avanzar(20_000);
      const rA = await e.job();
      const esperaA = await planificar({ datos: e.datos, evento: 'push', ahora: e.reloj.ahora(), comprobarAntes: rA.comprobarAntes });
      e.reloj.avanzar(esperaA * 1000);
      const estA = await e.pasada({ evento: 'push', ...rA, fetchImpl: sinRespuesta });
      assert.equal(estA.ultimaEjecucion.peticion, A);
      assert.ok(estA.ultimaEjecucion.fin);

      // P2: repesca programada (secretos «mala», COMPROBAR_ANTES = A). Justo cuando entra, la app (aún con el estado de
      // R_A: «fallida», «Comprobar ahora» activo) guarda W
      e.reloj.ir('2026-12-09T22:52:40Z');
      const p2 = await e.job();
      let W = null;
      const est2 = await e.pasada({
        evento: 'schedule',
        ...p2,
        fetchImpl: alEntrar(async () => {
          W = await e.app.comprobarAhora();
        }),
      });
      assert.equal(est2.credenciales.estado, 'error');
      assert.equal(est2.credenciales.peticion, A);
      assert.equal(e.logins(), 1);
      assert.deepEqual(e.avisos, [AVISO_RECHAZO]);
      const perfilW = await e.leerPerfil();

      // R_W: la push de W
      e.reloj.avanzar(20_000);
      const rW = await e.job();
      assert.equal(rW.comprobarAntes, W);
      const esperaW = await planificar({ datos: e.datos, evento: 'push', ahora: e.reloj.ahora(), comprobarAntes: rW.comprobarAntes });
      e.reloj.avanzar(esperaW * 1000);
      const estW = await e.pasada({ evento: 'push', ...rW });
      const diag = JSON.stringify({
        A,
        W,
        secretos_updated_at: [...e.secretos.values()].map((s) => s.updated_at),
        soloComprobar: perfilW.soloComprobar ?? null,
        tras_RW: { credenciales: estW.credenciales.estado, peticion: estW.credenciales.peticion, resultado: estW.ultimaEjecucion.resultado },
        logins_con_mala: e.logins(),
        avisos: e.avisos,
      });
      console.log(`  [S2 ${caso.nombre}] ${diag}`);
      assert.equal(e.logins(), 1, `R_W vuelve a entrar con la contraseña ya rechazada: ${diag}`);
      assert.deepEqual(e.avisos, [AVISO_RECHAZO], `aviso repetido: ${diag}`);
      assert.equal(estW.credenciales.peticion, W, diag);
    });
  }
});

test('barrido: con qué desfase del reloj del móvil «Comprobar ahora» (justo tras «Guardar y comprobar») escribe soloComprobar', () => {
  // GitHub guarda el 2.º secreto en g (su reloj); la respuesta llega 100 ms después y el móvil pone marca = su hora
  const fila = [];
  for (const desfase of [0, 200, 500, 800, 1100, 2000, 5000]) {
    let con = 0;
    const N = 200;
    for (let i = 0; i < N; i++) {
      const g = Date.parse('2026-12-09T20:40:00.000Z') + i * 5; // fracciones de segundo repartidas
      const secs = ['AULARIO_USUARIO', 'AULARIO_CONTRASENA'].map((name) => ({ name, updated_at: new Date(Math.floor(g / 1000) * 1000).toISOString().replace('.000Z', 'Z') }));
      const marcaA = new Date(g + 100 - desfase).toISOString();
      const perfil = P.cambiosGuardarCuenta(marcaA, secs);
      const W = new Date(g + 600_000 - desfase).toISOString();
      if (P.cambiosComprobarAhora(perfil, W, secs).soloComprobar) con++;
    }
    fila.push({ desfaseMovilMs: desfase, conSoloComprobar: `${Math.round((100 * con) / N)} %` });
  }
  console.log(`  barrido: ${JSON.stringify(fila)}`);
  for (const f of fila) assert.equal(f.conSoloComprobar, '100 %', `con el móvil ${f.desfaseMovilMs} ms por detrás, «Comprobar ahora» no dice que los secretos no cambiaron: ${JSON.stringify(fila)}`);
});

test('con la fecha de GitHub en el perfil: los mismos secretos → soloComprobar (con cualquier reloj del móvil); otros (C5) → null', () => {
  const sec = (u, c) => [
    { name: 'AULARIO_USUARIO', updated_at: u },
    { name: 'AULARIO_CONTRASENA', updated_at: c },
  ];
  // «Guardar y comprobar» con el móvil 10 min por detrás: la marca es «de antes» que los secretos, pero son los mismos
  const A = '2026-12-09T20:30:00.100Z';
  const perfilA = { version: 1, ...P.cambiosGuardarCuenta(A, sec('2026-12-09T20:40:00Z', '2026-12-09T20:40:01Z')) };
  assert.equal(perfilA.secretosEn, '2026-12-09T20:40:01.000Z');
  const W = '2026-12-09T20:45:00.000Z';
  assert.deepEqual(P.cambiosComprobarAhora(perfilA, W, sec('2026-12-09T20:40:00Z', '2026-12-09T20:40:01Z')).soloComprobar, { marca: W, antes: A, cadena: [A] });
  // C5: otro «Guardar y comprobar» guardó secretos nuevos y no llegó a escribir el perfil → no se sabe cuáles tiene la pasada
  assert.equal(P.cambiosComprobarAhora(perfilA, W, sec('2026-12-09T20:40:00Z', '2026-12-09T20:44:10Z')).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora(perfilA, W, sec('2026-12-09T20:44:10Z', '2026-12-09T20:44:10Z')).soloComprobar, null);
  // Sin poder leerlos al guardar (la app no pide entonces la comprobación) no hay fecha; sin ella, o sin poder leerlos ahora, null
  assert.equal(P.cambiosGuardarCuenta(A, null).secretosEn, null);
  assert.equal(P.cambiosComprobarAhora({ ...perfilA, secretosEn: null }, W, sec('2026-12-09T20:30:00Z', '2026-12-09T20:30:00Z')).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora(perfilA, W, null).soloComprobar, null);
  // Una 2.ª «Comprobar ahora» (W2 sustituye a W): la misma fecha, y la cadena sigue hasta A
  const perfilW = { ...perfilA, ...P.cambiosComprobarAhora(perfilA, W, sec('2026-12-09T20:40:00Z', '2026-12-09T20:40:01Z')) };
  assert.equal(perfilW.secretosEn, perfilA.secretosEn);
  assert.deepEqual(P.cambiosComprobarAhora(perfilW, '2026-12-09T20:50:00.000Z', sec('2026-12-09T20:40:00Z', '2026-12-09T20:40:01Z')).soloComprobar, { marca: '2026-12-09T20:50:00.000Z', antes: W, cadena: [A, W] });
});
