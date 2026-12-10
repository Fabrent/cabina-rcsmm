// volea: cómo se llenan las cabinas después. Tras la volea, cuántas cabinas del catálogo quedan libres en cada franja a
// T+60, T+120 y T+180 s, solo mirando: una búsqueda por franja, un intento, 20 s como mucho, nada con el Aulario
// frenando, nada mientras alguna franja se intenta (la ráfaga y su prórroga apuntan lo que ven sus búsquedas) ni con la
// pasada aún viva, y la pasada como mucho hasta T+200 s. No cambia reservas, solicitudes ni avisos. Mismo banco que
// pruebas/volea-r6.test.js (tiempo, red y Aulario virtuales, sin sockets).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario, aFechaAulario } from '../bot/aulario.js';
import { ejecutar } from '../bot/main.js';
import { V } from '../bot/volea.js';
import { aularioFalso } from './aulario-falso.js';
import { redVirtual } from './red-virtual.js';
import { relojVirtual } from './reloj-virtual.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

const T = Date.parse('2026-12-09T21:00:00Z'); // 22:00 en Madrid: abre el 17-12
const FECHA = '2026-12-17';
const CATALOGO = [
  { codigo: '101', nombre: 'Cabina 1', servicios: 'Piano vertical' },
  { codigo: '102', nombre: 'Cabina 2', servicios: 'Piano vertical' },
  { codigo: '103', nombre: 'Cabina 3', servicios: 'Piano de cola' },
  { codigo: '201', nombre: 'Aula 20', servicios: 'Piano vertical, Atril' },
];
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false, maxReservasDia: 3 };
const PREVIO = { credenciales: { estado: 'ok' }, reglas: REGLAS, reservasActualizado: '2026-12-09T20:00:00Z', catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO } };
const sol = (o = {}) => ({ id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera', ...o });
const MANANA = sol({ id: 'mmm111', desde: '10:00', hasta: '12:00' });
const DOS = [MANANA, sol()];
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };
const TEXTO_REAL = 'El tiempo máximo de anticipación para las reservas es de 7 días';

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-llenado-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

const cuerpo = (op) => {
  try {
    return op?.body ? JSON.parse(op.body) : {};
  } catch {
    return {};
  }
};

/** Como en volea-r6.test.js. `busq`: cada búsqueda que sale del bot ({ t: ms desde T, fecha, desde }); `avisoEn`: cuándo
 *  salió el aviso (ms desde T); `cli`: el cliente del Aulario. `alPrincipio(e)`: antes de correr (p. ej. programar algo). */
async function apertura({ inicio = new Date(T - 117_000).toISOString(), solicitudes = DOS, estado = PREVIO, perfil = AVISOS, falso = {}, st = {}, red = {}, volea = true, procesar = null, envolverFetch = null, alPrincipio = null } = {}) {
  const rv = relojVirtual(inicio, { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3, ...falso });
  Object.assign(aul.st, { maxDia: 3, ...st });
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const net = redVirtual(rv, aul, red);
  const dir = await carpeta({ perfil, solicitudes, estado });
  const e = { rv, aul, datos: dir, avisos: [], logs: [], busq: [], avisoEn: null };
  const f0 = envolverFetch ? envolverFetch(net.fetch, rv, aul) : net.fetch;
  const f = (url, op = {}) => {
    const d = cuerpo(op);
    if (d.accion === 'buscarDisponibilidad') e.busq.push({ t: rv.ahora().getTime() - T, fecha: d.datetimepicker1, desde: d.datetimepicker2 });
    return f0(url, op);
  };
  e.cli = new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() });
  e.correr = () => {
    alPrincipio?.(e);
    return rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'workflow_dispatch',
        usuario: 'lucia',
        contrasena: 'buena',
        ahora: rv.ahora,
        dormir: rv.dormir,
        cliente: e.cli,
        notificar: async (tema, m) => {
          e.avisos.push(...m);
          e.avisoEn = rv.ahora().getTime() - T;
        },
        log: (...a) => e.logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
        volea,
      }),
    );
  };
  return e;
}

/** Lo mismo sin medir el llenado (sin momentos: tampoco lo de la prórroga), para comparar. */
async function sinLlenado(fn) {
  const antes = V.LLENADO_S;
  V.LLENADO_S = [];
  try {
    return await fn();
  } finally {
    V.LLENADO_S = antes;
  }
}

