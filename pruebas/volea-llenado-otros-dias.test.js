// volea: el llenado de después no estorba a los otros días de la pasada. Tras la volea, la pasada intenta también los
// días que ya estaban abiertos (p. ej. el 09-12, dos días «lo sigo intentando por si alguien anula»); si el Aulario
// limita las búsquedas por IP (más de dos en 5 s → 403 y las búsquedas bloqueadas 30 s), las búsquedas del llenado junto a
// las de esos días les quitan la reserva. Mientras sigue la pasada, el llenado no busca. Mismo banco que
// pruebas/volea-llenado.test.js (tiempo, red y Aulario virtuales, sin sockets).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
const DOS = [sol({ id: 'mmm111', desde: '10:00', hasta: '12:00' }), sol()];
/** Días ya abiertos (otra fecha) que la pasada intenta tras la apertura. */
const otrosDias = (n) => Array.from({ length: n }, (_, i) => sol({ id: `otr${i}00`, fecha: `2026-12-1${i + 1}`, desde: '16:00', hasta: '17:00' }));
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };
const DIA = aFechaAulario(FECHA);

async function carpeta({ perfil = {}, solicitudes = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-otros-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular: [] }));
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

/** Como en pruebas/volea-llenado.test.js. `busq`: cada búsqueda que sale del bot ({ t: ms desde T, fecha }). */
async function apertura({ solicitudes, envolverFetch = null }) {
  const rv = relojVirtual(new Date(T - 117_000).toISOString(), { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3 });
  Object.assign(aul.st, { maxDia: 3 });
  const net = redVirtual(rv, aul, {});
  const dir = await carpeta({ perfil: AVISOS, solicitudes, estado: PREVIO });
  const e = { rv, aul, avisos: [], logs: [], busq: [] };
  const f0 = envolverFetch ? envolverFetch(net.fetch, rv) : net.fetch;
  const f = (url, op = {}) => {
    const d = cuerpo(op);
    if (d.accion === 'buscarDisponibilidad') e.busq.push({ t: rv.ahora().getTime() - T, fecha: d.datetimepicker1 });
    return f0(url, op);
  };
  e.cli = new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() });
  e.correr = () =>
    rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'workflow_dispatch',
        usuario: 'lucia',
        contrasena: 'buena',
        ahora: rv.ahora,
        dormir: rv.dormir,
        cliente: e.cli,
        notificar: async (tema, m) => e.avisos.push(...m),
        log: (...a) => e.logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
        volea: true,
      }),
    );
  return e;
}

/** Lo mismo sin medir el llenado, para comparar. */
async function sinLlenado(fn) {
  const antes = V.LLENADO_S;
  V.LLENADO_S = [];
  try {
    return await fn();
  } finally {
    V.LLENADO_S = antes;
  }
}

/** Límite de búsquedas por IP delante del Aulario (un WAF): más de dos en 5 s → 403 y búsquedas bloqueadas 30 s desde la
 *  última rechazada. Las reservas y la lista pasan (el bot solo, sin el llenado, no llega a él). */
