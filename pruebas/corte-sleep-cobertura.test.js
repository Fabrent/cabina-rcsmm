// Verificación H3 (ronda 11): el corte del «sleep» del YAML (calcularEspera → cuartoAntes) adelanta el arranque del bot y,
// con él, ctx.fin (PRESUPUESTO_PASADA_MS cuenta desde que arranca). Una pasada no puede dejar de cubrir, por cortar, lo que
// ya cubría arrancando en su objetivo: otra apertura conocida que le toca después de ese objetivo, ni la prórroga de 5 min
// (RECIEN_ABIERTA_MS) de la última si el Aulario no contesta al abrir.
// Se simulan los pasos de reservar.yml: «Planificar» → «Esperar a la apertura» (sleep) → «Releer los datos» → «Reservar»,
// con reloj simulado y el Aulario falso (127.0.0.1). 11-12-2026 (Madrid = UTC+1). Pasada programada de las 17:52 UTC.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { calcularEspera, ejecutar, normalizarDoc, normalizarEstado, normalizarPerfil, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

const REGLAS = { diasVista: 0, horasVista: 24, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
// Repescas (Madrid 08:52, 14:52, 20:52) + la de las 17:52: la que calcula la app con días que abren entre las 17:55 y las 18:55
const HORAS_BOT = '|52 7 * * *|52 13 * * *|52 17 * * *|52 19 * * *|';
const dia = (id, desde, hasta, aula) => ({ id, fecha: '2026-12-12', desde, hasta, cabinas: [{ codigo: aula }], alternativa: 'no' });
const abre = (s, horasVista) => new Date(P.inicioDe(s).getTime() - horasVista * 3600e3);
const hora = (iso) => (iso ? iso.slice(11, 19) : '-');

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

async function montar({ inicio, solicitudes, horasVista }) {
  let t = Date.parse(inicio);
  const ahora = () => new Date(t);
  const aul = await aularioFalso({ ahora, horasVista });
  limpiar.push(aul.cerrar);
  const dir = await mkdtemp(path.join(tmpdir(), 'corte-sleep-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  const escribir = (n, o) => writeFile(path.join(datos, n), JSON.stringify(o));
  await escribir('perfil.json', {});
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
    t += Math.max(0, ms);
    await pasarCambios();
  };
  const irA = async (iso) => {
    if (Date.parse(iso) > t) t = Date.parse(iso);
    await pasarCambios();
  };
  const busquedas = [];
  /** Un job de reservar.yml entero (sin GitHub): Planificar → sleep → Releer → Reservar. */
  const job = async (evento, horasBot) => {
    const planificado = ahora().toISOString();
    const espera = await planificar({ datos, evento, ahora: ahora(), horasBot });
    if (espera > 0) await avanzar(espera * 1000); // «Esperar a la apertura»
    await avanzar(1500); // «Releer los datos» (git pull): los archivos ya están al día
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
      notificar: async () => {},
      log: () => {},
      actualizarDatos: async () => {},
    });
    return { planificado: hora(planificado), espera, desde: hora(desde), finPresupuesto: hora(new Date(Date.parse(desde) + 50 * 60_000).toISOString()), acabo: hora(ahora().toISOString()), est };
  };
  /** Las pasadas programadas de `horasBot` entre `desde` y `hasta` (Planificar a las HH:52:40), una detrás de otra. */
  const programadas = async (horasBot, desde, hasta) => {
    const salida = [];
    for (let h = Date.parse(desde); h <= Date.parse(hasta); h += 3600e3) {
      if (!horasBot.includes(`|52 ${new Date(h).getUTCHours()} * * *|`)) continue;
      await irA(new Date(h + 40_000).toISOString());
      const r = await job('schedule', horasBot);
      salida.push({ pasada: hora(new Date(h).toISOString()).slice(0, 5), ...r, est: undefined });
    }
    return salida;
  };
  const estado = async () => JSON.parse(await readFile(path.join(datos, 'estado.json'), 'utf8'));
  return { aul, escribir, cambios, avanzar, job, programadas, busquedas, ahora, estado };
}

const resumen = (e) => (e ? { estado: e.estado, motivo: e.motivo, proximo: e.proximo, ultimoIntento: e.ultimoIntento, conseguida: e.conseguida } : null);

