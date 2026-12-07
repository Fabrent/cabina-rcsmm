// Ronda 11, hallazgo H2: con el corte del «sleep» (antelación en horas), la ráfaga de la primera apertura no puede decidir
// con la lista de reservas leída al arrancar (~45 min antes). Antelación de 24 h; 11-12-2026 (Madrid = UTC+1).
// Se simulan los pasos de reservar.yml (Planificar → sleep → Releer → Reservar) contra el Aulario falso, con reloj simulado.
// La persona reserva a mano (app oficial) mientras el bot espera él mismo a la apertura de lo pedido.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario, ErrorAulario } from '../bot/aulario.js';
import { ejecutar, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

const REGLAS = { diasVista: 0, horasVista: 24, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
const FECHA = '2026-12-12';
const Z = { id: 'zzz845', fecha: FECHA, desde: '19:45', hasta: '20:15', cabinas: [{ codigo: '102' }], alternativa: 'no' }; // abre 18:45 UTC

/** Cliente que apunta cuándo lee la lista de reservas y cuándo reserva (reloj simulado). */
class ClienteTraza extends Aulario {
  constructor(op, ahora, traza, colgarListaDesde = null) {
    super(op);
    this.ahoraSim = ahora;
    this.traza = traza;
    this.colgarListaDesde = colgarListaDesde; // ISO: la primera lectura de la lista desde entonces no contesta
  }
  async misReservas(op) {
    const ini = this.ahoraSim().toISOString();
    if (this.colgarListaDesde && ini >= this.colgarListaDesde) {
      this.colgarListaDesde = null; // solo esa (la de después de reservar ya contesta)
      // Sin respuesta: se va toda la espera de esa lectura (sus intentos, sus tiempos y las pausas entre ellos)
      const n = op?.intentos ?? 3;
      await this.dormir(n * (op?.timeoutMs ?? 20_000) + (n * (n - 1) * 1000) / 2);
      this.traza.push(`lista colgada ${ini} → ${this.ahoraSim().toISOString()}`);
      throw new ErrorAulario('red', 'Sin respuesta del Aulario (gestionpre.php): TimeoutError');
    }
    this.traza.push(`lista ${ini}`);
    return super.misReservas(op);
  }
  async reservar(d) {
    this.traza.push(`reservar ${d.codigoAula} ${d.desde}-${d.hasta} ${this.ahoraSim().toISOString()}`);
    return super.reservar(d);
  }
}

async function montar({ solicitudes = [Z], reglas = REGLAS, inicio = '2026-12-11T17:52:40Z', colgarListaDesde = null } = {}) {
  let t = Date.parse(inicio); // «Planificar» de la pasada programada (por defecto, la de las 17:52 UTC)
  const ahora = () => new Date(t);
  const aul = await aularioFalso(reglas.diasVista > 0 ? { ahora, diasVista: reglas.diasVista, adelantoMin: 120 } : { ahora, horasVista: reglas.horasVista });
  limpiar.push(aul.cerrar);
  const dir = await mkdtemp(path.join(tmpdir(), 'lista-rafaga-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  const escribir = (n, o) => writeFile(path.join(datos, n), JSON.stringify(o));
  await escribir('perfil.json', { avisos: { ntfy: 'lista-rafaga-tema' } });
  await escribir('solicitudes.json', { solicitudes, anular: [] });
  const estado0 = {
    credenciales: { estado: 'ok', peticion: null },
    reglas,
    reservasActualizado: '2026-12-11T13:53:00Z',
    catalogo: { actualizado: '2026-12-11T13:53:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }, { codigo: '102', nombre: 'Cabina 2' }] },
  };
  await escribir('estado.json', estado0);
  // Las horas que guardaría la app con ese día pedido: repescas + la pasada de las 17:52 UTC
  const horasBot = P.calcularHorasBot({ solicitudes, estado: { ...estado0, solicitudes: {} }, perfil: {}, ahora: new Date('2026-12-11T12:00:00Z') });
  const cambios = []; // [iso, fn]: lo que pasa fuera del bot a esa hora
  const avanzar = async (ms) => {
    t += ms;
    while (cambios.length && t >= Date.parse(cambios[0][0])) await cambios.shift()[1]();
  };
  const traza = [];
  const avisos = [];
  const job = async (evento) => {
    const espera = await planificar({ datos, evento, ahora: ahora(), horasBot });
    if (espera > 0) await avanzar(espera * 1000); // «Esperar a la apertura» (sleep)
    await avanzar(1500); // «Releer los datos» (git pull)
    const arranque = ahora().toISOString();
    const est = await ejecutar({
      datos,
      evento,
      horasBot,
      usuario: 'lucia',
      contrasena: 'buena',
      ahora,
      dormir: avanzar,
      cliente: new ClienteTraza({ base: aul.base, dormir: avanzar }, ahora, traza, colgarListaDesde),
      notificar: async (_t, m) => avisos.push(...m),
      log: () => {},
      actualizarDatos: async () => {},
    });
    return { espera, arranque, est };
  };
  const leerEstado = async () => JSON.parse(await readFile(path.join(datos, 'estado.json'), 'utf8'));
  return { aul, cambios, job, traza, avisos, horasBot, leerEstado };
}

/** A las 18:31 la persona reserva a mano en la Cabina 1 (101), que abrió a las 18:30 (antelación de 24 h). */
const aMano = (m, desde, hasta) =>
  m.cambios.push(['2026-12-11T18:31:00Z', () => m.aul.st.reservas.push({ propia: true, id: '7777', aula: '101', fecha: FECHA, desde, hasta })]);

describe('H2: la ráfaga de la primera apertura de una pasada recortada decide con una lista de reservas al día', () => {
  test('la pasada de las 17:52 trabaja (HORAS_BOT con la 17) y su sleep se corta a las 18:14:15', async () => {
    const m = await montar();
    assert.ok(m.horasBot.includes('|52 17 * * *|'), m.horasBot);
    const { espera, arranque, est } = await m.job('schedule');
    // (corte en el cuarto de las 18:15: desde el de las 18:00 la prórroga de Z, hasta las 18:50, no llegaría)
    assert.equal(espera, 1295, 'el «sleep» acaba a las 18:14:15 (corte en el cuarto de las 18:15)');
    assert.equal(arranque, '2026-12-11T18:14:16.500Z');
    // Control: sin nada a mano, la reserva entra en su apertura
    assert.equal(est.solicitudes[Z.id].estado, 'reservada', JSON.stringify(est.solicitudes[Z.id]));
    assert.ok(est.solicitudes[Z.id].conseguida.startsWith('2026-12-11T18:45:0'), est.solicitudes[Z.id].conseguida);
  });

  test('cubre: a mano 19:30–20:30 (Cabina 1) a las 18:31 → el bot no reserva otra y la enlaza («Ya tenías…»)', async () => {
    const m = await montar();
    aMano(m, '19:30', '20:30');
    const p = await m.job('schedule');
    const final = await m.leerEstado();
    const propias = m.aul.st.reservas.filter((r) => r.propia).map((r) => `${r.id} ${r.aula} ${r.desde}-${r.hasta}`);
    const traza = JSON.stringify({ espera: p.espera, arranque: p.arranque, traza: m.traza, propias, Z: final.solicitudes[Z.id], avisos: m.avisos }, null, 1);
    assert.deepEqual(propias, ['7777 101 19:30-20:30'], `dos reservas para el mismo horario: ${traza}`);
    assert.equal(final.solicitudes[Z.id].estado, 'reservada', traza);
    assert.equal(final.solicitudes[Z.id].reservaId, '7777', traza);
    assert.equal(final.solicitudes[Z.id].mensaje, 'Ya tenías esta reserva en el Aulario', traza);
  });

  test('se cruza: a mano 19:30–20:00 (Cabina 1) a las 18:31 → «se cruza con otra reserva tuya», sin reservar encima', async () => {
    const m = await montar();
    aMano(m, '19:30', '20:00');
    const p = await m.job('schedule');
    const final = await m.leerEstado();
    const propias = m.aul.st.reservas.filter((r) => r.propia).map((r) => `${r.id} ${r.aula} ${r.desde}-${r.hasta}`);
    const traza = JSON.stringify({ espera: p.espera, arranque: p.arranque, traza: m.traza, propias, Z: final.solicitudes[Z.id], avisos: m.avisos }, null, 1);
    assert.deepEqual(propias, ['7777 101 19:30-20:00'], `reservó encima de una reserva suya que se cruza: ${traza}`);
    assert.equal(final.solicitudes[Z.id].estado, 'sin_hueco', traza);
    assert.equal(final.solicitudes[Z.id].motivo, 'solape', traza);
  });

  test('con el arreglo: la lista se lee otra vez justo antes de la ráfaga (tras el último «releer», ~40 s antes)', async () => {
    const m = await montar();
    aMano(m, '19:30', '20:30');
    await m.job('schedule');
    const listas = m.traza.filter((x) => x.startsWith('lista ')).map((x) => x.slice(6));
    assert.ok(listas.some((x) => x >= '2026-12-11T18:44:00.000Z' && x < '2026-12-11T18:45:00.000Z'), JSON.stringify(m.traza));
    assert.ok(!m.traza.some((x) => x.startsWith('reservar ')), `reservó: ${JSON.stringify(m.traza)}`);
  });

  test('no se pierde la apertura: si esa lectura no contesta, se agota antes de la apertura y la ráfaga va a su hora', async () => {
    const m = await montar({ colgarListaDesde: '2026-12-11T18:44:00.000Z' });
    const { est } = await m.job('schedule');
    const traza = JSON.stringify({ traza: m.traza, Z: est.solicitudes[Z.id] }, null, 1);
    const colgada = m.traza.find((x) => x.startsWith('lista colgada '));
    assert.ok(colgada, traza);
    const finColgada = colgada.split(' → ')[1];
    assert.ok(finColgada < '2026-12-11T18:45:00.000Z', `la lectura colgada acabó después de la apertura: ${traza}`);
    const reserva = m.traza.find((x) => x.startsWith('reservar '));
    assert.ok(reserva && reserva.endsWith('2026-12-11T18:45:00.250Z'), `la ráfaga no fue a su hora: ${traza}`);
    assert.equal(m.aul.st.reservas.filter((r) => r.propia).length, 1, traza);
    // La de después de reservar ya contesta: la reserva sale en la lista y queda enlazada
    assert.equal(est.solicitudes[Z.id].estado, 'reservada', traza);
    assert.equal(est.solicitudes[Z.id].reservaId, '9000', traza);
  });

  test('2.ª apertura de la pasada (ya pasaba en r10): A abre 18:15, Z 18:45; a mano a las 18:31 lo de Z → sin duplicar', async () => {
    const A = { id: 'aaa815', fecha: FECHA, desde: '19:15', hasta: '19:30', cabinas: [{ codigo: '103' }], alternativa: 'no' }; // abre 18:15 UTC
    const m = await montar({ solicitudes: [A, Z] });
    aMano(m, '19:30', '20:30');
    const { est } = await m.job('schedule');
    const propias = m.aul.st.reservas.filter((r) => r.propia).map((r) => `${r.id} ${r.aula} ${r.desde}-${r.hasta}`);
    const traza = JSON.stringify({ traza: m.traza, propias, A: est.solicitudes[A.id], Z: est.solicitudes[Z.id] }, null, 1);
    assert.equal(est.solicitudes[A.id].estado, 'reservada', traza);
    assert.ok(est.solicitudes[A.id].conseguida.startsWith('2026-12-11T18:15:0'), traza);
    assert.deepEqual(propias.sort(), ['7777 101 19:30-20:30', '9000 103 19:15-19:30'], traza);
    assert.equal(est.solicitudes[Z.id].reservaId, '7777', traza);
  });

  test('2.ª apertura a 15 min (A abre 18:30, Z 18:45): a mano a las 18:31 lo de Z → sin duplicar (la lista de después de A tiene ~14 min)', async () => {
    const A = { id: 'aaa830', fecha: FECHA, desde: '19:30', hasta: '19:45', cabinas: [{ codigo: '103' }], alternativa: 'no' }; // abre 18:30 UTC
    const m = await montar({ solicitudes: [A, Z] });
    aMano(m, '19:45', '20:15');
    const { est } = await m.job('schedule');
    const propias = m.aul.st.reservas.filter((r) => r.propia).map((r) => `${r.id} ${r.aula} ${r.desde}-${r.hasta}`);
    const traza = JSON.stringify({ traza: m.traza, propias, A: est.solicitudes[A.id], Z: est.solicitudes[Z.id] }, null, 1);
    assert.equal(est.solicitudes[A.id].estado, 'reservada', traza);
    assert.ok(est.solicitudes[A.id].conseguida.startsWith('2026-12-11T18:30:0'), traza);
    assert.deepEqual(propias.sort(), ['7777 101 19:45-20:15', '9000 103 19:30-19:45'], traza);
    assert.equal(est.solicitudes[Z.id].reservaId, '7777', traza);
  });

  test('modo días (RCSMM, abre a las 22:00 de Madrid): nada cambia, una sola lectura de la lista antes de la ráfaga', async () => {
    const REGLAS_DIAS = { ...REGLAS, diasVista: 7, horasVista: 0 };
    const D = { id: 'ddd1000', fecha: '2026-12-19', desde: '10:00', hasta: '11:00', cabinas: [{ codigo: '102' }], alternativa: 'no' }; // abre el 11-12 a las 22:00 de Madrid (21:00 UTC)
    assert.equal(P.aperturasDe(D, REGLAS_DIAS, null).lista[0].toISOString(), '2026-12-11T21:00:00.000Z');
    const m = await montar({ solicitudes: [D], reglas: REGLAS_DIAS, inicio: '2026-12-11T20:52:40Z' });
    assert.ok(m.horasBot.includes('|52 20 * * *|'), m.horasBot);
    const { espera, est } = await m.job('schedule');
    assert.equal(espera, 395);
    assert.equal(est.solicitudes[D.id].estado, 'reservada', JSON.stringify(est.solicitudes[D.id]));
    assert.deepEqual(m.traza, ['lista 2026-12-11T20:59:16.500Z', 'reservar 102 10:00-11:00 2026-12-11T21:00:00.250Z', 'lista 2026-12-11T21:00:00.250Z']);
  });
});
