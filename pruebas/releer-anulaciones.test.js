// Verificación independiente (ronda 9): C4 adopta en la pasada que espera los días nuevos de la app, pero no las
// anulaciones nuevas del mismo cambio. Antelación en horas (24 h), máximo de 3 reservas.
//
// Historia: Lucía tiene la reserva 555 (domingo). La pasada programada de las 14:52 (P1) reserva X a las 15:00 y espera a
// Z (15:30). A las 15:06 Lucía, para hacer sitio, pide anular 555 desde la app y a las 15:07 añade N (abre a las 15:45).
// Cada cosa es un commit; la pasada push del cambio (P2) queda en cola detrás de P1 (grupo «reservas»).
// Z entra a las 15:30: ya tiene 3 (555, X, Z). Otra persona coge el Aula 20 a las 15:45:20.
//
// Lo correcto (y lo que hacía r8): 555 se anula antes de las 15:45 y N se reserva en su apertura.
// En r9 sin arreglo, P1 adopta N (C4), alarga la pasada hasta las 15:45, lo intenta en el máximo («limite») y la anulación
// espera a P2, que llega tarde. Las dos primeras pruebas pasan en r8 y fallan en r9; las demás cubren el arreglo.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { ejecutar } from '../bot/main.js';
import { aularioFalso } from './aulario-falso.js';

const pendientesDeLimpiar = [];
afterEach(async () => {
  while (pendientesDeLimpiar.length) await pendientesDeLimpiar.pop()();
});