const limiteBusquedas = (f, rv) => {
  const vistas = [];
  let bloqueadas = -Infinity;
  const no = () => new Promise((ok) => rv.programar(30, () => ok({ ok: false, status: 403, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString() }), text: async () => '' })));
  return (url, op = {}) => {
    if (cuerpo(op).accion !== 'buscarDisponibilidad') return f(url, op);
    const t = rv.ahora().getTime();
    if (t < bloqueadas) {
      bloqueadas = t + 30_000;
      return no();
    }
    while (vistas.length && t - vistas[0] > 5_000) vistas.shift();
    vistas.push(t);
    if (vistas.length > 2) {
      bloqueadas = t + 30_000;
      return no();
    }
    return f(url, op);
  };
};
/** Las búsquedas de otros días contestan `ms` más tarde (el Aulario va lento, pero contesta antes de los 20 s del bot). */
const lentasOtrosDias = (ms) => (f, rv) => (url, op = {}) => {
  const d = cuerpo(op);
  if (d.accion !== 'buscarDisponibilidad' || d.datetimepicker1 === DIA) return f(url, op);
  return new Promise((ok, ko) => {
    op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true });
    f(url, op).then((r) => rv.programar(ms, () => ok(r)), ko);
  });
};
const estados = (est) => Object.fromEntries(Object.entries(est.solicitudes).map(([id, e]) => [id, `${e.estado}/${e.motivo || ''}`]));
const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar').map((x) => `${x.aula} ${x.r} ${x.cuando}`);
const deOtros = (e) => e.busq.filter((x) => x.fecha !== DIA);
const delLlenado = (e) => e.busq.filter((x) => x.fecha === DIA && x.t >= 59_000);
const finDe = (est) => Date.parse(est.ultimaEjecucion.fin) - T;

describe('volea: el llenado no estorba a los otros días de la pasada', () => {
  test('O1 con un límite de búsquedas en el Aulario, los otros días que la pasada intenta tras la volea acaban igual que sin medir el llenado', async () => {
    // 5 días abiertos, con sus búsquedas a 15 s: la pasada los intenta de T+1 a ~T+80 s
    const sc = { solicitudes: [...DOS, ...otrosDias(5)], envolverFetch: (f, rv) => limiteBusquedas(lentasOtrosDias(15_000)(f, rv), rv) };
    const b = await apertura(sc);
    const sin = await sinLlenado(() => b.correr());
    // (sin el llenado, el bot no pasa del límite: todo reservado)
    assert.deepEqual(Object.values(estados(sin)), Array(7).fill('reservada/'), JSON.stringify(estados(sin)));
    const a = await apertura(sc);
    const con = await a.correr();
    assert.ok(a.logs.some((l) => l.includes('[volea] llenado T+')), `sin llenado\n${a.logs.join('\n')}`);
    assert.deepEqual(estados(con), estados(sin), `${JSON.stringify(a.busq)}\n${a.logs.join('\n')}`);
    assert.deepEqual(reservasDe(a.aul), reservasDe(b.aul));
    assert.deepEqual(a.avisos, b.avisos);
    assert.ok(finDe(con) <= 200_500, con.ultimaEjecucion.fin);
  });

  test('O2 mientras la pasada intenta otro día, el llenado no busca («sin medir»); cuando acaba, sí, y como mucho hasta T+200 s', async () => {
    // Sin límite: 6 días con sus búsquedas a 19,5 s → la pasada los intenta hasta ~T+121 s
    const sc = { solicitudes: [...DOS, ...otrosDias(6)], envolverFetch: lentasOtrosDias(19_500) };
    const a = await apertura(sc);
    const con = await a.correr();
    const finOtros = Math.max(...deOtros(a).map((x) => x.t)) + 19_500;
    assert.ok(finOtros > 120_500 && finOtros < 175_000, `otros días hasta T+${finOtros / 1000} s`);
    assert.ok(delLlenado(a).length > 0 && delLlenado(a).every((x) => x.t > finOtros), JSON.stringify(a.busq));
    for (const m of [60, 120]) assert.ok(a.logs.some((l) => l.endsWith(`[volea] llenado T+${m} s: sin medir (la pasada sigue con otra cosa)`)), a.logs.join('\n'));
    assert.deepEqual([...new Set(con.aperturas.at(-1).llenado.map((p) => p.t))], [180]);
    assert.ok(finDe(con) <= 200_500, con.ultimaEjecucion.fin);
    // …y los días acaban igual que sin medir
    const b = await apertura(sc);
    const sin = await sinLlenado(() => b.correr());
    assert.deepEqual(estados(con), estados(sin));
    assert.deepEqual(reservasDe(a.aul), reservasDe(b.aul));
  });
});
