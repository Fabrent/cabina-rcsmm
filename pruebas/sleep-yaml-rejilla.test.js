// El «sleep» del YAML (antelación en horas) no pasa de largo un cuarto de hora de por medio (ronda 10, hallazgo 1).
// Antelación de 24 h; 11-12-2026 (Madrid = UTC+1). Pasada programada de las 17:52 UTC (P1).
// Se simulan los pasos de reservar.yml: «Planificar» → «Esperar a la apertura» (sleep) → «Releer los datos» → «Reservar»;
// la pasada push que lanza un cambio de la app (P2) queda pendiente detrás de P1 (grupo «reservas») y arranca al acabar P1.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

const REGLAS = { diasVista: 0, horasVista: 24, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
const HORAS_BOT = '|52 7 * * *|52 13 * * *|52 17 * * *|52 19 * * *|'; // repescas (Madrid 08:52, 14:52, 20:52) + la de las 17:52
const dia = (id, desde, hasta, aula) => ({ id, fecha: '2026-12-12', desde, hasta, cabinas: [{ codigo: aula }], alternativa: 'no' });
const abre = (s) => new Date(P.inicioDe(s).getTime() - 24 * 3600e3);

/** Cliente que apunta cada búsqueda (hora de la solicitud y hora del reloj simulado). */
class ClienteTraza extends Aulario {
  constructor(op, ahora, traza) {
    super(op);
    this.ahoraSim = ahora;
    this.traza = traza;
  }
  async buscar(fecha, desde, hasta, formu, op) {
    this.traza.push({ desde, cuando: this.ahoraSim().toISOString() });
    return super.buscar(fecha, desde, hasta, formu, op);
  }
}

async function montar({ inicio, solicitudes, horasVista = 24 }) {
  let t = Date.parse(inicio);
  const ahora = () => new Date(t);
  const aul = await aularioFalso({ ahora, horasVista });
  limpiar.push(aul.cerrar);
  const dir = await mkdtemp(path.join(tmpdir(), 'sleep-yaml-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  const escribir = (n, o) => writeFile(path.join(datos, n), JSON.stringify(o));
  await escribir('perfil.json', { avisos: { ntfy: 'sleep-yaml-tema' } });
  await escribir('solicitudes.json', { solicitudes, anular: [] });
  await escribir('estado.json', {
    credenciales: { estado: 'ok', peticion: null },
    reglas: { ...REGLAS, horasVista },
    reservasActualizado: '2026-12-11T17:00:00Z',
    catalogo: { actualizado: '2026-12-11T17:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] },
  });
  const cambios = []; // [iso, fn]: lo que guarda la app a esa hora (commit → push)
  const pasarCambios = async () => {
    while (cambios.length && t >= Date.parse(cambios[0][0])) await cambios.shift()[1]();
  };
  const avanzar = async (ms) => {
    t += ms;
    await pasarCambios();
  };
  const busquedas = [];
  const avisos = [];
  /** Un job de reservar.yml entero (sin GitHub): Planificar → sleep → Releer → Reservar. */
  const job = async (evento, horasBot) => {
    const espera = await planificar({ datos, evento, ahora: ahora(), horasBot });
    if (espera > 0) await avanzar(espera * 1000); // «Esperar a la apertura»
    await avanzar(1500); // «Releer los datos» (git pull): en la prueba los archivos ya están al día
    const desde = ahora().toISOString();
    const est = await ejecutar({
      datos,
      evento,
      horasBot,
      usuario: 'lucia',
      contrasena: 'buena',
      ahora,
      dormir: avanzar,
      cliente: new ClienteTraza({ base: aul.base, dormir: avanzar }, ahora, busquedas),
      notificar: async (_t, m) => avisos.push(...m),
      log: () => {},
      actualizarDatos: async () => {},
    });
    return { espera, desde, est };
  };
  return { aul, escribir, cambios, avanzar, job, busquedas, avisos, ahora };
}

describe('día añadido durante el «sleep» del YAML que abre antes del objetivo (antelación en horas)', () => {
  const Z = dia('zzz730', '19:30', '20:00', '102'); // abre 18:30 UTC
  const N = dia('nnn700', '19:00', '19:30', '103'); // abre 18:00 UTC

  test('P1 duerme en el YAML hasta Z (18:30); la app añade N (abre 18:00) a las 17:56; P2 va detrás: ¿N se intenta a su hora?', async () => {
    for (const s of [Z, N]) assert.equal(P.horaCronUTC(abre(s)), 17, s.id); // las dos aperturas son de la pasada de las 17:52
    const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [Z] });
    m.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T18:00:30Z', aula: '103', fecha: N.fecha, desde: N.desde, hasta: N.hasta });
    m.cambios.push(['2026-12-11T17:56:00Z', () => m.escribir('solicitudes.json', { solicitudes: [Z, N], anular: [] })]);
    const p1 = await m.job('schedule', HORAS_BOT);
    await m.avanzar(30_000); // GitHub arranca la push pendiente al acabar P1
    const p2 = await m.job('push', null);
    const deN = m.busquedas.filter((b) => b.desde === N.desde).map((b) => b.cuando);
    const n = p2.est.solicitudes[N.id];
    const traza =
      `P1: sleep ${p1.espera} s, bot desde ${p1.desde}, Z=${p1.est.solicitudes[Z.id]?.estado}@${p1.est.solicitudes[Z.id]?.conseguida}; ` +
      `P2: sleep ${p2.espera} s, bot desde ${p2.desde}; búsquedas de N: ${JSON.stringify(deN)}; N final=${JSON.stringify({ estado: n?.estado, motivo: n?.motivo, intentos: n?.intentos })}; avisos=${JSON.stringify(m.avisos)}`;
    console.log(traza);
    assert.equal(p1.est.solicitudes[Z.id].estado, 'reservada', traza);
    // Lo esperable (como cuando la espera larga es la del propio bot, ver el control de abajo): N se prueba en su apertura
    assert.ok(deN.length && deN[0] < '2026-12-11T18:00:30.000Z', `N no se intentó a su hora. ${traza}`);
    assert.equal(n?.estado, 'reservada', `N perdido. ${traza}`);
  });

  test('control 1: N ya estaba al arrancar P1 → el YAML duerme hasta las 17:59:15 y N entra a las 18:00', async () => {
    const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [Z, N] });
    m.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T18:00:30Z', aula: '103', fecha: N.fecha, desde: N.desde, hasta: N.hasta });
    const p1 = await m.job('schedule', HORAS_BOT);
    assert.equal(p1.espera, Math.floor((Date.parse('2026-12-11T18:00:00Z') - Date.parse('2026-12-11T17:52:40Z')) / 1000) - 45);
    assert.equal(p1.est.solicitudes[N.id].estado, 'reservada', JSON.stringify(p1.est.solicitudes[N.id]));
    assert.ok(p1.est.solicitudes[N.id].conseguida.startsWith('2026-12-11T18:00:0'), p1.est.solicitudes[N.id].conseguida);
    assert.equal(p1.est.solicitudes[Z.id].estado, 'reservada');
  });

  test('control 2 (lo que sí cubre el cambio 2): con X abriendo a las 18:00, la espera hasta Z es del bot y N (añadido 18:05, abre 18:15) entra a su hora', async () => {
    const X = dia('xxx700', '19:00', '19:15', '101'); // abre 18:00 UTC
    const N15 = dia('nnn715', '19:15', '19:30', '103'); // abre 18:15 UTC
    const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [X, Z] });
    m.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T18:15:30Z', aula: '103', fecha: N15.fecha, desde: N15.desde, hasta: N15.hasta });
    m.cambios.push(['2026-12-11T18:05:00Z', () => m.escribir('solicitudes.json', { solicitudes: [X, Z, N15], anular: [] })]);
    const p1 = await m.job('schedule', HORAS_BOT);
    const n = p1.est.solicitudes[N15.id];
    assert.equal(n?.estado, 'reservada', JSON.stringify(n));
    assert.ok(n.conseguida.startsWith('2026-12-11T18:15:0'), n.conseguida);
  });

  test('control 3 (para el arreglo): antelación con desfase (24,1 h → cuartos a :09/:24/:39/:54) y objetivo a 61 min: no se recorta y entra a su hora', async () => {
    const Z54 = dia('zzz854', '20:00', '20:30', '102'); // abre 18:54 UTC (de la pasada de las 17:52)
    assert.equal(P.horaCronUTC(new Date(P.inicioDe(Z54).getTime() - 24.1 * 3600e3)), 17);
    const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [Z54], horasVista: 24.1 });
    const p1 = await m.job('schedule', HORAS_BOT);
    const z = p1.est.solicitudes[Z54.id];
    assert.equal(z.estado, 'reservada', `sleep ${p1.espera} s, bot desde ${p1.desde}: ${JSON.stringify(z)}`);
    assert.ok(z.conseguida.startsWith('2026-12-11T18:54:0'), z.conseguida);
  });

  test('control 4: antelación en días (RCSMM): el «sleep» de la pasada de las 20:52 sigue llegando hasta las 21:59:15 de Madrid', async () => {
    let t = Date.parse('2026-12-09T20:52:40Z');
    const dir = await mkdtemp(path.join(tmpdir(), 'sleep-yaml-'));
    limpiar.push(() => rm(dir, { recursive: true, force: true }));
    const datos = path.join(dir, 'datos');
    await mkdir(datos);
    await writeFile(path.join(datos, 'perfil.json'), '{}');
    await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes: [{ id: 'ddd917', fecha: '2026-12-17', desde: '16:00', hasta: '17:00', cabinas: [{ codigo: '101' }], alternativa: 'no' }], anular: [] }));
    await writeFile(path.join(datos, 'estado.json'), JSON.stringify({ credenciales: { estado: 'ok' }, reglas: { ...REGLAS, diasVista: 7, horasVista: 0 } }));
    const espera = await planificar({ datos, evento: 'schedule', ahora: new Date(t), horasBot: '|52 20 * * *|52 22 * * *|' });
    assert.equal(espera, Math.floor((Date.parse('2026-12-09T21:00:00Z') - t) / 1000) - 45);
  });
});