const REGLAS_HORAS = { diasVista: 0, horasVista: 24, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
const dia = (id, desde, hasta, aula) => ({ id, fecha: '2026-12-12', desde, hasta, cabinas: [{ codigo: aula }], alternativa: 'no' });
const X = dia('x00001', '16:00', '16:30', '101'); // abre 15:00 UTC del 11-12
const Z = dia('z00001', '16:30', '16:45', '102'); // abre 15:30
const N = dia('n00001', '16:45', '17:15', '201'); // abre 15:45
const N30 = dia('n00030', '16:30', '16:45', '201'); // abre 15:30, con Z
const PIDE_555 = { id: '555', pedida: '2026-12-11T15:06:00.000Z' };
const R555 = { id: '555', aula: '103', fecha: '2026-12-13', desde: '10:00', hasta: '11:00' };

async function montar({ inicio = '2026-12-11T14:59:15Z', solicitudes = [X, Z], nuevo = N, ajena = null, estado = {}, reservas = [R555], cambiosEnPull = false, cambiosEn = ['2026-12-11T15:06:00Z', '2026-12-11T15:07:00Z'] } = {}) {
  let t = Date.parse(inicio);
  const ahora = () => new Date(t);
  const aul = await aularioFalso({ ahora, horasVista: 24, reservas });
  pendientesDeLimpiar.push(aul.cerrar);
  aul.st.maxReservas = 3;
  if (ajena && nuevo) aul.st.ajenasProgramadas.push({ fecha: '2026-12-12', aula: nuevo.cabinas[0].codigo, desde: nuevo.desde, hasta: nuevo.hasta, ...ajena });
  const dir = await mkdtemp(path.join(tmpdir(), 'verif-c4-'));
  pendientesDeLimpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  const guardar = (nombre, o) => writeFile(path.join(datos, nombre), JSON.stringify(o));
  await guardar('perfil.json', { avisos: { ntfy: 'cabina-verif-c4' } });
  await guardar('solicitudes.json', { solicitudes, anular: [] });
  await guardar('estado.json', {
    credenciales: { estado: 'ok' },
    reglas: REGLAS_HORAS,
    reservasActualizado: '2026-12-11T14:00:00Z',
    catalogo: { actualizado: '2026-12-11T14:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] },
    ...estado,
  });
  // Lo que guarda la app (dos commits) mientras P1 espera
  const pide555 = { ...PIDE_555, pedida: new Date(cambiosEn[0]).toISOString() };
  const cambios = [
    [cambiosEn[0], () => guardar('solicitudes.json', { solicitudes, anular: [pide555] })],
    [cambiosEn[1], () => guardar('solicitudes.json', { solicitudes: nuevo ? [...solicitudes, nuevo] : solicitudes, anular: [pide555] })],
  ];
  const aplicar = async () => {
    while (cambios.length && t >= Date.parse(cambios[0][0])) await cambios.shift()[1]();
  };
  const dormir = async (ms) => {
    t += ms;
    if (!cambiosEnPull) await aplicar();
  };
  // Con `cambiosEnPull`, los cambios llegan con el «git pull» de releerDatos, que tarda 15 s
  const actualizarDatos = cambiosEnPull
    ? async () => {
        t += 15_000;
        await aplicar();
      }
    : async () => {};
  const avisos = [];
  const pasada = (evento, horasBot = null) =>
    ejecutar({
      datos,
      evento,
      horasBot,
      usuario: 'lucia',
      contrasena: 'buena',
      ahora,
      dormir,
      actualizarDatos,
      cliente: new Aulario({ base: aul.base, dormir }),
      notificar: async (_tema, m) => avisos.push(...m),
      log: () => {},
    });
  return { aul, pasada, avisos, avanzar: (ms) => (t += ms) };
}

const resumir = (e) => e && { estado: e.estado, motivo: e.motivo, ultimoIntento: e.ultimoIntento, conseguida: e.conseguida };

describe('verificación C4: día nuevo + anulación nueva en el mismo cambio, antelación en horas', () => {
  test('la anulación pedida a la vez que el día nuevo se hace antes de su apertura y el día entra a su hora', async () => {
    const m = await montar({ ajena: { cuando: '2026-12-11T15:45:20Z' } });
    const p1 = await m.pasada('schedule', '|52 14 * * *|');
    const avisosP1 = m.avisos.splice(0);
    // P2 (push del cambio) sale de la cola cuando acaba P1: cola de GitHub + preparar el job ≈ 30 s
    m.avanzar(30_000);
    const p2 = await m.pasada('push');
    const n = p2.solicitudes[N.id];
    const a555 = p2.anuladas.find((a) => a.id === '555');
    const traza =
      `P1 acaba ${p1.ultimaEjecucion.fin}; N en P1 = ${JSON.stringify(resumir(p1.solicitudes[N.id]))}; avisos P1 ${JSON.stringify(avisosP1)}. ` +
      `P2 empieza ${p2.ultimaEjecucion.inicio}; 555 anulada ${a555?.cuando}; N = ${JSON.stringify(resumir(n))}; avisos P2 ${JSON.stringify(m.avisos)}`;
    assert.equal(p2.solicitudes[Z.id].estado, 'reservada', traza);
    assert.ok(a555?.ok && a555.cuando < '2026-12-11T15:45:00.000Z', `555 tenía que anularse antes de la apertura de N. ${traza}`);
    assert.equal(n?.estado, 'reservada', `N perdido. ${traza}`);
    assert.ok(n.conseguida.startsWith('2026-12-11T15:45:0'), `N tarde. ${traza}`);
    // Una sola anulación pedida al Aulario en las dos pasadas, y un solo aviso de ella
    assert.equal(m.aul.st.llamadas['gestionpre.php:borrarDisponibilidad'], 1);
    assert.equal([...avisosP1, ...m.avisos].filter((x) => x.startsWith('🗑️')).length, 1);
  });

  test('sin nadie más compitiendo: N entra, pero ¿a su hora? (mide el retraso)', async () => {
    const m = await montar();
    const p1 = await m.pasada('schedule', '|52 14 * * *|');
    m.avanzar(30_000);
    const p2 = await m.pasada('push');
    const n = p2.solicitudes[N.id];
    const traza = `P1 acaba ${p1.ultimaEjecucion.fin}; N en P1 = ${JSON.stringify(resumir(p1.solicitudes[N.id]))}; N final = ${JSON.stringify(resumir(n))}`;
    assert.equal(n?.estado, 'reservada', traza);
    assert.ok(n.conseguida < '2026-12-11T15:45:10.000Z', `N entra tarde. ${traza}`);
  });

  // (Arreglo) El día nuevo abre en la misma ráfaga que se esperaba (Z, 15:30): la anulación cabe en los 40 s de antes
  test('arreglo: el día nuevo abre en la ráfaga que se esperaba → la anulación se hace en los 40 s de antes y entra a su hora', async () => {
    const m = await montar({ nuevo: N30, ajena: { cuando: '2026-12-11T15:30:20Z' } });
    const p1 = await m.pasada('schedule', '|52 14 * * *|');
    const n = p1.solicitudes[N30.id];
    const a555 = p1.anuladas.find((a) => a.id === '555');
    assert.ok(a555?.ok && a555.cuando < '2026-12-11T15:30:00.000Z', JSON.stringify(p1.anuladas));
    assert.equal(n?.estado, 'reservada', JSON.stringify(resumir(n)));
    assert.ok(n.conseguida.startsWith('2026-12-11T15:30:0'), n.conseguida);
    assert.equal(p1.solicitudes[Z.id].estado, 'reservada');
  });

  // (Arreglo) Pasada push con la huérfana Z (15:30), sin aperturas inminentes al empezar; lo de la app llega con el
  // «git pull» (tarda 15 s). Antelación en horas: puede abrir otro día en cualquier cuarto de hora, así que relee 40 s
  // antes de cada uno (15:15) y la anulación entra mucho antes de la ráfaga
  const R9100 = { id: '9100', aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '16:30' };
  const pushConZ = ({ cambiosEn, nuevo = N30, reservas = [R555, R9100] } = {}) =>
    montar({
      inicio: '2026-12-11T15:05:00Z',
      solicitudes: [X, Z],
      nuevo,
      reservas,
      estado: { solicitudes: { [X.id]: { estado: 'reservada', intentos: 1, ultimoIntento: '2026-12-11T15:00:00.250Z', reservaId: '9100' } } },
      cambiosEnPull: true,
      cambiosEn,
    });

  test('arreglo: la anulación releída en el cuarto de hora de antes se hace ya y el día nuevo entra en la ráfaga', async () => {
    const m = await pushConZ();
    const p1 = await m.pasada('push');
    const n = p1.solicitudes[N30.id];
    const a555 = p1.anuladas.find((a) => a.id === '555');
    assert.equal(p1.solicitudes[Z.id].estado, 'reservada');
    assert.ok(a555?.ok && a555.cuando < '2026-12-11T15:16:00.000Z', JSON.stringify(p1.anuladas));
    assert.equal(n?.estado, 'reservada', JSON.stringify(resumir(n)));
    assert.ok(n.conseguida.startsWith('2026-12-11T15:30:0'), n.conseguida);
    assert.equal(m.aul.st.llamadas['gestionpre.php:borrarDisponibilidad'], 1);
  });

  // (Arreglo) Ya en el máximo (555, X y otra), y Lucía pide anular 555 después de esa relectura: en la de los 40 s de
  // antes de la ráfaga ya no cabe (git pull de 15 s) → Z da «máximo», la anulación se hace justo después y Z se vuelve
  // a probar enseguida
  test('arreglo: la anulación releída no cabe antes de la ráfaga → justo después, y el «máximo» se vuelve a probar', async () => {
    const R9200 = { id: '9200', aula: '104', fecha: '2026-12-14', desde: '10:00', hasta: '11:00' };
    const m = await pushConZ({ cambiosEn: ['2026-12-11T15:20:00Z', '2026-12-11T15:21:00Z'], nuevo: null, reservas: [R555, R9100, R9200] });
    const p1 = await m.pasada('push');
    const z = p1.solicitudes[Z.id];
    const a555 = p1.anuladas.find((a) => a.id === '555');
    assert.ok(a555?.ok && a555.cuando > '2026-12-11T15:30:00.000Z', JSON.stringify(p1.anuladas));
    assert.equal(z?.estado, 'reservada', JSON.stringify(resumir(z)));
    assert.ok(z.intentos >= 2, JSON.stringify(z));
    assert.ok(z.conseguida >= a555.cuando && z.conseguida < '2026-12-11T15:31:30.000Z', `${z.conseguida} / ${a555.cuando}`);
    assert.equal(m.aul.st.llamadas['gestionpre.php:borrarDisponibilidad'], 1);
    assert.equal(m.aul.st.reservas.filter((r) => r.propia).length, 3);
  });
});

// Antelación en días (como el RCSMM: a las 22:00 de la víspera), sin rejilla: la pasada push que lanzó la app a las 21:51
// espera ella misma a las 22:00 y relee lo guardado 40 s antes. Lucía ya está en el máximo (3) y a las 21:55 pide anular
// 555 para hacer sitio: la anulación cabe antes de la apertura y el día entra en la ráfaga, al primer intento.
describe('anulación releída en la espera larga, antelación en días', () => {
  const REGLAS_DIAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
  const SOL = { id: 'd00001', fecha: '2026-12-17', desde: '16:00', hasta: '18:00', cabinas: [{ codigo: '101' }], alternativa: 'no' };
  const OTRAS = [
    { id: '555', aula: '103', fecha: '2026-12-13', desde: '10:00', hasta: '11:00' },
    { id: '9100', aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '16:30' },
    { id: '9200', aula: '104', fecha: '2026-12-14', desde: '10:00', hasta: '11:00' },
  ];

  test('la anulación pedida mientras espera se hace antes de las 22:00 y el día entra al primer intento', async () => {
    let t = Date.parse('2026-12-09T20:51:00Z'); // 21:51 en Madrid
    const ahora = () => new Date(t);
    const aul = await aularioFalso({ ahora, adelantoMin: 120, reservas: OTRAS });
    pendientesDeLimpiar.push(aul.cerrar);
    aul.st.maxReservas = 3;
    const dir = await mkdtemp(path.join(tmpdir(), 'releer-dias-'));
    pendientesDeLimpiar.push(() => rm(dir, { recursive: true, force: true }));
    const datos = path.join(dir, 'datos');
    await mkdir(datos);
    const guardar = (nombre, o) => writeFile(path.join(datos, nombre), JSON.stringify(o));
    await guardar('perfil.json', { avisos: { ntfy: 'cabina-releer-dias' } });
    await guardar('solicitudes.json', { solicitudes: [SOL], anular: [] });
    await guardar('estado.json', {
      credenciales: { estado: 'ok' },
      reglas: REGLAS_DIAS,
      reservasActualizado: '2026-12-09T20:00:00Z',
      catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] },
    });
    let pedida = false;
    const dormir = async (ms) => {
      t += ms;
      if (!pedida && t >= Date.parse('2026-12-09T20:55:00Z')) {
        pedida = true;
        await guardar('solicitudes.json', { solicitudes: [SOL], anular: [{ id: '555', pedida: '2026-12-09T20:55:00.000Z' }] });
      }
    };
    const est = await ejecutar({
      datos,
      evento: 'push',
      usuario: 'lucia',
      contrasena: 'buena',
      ahora,
      dormir,
      actualizarDatos: async () => {},
      cliente: new Aulario({ base: aul.base, dormir }),
      notificar: async () => {},
      log: () => {},
    });
    const a555 = est.anuladas.find((a) => a.id === '555');
    const s = est.solicitudes[SOL.id];
    assert.ok(pedida, 'la pasada esperó hasta después de las 21:55');
    assert.ok(a555?.ok && a555.cuando < '2026-12-09T21:00:00.000Z', JSON.stringify(est.anuladas));
    assert.equal(s?.estado, 'reservada', JSON.stringify(resumir(s)));
    assert.equal(s.intentos, 1, 'sin pasar por «máximo de reservas»');
    assert.ok(s.conseguida.startsWith('2026-12-09T21:00:0'), s.conseguida);
    assert.equal(aul.st.llamadas['gestionpre.php:borrarDisponibilidad'], 1);
  });
});