describe('H3: el corte del «sleep» no puede quitarle a la pasada lo que cubría (antelación en horas)', () => {
  for (const [nombre, primero] of [
    ['A abre a las 18:09', dia('aaa915', '19:15', '19:45', '101')],
    ['Z24 abre a las 18:24', dia('zzz930', '19:30', '20:00', '101')],
  ]) {
    test(`(a) 24,1 h (cuartos a :09/:24/:39/:54): ${nombre} y B a las 18:54, las dos de la pasada de las 17:52 → las dos a su hora`, async () => {
      const HV = 24.1;
      const B = dia('bbb000', '20:00', '20:30', '102');
      for (const s of [primero, B]) assert.equal(P.horaCronUTC(abre(s, HV)), 17, `${s.id} abre ${abre(s, HV).toISOString()}`);
      assert.equal(abre(B, HV).toISOString(), '2026-12-11T18:54:00.000Z');
      // La HORAS_BOT que calcula la app con esos dos días (sin pasada de las 18:52)
      const reglas = { ...REGLAS, horasVista: HV };
      assert.equal(P.calcularHorasBot({ solicitudes: [primero, B], estado: { credenciales: { estado: 'ok' }, reglas, solicitudes: {} }, perfil: {}, ahora: new Date('2026-12-11T12:00:00Z') }), HORAS_BOT);
      const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [primero, B], horasVista: HV });
      // Otra persona coge la cabina de B a los 90 s de abrir
      m.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T18:55:30Z', aula: '102', fecha: B.fecha, desde: B.desde, hasta: B.hasta });
      const pasadas = await m.programadas(HORAS_BOT, '2026-12-11T17:52:00Z', '2026-12-11T20:52:00Z');
      const final = await m.estado();
      const deB = m.busquedas.filter((b) => b.desde === B.desde).map((b) => hora(b.cuando));
      const traza = JSON.stringify({ pasadas, busquedasB: deB, primero: resumen(final.solicitudes[primero.id]), B: resumen(final.solicitudes[B.id]) });
      assert.equal(final.solicitudes[primero.id].estado, 'reservada', traza);
      assert.ok(deB.length && deB[0] < '18:55:00', `B no se intentó en su apertura (18:54): ${traza}`);
      assert.equal(final.solicitudes[B.id].estado, 'reservada', `B perdida: ${traza}`);
    });
  }

  test('(b) 24 h, solo Z a las 18:45 y el Aulario da 502 hasta las 18:49:40: la prórroga de 5 min llega (Z reservada)', async () => {
    const Z = dia('zzz845', '19:45', '20:15', '102');
    assert.equal(abre(Z, 24).toISOString(), '2026-12-11T18:45:00.000Z');
    const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [Z], horasVista: 24 });
    m.aul.st.caidoHasta = '2026-12-11T18:49:40Z';
    const p1 = await m.job('schedule', HORAS_BOT);
    const z = p1.est.solicitudes[Z.id];
    const deZ = m.busquedas.filter((b) => b.desde === Z.desde).map((b) => hora(b.cuando));
    const traza = JSON.stringify({ p1: { ...p1, est: undefined }, intentos: deZ.length, ultimos: deZ.slice(-3), Z: { ...resumen(z), mensaje: z?.mensaje } });
    assert.equal(z.estado, 'reservada', traza);
    assert.ok(z.conseguida < '2026-12-11T18:50:00.250Z', traza);
  });

  test('(b) 24 h con HORAS_BOT atrasada (sin la de las 18:52): A a las 18:15 y B a las 19:00 → B en su apertura', async () => {
    const A = dia('aaa915', '19:15', '19:45', '101');
    const B = dia('bbb000', '20:00', '20:30', '102');
    assert.equal(P.horaCronUTC(abre(A, 24)), 17);
    assert.equal(P.horaCronUTC(abre(B, 24)), 18); // la de las 18:52, que no está en la variable
    const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [A, B], horasVista: 24 });
    m.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T19:01:30Z', aula: '102', fecha: B.fecha, desde: B.desde, hasta: B.hasta });
    const pasadas = await m.programadas(HORAS_BOT, '2026-12-11T17:52:00Z', '2026-12-11T20:52:00Z');
    const final = await m.estado();
    const deB = m.busquedas.filter((b) => b.desde === B.desde).map((b) => hora(b.cuando));
    const traza = JSON.stringify({ pasadas, busquedasB: deB, A: resumen(final.solicitudes[A.id]), B: resumen(final.solicitudes[B.id]) });
    assert.equal(final.solicitudes[A.id].estado, 'reservada', traza);
    assert.ok(deB.length && deB[0] < '19:00:30', `B no se intentó en su apertura (19:00): ${traza}`);
    assert.equal(final.solicitudes[B.id].estado, 'reservada', `B perdida: ${traza}`);
  });

  test('control (lo que pide la ronda 10): con solo Z a las 18:45, el «sleep» sigue sin pasar de largo todos los cuartos: un día añadido durante él que abre a las 18:30 entra a su hora', async () => {
    const Z = dia('zzz845', '19:45', '20:15', '102');
    const N = dia('nnn930', '19:30', '19:45', '103'); // abre 18:30
    const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [Z], horasVista: 24 });
    m.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T18:30:30Z', aula: '103', fecha: N.fecha, desde: N.desde, hasta: N.hasta });
    // La app guarda N mientras dura el «sleep» del YAML (antes de cualquier cuarto que se elija para el corte)
    m.cambios.push(['2026-12-11T17:53:00Z', () => m.escribir('solicitudes.json', { solicitudes: [Z, N], anular: [] })]);
    const p1 = await m.job('schedule', HORAS_BOT);
    const n = p1.est.solicitudes[N.id];
    const traza = JSON.stringify({ p1: { ...p1, est: undefined }, N: resumen(n), Z: resumen(p1.est.solicitudes[Z.id]) });
    assert.ok(Date.parse('2026-12-11T17:52:40Z') + p1.espera * 1000 < Date.parse('2026-12-11T18:30:00Z') - 45_000, `el «sleep» pasa de largo las 18:30: ${traza}`);
    assert.equal(n?.estado, 'reservada', traza);
    assert.ok(n.conseguida.startsWith('2026-12-11T18:30:0'), traza);
    assert.equal(p1.est.solicitudes[Z.id].estado, 'reservada', traza);
  });
});

