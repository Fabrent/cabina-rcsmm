// volea: el llenado y lo que guarda la app mientras tanto. En GitHub las pasadas van una detrás de otra: lo que lanza la
// app al guardar algo (otro día, una anulación, «Comprobar ahora», la pausa) espera a que acabe la de la apertura, y el
// llenado la alarga hasta T+180 s. Si la app guardó algo desde que empezó la pasada, deja de medir y la pasada acaba ya.
// Mismo banco que pruebas/volea-llenado-aviso.test.js (tiempo, red y Aulario virtuales, sin sockets).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario, aFechaAulario } from '../bot/aulario.js';
import { ejecutar } from '../bot/main.js';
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
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };
const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
const RIVALES = { rivales: [rival(90_000, '103'), rival(150_000, '201'), rival(100_000, '102', { desde: '10:00', hasta: '12:00' })] };
/** Días ya abiertos (otra fecha) que la pasada intenta tras la apertura: con sus búsquedas colgadas, ~63 s cada uno. */
const otrosDias = (n) => Array.from({ length: n }, (_, i) => sol({ id: `otr${i}00`, fecha: `2026-12-1${i + 1}`, desde: '16:00', hasta: '17:00' }));

async function carpeta({ perfil = {}, solicitudes = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-llenado-app-'));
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
const colgar = (op) => new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));

/** `busq`: cada búsqueda que sale del bot ({ t: ms desde T, fecha }); `avisoEn`: cuándo salió el aviso; `finEn`: cuándo
 *  acabó ejecutar() (ms desde T: en GitHub, cuándo puede empezar la pasada que espera detrás). `actualizarDatos`: lo que
 *  en GitHub trae lo que guardó la app (git pull); `colgadas(d)`: búsquedas que no contestan nunca. */
async function apertura({ inicio = T - 117_000, solicitudes = DOS, red = {}, actualizarDatos, colgadas = null } = {}) {
  const rv = relojVirtual(new Date(inicio).toISOString(), { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3 });
  Object.assign(aul.st, { maxDia: 3 });
  const net = redVirtual(rv, aul, red);
  const dir = await carpeta({ perfil: AVISOS, solicitudes, estado: PREVIO });
  const e = { rv, aul, datos: dir, avisos: [], logs: [], busq: [], avisoEn: null, finEn: null };
  const f = (url, op = {}) => {
    const d = cuerpo(op);
    if (d.accion === 'buscarDisponibilidad') {
      e.busq.push({ t: rv.ahora().getTime() - T, fecha: d.datetimepicker1 });
      if (colgadas?.(d)) return colgar(op);
    }
    return net.fetch(url, op);
  };
  e.cli = new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() });
  /** La app guarda otro día a T + `ms` (como lo deja en el disco un git pull). */
  e.appGuardaEn = (ms) =>
    rv.programar(T + ms - rv.ahora().getTime(), () => {
      writeFile(path.join(dir, 'solicitudes.json'), JSON.stringify({ solicitudes: [...solicitudes, sol({ id: 'nnn111', desde: '14:00', hasta: '16:00' })], anular: [] }));
    });
  e.correr = () =>
    rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'schedule',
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
        volea: true,
        ...(actualizarDatos ? { actualizarDatos: () => actualizarDatos(e) } : {}),
      }).finally(() => (e.finEn = rv.ahora().getTime() - T)),
    );
  return e;
}

const enDisco = async (e) => JSON.parse(await readFile(path.join(e.datos, 'estado.json'), 'utf8'));
const finDe = (est) => Date.parse(est.ultimaEjecucion.fin) - T;
const llenadoDe = (est) => est.aperturas?.at(-1)?.llenado;
const momentosDe = (est) => [...new Set((llenadoDe(est) || []).map((p) => p.t))];
const deLaApertura = (e) => e.busq.filter((b) => b.fecha === aFechaAulario(FECHA));
const cortado = (e) => e.logs.filter((l) => /\[volea\] llenado: la app guardó algo/.test(l));
const traza = (e, est) => `${JSON.stringify(llenadoDe(est))}\n${JSON.stringify(est.solicitudes)}\n${e.logs.join('\n')}`;

