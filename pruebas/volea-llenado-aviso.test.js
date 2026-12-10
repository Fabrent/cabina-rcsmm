// volea: cómo se llenan las cabinas, sin retrasar el aviso. El aviso al móvil (y el estado.json de la pasada) salen en
// cuanto la pasada acaba su trabajo; lo que falte de medir va después (hasta T+180 s y sus búsquedas, como tarde T+200 s)
// y se guarda otra vez. Mismo banco que pruebas/volea-llenado.test.js (tiempo, red y Aulario virtuales, sin sockets).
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
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-llenado-aviso-'));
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
async function apertura({ notificar = null, inicio = new Date(T - 117_000).toISOString(), solicitudes = DOS, estado = PREVIO, perfil = AVISOS, falso = {}, st = {}, red = {}, volea = true, procesar = null, envolverFetch = null, alPrincipio = null } = {}) {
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
          if (notificar) await notificar(e, m);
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

const enDisco = async (e) => JSON.parse(await readFile(path.join(e.datos, 'estado.json'), 'utf8'));

describe('volea: el llenado no retrasa el aviso', () => {
  test('A1 el aviso sale al acabar la pasada su trabajo, antes del primer momento, con el estado ya guardado; los puntos, después y guardados', async () => {
    let alAvisar = null;
    const e = await apertura({ red: RIVALES, notificar: async (e) => (alAvisar = await enDisco(e)) });
    const est = await e.correr();
    assert.ok(e.avisos.some((m) => m.startsWith('✅ Reservada')), JSON.stringify(e.avisos));
    assert.ok(e.avisoEn != null && e.avisoEn < 60_000, `aviso T+${e.avisoEn / 1000} s`);
    // Lo guardado al avisar: las reservas ya, el llenado aún no
    assert.equal(alAvisar.solicitudes.mmm111.estado, 'reservada');
    assert.equal(alAvisar.solicitudes.aaa111.estado, 'reservada');
    assert.equal(alAvisar.aperturas.at(-1).llenado, undefined, JSON.stringify(alAvisar.aperturas.at(-1).llenado));
    assert.ok(Date.parse(alAvisar.ultimaEjecucion.fin) - T < 60_000, alAvisar.ultimaEjecucion.fin);
    // Lo guardado al final: lo mismo y los puntos (T+60, T+120 y T+180), con la hora de fin de la pasada
    const fin = await enDisco(e);
    assert.deepEqual(fin.aperturas.at(-1).llenado.map((p) => p.t), [60, 60, 120, 120, 180, 180], traza(e, est));
    assert.deepEqual(sinPuntos(fin), sinPuntos(alAvisar));
    assert.ok(finDe(fin) >= 180_000 && finDe(fin) - tAulario(e) <= 200_000, `fin T+${finDe(fin) / 1000} s`);
    assert.deepEqual(fin, JSON.parse(JSON.stringify(est)));
  });

  test('A2 un aviso lento (70 s) no hace perder el momento que pasa mientras tanto, ni alarga la pasada más que él', async () => {
    const e = await apertura({ red: RIVALES, notificar: (e) => e.rv.dormir(70_000) });
    const est = await e.correr();
    assert.ok(e.avisoEn < 60_000, `aviso T+${e.avisoEn / 1000} s`);
    assert.deepEqual(llenadoDe(est).map((p) => p.t), [60, 60, 120, 120, 180, 180], traza(e, est));
    assert.ok(finDe(est) - tAulario(e) <= 200_000, `fin T+${finDe(est) / 1000} s`);
  });

  test('A3 si el aviso falla con una excepción, el llenado acaba igual y queda guardado', async () => {
    const e = await apertura({ red: RIVALES, notificar: async () => { throw new Error('ntfy roto'); } });
    await assert.rejects(e.correr(), /ntfy roto/);
    const fin = await enDisco(e);
    assert.equal(fin.solicitudes.mmm111.estado, 'reservada');
    assert.deepEqual(fin.aperturas.at(-1).llenado.map((p) => p.t), [60, 60, 120, 120, 180, 180], JSON.stringify(fin.aperturas.at(-1)));
    assert.ok(finDe(fin) - tAulario(e) <= 200_000, `fin T+${finDe(fin) / 1000} s`);
  });

  test('A4 sin volea, nada cambia: el aviso y el único guardado, a la misma hora que sin llenado', async () => {
    let alAvisar = null;
    const correr = async () => {
      const e = await apertura({ red: RIVALES, perfil: { ...AVISOS, volea: false }, notificar: async (e) => (alAvisar = await enDisco(e)) });
      const est = await e.correr();
      return { e, est, alAvisar, fin: await enDisco(e) };
    };
    const con = await correr();
    const sin = await sinLlenado(correr);
    assert.equal(con.e.avisoEn, sin.e.avisoEn);
    assert.deepEqual(con.fin, con.alAvisar, 'un solo guardado');
    assert.equal(finDe(con.fin), finDe(sin.fin));
    assert.equal(con.fin.aperturas?.at(-1)?.llenado, undefined);
  });
});