const mias = (aul) => aul.st.reservas.filter((r) => r.propia);
const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar');
const finDe = (est) => Date.parse(est.ultimaEjecucion.fin) - T;
/** La T del Aulario según la volea (ms desde T): el primer momento sale justo a T+60 s de esa hora. */
const tAulario = (e) => e.busq.find((b) => b.t >= 60_000).t - 60_000;
const llenadoDe = (est) => est.aperturas?.at(-1)?.llenado;
const lineas = (e) => e.logs.filter((l) => l.includes('[volea] llenado')).map((l) => l.replace(/^\S+ /, ''));
const traza = (e, est) => `${JSON.stringify(llenadoDe(est))}\n${JSON.stringify(est.solicitudes)}\n${e.logs.join('\n')}`;
/** El estado sin lo que cambia con el llenado (cuándo acabó la pasada, cuántas peticiones, los puntos). */
const sinPuntos = (est) => {
  const c = structuredClone(est);
  for (const ap of c.aperturas || []) delete ap.llenado;
  delete c.ultimaEjecucion;
  delete c.actualizado;
  return c;
};
const colgar = (op) => new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));
/** Las búsquedas (todas, o las que cumplan `cuales`) no contestan nunca: cada una espera hasta que el bot se rinde. */
const busquedasColgadas =
  (cuales = () => true) =>
  (f) =>
  (url, op = {}) => {
    const d = cuerpo(op);
    return d.accion === 'buscarDisponibilidad' && cuales(d) ? colgar(op) : f(url, op);
  };
/** Días ya abiertos (otra fecha) que la pasada intenta tras la apertura: con sus búsquedas colgadas, ~63 s cada uno. */
const otrosDias = (n) => Array.from({ length: n }, (_, i) => sol({ id: `otr${i}00`, fecha: `2026-12-1${i + 1}`, desde: '16:00', hasta: '17:00' }));
const deOtroDia = (d) => d.datetimepicker1 !== aFechaAulario(FECHA);
/** Escenas que se repiten: otros que cogen cabinas después; todas cogidas al abrir; reservas con «aún no» hasta T+200 s. */
const RIVALES = { rivales: [rival(90_000, '103'), rival(150_000, '201'), rival(100_000, '102', { desde: '10:00', hasta: '12:00' })] };
const OCUPADAS = { rivales: ['101', '102', '103', '201'].map((a, i) => rival(5 + i, a)) };
const AUN_NO_HASTA_200 = (e) => {
  e.aul.st.avisoReserva = TEXTO_REAL;
  e.rv.programar(T + 200_000 - e.rv.ahora().getTime(), () => (e.aul.st.avisoReserva = null));
};