describe('volea: el llenado deja de medir si la app guarda algo', () => {
  test('P1 la app guarda otro día a T+20 s: el llenado no mide nada y la pasada acaba antes de T+40 s, no a T+180 s', async () => {
    const e = await apertura({ red: RIVALES });
    e.appGuardaEn(20_000);
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    assert.equal(e.avisoEn, 605);
    assert.ok(e.finEn > 20_000 && e.finEn < 40_000, `ejecutar acabó a T+${e.finEn / 1000} s\n${traza(e, est)}`);
    assert.equal(cortado(e).length, 1, traza(e, est));
    assert.equal(llenadoDe(est), undefined);
    assert.deepEqual(deLaApertura(e).filter((b) => b.t > 1_000), [], 'ninguna búsqueda del llenado');
    const disco = await enDisco(e);
    assert.ok(finDe(disco) > 20_000 && finDe(disco) < 40_000, `fin guardado T+${finDe(disco) / 1000} s`);
    // (el día nuevo es de la pasada que lo lanzó, la de detrás: esta no lo toca)
    assert.equal(disco.solicitudes.nnn111, undefined);
  });

  test('P2 sin nada nuevo en la app, todo igual: mide a T+60, T+120 y T+180 s y acaba pasado T+180 s', async () => {
    const e = await apertura({ red: RIVALES });
    const est = await e.correr();
    assert.deepEqual(momentosDe(est), [60, 120, 180], traza(e, est));
    assert.equal(cortado(e).length, 0);
    assert.ok(e.finEn > 180_000 && e.finEn <= 200_000, `ejecutar acabó a T+${e.finEn / 1000} s`);
  });

  test('P3 en GitHub, lo nuevo llega al traerlo (git pull): cada 15 s, solo con la pasada ya acabada; guardado a T+70 s, mide T+60 s y no más', async () => {
    const tiradas = [];
    const appGuardo = T + 70_000;
    const e = await apertura({
      red: RIVALES,
      actualizarDatos: async (x) => {
        tiradas.push(x.rv.ahora().getTime() - T);
        if (x.rv.ahora().getTime() >= appGuardo && !x.traido) {
          x.traido = true;
          await writeFile(path.join(x.datos, 'perfil.json'), JSON.stringify({ ...AVISOS, comprobar: '2026-12-09T21:01:10.000Z' }));
        }
      },
    });
    const est = await e.correr();
    assert.deepEqual(momentosDe(est), [60], traza(e, est));
    assert.equal(cortado(e).length, 1, traza(e, est));
    assert.ok(e.finEn >= 70_000 && e.finEn < 90_000, `ejecutar acabó a T+${e.finEn / 1000} s`);
    const despues = tiradas.filter((t) => t >= 0);
    assert.ok(despues.length >= 4 && despues.length <= 7, `git pull a ${JSON.stringify(despues)}`);
    for (let i = 1; i < despues.length; i++) assert.ok(despues[i] - despues[i - 1] >= 15_000, `git pull a ${JSON.stringify(despues)}`);
    assert.deepEqual(llenadoDe(await enDisco(e)), llenadoDe(est));
  });

  test('P4 si traer lo de la app falla (sin red, sin git), el llenado sigue como siempre', async () => {
    const e = await apertura({
      red: RIVALES,
      actualizarDatos: async () => {
        throw new Error('git: sin red');
      },
    });
    const est = await e.correr();
    assert.deepEqual(momentosDe(est), [60, 120, 180], traza(e, est));
    assert.equal(cortado(e).length, 0);
  });

  test('P5 la app guarda mientras la pasada sigue con otros días: en cuanto esta acaba, sin esperar a T+180 s', async () => {
    const sc = { solicitudes: [...DOS, ...otrosDias(2)], colgadas: (d) => d.datetimepicker1 !== aFechaAulario(FECHA) };
    const base = await apertura(sc);
    const estBase = await base.correr();
    const e = await apertura(sc);
    e.appGuardaEn(30_000);
    const est = await e.correr();
    // (sin la app: la pasada acaba hacia T+127 s y el llenado mide a T+180 s)
    assert.ok(base.avisoEn > 120_000 && base.finEn > 180_000, `sin la app: aviso T+${base.avisoEn / 1000} s, fin T+${base.finEn / 1000} s`);
    assert.deepEqual(momentosDe(estBase), [180], traza(base, estBase));
    assert.equal(e.avisoEn, base.avisoEn);
    assert.ok(e.finEn - e.avisoEn < 2_000, `aviso T+${e.avisoEn / 1000} s, fin T+${e.finEn / 1000} s\n${traza(e, est)}`);
    assert.equal(llenadoDe(est), undefined, traza(e, est));
    assert.deepEqual(est.solicitudes, estBase.solicitudes);
  });

  test('P6 la app guarda antes de abrir y la pasada ya lo trae al releer (T−40 s): el llenado no mide nada y la pasada acaba al acabar lo suyo', async () => {
    // (como en GitHub: la pasada de la apertura empieza a las 21:52 y relee 40 s antes de abrir; la app guardó a las 21:55,
    //  y la pasada que eso lanzó espera en cola detrás de esta igual, aunque esta ya lo haya leído)
    const inicio = T - 8 * 60_000;
    const appGuardo = T - 5 * 60_000;
    const traer = (tiradas) => async (x) => {
      tiradas.push(x.rv.ahora().getTime() - T);
      if (x.rv.ahora().getTime() >= appGuardo && !x.traido) {
        x.traido = true;
        await writeFile(path.join(x.datos, 'perfil.json'), JSON.stringify({ ...AVISOS, comprobar: '2026-12-09T20:55:00.000Z' }));
      }
    };
    const tiradasBase = [];
    const base = await apertura({ inicio, red: RIVALES, actualizarDatos: async (x) => void tiradasBase.push(x.rv.ahora().getTime() - T) });
    const estBase = await base.correr();
    assert.deepEqual(momentosDe(estBase), [60, 120, 180], traza(base, estBase));
    const tiradas = [];
    const e = await apertura({ inicio, red: RIVALES, actualizarDatos: traer(tiradas) });
    const est = await e.correr();
    assert.ok(tiradas.some((t) => t < 0 && t >= -60_000), `git pull a ${JSON.stringify(tiradas)}`);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    assert.deepEqual(est.solicitudes, estBase.solicitudes);
    assert.equal(e.avisoEn, base.avisoEn);
    assert.equal(cortado(e).length, 1, traza(e, est));
    assert.equal(llenadoDe(est), undefined, traza(e, est));
    assert.ok(e.finEn - e.avisoEn < 2_000 && e.finEn < 10_000, `aviso T+${e.avisoEn / 1000} s, fin T+${e.finEn / 1000} s\n${traza(e, est)}`);
    assert.ok(finDe(await enDisco(e)) < 10_000, `fin guardado T+${finDe(await enDisco(e)) / 1000} s`);
  });
});
