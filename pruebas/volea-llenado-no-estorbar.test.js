// volea: el llenado no estorba a lo que la pasada sigue haciendo en el Aulario. Tras la volea, la pasada puede seguir con
// otros días ya abiertos (como el 09-12), con la anulación que pidió la app y el reintento que libera, o con la limpieza de
// una reserva de más: las búsquedas del llenado pasan por los mismos limitadores (por IP) y la misma cola del Aulario, así
// que a la vez que eso pueden hacerle perder una reserva o una anulación. Con y sin llenado, lo mismo. Mismo banco que
// pruebas/volea-llenado.test.js (tiempo, red y Aulario virtuales, sin sockets).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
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
/** Días ya abiertos (otras fechas) que la pasada intenta después de la apertura. */
const otrosDias = (n) => Array.from({ length: n }, (_, i) => sol({ id: `otr${i}00`, fecha: `2026-12-1${i + 1}`, desde: '16:00', hasta: '17:00' }));
const MIA_7777 = { propia: true, id: '7777', aula: '201', fecha: FECHA, desde: '14:00', hasta: '15:00' };

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-no-estorbar-'));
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

/** Como en volea-llenado.test.js, más `desfase` (reloj del Aulario − el local), `reservas` (las que ya tiene) y `anular`.
 *  `busq`: cada búsqueda que sale del bot ({ t: ms desde T, fecha }); `avisoEn`: cuándo salen los avisos. */
async function apertura({ solicitudes = DOS, anular = [], reservas = [], desfase = 0, st = {}, red = {}, procesar = null, envolverFetch = null } = {}) {
  const rv = relojVirtual(new Date(T - 117_000).toISOString(), { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => new Date(rv.ahora().getTime() + desfase), adelantoMin: 120, sinServidor: true, maxNumero: 3 });
  Object.assign(aul.st, { maxDia: 3, ...st });
  aul.st.reservas.push(...reservas.map((r) => ({ ...r })));
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const net = redVirtual(rv, aul, { desfase, ...red });
  const dir = await carpeta({ perfil: AVISOS, solicitudes, anular, estado: PREVIO });
  const e = { rv, aul, avisos: [], logs: [], busq: [], avisoEn: null };
  const g = envolverFetch ? envolverFetch(net.fetch, rv) : net.fetch;
  const f = (url, op = {}) => {
    const d = cuerpo(op);
    if (d.accion === 'buscarDisponibilidad') e.busq.push({ t: rv.ahora().getTime() - T, fecha: d.datetimepicker1 });
    return g(url, op);
  };
  const cli = new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() });
  e.correr = () =>
    rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'workflow_dispatch',
        usuario: 'lucia',
        contrasena: 'buena',
        ahora: rv.ahora,
        dormir: rv.dormir,
        cliente: cli,
        notificar: async (tema, m) => {
          e.avisoEn ??= rv.ahora().getTime() - T;
          e.avisos.push(...m);
        },
        log: (...a) => e.logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
        volea: true,
      }),
    );
  return e;
}

async function sinLlenado(fn) {
  const antes = V.LLENADO_S;
  V.LLENADO_S = [];
  try {
    return await fn();
  } finally {
    V.LLENADO_S = antes;
  }
}

const colgar = (op) => new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));
/** Las búsquedas que salen entre T − 10 s y T + `hasta` no contestan nunca (a las 22:00 del 09-12, así); `cuales(d)` filtra. */
const colgadasHasta =
  (hasta, cuales = () => true) =>
  (f, rv) =>
  (url, op = {}) => {
    const d = cuerpo(op);
    const t = rv.ahora().getTime();
    return d.accion === 'buscarDisponibilidad' && t >= T - 10_000 && t <= T + hasta && cuales(d) ? colgar(op) : f(url, op);
  };
/** Limitador de búsquedas por IP delante del Aulario: como mucho una cada `cadaMs`; la de más, 429 con Retry-After. */
const limiteBusquedas = (cadaMs) => (f, rv) => {
  let ultima = -Infinity;
  return (url, op = {}) => {
    const t = rv.ahora().getTime();
    if (cuerpo(op).accion !== 'buscarDisponibilidad') return f(url, op);
    if (t - ultima < cadaMs) {
      const ra = String(Math.ceil((cadaMs - (t - ultima)) / 1000));
      return new Promise((ok) => rv.programar(30, () => ok({ ok: false, status: 429, headers: new Headers({ date: new Date(t).toUTCString(), 'retry-after': ra }), text: async () => '' })));
    }
    ultima = t;
    return f(url, op);
  };
};