test('H3: dónde corta el «sleep» (Planificar a las 17:52:40): en el primer cuarto desde el que aún llega a todo lo que cubría sin cortar', () => {
  const ahora = new Date('2026-12-11T17:52:40Z');
  const espera = (horasVista, solicitudes, horasBot = HORAS_BOT) =>
    calcularEspera({ perfil: normalizarPerfil({}), doc: normalizarDoc({ solicitudes, anular: [] }), estado: normalizarEstado({ credenciales: { estado: 'ok' }, reglas: { ...REGLAS, horasVista } }), ahora, horasBot });
  const hasta = (iso) => Math.floor((Date.parse(iso) - ahora.getTime()) / 1000) - 45;
  const A = dia('aaa915', '19:15', '19:45', '101');
  const Z24 = dia('zzz930', '19:30', '20:00', '101');
  const B = dia('bbb000', '20:00', '20:30', '102');
  const Z30 = dia('zzz730', '19:30', '20:00', '102');
  const Z45 = dia('zzz845', '19:45', '20:15', '102');
  // 24,1 h: con B (18:54) detrás del objetivo, ningún cuarto de antes deja llegar a B y a su prórroga → sin corte (como r10)
  assert.equal(espera(24.1, [A, B]), hasta('2026-12-11T18:09:00Z'));
  assert.equal(espera(24.1, [Z24, B]), hasta('2026-12-11T18:24:00Z'));
  // …y solo B (el caso «c»): desde el primer cuarto (17:54) ni cabe su ráfaga y desde las 18:09 su prórroga no llega
  // (18:58:15 < 18:59); desde las 18:24, sí → corta ahí (antes: sin corte, y el «sleep» pasaba de largo :09, :24 y :39)
  assert.equal(espera(24.1, [B]), hasta('2026-12-11T18:24:00Z'));
  // 24 h, solo Z a las 18:45: desde las 18:00 la prórroga no llega (18:49:15 < 18:50); desde las 18:15, sí
  assert.equal(espera(24, [Z45]), hasta('2026-12-11T18:15:00Z'));
  // HORAS_BOT sin la pasada de las 18:52: B (19:00) la atiende esta pasada; desde las 18:00 no llega
  assert.equal(espera(24, [A, B]), hasta('2026-12-11T18:15:00Z'));
  // Lo de la ronda 10, igual: solo Z a las 18:30 → corte a las 18:00
  assert.equal(espera(24, [Z30]), hasta('2026-12-11T18:00:00Z'));
  // Antelación en días (RCSMM): sin corte
  const enDias = calcularEspera({
    perfil: normalizarPerfil({}),
    doc: normalizarDoc({ solicitudes: [{ id: 'ddd917', fecha: '2026-12-17', desde: '16:00', hasta: '17:00', cabinas: [{ codigo: '101' }], alternativa: 'no' }], anular: [] }),
    estado: normalizarEstado({ credenciales: { estado: 'ok' }, reglas: { ...REGLAS, diasVista: 7, horasVista: 0 } }),
    ahora: new Date('2026-12-09T20:52:40Z'),
    horasBot: '|52 20 * * *|52 22 * * *|',
  });
  assert.equal(enDias, Math.floor((Date.parse('2026-12-09T21:00:00Z') - Date.parse('2026-12-09T20:52:40Z')) / 1000) - 45);
});

