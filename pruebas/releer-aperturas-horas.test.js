// Verificación independiente (ronda 8, C4): un día que la app añade mientras una pasada programada duerme de un tirón hasta
// una apertura posterior, y que abre ANTES de esa apertura. Antelación de 24 h; 11-12-2026 (Madrid = UTC+1).
// Pasada programada de las 14:52 UTC (P1): X abre a las 15:00 y Z a las 15:45 (las dos, de esa pasada según horaCronUTC).
// La app añade N mientras P1 espera a Z; N abre a las 15:15 o a las 15:30 (también de la pasada de las 14:52). Su cabina
// la coge otra persona 40 s después de abrirse. La pasada push que lanza el cambio va en cola detrás de P1 (grupo «reservas»).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { ejecutar, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

function reloj(iso) {
  let t = Date.parse(iso);
  return { ahora: () => new Date(t), dormir: async (ms) => void (t += ms), avanzar: (ms) => (t += ms) };
}

const REGLAS = { diasVista: 0, horasVista: 24, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
const PREVIO = {
  credenciales: { estado: 'ok' },
  reglas: REGLAS,
  reservasActualizado: '2026-12-11T14:00:00Z',
  catalogo: { actualizado: '2026-12-11T14:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] },
};
const HORAS_BOT = '|52 14 * * *|';
const dia = (o) => ({ fecha: '2026-12-12', alternativa: 'no', ...o });
// Sin solapes entre ellos (si no, el bot los marcaría «se cruza con otra reserva tuya»)
const X = dia({ id: 'xxx901', desde: '16:00', hasta: '16:15', cabinas: [{ codigo: '101' }] }); // abre 15:00 UTC
const Z = dia({ id: 'zzz901', desde: '16:45', hasta: '17:15', cabinas: [{ codigo: '102' }] }); // abre 15:45 UTC
const N15 = dia({ id: 'nnn915', desde: '16:15', hasta: '16:30', cabinas: [{ codigo: '103' }] }); // abre 15:15 UTC
const N30 = dia({ id: 'nnn930', desde: '16:30', hasta: '16:45', cabinas: [{ codigo: '103' }] }); // abre 15:30 UTC
const apertura = (s) => new Date(P.inicioDe(s).getTime() - 24 * 3600e3);

async function montar(inicio, solicitudes) {
  const r = reloj(inicio);
  const aul = await aularioFalso({ ahora: r.ahora, horasVista: 24 });
  limpiar.push(aul.cerrar);
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-verif-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  const escribir = (nombre, v) => writeFile(path.join(datos, nombre), JSON.stringify(v));
  await escribir('perfil.json', {});
  await escribir('solicitudes.json', { solicitudes, anular: [] });
  await escribir('estado.json', PREVIO);
  const correr = (extra = {}) =>
    ejecutar({ datos, evento: 'push', usuario: 'lucia', contrasena: 'buena', ahora: r.ahora, dormir: r.dormir, cliente: new Aulario({ base: aul.base, dormir: r.dormir }), notificar: async () => {}, log: () => {}, ...extra });
  const leerEstado = async () => JSON.parse(await readFile(path.join(datos, 'estado.json'), 'utf8'));
  return { r, aul, datos, escribir, correr, leerEstado };
}

/** Las dos pasadas tal como las encadena GitHub: P1 (programada, con su «sleep») y, en cuanto acaba, la push del cambio. */
async function dosPasadas(N, cambioEn) {
  // Comprobaciones previas: las tres aperturas son de la pasada de las 14:52, y P1 es la que espera a Z
  for (const s of [X, Z, N]) assert.equal(P.horaCronUTC(apertura(s)), 14, `${s.id}: ${apertura(s).toISOString()}`);
  assert.ok(apertura(N) > new Date(cambioEn) && apertura(N) < apertura(Z));
  const e = await montar('2026-12-11T14:52:40Z', [X, Z]);
  const espera = await planificar({ datos: e.datos, evento: 'schedule', ahora: e.r.ahora(), horasBot: HORAS_BOT });
  assert.equal(espera, Math.floor((Date.parse('2026-12-11T15:00:00Z') - e.r.ahora()) / 1000) - 45);
  e.r.avanzar(espera * 1000); // paso «Esperar a la apertura» (y «Releer los datos»: aún no hay cambios)
  const otra = { cuando: new Date(apertura(N).getTime() + 40_000).toISOString(), aula: '103', fecha: N.fecha, desde: N.desde, hasta: N.hasta };
  e.aul.st.ajenasProgramadas.push(otra);
  let cambiado = false;
  const dormir = async (ms) => {
    await e.r.dormir(ms);
    if (!cambiado && e.r.ahora() >= new Date(cambioEn)) {
      cambiado = true; // la app guarda N: commit en solicitudes.json → push → ejecución en cola detrás de P1
      await e.escribir('solicitudes.json', { solicitudes: [X, N, Z], anular: [] });
    }
  };
  const est1 = await e.correr({ evento: 'schedule', horasBot: HORAS_BOT, dormir });
  assert.ok(cambiado, 'la app no llegó a guardar N durante P1');
  // La push en cola arranca al acabar P1 (+45 s de GitHub): planificar no espera nada (N ya abrió)
  e.r.avanzar(45_000);
  const esperaPush = await planificar({ datos: e.datos, evento: 'push', ahora: e.r.ahora() });
  const est2 = await e.correr();
  return { e, est1, est2, esperaPush };
}

describe('verificación C4: día nuevo que abre durante la espera larga de una pasada programada', () => {
  for (const [N, cambioEn] of [
    [N15, '2026-12-11T15:05:00Z'],
    [N30, '2026-12-11T15:12:00Z'],
  ]) {
    test(`N abre a las ${apertura(N).toISOString().slice(11, 16)} (añadido a las ${cambioEn.slice(11, 16)}): se reserva a su hora`, async () => {
      const { e, est1, est2, esperaPush } = await dosPasadas(N, cambioEn);
      const n1 = est1.solicitudes[N.id];
      const n2 = est2.solicitudes[N.id];
      const traza =
        `P1 ${est1.ultimaEjecucion.inicio} → ${est1.ultimaEjecucion.fin}: X=${est1.solicitudes[X.id]?.estado} Z=${est1.solicitudes[Z.id]?.estado} N=${JSON.stringify(n1)} | ` +
        `push (espera ${esperaPush} s) ${est2.ultimaEjecucion.inicio} → ${est2.ultimaEjecucion.fin}: N=${JSON.stringify({ estado: n2?.estado, motivo: n2?.motivo, intentos: n2?.intentos, ultimoIntento: n2?.ultimoIntento })} | ` +
        `reservas de N: ${JSON.stringify(e.aul.st.reservas.filter((r) => r.desde === N.desde))}`;
      // Lo de P1 que sí hace: X a las 15:00 y Z a las 15:45
      assert.equal(est1.solicitudes[X.id].estado, 'reservada', traza);
      assert.equal(est1.solicitudes[Z.id].estado, 'reservada', traza);
      // Lo correcto: N se intenta a su apertura (por P1, que tiene la sesión abierta; la push no puede: va detrás)
      assert.equal(n2?.estado, 'reservada', traza);
      assert.ok(n2.conseguida < new Date(apertura(N).getTime() + 40_000).toISOString(), traza);
      // …y la push de detrás lo encuentra hecho: una sola reserva tuya en ese horario
      assert.equal(e.aul.st.reservas.filter((r) => r.propia && r.desde === N.desde).length, 1, traza);
    });
  }

  test('igual en una pasada push que espera a una huérfana (GitHub se saltó la de las 14:52): N se reserva a su hora', async () => {
    const e = await montar('2026-12-11T14:59:50Z', [X, Z]);
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T15:30:40Z', aula: '103', fecha: N30.fecha, desde: N30.desde, hasta: N30.hasta });
    let cambiado = false;
    const dormir = async (ms) => {
      await e.r.dormir(ms);
      if (!cambiado && e.r.ahora() >= new Date('2026-12-11T15:12:00Z')) {
        cambiado = true;
        await e.escribir('solicitudes.json', { solicitudes: [X, N30, Z], anular: [] });
      }
    };
    const est = await e.correr({ dormir });
    assert.equal(est.solicitudes[Z.id].estado, 'reservada');
    assert.equal(est.solicitudes[N30.id]?.estado, 'reservada', JSON.stringify(est.solicitudes[N30.id]));
    assert.ok(est.solicitudes[N30.id].conseguida.startsWith('2026-12-11T15:30'), est.solicitudes[N30.id].conseguida);
  });

  test('añadido durante la espera y quitado antes de que abra: no se reserva (y Z sí, a su hora)', async () => {
    const e = await montar('2026-12-11T14:59:15Z', [X, Z]);
    let paso = 0;
    const dormir = async (ms) => {
      await e.r.dormir(ms);
      const t = e.r.ahora().toISOString();
      if (paso === 0 && t >= '2026-12-11T15:05:00Z') {
        paso = 1;
        await e.escribir('solicitudes.json', { solicitudes: [X, N30, Z], anular: [] });
      }
      if (paso === 1 && t >= '2026-12-11T15:20:00Z') {
        paso = 2;
        await e.escribir('solicitudes.json', { solicitudes: [X, Z], anular: [] });
      }
    };
    const est = await e.correr({ evento: 'schedule', horasBot: HORAS_BOT, dormir });
    assert.equal(paso, 2);
    assert.ok(!e.aul.st.reservas.some((r) => r.propia && r.desde === N30.desde), JSON.stringify(e.aul.st.reservas));
    assert.ok(est.solicitudes[Z.id].conseguida.startsWith('2026-12-11T15:45'), JSON.stringify(est.solicitudes[Z.id]));
  });

  test('sin antelación en horas (ajuste a mano) la espera larga de una huérfana sigue releyendo una sola vez', async () => {
    const r = reloj('2026-12-11T20:55:00Z'); // apertura a mano: la víspera a las 22:30 de Madrid (21:30 UTC); su pasada, la de las 20:52
    const aul = await aularioFalso({ ahora: r.ahora, diasVista: 1, diasVistaReal: 0, adelantoMin: 90 });
    limpiar.push(aul.cerrar);
    const dir = await mkdtemp(path.join(tmpdir(), 'cabina-verif-'));
    limpiar.push(() => rm(dir, { recursive: true, force: true }));
    const datos = path.join(dir, 'datos');
    await mkdir(datos);
    await writeFile(path.join(datos, 'perfil.json'), JSON.stringify({ apertura: { modo: 'manual', dias: 1, hora: '22:30' } }));
    await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes: [X], anular: [] }));
    await writeFile(path.join(datos, 'estado.json'), JSON.stringify({ ...PREVIO, reglas: { ...REGLAS, diasVista: 1, horasVista: 0 } }));
    let relecturas = 0;
    const est = await ejecutar({
      datos, evento: 'push', usuario: 'lucia', contrasena: 'buena', ahora: r.ahora, dormir: r.dormir,
      cliente: new Aulario({ base: aul.base, dormir: r.dormir }), notificar: async () => {}, log: () => {},
      actualizarDatos: async () => void relecturas++,
    });
    assert.equal(est.solicitudes[X.id].estado, 'reservada', JSON.stringify(est.solicitudes[X.id]));
    assert.ok(est.solicitudes[X.id].conseguida.startsWith('2026-12-11T21:30'), est.solicitudes[X.id].conseguida);
    assert.equal(relecturas, 1);
  });

  test('control: si N ya estaba al empezar P1, P1 lo reserva a su hora (la pasada sí sabe hacerlo)', async () => {
    const e = await montar('2026-12-11T14:59:15Z', [X, N30, Z]);
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T15:30:40Z', aula: '103', fecha: N30.fecha, desde: N30.desde, hasta: N30.hasta });
    const est = await e.correr({ evento: 'schedule', horasBot: HORAS_BOT });
    assert.equal(est.solicitudes[N30.id].estado, 'reservada', JSON.stringify(est.solicitudes[N30.id]));
    assert.ok(est.solicitudes[N30.id].conseguida.startsWith('2026-12-11T15:30'), est.solicitudes[N30.id].conseguida);
  });

  test('control: si N abre a la vez que Z (15:45), C4 lo mete en la ráfaga de Z', async () => {
    const N45 = dia({ id: 'nnn945', desde: '16:45', hasta: '17:00', cabinas: [{ codigo: '201' }] });
    const e = await montar('2026-12-11T14:59:15Z', [X, Z]);
    let cambiado = false;
    const dormir = async (ms) => {
      await e.r.dormir(ms);
      if (!cambiado && e.r.ahora() >= new Date('2026-12-11T15:12:00Z')) {
        cambiado = true;
        await e.escribir('solicitudes.json', { solicitudes: [X, N45, Z], anular: [] });
      }
    };
    const est = await e.correr({ evento: 'schedule', horasBot: HORAS_BOT, dormir });
    assert.equal(est.solicitudes[N45.id]?.estado, 'reservada', JSON.stringify(est.solicitudes[N45.id]));
    assert.ok(est.solicitudes[N45.id].conseguida.startsWith('2026-12-11T15:45'), est.solicitudes[N45.id].conseguida);
  });
});