/** Lo que cuenta para la persona: cómo acaba cada solicitud, qué reservas tiene, qué se anuló y qué avisos le llegan. */
const resultado = (e, est) => ({
  solicitudes: Object.fromEntries(Object.entries(est.solicitudes).map(([id, x]) => [id, `${x.estado}/${x.motivo || ''}/${x.aula || ''}`])),
  reservas: e.aul.st.reservas.filter((r) => r.propia).map((r) => `${r.fecha} ${r.desde} ${r.aula}`).sort(),
  anuladas: (est.anuladas || []).map((a) => `${a.id}:${a.motivo || ''}`),
  avisos: e.avisos,
});
const traza = (e, est) => `${JSON.stringify(est.aperturas?.at(-1)?.llenado)}\n${e.logs.join('\n')}`;

/** La misma escena con y sin llenado: lo mismo para la persona. Devuelve la de con llenado. */
async function igualQueSinLlenado(nombre, sc) {
  const a = await apertura(sc);
  const con = await a.correr();
  const b = await apertura(sc);
  const sin = await sinLlenado(() => b.correr());
  // (el llenado sí estaba: dice algo de cada momento, aunque sea «sin medir»)
  assert.ok(a.logs.some((l) => l.includes('[volea] llenado T+')), `${nombre}: sin llenado\n${traza(a, con)}`);
  assert.deepEqual(resultado(a, con), resultado(b, sin), `${nombre}\n${traza(a, con)}`);
  return { con, a, sin, b };
}
const finDe = (est) => Date.parse(est.ultimaEjecucion.fin) - T;