describe('volea: cómo se llenan las cabinas después', () => {
  test('L1 a T+60, T+120 y T+180 s, cuántas quedan libres de las del catálogo en cada franja; nada en el primer minuto; la pasada y su aviso, antes de T+200 s', async () => {
    const e = await apertura({ red: RIVALES });
    const est = await e.correr();
    assert.equal(est.solicitudes.mmm111.estado, 'reservada', traza(e, est));
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    // (el bot se queda la 101 en las dos; luego otros cogen la 103 y la 201 por la tarde y la 102 por la mañana)
    assert.deepEqual(
      llenadoDe(est),
      [
        { t: 60, franja: '10:00–12:00', libres: 3, de: 4 },
        { t: 60, franja: '18:00–20:00', libres: 3, de: 4 },
        { t: 120, franja: '10:00–12:00', libres: 2, de: 4 },
        { t: 120, franja: '18:00–20:00', libres: 2, de: 4 },
        { t: 180, franja: '10:00–12:00', libres: 2, de: 4 },
        { t: 180, franja: '18:00–20:00', libres: 1, de: 4 },
      ],
      traza(e, est),
    );
    assert.deepEqual(lineas(e), [
      '[volea] llenado T+60 s · 10:00–12:00: 3 libres de 4 · 18:00–20:00: 3 de 4',
      '[volea] llenado T+120 s · 10:00–12:00: 2 libres de 4 · 18:00–20:00: 2 de 4',
      '[volea] llenado T+180 s · 10:00–12:00: 2 libres de 4 · 18:00–20:00: 1 de 4',
    ]);
    // Ninguna búsqueda en el primer minuto tras la volea; luego una por franja y momento (escalonadas 1 s), sin más
    assert.deepEqual(
      e.busq.filter((b) => b.t > 5_000 && b.t < 60_000),
      [],
    );
    const tras = e.busq.filter((b) => b.t >= 60_000);
    assert.deepEqual(
      tras.map((b) => [Math.floor(b.t / 1000), b.desde]),
      [
        [60, '10:00'],
        [61, '18:00'],
        [120, '10:00'],
        [121, '18:00'],
        [180, '10:00'],
        [181, '18:00'],
      ],
    );
    assert.ok(finDe(est) >= 180_000 && finDe(est) - tAulario(e) <= 200_000, `fin T+${finDe(est) / 1000} s`);
    assert.ok(e.avisoEn != null && e.avisoEn - tAulario(e) <= 200_000, `aviso T+${e.avisoEn / 1000} s`);
    assert.ok(e.avisos.some((m) => m.startsWith('✅ Reservada')), JSON.stringify(e.avisos));
    // Nada personal en los puntos
    assert.ok(!/lucia|buena|Cabina|Aula/.test(JSON.stringify(llenadoDe(est))));
    assert.equal(est.ultimaEjecucion.resultado, 'ok');
  });

  test('L2 las búsquedas no contestan: «sin respuesta» (un intento cada una) y la pasada y su aviso acaban como tarde a T+200 s; luego, nada', async () => {
    const e = await apertura({ envolverFetch: busquedasColgadas() });
    const est = await e.correr();
    assert.equal(est.solicitudes.mmm111.estado, 'reservada', traza(e, est));
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    const r = 'sin respuesta';
    assert.deepEqual(
      llenadoDe(est),
      [60, 120, 180].flatMap((t) => [
        { t, franja: '10:00–12:00', r },
        { t, franja: '18:00–20:00', r },
      ]),
      traza(e, est),
    );
    assert.equal(lineas(e)[0], '[volea] llenado T+60 s · 10:00–12:00: sin respuesta · 18:00–20:00: sin respuesta');
    assert.equal(e.busq.filter((b) => b.t >= 60_000).length, 6, JSON.stringify(e.busq));
    // (T+200 s del Aulario: la hora a la que la volea dispara, aquí unos ms después de la del bot)
    assert.ok(tAulario(e) < 1_000 && finDe(est) - tAulario(e) <= 200_000, `fin T+${finDe(est) / 1000} s`);
    assert.ok(e.avisoEn != null && e.avisoEn - tAulario(e) <= 200_000, `aviso T+${e.avisoEn / 1000} s`);
    // Acabada la pasada, ni una búsqueda más ni otra escritura del estado
    const guardado = await readFile(path.join(e.datos, 'estado.json'), 'utf8');
    const n = e.busq.length;
    await e.rv.conducir(e.rv.dormir(10 * 60_000));
    assert.equal(e.busq.length, n);
    assert.equal(await readFile(path.join(e.datos, 'estado.json'), 'utf8'), guardado);
  });

  test('L3 no cambia reservas, solicitudes, anulaciones ni avisos (otros que cogen cabinas, todas cogidas, búsquedas colgadas, «aún no» hasta T+200 s)', async () => {
    const escenas = { rivales: { red: RIVALES }, ocupadas: { red: OCUPADAS }, colgadas: { envolverFetch: busquedasColgadas() }, aunNo: { alPrincipio: AUN_NO_HASTA_200 } };
    for (const [nombre, sc] of Object.entries(escenas)) {
      const a = await apertura(sc);
      const con = await a.correr();
      const b = await apertura(sc);
      const sin = await sinLlenado(() => b.correr());
      assert.ok(llenadoDe(con)?.length, `${nombre}: sin puntos\n${traza(a, con)}`);
      assert.equal(llenadoDe(sin), undefined, nombre);
      assert.deepEqual(sinPuntos(con), sinPuntos(sin), nombre);
      assert.deepEqual(mias(a.aul), mias(b.aul), nombre);
      assert.deepEqual(reservasDe(a.aul), reservasDe(b.aul), nombre);
      assert.deepEqual(a.avisos, b.avisos, nombre);
      assert.equal(con.ultimaEjecucion.resultado, sin.ultimaEjecucion.resultado, nombre);
    }
  });

  test('L4 con el Aulario frenando (403/429) no sale ninguna: «frenada»; y tras su propio 403/429, ninguna más', async () => {
    for (const status of [403, 429]) {
      const e = await apertura({
        procesar: (orig, aul, rv) => (fichero, d) => (d.accion === 'buscarDisponibilidad' && rv.ahora().getTime() >= T + 30_000 ? { __http: status } : orig(fichero, d)),
      });
      const est = await e.correr();
      assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
      const r = 'frenada';
      assert.deepEqual(
        llenadoDe(est),
        [60, 120, 180].flatMap((t) => [
          { t, franja: '10:00–12:00', r },
          { t, franja: '18:00–20:00', r },
        ]),
        `${status}\n${traza(e, est)}`,
      );
      assert.equal(e.busq.filter((b) => b.t >= 30_000).length, 1, `${status}: solo la primera sale\n${JSON.stringify(e.busq)}`);
    }
    // Frenado por otra cosa de la pasada (el freno de búsquedas del cliente hasta T+80 s): a T+60 s no sale; a T+120 s sí
    const e = await apertura({
      alPrincipio: (x) => x.rv.programar(T + 59_000 - x.rv.ahora().getTime(), () => (x.cli.frenoBusqueda.hasta = T + 80_000)),
    });
    const est = await e.correr();
    assert.deepEqual(
      llenadoDe(est).map((p) => [p.t, p.franja, p.r || `${p.libres}/${p.de}`]),
      [
        [60, '10:00–12:00', 'frenada'],
        [60, '18:00–20:00', 'frenada'],
        [120, '10:00–12:00', '3/4'],
        [120, '18:00–20:00', '3/4'],
        [180, '10:00–12:00', '3/4'],
        [180, '18:00–20:00', '3/4'],
      ],
      traza(e, est),
    );
    assert.deepEqual(
      e.busq.filter((b) => b.t > 5_000 && b.t < 80_000),
      [],
    );
  });

  test('L5 mientras la ráfaga de después intenta una franja, no sale: la ráfaga apunta lo que ven sus búsquedas, sin peticiones de más', async () => {
    const e = await apertura({ red: OCUPADAS });
    const est = await e.correr();
    assert.equal(est.solicitudes.mmm111.estado, 'reservada', traza(e, est));
    assert.equal(est.solicitudes.aaa111.estado, 'sin_hueco', traza(e, est));
    const ll = llenadoDe(est);
    const propios = ll.filter((p) => !p.origen);
    const deRafaga = ll.filter((p) => p.origen === 'prórroga');
    // A T+60 s seguía la volea y a T+120 s la ráfaga: solo T+180 s (ya acabada)
    assert.deepEqual(
      propios,
      [
        { t: 180, franja: '10:00–12:00', libres: 3, de: 4 },
        { t: 180, franja: '18:00–20:00', libres: 0, de: 4 },
      ],
      traza(e, est),
    );
    assert.ok(lineas(e).includes('[volea] llenado T+120 s: sin medir (alguna franja aún se intenta o no está resuelta)'), lineas(e).join('\n'));
    // Lo de la ráfaga: como mucho uno por franja y minuto, desde T+60 s
    assert.ok(deRafaga.length >= 2, traza(e, est));
    for (const p of deRafaga) assert.deepEqual({ ...p, t: 0 }, { t: 0, franja: '18:00–20:00', libres: 0, de: 4, origen: 'prórroga' });
    assert.ok(deRafaga.every((p) => p.t >= 60 && p.t < 180));
    assert.equal(new Set(deRafaga.map((p) => Math.floor(p.t / 60))).size, deRafaga.length);
    assert.ok(lineas(e).some((l) => /^\[volea\] llenado T\+\d+ s \(prórroga\) · 18:00–20:00: 0 libres de 4$/.test(l)), lineas(e).join('\n'));
    // Las mismas búsquedas que sin medir el llenado hasta que acaba la ráfaga; después, las dos de T+180 s
    const b = await apertura({ red: OCUPADAS });
    await sinLlenado(() => b.correr());
    assert.deepEqual(
      e.busq.filter((x) => x.t < 175_000),
      b.busq,
    );
    assert.deepEqual(
      e.busq.filter((x) => x.t >= 175_000).map((x) => x.desde),
      ['10:00', '18:00'],
    );
  });

  test('L6 prórroga «aún no» (las reservas dicen el texto del plazo hasta T+200 s): ningún momento sale; la prórroga apunta lo suyo desde T+60 s y la pasada no se alarga', async () => {
    const e = await apertura({ alPrincipio: AUN_NO_HASTA_200 });
    const est = await e.correr();
    assert.equal(est.solicitudes.mmm111.estado, 'reservada', traza(e, est));
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    const ll = llenadoDe(est);
    assert.ok(ll.length >= 2 && ll.every((p) => p.origen === 'prórroga' && p.t >= 60 && p.de === 4), traza(e, est));
    for (const m of [60, 120, 180]) assert.ok(lineas(e).includes(`[volea] llenado T+${m} s: sin medir (alguna franja aún se intenta o no está resuelta)`), lineas(e).join('\n'));
    // (la ráfaga ya buscaba en el primer minuto: eso no se apunta)
    assert.ok(e.busq.some((b) => b.t > 21_000 && b.t < 60_000));
    const b = await apertura({ alPrincipio: AUN_NO_HASTA_200 });
    const sin = await sinLlenado(() => b.correr());
    assert.deepEqual(e.busq, b.busq);
    assert.equal(finDe(est), finDe(sin));
    assert.ok(finDe(sin) > 200_000);
  });

  test('L7 con la pasada viva por otra cosa (otros días con búsquedas colgadas), ningún momento sale a la vez que ella; con ella ya acabada, sí; T+300 s, nunca', async () => {
    const sc = (n) => ({ solicitudes: [...DOS, ...otrosDias(n)], envolverFetch: busquedasColgadas(deOtroDia) });
    // 5 y 4 días: la pasada sigue pasado T+180 s → ningún momento (ni la alarga); 2: acaba a T+13x s → solo T+180 s
    for (const [n, ts] of [
      [5, []],
      [4, []],
      [2, [180]],
    ]) {
      const a = await apertura(sc(n));
      const est = await a.correr();
      const b = await apertura(sc(n));
      const sin = await sinLlenado(() => b.correr());
      assert.deepEqual([...new Set((llenadoDe(est) || []).map((p) => p.t))], ts, `${n}\n${traza(a, est)}`);
      // Mientras sigue la pasada, ninguna búsqueda de la apertura después de la volea
      assert.deepEqual(
        a.busq.filter((x) => x.fecha === aFechaAulario(FECHA) && x.t > 5_000 && x.t < finDe(sin)),
        [],
        `${n}`,
      );
      for (const m of [60, 120, 180].filter((x) => !ts.includes(x))) assert.ok(lineas(a).includes(`[volea] llenado T+${m} s: sin medir (la pasada sigue con otra cosa)`), `${n}: ${lineas(a).join('\n')}`);
      if (ts.length) assert.ok(finDe(est) <= 201_000, `${n}: fin T+${finDe(est) / 1000} s`);
      else {
        assert.equal(finDe(est), finDe(sin), `${n}: misma hora de fin`);
        assert.equal(a.avisoEn, b.avisoEn, `${n}: el aviso, a la misma hora`);
      }
    }
    // Sin días de más: acaba a T+18x s, sin T+300 s
    const c = await apertura();
    const est = await c.correr();
    assert.ok(!llenadoDe(est).some((p) => p.t === 300));
  });

  test('L8 nada sin volea: "volea": false en el perfil, ni la apertura de las 00:00', async () => {
    const a = await apertura({ perfil: { ...AVISOS, volea: false }, red: OCUPADAS });
    const est = await a.correr();
    assert.equal(est.solicitudes.mmm111.estado, 'reservada', traza(a, est));
    assert.ok(!(est.aperturas || []).some((ap) => ap.llenado));
    assert.deepEqual(lineas(a), []);
    assert.ok(finDe(est) < 180_000, `fin T+${finDe(est) / 1000} s`);
    // La de las 00:00 (tras un «aún no» a las 22:00): el camino de siempre, sin llenado
    const prev = { ...PREVIO, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 3, ultimoIntento: '2026-12-09T21:10:00.000Z', vistaCerrada: '2026-12-09T21:10:00.000Z' } } };
    const b = await apertura({ inicio: '2026-12-09T22:59:15Z', solicitudes: [sol()], estado: prev, falso: { adelantoMin: 0 } });
    const noche = await b.correr();
    assert.equal(noche.solicitudes.aaa111.estado, 'reservada', traza(b, noche));
    assert.ok(!(noche.aperturas || []).some((ap) => ap.llenado));
    assert.deepEqual(lineas(b), []);
  });
});