test('(c) 24,1 h, solo B a las 18:54: un día añadido durante el «sleep» que abre a las 18:24 entra a su hora (el corte cae a las 18:24)', async () => {
  const HV = 24.1;
  const B = dia('bbb000', '20:00', '20:30', '102');
  const N = dia('nnn930', '19:30', '19:45', '103'); // abre 18:24 UTC
  assert.equal(abre(N, HV).toISOString(), '2026-12-11T18:24:00.000Z');
  const m = await montar({ inicio: '2026-12-11T17:52:40Z', solicitudes: [B], horasVista: HV });
  m.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T18:24:30Z', aula: '103', fecha: N.fecha, desde: N.desde, hasta: N.hasta });
  m.cambios.push(['2026-12-11T17:53:00Z', () => m.escribir('solicitudes.json', { solicitudes: [B, N], anular: [] })]);
  const p1 = await m.job('schedule', HORAS_BOT);
  const traza = JSON.stringify({ p1: { ...p1, est: undefined }, N: resumen(p1.est.solicitudes[N.id]), B: resumen(p1.est.solicitudes[B.id]) });
  assert.equal(p1.desde, '18:23:16', traza);
  assert.equal(p1.est.solicitudes[N.id]?.estado, 'reservada', traza);
  assert.ok(p1.est.solicitudes[N.id].conseguida.startsWith('2026-12-11T18:24:0'), traza);
  // …y B, la de la pasada, a su hora con su prórroga dentro del presupuesto (hasta las 19:13:16)
  assert.equal(p1.est.solicitudes[B.id].estado, 'reservada', traza);
  assert.ok(p1.est.solicitudes[B.id].conseguida.startsWith('2026-12-11T18:54:0'), traza);
});

test('pasada push: llega hasta sus huérfanas (HUERFANA_MAX_MS) y alarga su presupuesto para la prórroga: el corte no puede dejar fuera una huérfana lejana', () => {
  const ahora = new Date('2026-12-11T17:52:40Z');
  const hasta = (iso) => Math.floor((Date.parse(iso) - ahora.getTime()) / 1000) - 45;
  const Z = dia('zzz845', '19:45', '20:15', '102'); // abre 18:45
  const F = dia('fff945', '20:45', '21:00', '101'); // abre 19:45 (a 63 min del arranque sin corte)
  const espera = (solicitudes, programada) =>
    calcularEspera({ perfil: normalizarPerfil({}), doc: normalizarDoc({ solicitudes, anular: [] }), estado: normalizarEstado({ credenciales: { estado: 'ok' }, reglas: REGLAS }), ahora, maxMin: 65, horasBot: null, programada });
  // Push: sin corte con F (desde ningún cuarto de antes llega a las 19:45: 64 min desde el arranque); sin F, desde las 18:00
  assert.equal(espera([Z, F], false), hasta('2026-12-11T18:45:00Z'));
  assert.equal(espera([Z], false), hasta('2026-12-11T18:00:00Z'));
  // Programada: F queda fuera de su presupuesto aunque no corte (50 min) → no cuenta; la prórroga de Z, sí (desde las 18:15)
  assert.equal(espera([Z, F], true), hasta('2026-12-11T18:15:00Z'));
});