describe('volea: el llenado no estorba a lo que la pasada sigue haciendo en el Aulario', () => {
  test('N1 otro día ya abierto que la pasada intenta tras la volea, con un limitador de búsquedas por IP (una cada 10 s): no lo pierde', async () => {
    // (las búsquedas de antes de T+60 s no contestan: el otro día 11-12 se queda sin respuesta y el 12-12 busca a T+64 s)
    const sc = { solicitudes: [sol(), ...otrosDias(2)], envolverFetch: (f, rv) => colgadasHasta(60_000)(limiteBusquedas(10_000)(f, rv), rv) };
    const { con, a } = await igualQueSinLlenado('N1', sc);
    assert.equal(con.solicitudes.otr100.estado, 'reservada', traza(a, con));
    // Lo que se mide, después de acabar la pasada (a T+60 s aún buscaba el 12-12)
    assert.deepEqual(
      con.aperturas.at(-1).llenado.map((p) => p.t),
      [120, 180],
      traza(a, con),
    );
    assert.ok(a.logs.some((l) => l.includes('[volea] llenado T+60 s: sin medir (la pasada sigue con otra cosa)')), traza(a, con));
  });

  test('N2 la limpieza de la reserva de más del final de la pasada (tras otros días) no se queda sin respuesta por la cola del Aulario', async () => {
    // Un solo trabajador y búsquedas de 25 s; la reserva de más no se pudo anular al acabar la volea (HTTP 500 hasta T+5 s)
    const sc = {
      solicitudes: [MANANA, sol({ id: 'otr000', fecha: '2026-12-11', desde: '16:00', hasta: '17:00', cabinas: [{ codigo: '101' }], alternativa: 'no' }), sol({ id: 'otr100', fecha: '2026-12-12', desde: '16:00', hasta: '17:00' })],
      desfase: 400,
      reservas: [MIA_7777],
      anular: [{ id: '7777' }],
      red: {
        ida: 45,
        vuelta: 10,
        trabajadores: 1,
        proceso: (d, srv, f) => (d?.accion === 'buscarDisponibilidad' ? 25_000 : d?.accion === 'reservarDisponibilidad' || f === '__ajena' ? 400 : 80),
        rivales: [
          { t: T + 140_000, aula: '103', fecha: '2026-12-11', desde: '16:00', hasta: '17:00' },
          { t: T + 83_000, aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '17:00' },
          { t: T + 21_000, aula: '102', fecha: '2026-12-12', desde: '16:00', hasta: '17:00' },
        ],
      },
      envolverFetch: (f, rv) => colgadasHasta(30_000)(f, rv),
      procesar: (orig, aul, rv) => (fichero, d) => (d.accion === 'borrarDisponibilidad' && rv.ahora().getTime() < T + 5_000 ? { __http: 500 } : orig(fichero, d)),
    };
    const { con, a } = await igualQueSinLlenado('N2', sc);
    assert.ok(con.anuladas.some((x) => x.motivo === 'duplicada'), traza(a, con));
    assert.ok(a.avisos.some((m) => m.startsWith('Conseguí 2 cabinas')), JSON.stringify(a.avisos));
  });

  test('N3 la anulación que pidió la app libera cupo y la franja se reintenta a T+6x s: el freno de un 403/429 del llenado no la retrasa', async () => {
    // Cupo de 2 por día lleno con una reserva que la app pidió anular: la franja de la tarde da «máximo». La anulación falla
    // antes de la apertura (HTTP 500) y entra después; la lista de después no contesta dos veces. Otras personas cogen las
    // cabinas de la tarde a T+65–68 s
    const sc = {
      solicitudes: DOS,
      st: { maxDia: 2 },
      reservas: [MIA_7777],
      anular: [{ id: '7777' }],
      red: {
        proceso: (d, srv) => (d?.accion === 'borrarDisponibilidad' && srv > T ? 18_000 : 150),
        rivales: ['101', '102', '103', '201'].map((aula, i) => ({ t: T + 65_000 + i * 1000, aula, fecha: FECHA, desde: '18:00', hasta: '20:00' })),
      },
      envolverFetch: (f, rv) => limiteBusquedas(10_000)(f, rv),
      procesar: (orig, aul, rv) => {
        let borrada = false;
        let listas = 0;
        return (fichero, d) => {
          if (d.accion === 'borrarDisponibilidad') {
            if (rv.ahora().getTime() < T) return { __http: 500 };
            borrada = true;
          } else if (fichero === 'gestionpre.php' && !d.accion && borrada && ++listas <= 2) return { __colgar: true };
          return orig(fichero, d);
        };
      },
    };
    const { con, a } = await igualQueSinLlenado('N3', sc);
    assert.equal(con.solicitudes.aaa111.estado, 'reservada', traza(a, con));
  });

  test('N4 sin limitador: la cola del Aulario (2 trabajadores, búsquedas de 12 s) no deja sin respuesta la búsqueda de otro día', async () => {
    const sc = {
      solicitudes: [...DOS, ...otrosDias(2)],
      red: { trabajadores: 2, proceso: (d, srv, f) => (d?.accion === 'buscarDisponibilidad' ? 12_000 : d?.accion === 'reservarDisponibilidad' || f === '__ajena' ? 150 : 3_000) },
      envolverFetch: (f, rv) => colgadasHasta(100_000, (d) => d.datetimepicker1 !== '17/12/2026')(f, rv),
    };
    const { con, a } = await igualQueSinLlenado('N4', sc);
    assert.equal(con.solicitudes.otr100.estado, 'reservada', traza(a, con));
    // (la pasada acaba a T+13x s: a T+180 s sí se mide)
    assert.deepEqual(
      [...new Set(con.aperturas.at(-1).llenado.map((p) => p.t))],
      [180],
      traza(a, con),
    );
  });

  test('N5 con la pasada viva pasado T+300 s por otros días, el llenado no la alarga ni busca cuando ya ha acabado: el aviso, a la misma hora', async () => {
    // 5 días de más con sus búsquedas colgadas hasta T+295 s; la del último tarda 4 s y la pasada acaba a T+300,3 s. Las
    // del 17-12 desde T+299 s no contestan
    const sc = {
      solicitudes: [...DOS, ...otrosDias(5)],
      envolverFetch: (f, rv) => (url, op = {}) => {
        const d = cuerpo(op);
        const t = rv.ahora().getTime() - T;
        if (d.accion !== 'buscarDisponibilidad') return f(url, op);
        if (d.datetimepicker1 === '17/12/2026') return t >= 299_000 ? colgar(op) : f(url, op);
        return t <= 295_000 ? colgar(op) : new Promise((ok) => rv.programar(4_000, ok)).then(() => f(url, op));
      },
    };
    const { con, a, sin, b } = await igualQueSinLlenado('N5', sc);
    assert.ok(finDe(sin) > 300_000 && finDe(sin) < 301_000, `sin llenado acaba a T+${finDe(sin) / 1000} s`);
    assert.equal(finDe(con), finDe(sin), `fin\n${traza(a, con)}`);
    assert.equal(a.avisoEn, b.avisoEn, 'el aviso');
    assert.deepEqual(
      a.busq.filter((x) => x.fecha === '17/12/2026' && x.t > 5_000),
      [],
      traza(a, con),
    );
  });
});
