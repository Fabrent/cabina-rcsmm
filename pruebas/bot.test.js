// Pruebas del bot contra un Aulario falso (pruebas/aulario-falso.js), con reloj simulado.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario, ErrorAulario } from '../bot/aulario.js';
import { calcularEspera, ejecutar, normalizarDoc, normalizarEstado, normalizarPerfil, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

function reloj(isoInicio) {
  let t = Date.parse(isoInicio);
  return {
    ahora: () => new Date(t),
    dormir: async (ms) => {
      t += ms;
    },
    avanzar: (ms) => (t += ms),
  };
}

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-prueba-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

async function escenario({ inicio = '2026-12-09T10:00:00Z', falso = {}, opcionesCliente = {}, ...datosIniciales } = {}) {
  const r = reloj(inicio);
  const aul = await aularioFalso({ ahora: r.ahora, ...falso });
  limpiar.push(aul.cerrar);
  const datos = await carpeta(datosIniciales);
  const avisos = [];
  const correr = (extra = {}) =>
    ejecutar({
      datos,
      evento: 'push',
      usuario: 'lucia',
      contrasena: 'buena',
      ahora: r.ahora,
      dormir: r.dormir,
      cliente: new Aulario({ base: aul.base, dormir: r.dormir, ...opcionesCliente }),
      notificar: async (tema, m) => avisos.push(...m),
      log: () => {},
      ...extra,
    });
  const escribir = async (nombre, contenido) => writeFile(path.join(datos, nombre), JSON.stringify(contenido));
  const leerEstado = async () => JSON.parse(await readFile(path.join(datos, 'estado.json'), 'utf8'));
  return { r, aul, datos, correr, escribir, leerEstado, avisos };
}

const sol = (o = {}) => ({ id: 'aaa111', fecha: '2026-12-12', desde: '16:00', hasta: '18:00', cabinas: [{ codigo: '101' }], alternativa: 'no', ...o });
const ocupada = (aula, o = {}) => ({ propia: false, id: `x${aula}`, aula, fecha: '2026-12-12', desde: '16:00', hasta: '17:00', ...o });
const mias = (aul) => aul.st.reservas.filter((r) => r.propia);
/** Cliente con un Aulario lento (en el reloj simulado). Por cada llamada de un tipo (reservar, buscar, lista), en orden:
 *  ms que tarda, o 'colgar' (no llega al Aulario y no contesta nunca). Si tarda más que la espera de esa llamada,
 *  se rinde y reintenta como el de verdad (intentos y pausas de post). Apunta las esperas que usó cada llamada. */
class AularioLento extends Aulario {
  constructor(opciones, r, lentas = {}) {
    super(opciones);
    this.r = r;
    this.lentas = { reservar: [], buscar: [], lista: [], borrar: [], ...lentas };
    this.esperas = []; // de cada reservar
    this.usadas = { reservar: [], buscar: [], lista: [], borrar: [] }; // { intentos, timeoutMs } de cada llamada
  }
  async post(fichero, cuerpo, op = {}) {
    const tipo =
      fichero === 'gestionpre.php' && !cuerpo.accion
        ? 'lista'
        : { reservarDisponibilidad: 'reservar', buscarDisponibilidad: 'buscar', borrarDisponibilidad: 'borrar' }[cuerpo.accion] || null;
    if (!tipo) return super.post(fichero, cuerpo, op);
    const intentos = op.intentos ?? 3;
    const timeoutMs = op.timeoutMs ?? 20000;
    this.usadas[tipo].push({ intentos, timeoutMs });
    if (tipo === 'reservar') this.esperas.push(timeoutMs);
    const lenta = this.lentas[tipo].shift() ?? 0;
    const tarda = lenta === 'colgar' ? Infinity : lenta;
    for (let i = 0; i < intentos; i++) {
      if (tarda < timeoutMs) {
        this.r.avanzar(tarda);
        return super.post(fichero, cuerpo, { ...op, intentos: 1 });
      }
      this.r.avanzar(timeoutMs);
      if (i < intentos - 1) await this.dormir(1000 * (i + 1));
    }
    throw new ErrorAulario('red', `Sin respuesta del Aulario (${fichero}): TimeoutError`);
  }
}

/** fetch que falla en las reservas: 'rechazada' (no llega a salir) o 'cortada' (se corta sin saber si llegó). */
function fetchConFallos(fallos) {
  return async (url, op) => {
    if (String(url).endsWith('addpre.php') && JSON.parse(op.body).accion === 'reservarDisponibilidad' && fallos.length) {
      const code = fallos.shift() === 'rechazada' ? 'ECONNREFUSED' : 'ECONNRESET';
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
    }
    return fetch(url, op);
  };
}

const REGLAS_PREVIAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };

describe('reservar', () => {
  test('coge la primera libre en tu orden de preferencia y lo cuenta', async () => {
    const e = await escenario({
      perfil: { avisos: { ntfy: 'cabina-prueba123' } },
      solicitudes: [sol({ cabinas: [{ codigo: '102' }, { codigo: '101' }] })],
      falso: { reservas: [ocupada('102')] },
    });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(s.aula, 'Cabina 1');
    assert.deepEqual(mias(e.aul).map((r) => [r.aula, r.fecha, r.desde, r.hasta]), [['101', '2026-12-12', '16:00', '18:00']]);
    assert.equal(est.credenciales.estado, 'ok');
    assert.equal(est.credenciales.nombre, 'Lucía');
    assert.equal(est.reglas.diasVista, 7);
    assert.equal(est.reglas.avisoCentro, 'Normas: usa la cabina & cuídala');
    assert.equal(est.catalogo.aulas.length, 4);
    assert.equal(est.ultimaEjecucion.resultado, 'ok');
    assert.deepEqual(e.avisos, ['✅ Reservada Cabina 1 · sáb 12 dic 16:00–18:00']);
    assert.deepEqual(await e.leerEstado(), JSON.parse(JSON.stringify(est)));
  });

  test('«solo las elegidas»: si están ocupadas no coge otra', async () => {
    const e = await escenario({ solicitudes: [sol({ cabinas: [{ codigo: '102' }] })], falso: { reservas: [ocupada('102')] } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'sin_hueco');
    assert.equal(s.motivo, 'ocupadas');
    assert.equal(mias(e.aul).length, 0);
  });

  test('«parecida»: otra del mismo tipo y con los mismos servicios', async () => {
    const e = await escenario({ solicitudes: [sol({ cabinas: [{ codigo: '102' }], alternativa: 'parecida' })], falso: { reservas: [ocupada('102')] } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada');
    assert.equal(mias(e.aul)[0].aula, '101');
  });

  test('si otra persona se la queda justo antes, prueba la siguiente', async () => {
    const e = await escenario({ solicitudes: [sol({ cabinas: [{ codigo: '101' }, { codigo: '102' }] })] });
    e.aul.st.robar.add('101');
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada');
    assert.equal(mias(e.aul)[0].aula, '102');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 2);
  });

  test('no duplica: si ya tenías esa reserva, la reconoce', async () => {
    const e = await escenario({ solicitudes: [sol({ cabinas: [{ codigo: '103' }] })], falso: { reservas: [{ id: '700', aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '18:00' }] } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada');
    assert.equal(s.reservaId, '700');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] ?? 0, 0);
  });

  test('una segunda pasada no vuelve a reservar', async () => {
    const e = await escenario({ solicitudes: [sol({ cabinas: [{ codigo: '101' }] })] });
    await e.correr();
    e.r.avanzar(3600e3);
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    assert.equal(mias(e.aul).length, 1);
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
  });
});

describe('apertura del plazo', () => {
  const previo = { credenciales: { estado: 'ok' }, reglas: REGLAS_PREVIAS, reservasActualizado: '2026-12-09T22:00:00Z', catalogo: { actualizado: '2026-12-09T22:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] } };

  test('sin probar desde las 22:00: lo prueba ya y, si aún no deja, espera a las 00:00 y reserva en cuanto abre', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:00Z', solicitudes: [sol({ fecha: '2026-12-17', cabinas: [{ codigo: '101' }] })], estado: previo });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    const busq = e.aul.st.busquedas.filter((b) => b.fecha === '2026-12-17');
    assert.equal(busq.filter((b) => b.cuando < '2026-12-09T23:00:00.000Z').length, 1, JSON.stringify(busq)); // el intento de ya
    assert.ok(busq.some((b) => b.cuando >= '2026-12-09T23:00:00.000Z'));
  });

  test('sin probar desde las 22:00 y el día ya abierto: reserva en cuanto arranca (no espera a las 00:00)', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:53:00Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo, falso: { adelantoMin: 120 } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(s.conseguida < '2026-12-09T22:54:00.000Z', s.conseguida);
  });

  test('si el Aulario aún no deja ni a las 00:00, insiste 10 minutos (cada 30 s tras el primero) y deja el siguiente intento para la noche siguiente a las 22:00', async () => {
    const e = await escenario({
      inicio: '2026-12-09T22:59:00Z',
      solicitudes: [sol({ fecha: '2026-12-17', cabinas: [{ codigo: '101' }] })],
      estado: previo,
      falso: { diasVistaReal: 6 },
    });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'esperando');
    assert.equal(s.motivo, 'fuera_de_plazo');
    assert.equal(s.proximo, '2026-12-10T21:00:00.000Z');
    assert.ok(s.vistaCerrada && !s.vistaAbierta);
    const busq = e.aul.st.busquedas.filter((b) => b.fecha === '2026-12-17').map((b) => b.cuando);
    const primerMinuto = busq.filter((c) => c < '2026-12-09T23:01:00.000Z').length;
    assert.ok(primerMinuto >= 10 && primerMinuto <= 20, `búsquedas en el primer minuto: ${primerMinuto}`);
    const despues = busq.filter((c) => c >= '2026-12-09T23:01:00.000Z');
    assert.ok(despues.length >= 15 && despues.length <= 20, `búsquedas del minuto 1 al 10: ${despues.length}`);
    assert.ok(despues.every((c) => c < '2026-12-09T23:10:30.000Z'), JSON.stringify(despues));
    for (let i = 1; i < despues.length; i++) assert.ok(Date.parse(despues[i]) - Date.parse(despues[i - 1]) >= 29_000, JSON.stringify(despues));
    assert.equal(mias(e.aul).length, 0);
  });

  test('RCSMM: si a las 22:00 aún no deja y abre a las 22:04, la misma pasada lo sigue mirando y lo reserva', async () => {
    const e = await escenario({ inicio: '2026-12-09T20:59:15Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo, falso: { adelantoMin: 116 } });
    const s = (await e.correr({ evento: 'workflow_dispatch' })).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(s.conseguida >= '2026-12-09T21:04:00.000Z' && s.conseguida < '2026-12-09T21:05:00.000Z', s.conseguida);
    assert.ok(s.vistaCerrada < '2026-12-09T21:04:00.000Z' && s.vistaAbierta >= '2026-12-09T21:04:00.000Z', JSON.stringify(s));
    assert.equal(mias(e.aul).length, 1);
  });

  for (const [nombre, avisoNoAbierto] of [['una lista vacía sin aviso', ''], ['un aviso que no se conoce', 'Operación no disponible en este momento']]) {
    test(`RCSMM: si antes de abrir el Aulario contesta con ${nombre} y abre a las 22:04, la misma pasada lo reserva`, async () => {
      const e = await escenario({ inicio: '2026-12-09T20:59:15Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo, falso: { adelantoMin: 116, avisoNoAbierto } });
      const s = (await e.correr({ evento: 'workflow_dispatch' })).solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', JSON.stringify(s));
      assert.ok(s.conseguida >= '2026-12-09T21:04:00.000Z' && s.conseguida < '2026-12-09T21:05:00.000Z', s.conseguida);
      assert.equal(mias(e.aul).length, 1);
    });
  }

  test('RCSMM: dos días que aún no dejan a las 22:00 y abren a las 22:03: los dos se reservan en la misma pasada', async () => {
    const sols = [sol({ fecha: '2026-12-17' }), sol({ id: 'bbb222', fecha: '2026-12-17', desde: '18:00', hasta: '19:00' })];
    const e = await escenario({ inicio: '2026-12-09T20:59:15Z', solicitudes: sols, estado: previo, falso: { adelantoMin: 117 } });
    const est = await e.correr({ evento: 'workflow_dispatch' });
    for (const id of ['aaa111', 'bbb222']) {
      const s = est.solicitudes[id];
      assert.equal(s.estado, 'reservada', JSON.stringify(s));
      assert.ok(s.conseguida >= '2026-12-09T21:03:00.000Z' && s.conseguida < '2026-12-09T21:04:30.000Z', s.conseguida);
    }
    assert.equal(mias(e.aul).length, 2);
  });

  test('apertura lejana: no entra en el Aulario y deja la hora prevista', async () => {
    const e = await escenario({ solicitudes: [sol({ fecha: '2026-12-30', cabinas: [{ codigo: '101' }] })], estado: previo });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'esperando');
    assert.equal(est.solicitudes.aaa111.proximo, '2026-12-22T21:00:00.000Z'); // 22:00 en Madrid del 22-12
    assert.equal(e.aul.st.llamadas['login.php'] ?? 0, 0);
  });

  test('RCSMM: abre a las 22:00 de la víspera; la pasada de las 21:52 espera y reserva', async () => {
    const datos = await carpeta({ solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo });
    assert.equal(await planificar({ datos, evento: 'schedule', ahora: new Date('2026-12-09T20:52:00Z') }), 8 * 60 - 45);
    const e = await escenario({ inicio: '2026-12-09T20:59:15Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo, falso: { adelantoMin: 120 } });
    const s = (await e.correr({ evento: 'schedule' })).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(s.vistaAbierta >= '2026-12-09T21:00:00.000Z');
    const busq = e.aul.st.busquedas.filter((b) => b.fecha === '2026-12-17');
    assert.ok(busq.length >= 1 && busq.every((b) => b.cuando >= '2026-12-09T21:00:00.000Z' && b.cuando < '2026-12-09T21:01:00.000Z'), JSON.stringify(busq));
    assert.equal(mias(e.aul).length, 1);
  });

  test('si a las 22:00 aún no deja, la pasada de las 23:52 lo intenta a las 00:00', async () => {
    const e = await escenario({ inicio: '2026-12-09T20:59:15Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo });
    const s1 = (await e.correr({ evento: 'schedule' })).solicitudes.aaa111;
    assert.equal(s1.estado, 'esperando');
    assert.equal(s1.motivo, 'fuera_de_plazo');
    assert.equal(s1.proximo, '2026-12-09T23:00:00.000Z');
    assert.equal(mias(e.aul).length, 0);
    assert.equal(await planificar({ datos: e.datos, evento: 'schedule', ahora: new Date('2026-12-09T22:52:00Z') }), 8 * 60 - 45);
    e.r.avanzar(Date.parse('2026-12-09T22:59:15Z') - e.r.ahora().getTime());
    const s2 = (await e.correr({ evento: 'schedule' })).solicitudes.aaa111;
    assert.equal(s2.estado, 'reservada', JSON.stringify(s2));
  });

  test('si a las 22:00 ya enseñó el día (cabina ocupada), no hace otra ráfaga a las 00:00', async () => {
    const e = await escenario({
      inicio: '2026-12-09T20:59:15Z',
      solicitudes: [sol({ fecha: '2026-12-17' })],
      estado: previo,
      falso: { adelantoMin: 120, reservas: [ocupada('101', { fecha: '2026-12-17', desde: '15:00', hasta: '19:00' })] },
    });
    const s1 = (await e.correr({ evento: 'schedule' })).solicitudes.aaa111;
    assert.equal(s1.motivo, 'ocupadas', JSON.stringify(s1));
    assert.ok(s1.vistaAbierta);
    const estado = normalizarEstado(await e.leerEstado());
    const doc = normalizarDoc({ solicitudes: [sol({ fecha: '2026-12-17' })] });
    assert.equal(calcularEspera({ perfil: normalizarPerfil({}), doc, estado, ahora: new Date('2026-12-09T22:30:00Z') }), 0);
    e.r.avanzar(Date.parse('2026-12-09T22:59:00Z') - e.r.ahora().getTime());
    await e.correr();
    assert.ok(!e.aul.st.busquedas.some((b) => b.cuando >= '2026-12-09T23:00:00.000Z'), JSON.stringify(e.aul.st.busquedas));
  });

  test('GitHub arranca muy tarde la pasada de las 00:00 (23:06 UTC programada o 23:10 desde la app): lo intenta igualmente', async () => {
    const est0 = { ...previo, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 15, ultimoIntento: '2026-12-09T21:00:58Z', proximo: '2026-12-09T23:00:00.000Z' } } };
    for (const [inicio, evento] of [['2026-12-09T23:06:00Z', 'schedule'], ['2026-12-09T23:10:00Z', 'push']]) {
      const e = await escenario({ inicio, solicitudes: [sol({ fecha: '2026-12-17' })], estado: est0 });
      const s = (await e.correr({ evento })).solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', `${evento}: ${JSON.stringify(s)}`);
    }
  });

  test('una pasada que arranca tarde no se queda esperando la apertura que le toca a la pasada siguiente', async () => {
    const est0 = normalizarEstado({ ...previo, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 15, ultimoIntento: '2026-12-09T21:00:58Z' } } });
    const perfil = normalizarPerfil({});
    const doc = normalizarDoc({ solicitudes: [sol({ fecha: '2026-12-17' })] });
    const ahora = new Date('2026-12-09T21:55:00Z'); // la de las 21:52 UTC, 3 min tarde; la apertura de las 00:00 es de la de las 22:52
    const hb = P.calcularHorasBot({ solicitudes: doc.solicitudes, estado: est0, perfil: {}, ahora });
    assert.ok(hb.includes('|52 22 * * *|'), hb);
    assert.equal(calcularEspera({ perfil, doc, estado: est0, ahora, horasBot: hb }), 0);
    assert.equal(calcularEspera({ perfil, doc, estado: est0, ahora, horasBot: P.HORAS_TODAS }), 0);
    // Si esa pasada no está en HORAS_BOT (o no se sabe), mejor esperar aquí
    assert.equal(calcularEspera({ perfil, doc, estado: est0, ahora, horasBot: '|52 7 * * *|52 13 * * *|' }), 65 * 60 - 45);
    assert.equal(calcularEspera({ perfil, doc, estado: est0, ahora }), 65 * 60 - 45);
    const datos = await carpeta({ solicitudes: doc.solicitudes, estado: est0 });
    assert.equal(await planificar({ datos, evento: 'schedule', ahora, horasBot: hb }), 0);
  });

  test('ráfaga con dos días: si el Aulario se cuelga con el primero, el segundo no espera 90 s (otra persona se lo quitaría)', async () => {
    const solicitudes = [sol({ fecha: '2026-12-17' }), sol({ id: 'bbb222', fecha: '2026-12-17', desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '102' }] })];
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes, estado: previo });
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-09T23:00:40Z', aula: '102', fecha: '2026-12-17', desde: '18:00', hasta: '20:00' });
    const cliente = new AularioLento({ base: e.aul.base, dormir: e.r.dormir }, e.r, { reservar: ['colgar'] });
    const est = await e.correr({ cliente });
    assert.equal(cliente.esperas[0], 30000);
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    // El colgado queda por confirmar, sin volver a reservar a ciegas
    assert.equal(est.solicitudes.aaa111.estado, 'por_confirmar', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
    assert.deepEqual(mias(e.aul).map((r) => r.aula), ['102']);
  });

  test('con un solo día espera la respuesta entera: «ocupada» a los 45 s y prueba la siguiente cabina', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: [sol({ fecha: '2026-12-17', cabinas: [{ codigo: '101' }, { codigo: '102' }] })], estado: previo });
    e.aul.st.robar.add('101');
    const cliente = new AularioLento({ base: e.aul.base, dormir: e.r.dormir }, e.r, { reservar: [45000] });
    const s = (await e.correr({ cliente })).solicitudes.aaa111;
    assert.equal(cliente.esperas[0], 90000);
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.deepEqual(mias(e.aul).map((r) => r.aula), ['102']);
  });

  test('conexión rechazada al reservar (no llegó a salir): lo repite en la ráfaga', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo, opcionesCliente: { fetchImpl: fetchConFallos(['rechazada']) } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
    assert.equal(mias(e.aul).length, 1);
  });

  test('conexión cortada al reservar (pudo llegar): queda por confirmar y no reserva otra vez a ciegas', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: [sol({ fecha: '2026-12-17', cabinas: [{ codigo: '101' }, { codigo: '102' }] })], estado: previo, opcionesCliente: { fetchImpl: fetchConFallos(['cortada']) } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'por_confirmar', JSON.stringify(s));
    assert.equal(s.dudosa?.tipo, 'sin_respuesta');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] ?? 0, 0);
    assert.equal(mias(e.aul).length, 0);
  });

  // Ya probada a las 22:00 (aún no dejaba): la siguiente apertura posible es la de las 00:00
  const tras22 = (...ids) => ({ ...previo, solicitudes: Object.fromEntries((ids.length ? ids : ['aaa111']).map((id) => [id, { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 14, ultimoIntento: '2026-12-09T21:01:00Z' }])) });
  const lento = (e, lentas) => new AularioLento({ base: e.aul.base, dormir: e.r.dormir }, e.r, lentas);
  const dosDias = (b = {}) => [sol({ fecha: '2026-12-17' }), sol({ id: 'bbb222', fecha: '2026-12-17', desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '102' }], ...b })];

  test('ráfaga de un solo día con el Aulario lento: una búsqueda de 25 s no se corta y reserva', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: tras22() });
    const cliente = lento(e, { buscar: [25000] });
    const s = (await e.correr({ cliente })).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.deepEqual(cliente.usadas.buscar[0], { intentos: 1, timeoutMs: 45000 });
    assert.ok(s.conseguida < '2026-12-09T23:00:30.000Z', s.conseguida);
  });

  test('si el Aulario no contesta nada en el primer minuto, la ráfaga sigue unos minutos más', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: tras22() });
    const s = (await e.correr({ cliente: lento(e, { buscar: ['colgar', 'colgar'] }) })).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(s.conseguida > '2026-12-09T23:01:00.000Z' && s.conseguida < '2026-12-09T23:05:00.000Z', s.conseguida);
  });

  test('ráfaga compartida: si la búsqueda de un día se cuelga, el otro no espera más de 20 s', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: dosDias(), estado: tras22('aaa111', 'bbb222') });
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-09T23:00:40Z', aula: '102', fecha: '2026-12-17', desde: '18:00', hasta: '20:00' });
    const cliente = lento(e, { buscar: ['colgar'] });
    const est = await e.correr({ cliente });
    assert.deepEqual(cliente.usadas.buscar[0], { intentos: 1, timeoutMs: 20000 });
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.deepEqual(mias(e.aul).map((r) => r.aula).sort(), ['101', '102']);
  });

  test('ráfaga compartida: tras una «ocupada» lenta se cede el turno al otro día', async () => {
    const solicitudes = dosDias();
    solicitudes[0].cabinas = [{ codigo: '101' }, { codigo: '103' }];
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes, estado: tras22('aaa111', 'bbb222') });
    e.aul.st.robar.add('101');
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-09T23:00:40Z', aula: '102', fecha: '2026-12-17', desde: '18:00', hasta: '20:00' });
    const est = await e.correr({ cliente: lento(e, { reservar: [28000, 0, 28000] }) });
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 3');
    assert.deepEqual(mias(e.aul).map((r) => r.aula).sort(), ['102', '103']);
  });

  test('ráfaga: cuando el otro día ya está reservado, el que queda espera la respuesta entera', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: dosDias({ cabinas: [{ codigo: '102' }, { codigo: '103' }] }), estado: tras22('aaa111', 'bbb222') });
    e.aul.st.robar.add('102');
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-09T23:00:50Z', aula: '103', fecha: '2026-12-17', desde: '18:00', hasta: '20:00' });
    const cliente = lento(e, { reservar: [0, 40000, 0] });
    const est = await e.correr({ cliente });
    assert.deepEqual(cliente.esperas, [30000, 90000, 90000]);
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    assert.equal(est.solicitudes.bbb222.aula, 'Cabina 3');
  });

  test('antes de la apertura, una lista de reservas colgada no retrasa la ráfaga', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: tras22() });
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-09T23:00:20Z', aula: '101', fecha: '2026-12-17', desde: '16:00', hasta: '18:00' });
    const cliente = lento(e, { lista: ['colgar'] });
    const est = await e.correr({ cliente });
    const s = est.solicitudes.aaa111;
    assert.deepEqual(cliente.usadas.lista[0], { intentos: 1, timeoutMs: 20000 });
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(s.conseguida < '2026-12-09T23:00:05.000Z', s.conseguida);
    assert.match(est.ultimaEjecucion.errorLista, /Sin respuesta/);
  });

  test('una anulación justo antes de la apertura no retrasa la ráfaga aunque la lista se cuelgue', async () => {
    const e = await escenario({
      inicio: '2026-12-09T22:59:30Z',
      solicitudes: [sol({ fecha: '2026-12-17' })],
      anular: [{ id: '555' }],
      estado: tras22(),
      falso: { reservas: [{ id: '555', aula: '102', fecha: '2026-12-11', desde: '10:00', hasta: '11:00' }] },
    });
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-09T23:00:20Z', aula: '101', fecha: '2026-12-17', desde: '16:00', hasta: '18:00' });
    const cliente = lento(e, { lista: [0, 'colgar'] });
    const est = await e.correr({ cliente });
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(s.conseguida < '2026-12-09T23:00:05.000Z', s.conseguida);
    assert.deepEqual(cliente.usadas.lista[1], { intentos: 1, timeoutMs: 13500 });
    assert.ok(!mias(e.aul).some((r) => r.id === '555'));
    assert.ok(est.anuladas.some((a) => a.id === '555' && a.ok), JSON.stringify(est.anuladas));
  });

  for (const [nombre, inicio, estado, falso, apertura] of [
    ['22:00', '2026-12-09T20:58:00Z', previo, { adelantoMin: 120 }, '2026-12-09T21:00:00.000Z'],
    ['00:00', '2026-12-09T22:58:00Z', tras22(), {}, '2026-12-09T23:00:00.000Z'],
  ]) {
    test(`apertura de las ${nombre}: la anulación falla antes y se cuelga otra vez en el hueco → la ráfaga empieza a su hora`, async () => {
      const e = await escenario({
        inicio,
        solicitudes: [sol({ fecha: '2026-12-17' })],
        anular: [{ id: '555' }],
        estado,
        falso: { ...falso, reservas: [{ id: '555', aula: '102', fecha: '2026-12-11', desde: '10:00', hasta: '11:00' }] },
      });
      const cliente = lento(e, { borrar: ['colgar', 'colgar'] }); // la del paso 8 y la del hueco no contestan; la de después, sí
      const est = await e.correr({ evento: 'schedule', cliente });
      const s = est.solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', JSON.stringify(s));
      const primera = e.aul.st.busquedas.find((b) => b.fecha === '2026-12-17')?.cuando;
      assert.ok(primera >= apertura && Date.parse(primera) - Date.parse(apertura) < 1000, `primera búsqueda ${primera}`);
      assert.equal(cliente.usadas.borrar.length, 3);
      assert.ok(est.anuladas.some((a) => a.id === '555' && a.ok), JSON.stringify(est.anuladas));
    });
  }

  test('en plena ráfaga: la reserva entra tarde con un texto que parece «aún no» → no coge otra cabina', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: [sol({ fecha: '2026-12-17', cabinas: [{ codigo: '101' }, { codigo: '102' }] })], estado: tras22() });
    e.aul.st.fallosReserva.push('tardio-aun-no');
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(s.aula, 'Cabina 1');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
    assert.equal(mias(e.aul).length, 1);
  });

  test('«máximo de reservas» al reservar: lo dice y no insiste en la ráfaga', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: [sol({ fecha: '2026-12-17', cabinas: [{ codigo: '101' }, { codigo: '102' }, { codigo: '103' }] })], estado: tras22() });
    e.aul.st.avisoReserva = 'Ha superado el número máximo de reservas';
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'sin_hueco', JSON.stringify(s));
    assert.equal(s.motivo, 'limite');
    assert.match(s.mensaje, /máximo/);
    const n = e.aul.st.llamadas['addpre.php:reservarDisponibilidad'];
    assert.ok(n >= 1 && n <= 3, String(n));
  });

  test('pasada lanzada desde la app cuando la programada de esa apertura ya debía haber empezado: la atiende ella', async () => {
    const perfil = { apertura: { modo: 'manual', dias: 8, hora: '22:30' } }; // 22:30 del 09-12 en Madrid = 21:30 UTC
    const e = await escenario({ inicio: '2026-12-09T20:53:00Z', perfil, solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo, falso: { adelantoMin: 90 } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(s.conseguida >= '2026-12-09T21:30:00.000Z' && s.conseguida < '2026-12-09T21:31:00.000Z', s.conseguida);
    // Antes de las 20:52 UTC esa apertura es de la pasada programada: esta no se queda esperando
    const e2 = await escenario({ inicio: '2026-12-09T20:40:00Z', perfil, solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo, falso: { adelantoMin: 90 } });
    const est2 = await e2.correr();
    assert.equal(est2.solicitudes.aaa111.estado, 'esperando', JSON.stringify(est2.solicitudes.aaa111));
    assert.equal(est2.solicitudes.aaa111.proximo, '2026-12-09T21:30:00.000Z');
    assert.ok(Date.parse(est2.ultimaEjecucion.fin) - Date.parse(est2.ultimaEjecucion.inicio) < 60e3);
    assert.equal(e2.aul.st.llamadas['login.php'] ?? 0, 0);
  });

  test('si al abrirse no queda cabina, avisa una vez (y no en cada repesca)', async () => {
    const e = await escenario({
      inicio: '2026-12-09T22:59:30Z',
      perfil: { avisos: { ntfy: 'cabina-prueba123' } },
      solicitudes: [sol({ fecha: '2026-12-17' })],
      estado: tras22(),
      falso: { reservas: [ocupada('101', { fecha: '2026-12-17', desde: '15:00', hasta: '19:00' })] },
    });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.motivo, 'ocupadas', JSON.stringify(s));
    assert.equal(e.avisos.length, 1, JSON.stringify(e.avisos));
    assert.match(e.avisos[0], /^😕 Al abrirse no quedaba cabina para jue 17 dic 16:00–18:00/);
    e.r.avanzar(Date.parse('2026-12-10T07:52:00Z') - e.r.ahora().getTime());
    const s2 = (await e.correr({ evento: 'schedule' })).solicitudes.aaa111;
    assert.equal(s2.motivo, 'ocupadas');
    assert.equal(e.avisos.length, 1, JSON.stringify(e.avisos));
  });

  test('pasada que llega tarde a la apertura (23:02): espera la lista de verdad y no duplica una reserva hecha a mano', async () => {
    const e = await escenario({
      inicio: '2026-12-09T23:02:00Z',
      solicitudes: [sol({ fecha: '2026-12-17', cabinas: [{ codigo: '101' }, { codigo: '102' }] })],
      estado: tras22(),
      falso: { reservas: [{ id: '600', aula: '101', fecha: '2026-12-17', desde: '16:00', hasta: '18:00' }] },
    });
    const cliente = lento(e, { lista: [1500] });
    const s = (await e.correr({ cliente })).solicitudes.aaa111;
    assert.deepEqual(cliente.usadas.lista[0], { intentos: 1, timeoutMs: 20000 });
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(s.reservaId, '600');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] ?? 0, 0);
    assert.equal(mias(e.aul).length, 1);
  });

  const reglasH = { ...REGLAS_PREVIAS, diasVista: 0, horasVista: 24 };
  test('pasada lanzada desde la app con dos aperturas huérfanas (15:30 y 15:45 UTC, de la pasada de las 14:52): atiende las dos', async () => {
    const e = await escenario({
      inicio: '2026-12-11T14:53:00Z',
      solicitudes: [sol({ fecha: '2026-12-12', desde: '16:30', hasta: '16:45' }), sol({ id: 'bbb222', fecha: '2026-12-12', desde: '16:45', hasta: '17:15', cabinas: [{ codigo: '102' }] })],
      estado: { ...previo, reglas: reglasH },
      falso: { horasVista: 24 },
    });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    assert.ok(est.solicitudes.bbb222.conseguida >= '2026-12-11T15:45:00.000Z' && est.solicitudes.bbb222.conseguida < '2026-12-11T15:46:00.000Z', est.solicitudes.bbb222.conseguida);
  });

  test('pasada lanzada desde la app a las 14:53 con una apertura huérfana a las 15:45 (52 min): la espera y reserva', async () => {
    const e = await escenario({ inicio: '2026-12-11T14:53:00Z', solicitudes: [sol({ fecha: '2026-12-12', desde: '16:45', hasta: '17:15' })], estado: { ...previo, reglas: reglasH }, falso: { horasVista: 24 } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(s.conseguida >= '2026-12-11T15:45:00.000Z' && s.conseguida < '2026-12-11T15:46:00.000Z', s.conseguida);
  });

  test('Aulario caído al abrirse (HTTP 502) con dos días: la ráfaga aguanta, más espaciada, hasta que vuelve, y reserva los dos', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:30Z', solicitudes: dosDias(), estado: tras22('aaa111', 'bbb222') });
    e.aul.st.caidoHasta = '2026-12-09T23:04:30Z';
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    const n = e.aul.st.llamadas['addpre.php:buscarDisponibilidad'];
    assert.ok(n <= 80, `búsquedas: ${n}`);
  });

  test('anulación justo antes de la apertura con la lista colgada: la termina tras la ráfaga, sin repetirla y con su descripción', async () => {
    const e = await escenario({
      inicio: '2026-12-09T22:59:30Z',
      perfil: { avisos: { ntfy: 'cabina-prueba123' } },
      solicitudes: [sol({ fecha: '2026-12-17' })],
      anular: [{ id: '555' }],
      estado: tras22(),
      falso: { reservas: [{ id: '555', aula: '102', fecha: '2026-12-11', desde: '10:00', hasta: '11:00' }] },
    });
    const cliente = lento(e, { lista: [0, 'colgar'] });
    const est = await e.correr({ cliente });
    const a = est.anuladas.find((x) => x.id === '555');
    assert.deepEqual({ ok: a?.ok, descripcion: a?.descripcion, mensaje: a?.mensaje }, { ok: true, descripcion: 'Cabina 2 · vie 11 dic 10:00', mensaje: undefined });
    assert.equal(e.aul.st.llamadas['gestionpre.php:borrarDisponibilidad'], 1);
    assert.ok(e.avisos.includes('🗑️ Anulada: Cabina 2 · vie 11 dic 10:00'), JSON.stringify(e.avisos));
  });

  test('«máximo de reservas» en la ráfaga y una anulación que no cabía antes: tras anularla, lo prueba otra vez y reserva', async () => {
    const e = await escenario({
      inicio: '2026-12-09T22:59:57Z',
      solicitudes: [sol({ fecha: '2026-12-17' })],
      anular: [{ id: '555' }],
      estado: tras22(),
      falso: {
        reservas: [
          { id: '555', aula: '102', fecha: '2026-12-11', desde: '10:00', hasta: '11:00' },
          { id: '556', aula: '103', fecha: '2026-12-12', desde: '10:00', hasta: '11:00' },
        ],
      },
    });
    e.aul.st.maxReservas = 2;
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.ok(est.anuladas.some((a) => a.id === '555' && a.ok), JSON.stringify(est.anuladas));
    assert.deepEqual(mias(e.aul).map((r) => r.id).sort(), ['556', s.reservaId].sort());
  });

  test('planificar: una apertura de hace 2 min que aún no tuvo su ráfaga no se duerme hasta la siguiente', () => {
    const perfil = normalizarPerfil({});
    const estado = normalizarEstado({ ...previo, reglas: reglasH });
    const b = sol({ id: 'bbb222', fecha: '2026-12-12', desde: '16:45', hasta: '17:30' });
    const ahora = new Date('2026-12-11T15:02:00Z');
    // (b abre a las 15:45; con antelación en horas el «sleep» acaba en el primer cuarto de hora de por medio, las 15:15)
    assert.equal(calcularEspera({ perfil, doc: normalizarDoc({ solicitudes: [b] }), estado, ahora }), 13 * 60 - 45);
    // …pero si ese cuarto de hora cae dentro de los 45 s de arranque, el corte es en el siguiente (no un «sleep» de 0)
    assert.equal(calcularEspera({ perfil, doc: normalizarDoc({ solicitudes: [b] }), estado, ahora: new Date('2026-12-11T15:14:30Z') }), 15 * 60 + 30 - 45);
    const a = sol({ fecha: '2026-12-12', desde: '16:00', hasta: '16:45' }); // abrió a las 15:00 UTC
    assert.equal(calcularEspera({ perfil, doc: normalizarDoc({ solicitudes: [a, b] }), estado, ahora }), 0);
  });

  test('planificar: cuánto dormir antes de la apertura', async () => {
    const perfil = normalizarPerfil({});
    const doc = normalizarDoc({ solicitudes: [sol({ fecha: '2026-12-17' })] });
    const nueva = normalizarEstado(previo);
    // Ya probada a las 22:00 y aún no dejaba: espera a las 00:00
    const tras22 = normalizarEstado({ ...previo, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 14, ultimoIntento: '2026-12-09T21:01:00Z' } } });
    const a30 = new Date('2026-12-09T22:30:00Z');
    assert.equal(calcularEspera({ perfil, doc, estado: tras22, ahora: a30 }), 30 * 60 - 45);
    assert.equal(calcularEspera({ perfil, doc, estado: tras22, ahora: a30, maxMin: 10 }), 0);
    // Antes de las 22:00 espera a las 22:00; sin probar desde las 22:00, se prueba ya
    assert.equal(calcularEspera({ perfil, doc, estado: nueva, ahora: new Date('2026-12-09T20:30:00Z') }), 30 * 60 - 45);
    assert.equal(calcularEspera({ perfil, doc, estado: nueva, ahora: a30 }), 0);
    assert.equal(calcularEspera({ perfil, doc, estado: tras22, ahora: new Date('2026-12-09T21:00:00Z') }), 0);
    const datos = await carpeta({ solicitudes: doc.solicitudes, estado: tras22 });
    assert.equal(await planificar({ datos, evento: 'schedule', ahora: a30 }), 30 * 60 - 45);
    assert.equal(await planificar({ datos, evento: 'push', ahora: a30 }), 0);
    assert.equal(await planificar({ datos, evento: 'push', ahora: new Date('2026-12-09T22:52:00Z') }), 8 * 60 - 45);
  });
});

describe('pasadas largas: orden y datos de la app (antelación en horas)', () => {
  // Antelación de 24 h, el 11-12 (Madrid = UTC+1). X abre a las 15:00 UTC; Z, a las 15:45 (huérfana: su pasada era la de
  // las 14:52); «hoy» es de hoy a las 18:00 de Madrid, ya abierto
  const REGLAS_H = { ...REGLAS_PREVIAS, diasVista: 0, horasVista: 24 };
  const previoH = { credenciales: { estado: 'ok' }, reglas: REGLAS_H, reservasActualizado: '2026-12-11T14:00:00Z', catalogo: { actualizado: '2026-12-11T14:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] } };
  const X = sol({ id: 'xxx111', desde: '16:00', hasta: '16:30' });
  const Z = sol({ id: 'zzz111', desde: '16:45', hasta: '17:15', cabinas: [{ codigo: '102' }] });
  const HOY = sol({ id: 'ccc333', fecha: '2026-12-11', desde: '18:00', hasta: '19:00', cabinas: [{ codigo: '103' }] });
  const horas = (o) => escenario({ estado: previoH, ...o, falso: { horasVista: 24, ...o.falso } });
  const lento = (e, lentas) => new AularioLento({ base: e.aul.base, dormir: e.r.dormir }, e.r, lentas);
  /** dormir del reloj simulado que, al pasar `cuando`, hace `cambio` (lo que guarda la app mientras el bot espera) */
  const conCambio = (e, cuando, cambio) => {
    let hecho = false;
    return async (ms) => {
      await e.r.dormir(ms);
      if (!hecho && e.r.ahora() >= new Date(cuando)) {
        hecho = true;
        await cambio();
      }
    };
  };

  test('pasada push con una apertura ya y una huérfana a 45 min: lo ya abierto no espera a la huérfana', async () => {
    const e = await horas({ inicio: '2026-12-11T14:59:50Z', solicitudes: [X, Z, HOY] });
    // Otra persona coge a las 15:10 la cabina del día ya abierto: hay que intentarlo antes
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T15:10:00Z', aula: '103', fecha: '2026-12-11', desde: '18:00', hasta: '19:00' });
    const est = await e.correr();
    for (const id of ['xxx111', 'zzz111', 'ccc333']) assert.equal(est.solicitudes[id].estado, 'reservada', `${id}: ${JSON.stringify(est.solicitudes[id])}`);
    assert.ok(est.solicitudes.ccc333.conseguida < '2026-12-11T15:05:00.000Z', est.solicitudes.ccc333.conseguida);
    assert.ok(est.solicitudes.zzz111.conseguida.startsWith('2026-12-11T15:45'), est.solicitudes.zzz111.conseguida);
  });

  for (const evento of ['push', 'schedule']) {
    test(`pasada ${evento}: una anulación que no cabía antes de la apertura se hace tras su ráfaga, no tras la siguiente apertura`, async () => {
      const e = await horas({
        inicio: '2026-12-11T14:59:57Z',
        solicitudes: [X, Z],
        anular: [{ id: '555', pedida: '2026-12-11T14:59:40Z' }],
        // 555: hoy de 16:30 a 17:30 de Madrid (empieza a las 15:30 UTC)
        falso: { reservas: [{ id: '555', aula: '103', fecha: '2026-12-11', desde: '16:30', hasta: '17:30' }] },
      });
      const est = await e.correr({ evento, horasBot: evento === 'schedule' ? '|52 14 * * *|' : null });
      const a = est.anuladas.find((x) => x.id === '555');
      assert.ok(a?.ok, JSON.stringify(est.anuladas));
      assert.ok(a.cuando < '2026-12-11T15:02:00.000Z', a.cuando);
      assert.equal(est.solicitudes.zzz111.estado, 'reservada');
    });
  }

  test('«máximo de reservas» en una apertura encadenada y la anulación sale después (falló en el hueco): se vuelve a probar y entra', async () => {
    const e = await horas({
      inicio: '2026-12-11T14:59:57Z',
      solicitudes: [X, Z],
      anular: [{ id: '555' }],
      falso: {
        reservas: [
          { id: '555', aula: '103', fecha: '2026-12-13', desde: '10:00', hasta: '11:00' },
          { propia: false, id: 'x101', aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '16:30' },
        ],
      },
    });
    e.aul.st.maxReservas = 1;
    const cliente = lento(e, { borrar: ['colgar'] }); // la anulación del hueco hasta las 15:45 no llega al Aulario
    const est = await e.correr({ evento: 'schedule', horasBot: '|52 14 * * *|', cliente });
    assert.equal(cliente.usadas.borrar.length, 2);
    assert.ok(est.anuladas.find((x) => x.id === '555')?.ok, JSON.stringify(est.anuladas));
    assert.equal(est.solicitudes.zzz111.estado, 'reservada', JSON.stringify(est.solicitudes.zzz111));
  });

  test('pasada push con tres aperturas (15:00, y huérfanas a las 15:30 y 15:45): cada una a su hora', async () => {
    const B = sol({ id: 'bbb222', desde: '16:30', hasta: '16:45', cabinas: [{ codigo: '102' }] });
    const D = sol({ id: 'ddd444', desde: '16:45', hasta: '17:15', cabinas: [{ codigo: '103' }] });
    const e = await horas({ inicio: '2026-12-11T14:59:50Z', solicitudes: [X, B, D] });
    const est = await e.correr();
    assert.ok(est.solicitudes.xxx111.conseguida.startsWith('2026-12-11T15:00'), JSON.stringify(est.solicitudes.xxx111));
    assert.ok(est.solicitudes.bbb222.conseguida.startsWith('2026-12-11T15:30'), JSON.stringify(est.solicitudes.bbb222));
    assert.ok(est.solicitudes.ddd444.conseguida.startsWith('2026-12-11T15:45'), JSON.stringify(est.solicitudes.ddd444));
  });

  for (const evento of ['push', 'schedule']) {
    test(`pasada ${evento}: «máximo de reservas» y una anulación pendiente → la anulación va en el hueco hasta la apertura siguiente y esa se reserva`, async () => {
      const e = await horas({
        inicio: '2026-12-11T14:59:57Z',
        solicitudes: [X, Z],
        anular: [{ id: '555' }],
        falso: {
          reservas: [
            { id: '555', aula: '103', fecha: '2026-12-13', desde: '10:00', hasta: '11:00' },
            { propia: false, id: 'x101', aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '16:30' },
          ],
        },
      });
      e.aul.st.maxReservas = 1;
      const est = await e.correr({ evento, horasBot: evento === 'schedule' ? '|52 14 * * *|' : null });
      assert.ok(est.anuladas.find((x) => x.id === '555')?.ok, JSON.stringify(est.anuladas));
      assert.equal(est.solicitudes.zzz111.estado, 'reservada', JSON.stringify(est.solicitudes.zzz111));
    });
  }

  test('espera larga dentro de la pasada: un día quitado desde la app mientras tanto no se reserva', async () => {
    for (const z of [Z, sol({ id: 'zzz111', desde: '16:30', hasta: '17:00', cabinas: [{ codigo: '102' }] })]) {
      const e = await horas({ inicio: '2026-12-11T14:53:00Z', solicitudes: [z] });
      const dormir = conCambio(e, '2026-12-11T15:10:00Z', () => e.escribir('solicitudes.json', { solicitudes: [], anular: [] }));
      await e.correr({ dormir });
      assert.equal(mias(e.aul).length, 0, `${z.desde}: ${JSON.stringify(mias(e.aul))}`);
    }
  });

  test('espera larga dentro de la pasada: lo que trae «actualizarDatos» (git pull) cuenta, y pausar desde la app también', async () => {
    const e = await horas({ inicio: '2026-12-11T14:53:00Z', solicitudes: [Z] });
    let llamadas = 0;
    const actualizarDatos = async () => {
      llamadas++;
      await e.escribir('solicitudes.json', { solicitudes: [], anular: [] });
    };
    await e.correr({ actualizarDatos });
    assert.equal(llamadas, 1);
    assert.equal(mias(e.aul).length, 0);
    const e2 = await horas({ inicio: '2026-12-11T14:53:00Z', solicitudes: [Z] });
    const est2 = await e2.correr({ dormir: conCambio(e2, '2026-12-11T15:10:00Z', () => e2.escribir('perfil.json', { pausado: true })) });
    assert.equal(mias(e2.aul).length, 0);
    assert.notEqual(est2.solicitudes.zzz111.estado, 'reservada');
    // Si no se puede traer nada (sin red), se sigue con lo de antes
    const e3 = await horas({ inicio: '2026-12-11T14:53:00Z', solicitudes: [Z] });
    const est3 = await e3.correr({ actualizarDatos: async () => Promise.reject(new Error('sin red')) });
    assert.equal(est3.solicitudes.zzz111.estado, 'reservada');
  });

  test('pasada programada que arranca tarde (15:03) con X reciente y otra apertura a las 15:30: si se quita a las 15:10, no se reserva', async () => {
    const W = sol({ id: 'www111', desde: '16:30', hasta: '17:00', cabinas: [{ codigo: '102' }] });
    const e = await horas({ inicio: '2026-12-11T15:03:00Z', solicitudes: [X, W] });
    assert.equal(await planificar({ datos: e.datos, evento: 'schedule', ahora: e.r.ahora(), horasBot: '|52 14 * * *|' }), 0);
    const dormir = conCambio(e, '2026-12-11T15:10:00Z', () => e.escribir('solicitudes.json', { solicitudes: [X], anular: [] }));
    const est = await e.correr({ evento: 'schedule', horasBot: '|52 14 * * *|', dormir });
    assert.equal(est.solicitudes.xxx111.estado, 'reservada');
    assert.ok(!mias(e.aul).some((r) => r.desde === '16:30'), JSON.stringify(mias(e.aul)));
  });

  // X dio «máximo» en su ráfaga de las 15:00 y la anulación solo entra en el hueco antes de la huérfana Z (15:45)
  const conMaximo = (o = {}) =>
    horas({
      inicio: '2026-12-11T14:59:57Z',
      solicitudes: [X, Z],
      anular: [{ id: '555', pedida: '2026-12-11T14:59:40Z' }],
      ...o,
      falso: {
        reservas: [
          { id: '555', aula: '103', fecha: '2026-12-13', desde: '10:00', hasta: '11:00' },
          { propia: false, id: '777', aula: '102', fecha: '2026-12-12', desde: '16:45', hasta: '17:15' }, // la cabina de Z, de otra persona
        ],
        ...o.falso,
      },
    });

  test('«máximo» en una apertura y la anulación sale justo después: se vuelve a probar enseguida, sin esperar a la huérfana', async () => {
    const e = await conMaximo();
    e.aul.st.maxReservas = 1;
    const est = await e.correr();
    assert.equal(est.solicitudes.xxx111.estado, 'reservada', JSON.stringify(est.solicitudes.xxx111));
    assert.ok(est.solicitudes.xxx111.conseguida < '2026-12-11T15:02:00.000Z', est.solicitudes.xxx111.conseguida);
  });

  test('«máximo» en una apertura y la anulación sale en el hueco antes de una apertura posterior: se vuelve a probar al final', async () => {
    const e = await conMaximo();
    e.aul.st.maxReservas = 1;
    const cliente = lento(e, { borrar: ['colgar'] }); // la de justo tras la ráfaga de X no contesta
    const est = await e.correr({ cliente });
    assert.equal(cliente.usadas.borrar.length, 2);
    assert.ok(est.anuladas.some((a) => a.id === '555' && a.ok), JSON.stringify(est.anuladas));
    assert.equal(est.solicitudes.xxx111.estado, 'reservada', JSON.stringify(est.solicitudes.xxx111));
    assert.ok(est.solicitudes.xxx111.conseguida >= '2026-12-11T15:45:00.000Z', est.solicitudes.xxx111.conseguida);
  });

  test('ese reintento tardío lee antes la lista: si se reservó a mano mientras tanto, no hace otra', async () => {
    const Xp = { ...X, alternativa: 'parecida' };
    const e = await conMaximo({
      solicitudes: [Xp, Z],
      anular: [{ id: '555' }, { id: '556' }],
      falso: {
        reservas: [
          { id: '555', aula: '103', fecha: '2026-12-13', desde: '10:00', hasta: '11:00' },
          { id: '556', aula: '103', fecha: '2026-12-14', desde: '10:00', hasta: '11:00' },
          { propia: false, id: '777', aula: '102', fecha: '2026-12-12', desde: '16:45', hasta: '17:15' },
        ],
      },
    });
    e.aul.st.maxReservas = 2;
    const cliente = lento(e, { borrar: ['colgar', 'colgar'] });
    // Mientras el bot espera a Z, la reserva a mano en la app oficial (ya hay sitio: las dos anuladas)
    const dormir = conCambio(e, '2026-12-11T15:10:00Z', async () => {
      e.aul.st.reservas.push({ propia: true, id: '9500', aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '16:30' });
    });
    const est = await e.correr({ cliente, dormir });
    assert.equal(est.anuladas.length, 2);
    const deX = mias(e.aul).filter((r) => r.fecha === '2026-12-12' && r.desde === '16:00');
    assert.equal(deX.length, 1, JSON.stringify(deX));
    assert.equal(est.solicitudes.xxx111.estado, 'reservada');
  });

  test('«máximo» con la anulación ya hecha antes de la ráfaga (al empezar o en el hueco): no se repite en vano', async () => {
    for (const borrar of [[], ['colgar']]) {
      const e = await conMaximo({ inicio: '2026-12-11T14:58:00Z' }); // la anulación cabe antes de las 15:00
      e.aul.st.maxReservas = 1;
      e.aul.st.reservas.push({ propia: true, id: '558', aula: '104', fecha: '2026-12-14', desde: '10:00', hasta: '11:00' }); // sigue en el máximo
      const est = await e.correr({ cliente: lento(e, { borrar }) });
      const caso = `borrar ${JSON.stringify(borrar)}`;
      assert.ok(est.anuladas.find((a) => a.id === '555')?.cuando < '2026-12-11T15:00:00.000Z', `${caso}: ${JSON.stringify(est.anuladas)}`);
      assert.equal(est.solicitudes.xxx111.motivo, 'limite', caso);
      assert.equal(est.solicitudes.xxx111.intentos, 1, caso);
    }
  });

  test('espera larga dentro de la pasada: un día quitado y vuelto a poner (id nuevo) se reserva a su hora; uno añadido y quitado, no', async () => {
    // X a las 15:00, W a las 15:30 y Z a las 15:45 (la pasada sigue hasta entonces). A las 15:10 la app quita W y lo vuelve a
    // poner (W2, id nuevo); a las 15:30:30 otra persona coge la Cabina 2. La pasada push del cambio va detrás de esta
    const W = sol({ id: 'www111', desde: '16:30', hasta: '16:45', cabinas: [{ codigo: '102' }] });
    const W2 = { ...W, id: 'www222' };
    // Y abre a la vez que W y su cabina está cogida: su ráfaga dura el minuto entero
    const Y = sol({ id: 'yyy111', desde: '16:30', hasta: '16:45', cabinas: [{ codigo: '103' }] });
    const e = await horas({ inicio: '2026-12-11T14:59:15Z', solicitudes: [X, W, Y, Z], falso: { reservas: [{ propia: false, id: '778', aula: '103', fecha: '2026-12-12', desde: '16:30', hasta: '16:45' }] } });
    e.aul.st.ajenasProgramadas.push({ cuando: '2026-12-11T15:30:30Z', aula: '102', fecha: '2026-12-12', desde: '16:30', hasta: '16:45' });
    const dormir = conCambio(e, '2026-12-11T15:10:00Z', () => e.escribir('solicitudes.json', { solicitudes: [X, W2, Y, Z], anular: [] }));
    const est = await e.correr({ evento: 'schedule', horasBot: '|52 14 * * *|', dormir });
    assert.equal(est.solicitudes.www222.estado, 'reservada', JSON.stringify(est.solicitudes.www222));
    assert.ok(est.solicitudes.www222.conseguida.startsWith('2026-12-11T15:30'), est.solicitudes.www222.conseguida);
    assert.notEqual(est.solicitudes.www111?.estado, 'reservada');
    // La pasada push que esperaba en cola lo encuentra hecho: no lo repite
    e.r.avanzar(40_000);
    const est2 = await e.correr();
    assert.equal(est2.solicitudes.www222.estado, 'reservada');
    assert.equal(mias(e.aul).filter((r) => r.aula === '102' && r.desde === '16:30').length, 1, JSON.stringify(mias(e.aul)));
    // Añadido a las 15:10 (abre a las 15:45, con Z) y quitado otra vez a las 15:40: no se reserva
    const V = sol({ id: 'vvv111', desde: '16:45', hasta: '17:00', cabinas: [{ codigo: '201' }] });
    const e2 = await horas({ inicio: '2026-12-11T14:59:15Z', solicitudes: [X, W, Z] });
    let paso = 0;
    const dormir2 = async (ms) => {
      await e2.r.dormir(ms);
      const t = e2.r.ahora().toISOString();
      if (paso === 0 && t >= '2026-12-11T15:10:00Z') {
        paso = 1;
        await e2.escribir('solicitudes.json', { solicitudes: [X, W, V, Z], anular: [] });
      }
      if (paso === 1 && t >= '2026-12-11T15:40:00Z') {
        paso = 2;
        await e2.escribir('solicitudes.json', { solicitudes: [X, W, Z], anular: [] });
      }
    };
    await e2.correr({ evento: 'schedule', horasBot: '|52 14 * * *|', dormir: dormir2 });
    assert.equal(paso, 2);
    assert.ok(!mias(e2.aul).some((r) => r.aula === '201'), JSON.stringify(mias(e2.aul)));
    // Añadido a las 15:10 y sin tocar: entra con Z a las 15:45
    const e3 = await horas({ inicio: '2026-12-11T14:59:15Z', solicitudes: [X, W, Z] });
    const est3 = await e3.correr({ evento: 'schedule', horasBot: '|52 14 * * *|', dormir: conCambio(e3, '2026-12-11T15:10:00Z', () => e3.escribir('solicitudes.json', { solicitudes: [X, W, V, Z], anular: [] })) });
    assert.equal(est3.solicitudes.vvv111?.estado, 'reservada', JSON.stringify(est3.solicitudes.vvv111));
    assert.ok(est3.solicitudes.vvv111.conseguida.startsWith('2026-12-11T15:45'), est3.solicitudes.vvv111.conseguida);
    // Igual en una pasada push (W y Z son huérfanas); un día no válido añadido a la vez no se toca
    const MAL = sol({ id: 'mal111', desde: '16:45', hasta: '16:40', cabinas: [{ codigo: '202' }] });
    const e4 = await horas({ inicio: '2026-12-11T14:59:15Z', solicitudes: [X, W, Z] });
    const est4 = await e4.correr({ dormir: conCambio(e4, '2026-12-11T15:10:00Z', () => e4.escribir('solicitudes.json', { solicitudes: [X, W, V, MAL, Z], anular: [] })) });
    assert.equal(est4.solicitudes.vvv111?.estado, 'reservada', JSON.stringify(est4.solicitudes.vvv111));
    assert.ok(est4.solicitudes.vvv111.conseguida.startsWith('2026-12-11T15:45'), est4.solicitudes.vvv111.conseguida);
    assert.equal(est4.solicitudes.mal111, undefined);
    assert.ok(!mias(e4.aul).some((r) => r.aula === '202'));
  });
});

describe('cuenta del Aulario', () => {
  test('contraseña mal: lo dice y no vuelve a probar hasta que la cambies', async () => {
    const e = await escenario({ perfil: { comprobar: '2026-12-09T09:00:00Z' }, solicitudes: [sol({ cabinas: [{ codigo: '101' }] })] });
    let est = await e.correr({ contrasena: 'mala' });
    assert.equal(est.credenciales.estado, 'error');
    assert.equal(est.credenciales.peticion, '2026-12-09T09:00:00Z');
    assert.equal(e.aul.st.llamadas['login.php'], 1);
    est = await e.correr({ contrasena: 'mala' });
    assert.equal(est.ultimaEjecucion.resultado, 'credenciales_incorrectas');
    assert.equal(e.aul.st.llamadas['login.php'], 1, 'no debe insistir con una contraseña rechazada');
    await e.escribir('perfil.json', { comprobar: '2026-12-09T11:00:00Z' });
    est = await e.correr();
    assert.equal(est.credenciales.estado, 'ok');
    assert.equal(est.credenciales.peticion, '2026-12-09T11:00:00Z');
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
  });

  test('contraseña cambiada mientras una pasada esperaba: esa pasada no la da por mala y la siguiente la comprueba', async () => {
    const X = '2026-12-09T09:00:00.000Z';
    const Y = '2026-12-09T10:00:00.000Z';
    const e = await escenario({ perfil: { comprobar: Y, avisos: { ntfy: 'cabina-prueba123' } }, solicitudes: [sol()], estado: { credenciales: { estado: 'ok', peticion: X } } });
    // Los secretos de esa pasada son los de antes del cambio: la contraseña vieja ya no vale
    let est = await e.correr({ contrasena: 'vieja', comprobarAntes: X });
    assert.equal(est.credenciales.estado, 'pendiente');
    assert.equal(est.credenciales.peticion, X);
    assert.equal(est.ultimaEjecucion.peticion, X);
    assert.deepEqual(e.avisos, []);
    // La pasada que lanzó la app al guardar la nueva sí la tiene
    est = await e.correr({ comprobarAntes: Y });
    assert.equal(est.credenciales.estado, 'ok');
    assert.equal(est.credenciales.peticion, Y);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    // Con la cuenta ya en error, la pasada con secretos viejos ni lo intenta
    const e2 = await escenario({ perfil: { comprobar: Y }, solicitudes: [sol()], estado: { credenciales: { estado: 'error', peticion: X } } });
    const est2 = await e2.correr({ contrasena: 'vieja', comprobarAntes: X });
    assert.equal(e2.aul.st.llamadas['login.php'] ?? 0, 0);
    assert.equal(est2.credenciales.estado, 'error');
    assert.equal(est2.credenciales.peticion, X);
  });

  test('«Comprobar ahora» mientras una pasada esperaba (sin secretos nuevos): esa pasada la contesta y la siguiente no repite el login', async () => {
    const X = '2026-12-09T09:00:00.000Z';
    const W = '2026-12-09T10:00:00.000Z';
    const solo = { comprobar: W, soloComprobar: { marca: W, antes: X }, avisos: { ntfy: 'cabina-prueba123' } };
    // La contraseña guardada ya no vale (se cambió en la web del Aulario): un solo login rechazado, y avisa
    const e = await escenario({ perfil: solo, solicitudes: [sol()], estado: { credenciales: { estado: 'ok', peticion: X } } });
    let est = await e.correr({ contrasena: 'vieja', comprobarAntes: X });
    assert.equal(est.credenciales.estado, 'error');
    assert.equal(est.credenciales.peticion, W);
    assert.equal(est.ultimaEjecucion.peticion, W);
    assert.deepEqual(e.avisos, ['⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.']);
    est = await e.correr({ contrasena: 'vieja', comprobarAntes: W }); // la que lanzó «Comprobar ahora»
    assert.equal(e.aul.st.llamadas['login.php'], 1, 'no vuelve a probar la contraseña rechazada');
    assert.equal(est.ultimaEjecucion.resultado, 'credenciales_incorrectas');
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], estado: est, perfil: normalizarPerfil(solo), ahora: e.r.ahora() }), P.HORAS_NINGUNA);
    // Con la contraseña buena, la contesta «ok» (y reserva)
    const e2 = await escenario({ perfil: solo, solicitudes: [sol()], estado: { credenciales: { estado: 'ok', peticion: X } } });
    const est2 = await e2.correr({ comprobarAntes: X });
    assert.equal(est2.credenciales.estado, 'ok');
    assert.equal(est2.credenciales.peticion, W);
    assert.equal(est2.solicitudes.aaa111.estado, 'reservada');
    // Si después se guardó otra cuenta (o «Comprobar ahora» no sustituyó a la petición de su commit), como antes: «pendiente»
    for (const perfil of [{ ...solo, comprobar: '2026-12-09T10:30:00.000Z' }, { ...solo, soloComprobar: { marca: W, antes: '2026-12-09T08:00:00.000Z' } }]) {
      const e3 = await escenario({ perfil, solicitudes: [sol()], estado: { credenciales: { estado: 'ok', peticion: X } } });
      const est3 = await e3.correr({ contrasena: 'vieja', comprobarAntes: X });
      assert.equal(est3.credenciales.estado, 'pendiente', JSON.stringify(perfil));
      assert.equal(est3.credenciales.peticion, X);
    }
  });

  test('se volvió a guardar mientras una pasada esperaba: esa pasada contesta la comprobación que cubren sus secretos', async () => {
    const X = '2026-12-09T08:00:00.000Z';
    const Y = '2026-12-09T09:00:00.000Z';
    const Z = '2026-12-09T10:00:00.000Z';
    const inicial = { perfil: { comprobar: Z, avisos: { ntfy: 'cabina-prueba123' } }, solicitudes: [sol()], estado: { credenciales: { estado: 'error', peticion: X } } };
    // La contraseña de Y vale: no pierde la reserva por la petición Z (esa la contesta la pasada siguiente)
    const e = await escenario(inicial);
    const est = await e.correr({ comprobarAntes: Y });
    assert.equal(est.credenciales.estado, 'ok');
    assert.equal(est.credenciales.peticion, Y);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    // La de Y tampoco vale: queda en error (de Y) sin avisar, porque ya hay otra guardada
    const e2 = await escenario(inicial);
    const est2 = await e2.correr({ contrasena: 'mala', comprobarAntes: Y });
    assert.equal(est2.credenciales.estado, 'error');
    assert.equal(est2.credenciales.peticion, Y);
    assert.deepEqual(e2.avisos, []);
    // …y si la de Z (la última) también la rechaza, entonces sí avisa, aunque ya estuviera en error
    const est3 = await e2.correr({ contrasena: 'mala', comprobarAntes: Z });
    assert.equal(est3.credenciales.estado, 'error');
    assert.equal(est3.credenciales.peticion, Z);
    assert.deepEqual(e2.avisos, ['⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.']);
    await e2.correr({ contrasena: 'mala', comprobarAntes: Z });
    assert.equal(e2.avisos.length, 1, 'una sola vez por contraseña');
  });

  test('«Re-run» de una ejecución vieja: la petición de su commit ya está superada → no vuelve a probar la contraseña rechazada', async () => {
    const X = '2026-12-09T09:00:00.000Z';
    const Y = '2026-12-09T09:30:00.000Z';
    const e = await escenario({
      perfil: { comprobar: Y, avisos: { ntfy: 'cabina-prueba123' } },
      solicitudes: [sol()],
      estado: { credenciales: { estado: 'error', motivo: 'credenciales', peticion: Y }, reglas: REGLAS_PREVIAS },
    });
    const est = await e.correr({ contrasena: 'mala', comprobarAntes: X });
    assert.equal(e.aul.st.llamadas['login.php'] ?? 0, 0);
    assert.equal(est.credenciales.peticion, Y);
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], estado: est, perfil: normalizarPerfil({ comprobar: Y }), ahora: e.r.ahora() }), P.HORAS_NINGUNA);
    assert.deepEqual(e.avisos, []);
  });

  test('planificar con la cuenta en error: espera a la apertura solo si esta ejecución puede comprobar una contraseña nueva', () => {
    const Y = '2026-12-09T10:00:00.000Z';
    const Y2 = '2026-12-09T15:00:00.000Z';
    const Z = '2026-12-09T20:52:20.000Z';
    const doc = normalizarDoc({ solicitudes: [sol({ fecha: '2026-12-17' })] });
    const ahora = new Date('2026-12-09T20:52:40Z');
    const esp = (comprobar, peticion, comprobarAntes) =>
      calcularEspera({ perfil: normalizarPerfil({ comprobar }), doc, estado: normalizarEstado({ credenciales: { estado: 'error', peticion }, reglas: REGLAS_PREVIAS }), ahora, maxMin: 65, horasBot: '|52 20 * * *|', comprobarAntes });
    assert.equal(esp(Z, Y, Y), 0); // sus secretos son los de Y, ya rechazada: no puede comprobar nada
    assert.equal(esp(Z, Y, Z), 395); // la lanzó Z: la comprueba en la apertura
    assert.equal(esp(Z, Y, Y2), 395); // Y2 sin contestar: la contesta ella
    assert.equal(esp(Z, Y, null), 395); // reservar.yml antiguo: como antes
    assert.equal(esp(Y, Y, Y), 0);
  });

  test('con la contraseña rechazada, una pasada programada solo espera a la apertura si hay otra contraseña que comprobar', () => {
    const doc = normalizarDoc({ solicitudes: [sol({ fecha: '2026-12-17' })] });
    const estado = normalizarEstado({ credenciales: { estado: 'error', peticion: '2026-12-09T09:00:00.000Z' }, reglas: REGLAS_PREVIAS });
    const ahora = new Date('2026-12-09T20:54:00Z');
    assert.equal(calcularEspera({ perfil: normalizarPerfil({ comprobar: '2026-12-09T20:50:00.000Z' }), doc, estado, ahora }), 6 * 60 - 45);
    assert.equal(calcularEspera({ perfil: normalizarPerfil({ comprobar: '2026-12-09T09:00:00.000Z' }), doc, estado, ahora }), 0);
  });

  test('sin usuario ni contraseña guardados', async () => {
    const e = await escenario({ solicitudes: [sol()] });
    const est = await e.correr({ usuario: '', contrasena: '' });
    assert.equal(est.credenciales.estado, 'falta');
    assert.equal(e.aul.st.llamadas['selcentro.php'] ?? 0, 0);
  });

  test('en pausa no reserva', async () => {
    const e = await escenario({ perfil: { pausado: true }, solicitudes: [sol({ cabinas: [{ codigo: '101' }] })] });
    const est = await e.correr();
    assert.equal(est.ultimaEjecucion.resultado, 'pausado');
    assert.equal(mias(e.aul).length, 0);
  });

  test('escribe el estado aunque aún no exista la carpeta datos', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cabina-prueba-'));
    limpiar.push(() => rm(dir, { recursive: true, force: true }));
    const datos = path.join(dir, 'datos');
    const est = await ejecutar({ datos, usuario: '', contrasena: '', log: () => {}, notificar: async () => {} });
    assert.equal(est.credenciales.estado, 'falta');
    assert.equal(JSON.parse(await readFile(path.join(datos, 'estado.json'), 'utf8')).credenciales.estado, 'falta');
  });
});

describe('anular y limpiar', () => {
  test('anula desde la app y lo confirma', async () => {
    const e = await escenario({
      perfil: { avisos: { ntfy: 'cabina-prueba123' } },
      solicitudes: [sol()],
      anular: [{ id: '555' }],
      estado: { solicitudes: { aaa111: { estado: 'reservada', reservaId: '555', aula: 'Cabina 1', reserva: { fecha: '2026-12-12', desde: '16:00', hasta: '18:00' } } } },
      falso: { reservas: [{ id: '555', aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '18:00' }] },
    });
    const est = await e.correr();
    assert.equal(mias(e.aul).length, 0);
    assert.equal(est.anuladas.at(-1).id, '555');
    assert.equal(est.anuladas.at(-1).ok, true);
    assert.equal(est.solicitudes.aaa111.estado, 'anulada');
    assert.deepEqual(e.avisos, ['🗑️ Anulada: Cabina 1 · sáb 12 dic 16:00']);
  });

  test('si la reserva desaparece del Aulario, la marca como anulada (tras dos listas seguidas sin ella)', async () => {
    const e = await escenario({
      perfil: { avisos: { ntfy: 'cabina-prueba123' } },
      solicitudes: [sol()],
      estado: { solicitudes: { aaa111: { estado: 'reservada', reservaId: '777', aula: 'Cabina 1', reserva: { fecha: '2026-12-12', desde: '16:00', hasta: '18:00' } } } },
    });
    let s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', 'una sola lista sin ella no basta');
    assert.equal(s.faltas, 1);
    e.r.avanzar(7 * 3600e3);
    s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'anulada');
    assert.equal(s.motivo, 'desaparecida');
    assert.deepEqual(e.avisos, ['⚠️ Tu reserva de Cabina 1 · sáb 12 dic 16:00 ya no aparece en el Aulario']);
  });

  test('caduca lo que ya pasó y marca lo inválido', async () => {
    const e = await escenario({ solicitudes: [sol({ fecha: '2026-12-08' }), sol({ id: 'bbb222', desde: '16:07' })] });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'caducada');
    assert.equal(est.solicitudes.bbb222.estado, 'invalida');
  });
});

describe('respuestas dudosas y fallos del Aulario', () => {
  const previo = { credenciales: { estado: 'ok' }, reglas: REGLAS_PREVIAS, reservasActualizado: '2026-12-09T22:00:00Z', catalogo: { actualizado: '2026-12-09T22:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] } };
  const dosCabinas = { cabinas: [{ codigo: '101' }, { codigo: '102' }] };

  test('con un aviso en la búsqueda no reserva, aunque salgan cabinas (como la app oficial)', async () => {
    const e = await escenario({ solicitudes: [sol(dosCabinas)] });
    e.aul.st.avisoBusqueda = 'Ya tiene el máximo de reservas permitidas para ese día';
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'sin_hueco');
    assert.equal(s.motivo, 'limite');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] ?? 0, 0);
  });

  for (const fallo of ['commit-502', 'commit-raro', 'commit-colgar']) {
    test(`reserva que entra pero responde mal (${fallo}): la encuentra en la lista y no reserva otra`, async () => {
      const e = await escenario({ solicitudes: [sol(dosCabinas)], opcionesCliente: { esperaReservaMs: 300 } });
      e.aul.st.fallosReserva.push(fallo);
      const s = (await e.correr()).solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', JSON.stringify(s));
      assert.equal(s.aula, 'Cabina 1');
      assert.equal(mias(e.aul).length, 1);
      assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
    });
  }

  test('en plena ráfaga: respuesta mala y lista caída → espera a confirmar, sin reservar otra cabina', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:00Z', solicitudes: [sol({ fecha: '2026-12-17', ...dosCabinas })], estado: previo });
    e.aul.st.fallosReserva.push('commit-502');
    e.aul.st.listaRotaEn.add(2); // la lista justo después de la reserva dudosa
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(mias(e.aul).length, 1, 'una sola reserva');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
  });

  test('en plena ráfaga: guardado tardío (la lista de justo después aún no la trae) → una sola reserva, sin probar otra cabina', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:00Z', solicitudes: [sol({ fecha: '2026-12-17', ...dosCabinas })], estado: previo });
    e.aul.st.fallosReserva.push('commit-tardio');
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(s.aula, 'Cabina 1');
    assert.equal(mias(e.aul).length, 1, 'una sola reserva');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
  });

  test('guardado tardío fuera de la ráfaga: queda «por confirmar» y la siguiente pasada la encuentra', async () => {
    const e = await escenario({ solicitudes: [sol(dosCabinas)] });
    e.aul.st.fallosReserva.push('commit-tardio');
    let s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'por_confirmar', JSON.stringify(s));
    e.r.avanzar(2 * 60e3);
    s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(mias(e.aul).length, 1);
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
  });

  test('guardado tardío con otro día detrás: la lista de después la trae y queda reservada en la misma pasada', async () => {
    const e = await escenario({ solicitudes: [sol(dosCabinas), sol({ id: 'bbb222', fecha: '2026-12-13' })] });
    e.aul.st.fallosReserva.push('commit-tardio');
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1');
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 2);
    assert.equal(mias(e.aul).length, 2);
  });

  test('duda antigua sin la reserva en la lista: si esa cabina sale ocupada justo en tu horario, no coge otra', async () => {
    const est0 = { ...previo, solicitudes: { aaa111: { estado: 'por_confirmar', motivo: 'por_confirmar', intentos: 1, dudosa: { tipo: 'sin_respuesta', aula: '101', cuando: '2026-12-09T07:00:00Z' } } } };
    // Ocupada justo de 16:00 a 18:00 y la lista no la enseña como tuya (p. ej. una fila que no se entiende)
    const e = await escenario({ solicitudes: [sol(dosCabinas)], estado: est0, falso: { reservas: [ocupada('101', { desde: '16:00', hasta: '18:00' })] } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'por_confirmar', JSON.stringify(s));
    assert.equal(s.dudosa?.aula, '101');
    assert.match(s.mensaje, /sale ocupada justo en tu horario/);
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] ?? 0, 0);
    // Si solo se cruza (otro horario), no era la tuya: prueba la siguiente
    const e2 = await escenario({ solicitudes: [sol(dosCabinas)], estado: est0, falso: { reservas: [ocupada('101', { desde: '16:00', hasta: '17:00' })] } });
    const s2 = (await e2.correr()).solicitudes.aaa111;
    assert.equal(s2.estado, 'reservada', JSON.stringify(s2));
    assert.equal(s2.aula, 'Cabina 2');
    assert.equal(s2.revisar, undefined);
  });

  test('duda antigua y esa cabina ocupada justo en tu horario por otra persona: lo mira una vez y, si la lista sigue sin traerla, prueba otra', async () => {
    const est0 = { ...previo, solicitudes: { aaa111: { estado: 'por_confirmar', motivo: 'por_confirmar', intentos: 1, dudosa: { tipo: 'sin_respuesta', aula: '101', cuando: '2026-12-09T07:00:00Z' } } } };
    const e = await escenario({ solicitudes: [sol(dosCabinas)], estado: est0, falso: { reservas: [ocupada('101', { desde: '16:00', hasta: '18:00' })] } });
    let s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'por_confirmar', JSON.stringify(s));
    assert.equal(s.dudosa?.revisada, true);
    e.r.avanzar(11 * 60e3);
    s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(s.aula, 'Cabina 2');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
  });

  test('en plena ráfaga: dice que sí pero no sale en la lista → la vuelve a mirar, sin reservar otra vez', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:00Z', solicitudes: [sol({ fecha: '2026-12-17', ...dosCabinas })], estado: previo });
    e.aul.st.fallosReserva.push('ok-sin-lista');
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'por_confirmar', JSON.stringify(s));
    assert.equal(s.motivo, 'confirmar');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
    assert.ok(e.aul.st.llamadas['gestionpre.php'] >= 5, `lecturas de la lista: ${e.aul.st.llamadas['gestionpre.php']}`);
  });

  test('respuesta mala y la lista no se puede leer en toda la pasada: queda «por confirmar» y se resuelve en la siguiente', async () => {
    const e = await escenario({ inicio: '2026-12-09T22:59:00Z', solicitudes: [sol({ fecha: '2026-12-17', ...dosCabinas })], estado: previo });
    e.aul.st.fallosReserva.push('commit-raro');
    for (let i = 1; i <= 60; i++) e.aul.st.listaRotaEn.add(i);
    let s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'por_confirmar', JSON.stringify(s));
    assert.equal(mias(e.aul).length, 1);
    e.aul.st.listaRotaEn.clear();
    e.r.avanzar(3600e3);
    s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada');
    assert.equal(mias(e.aul).length, 1);
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
  });

  test('dice que sí pero no aparece en la lista: no repite en la misma pasada; en la siguiente, lo intenta de nuevo', async () => {
    const e = await escenario({ perfil: { avisos: { ntfy: 'cabina-prueba123' } }, solicitudes: [sol(dosCabinas)] });
    e.aul.st.fallosReserva.push('ok-sin-lista');
    let s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'por_confirmar');
    assert.equal(s.motivo, 'confirmar');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
    // Una pasada pocos minutos después (p. ej. al tocar algo en la app) tampoco repite
    e.r.avanzar(5 * 60e3);
    s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'por_confirmar');
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'], 1);
    e.r.avanzar(3600e3);
    s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada');
    assert.equal(mias(e.aul).length, 1);
    assert.equal(e.avisos.length, 2);
    assert.match(e.avisos[0], /^⏳ El Aulario aceptó Cabina 1/);
    assert.match(e.avisos[1], /^✅ Reservada Cabina 1/);
  });

  test('lista de reservas ilegible en toda la pasada: no da nada por desaparecido ni reserva lo ya abierto con la lista vieja', async () => {
    const e = await escenario({
      solicitudes: [sol({ alternativa: 'cualquiera' }), sol({ id: 'bbb222', fecha: '2026-12-11' })],
      estado: { solicitudes: { bbb222: { estado: 'reservada', reservaId: '777', reserva: { fecha: '2026-12-11', desde: '16:00', hasta: '18:00' } } } },
      // Reservada a mano en la app oficial después de la última lista que vio el bot
      falso: { reservas: [{ id: '700', aula: '103', fecha: '2026-12-12', desde: '16:00', hasta: '18:00' }] },
    });
    e.aul.st.listaCaida = true;
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'pendiente', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(est.solicitudes.bbb222.estado, 'reservada');
    assert.equal(est.solicitudes.bbb222.faltas, undefined);
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] ?? 0, 0);
    assert.equal(mias(e.aul).length, 1);
    assert.match(est.ultimaEjecucion.aviso, /lista de reservas/);
    e.aul.st.listaCaida = false;
    e.r.avanzar(3600e3);
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada');
    assert.equal(s.reservaId, '700');
    assert.equal(mias(e.aul).length, 1);
  });

  test('lista de reservas sin «Usuarios» una vez: la vuelve a leer y reserva', async () => {
    const e = await escenario({ solicitudes: [sol()] });
    e.aul.st.listaRotaEn.add(1);
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(est.ultimaEjecucion.aviso, undefined);
  });

  test('una reserva tuya que solo se cruza con lo pedido no cuenta como hecha ni se pisa', async () => {
    const e = await escenario({ solicitudes: [sol(dosCabinas)], falso: { reservas: [{ id: '600', aula: '103', fecha: '2026-12-12', desde: '16:00', hasta: '17:00' }] } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'sin_hueco');
    assert.equal(s.motivo, 'solape');
    assert.equal(s.reservaId, undefined);
    assert.equal(e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] ?? 0, 0);
  });

  test('si anular falla, la ráfaga de apertura sigue y la anulación queda pendiente', async () => {
    const e = await escenario({
      inicio: '2026-12-09T22:59:00Z',
      solicitudes: [sol({ fecha: '2026-12-17' })],
      anular: [{ id: '555' }],
      estado: previo,
      falso: { reservas: [{ id: '555', aula: '102', fecha: '2026-12-11', desde: '10:00', hasta: '11:00' }] },
    });
    e.aul.st.anularRoto = true;
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    assert.equal(est.anuladas.length, 0);
    assert.ok(mias(e.aul).some((r) => r.id === '555'));
  });

  test('si GitHub arranca tarde (apertura hace 2 min), hace la ráfaga igualmente', async () => {
    const e = await escenario({ inicio: '2026-12-09T23:02:00Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: previo, falso: { diasVistaReal: 6 } });
    await e.correr();
    const n = e.aul.st.busquedas.filter((b) => b.fecha === '2026-12-17').length;
    assert.ok(n >= 10, `búsquedas: ${n}`);
  });

  test('arranque tardío también para el reintento del día siguiente («aún no deja» la noche anterior)', async () => {
    const est0 = { ...previo, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 12, ultimoIntento: '2026-12-10T19:53:00Z', proximo: '2026-12-10T23:00:00.000Z' } } };
    const e = await escenario({ inicio: '2026-12-10T23:02:00Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: est0, falso: { diasVistaReal: 6 } });
    const s = (await e.correr({ evento: 'schedule' })).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
  });

  test('si otra pasada ya hizo la ráfaga de esa apertura, no la repite', async () => {
    const est0 = { ...previo, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 15, ultimoIntento: '2026-12-09T23:00:58Z', proximo: '2026-12-10T23:00:00.000Z' } } };
    const e = await escenario({ inicio: '2026-12-09T23:03:00Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: est0, falso: { diasVistaReal: 6 } });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'esperando');
    assert.equal(e.aul.st.busquedas.filter((b) => b.fecha === '2026-12-17').length, 0);
  });

  test('normas aparte para no lectivos: espera a la 2.ª apertura posible aunque la 1.ª contestase otra cosa', async () => {
    const reglasNL = { ...REGLAS_PREVIAS, noLectivosAparte: true, diasVistaNL: 14 };
    // A D-14 el Aulario contestó un aviso que el bot no reconoce como «fuera de plazo»
    // (y a las 22:00 del 23-12, lo mismo)
    const est0 = { ...previo, reglas: reglasNL, solicitudes: { aaa111: { estado: 'sin_hueco', motivo: 'aviso', intentos: 28, ultimoIntento: '2026-12-23T21:01:00Z', mensaje: 'Solo se puede reservar con 7 días de margen' } } };
    const solNL = sol({ fecha: '2026-12-31' });
    const datos = await carpeta({ solicitudes: [solNL], estado: est0 });
    assert.equal(await planificar({ datos, evento: 'schedule', ahora: new Date('2026-12-23T22:52:00Z') }), 8 * 60 - 45);
    assert.ok(P.calcularHorasBot({ solicitudes: [solNL], estado: est0, perfil: {}, ahora: new Date('2026-12-20T10:00:00Z') }).includes('|52 22 * * *|'));
    const e = await escenario({ inicio: '2026-12-23T22:59:15Z', solicitudes: [solNL], estado: est0, falso: { diasVistaNL: 14, avisoNoAbierto: 'Solo se puede reservar con 7 días de margen' } });
    const s = (await e.correr({ evento: 'schedule' })).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    const busq = e.aul.st.busquedas.filter((b) => b.fecha === '2026-12-31');
    assert.ok(busq.length >= 1 && busq.every((b) => b.cuando >= '2026-12-23T23:00:00.000Z'), JSON.stringify(busq));
  });

  test('«aún no deja» ya pasada la apertura: en las repescas programadas lo vuelve a mirar', async () => {
    const est0 = { ...previo, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 3, ultimoIntento: '2026-12-10T23:01:00Z', proximo: '2026-12-11T23:00:00.000Z' } } };
    const e = await escenario({ inicio: '2026-12-11T07:52:00Z', solicitudes: [sol({ fecha: '2026-12-17' })], estado: est0 });
    const s = (await e.correr({ evento: 'schedule' })).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
  });

  test('antelación en horas: dos aperturas en la misma pasada, las dos se reservan', async () => {
    const reglasH = { ...REGLAS_PREVIAS, diasVista: 0, horasVista: 24 };
    const e = await escenario({
      inicio: '2026-12-11T14:59:15Z',
      // Abren a las 16:00 y a las 16:30 del día antes (hora de Madrid): la misma pasada espera a la segunda
      solicitudes: [sol({ fecha: '2026-12-12', desde: '16:00', hasta: '16:30' }), sol({ id: 'bbb222', fecha: '2026-12-12', desde: '16:30', hasta: '17:00' })],
      estado: { ...previo, reglas: reglasH },
      falso: { horasVista: 24 },
    });
    const est = await e.correr({ evento: 'schedule' });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    assert.equal(mias(e.aul).length, 2);
  });

  test('antelación en horas: aperturas a :00 y :45 de la misma pasada, las dos se reservan', async () => {
    const reglasH = { ...REGLAS_PREVIAS, diasVista: 0, horasVista: 24 };
    const e = await escenario({
      inicio: '2026-12-11T14:59:15Z',
      solicitudes: [sol({ fecha: '2026-12-12', desde: '16:00', hasta: '16:45' }), sol({ id: 'bbb222', fecha: '2026-12-12', desde: '16:45', hasta: '17:30' })],
      estado: { ...previo, reglas: reglasH },
      falso: { horasVista: 24 },
    });
    const est = await e.correr({ evento: 'schedule' });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', JSON.stringify(est.solicitudes.bbb222));
    assert.ok(Date.parse(est.ultimaEjecucion.fin) - Date.parse(est.ultimaEjecucion.inicio) < 50 * 60e3);
  });

  test('si no se pudo confirmar y llega la hora, avisa de eso (no de «no conseguí cabina»)', async () => {
    const est0 = { ...previo, solicitudes: { aaa111: { estado: 'por_confirmar', motivo: 'confirmar', intentos: 1, dudosa: { tipo: 'aceptada', aula: '101', cuando: '2026-12-12T14:00:00Z' } } } };
    const e = await escenario({ inicio: '2026-12-12T15:30:00Z', perfil: { avisos: { ntfy: 'cabina-prueba123' } }, solicitudes: [sol()], estado: est0 });
    const s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'caducada');
    assert.equal(s.motivo, 'sin_confirmar');
    assert.equal(e.avisos.length, 1);
    assert.match(e.avisos[0], /^❓ No pude confirmar/);
  });
});

test('no sigue redirecciones: la contraseña no se reenvía a otra dirección', async () => {
  const { createServer } = await import('node:http');
  let recibidas = 0;
  const destino = createServer((req, res) => {
    recibidas++;
    res.end('{}');
  });
  await new Promise((ok) => destino.listen(0, '127.0.0.1', ok));
  const origen = createServer((req, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${destino.address().port}/login.php` }).end();
  });
  await new Promise((ok) => origen.listen(0, '127.0.0.1', ok));
  limpiar.push(() => new Promise((ok) => destino.close(ok)), () => new Promise((ok) => origen.close(ok)));
  const cli = new Aulario({ base: `http://127.0.0.1:${origen.address().port}/`, dormir: async () => {} });
  cli.centro = { nombre: 'RCSMM', codexPro: true, tipocentro: 'CMU', centro: 'X50', id: '5' };
  await assert.rejects(cli.login('lucia', 'buena'), (e) => e.name === 'ErrorAulario' && e.motivo === 'http');
  assert.equal(recibidas, 0);
});

test('lista de reservas: entiende fechas dd-mm-aaaa y aaaa-mm-dd; con otras, error en vez de perderlas', async () => {
  const aul = await aularioFalso({ ahora: () => new Date('2026-12-09T10:00:00Z'), reservas: [{ id: '700', aula: '101', fecha: '2026-12-12', desde: '16:00', hasta: '18:00' }] });
  limpiar.push(aul.cerrar);
  const cli = new Aulario({ base: aul.base, dormir: async () => {} });
  await cli.buscarCentro('');
  await cli.login('lucia', 'buena');
  for (const f of ['guiones', 'iso']) {
    aul.st.formatoFecha = f;
    const [r] = await cli.misReservas();
    assert.deepEqual([r.id, r.fecha, r.desde, r.hasta, r.aula], ['700', '2026-12-12', '16:00', '18:00', 'Cabina 1'], f);
  }
  aul.st.formatoFecha = 'raro';
  await assert.rejects(cli.misReservas(), (err) => err instanceof ErrorAulario && err.motivo === 'formato');
});

test('planificar (línea de órdenes): la comprobación que cubren los secretos sale del perfil del commit que lanzó la ejecución', async () => {
  const { execFile } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const datos = await carpeta({ perfil: { comprobar: '2026-12-09T10:00:00.000Z' } });
  const inicio = path.join(path.dirname(datos), 'perfil-inicio.json');
  const salida = path.join(path.dirname(datos), 'salida.txt');
  const bot = fileURLToPath(new URL('../bot/main.js', import.meta.url));
  const correr = async (extra) => {
    await writeFile(salida, '');
    await new Promise((ok, mal) =>
      execFile(process.execPath, [bot, 'planificar', '--datos', datos, ...extra], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: salida, GITHUB_EVENT_NAME: 'push' } }, (err) => (err ? mal(err) : ok())),
    );
    return readFile(salida, 'utf8');
  };
  await writeFile(inicio, JSON.stringify({ comprobar: '2026-12-09T09:00:00.000Z' }));
  assert.equal(await correr(['--perfil-inicio', inicio]), 'espera=0\ncomprobar=2026-12-09T09:00:00.000Z\n');
  assert.equal(await correr([]), 'espera=0\ncomprobar=2026-12-09T10:00:00.000Z\n'); // reservar.yml antiguo, sin la opción
  await writeFile(inicio, '{}'); // el commit aún no tenía perfil
  assert.equal(await correr(['--perfil-inicio', inicio]), 'espera=0\ncomprobar=\n');
});

test('planificar (línea de órdenes) con la cuenta en error: solo espera si la ejecución lleva la contraseña nueva', async () => {
  const { execFile } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const Y = '2026-12-09T10:00:00.000Z';
  const Z = '2026-12-09T11:00:00.000Z';
  // Apertura ajustada a mano a dentro de ~6 min (hora real: es la que usa la línea de órdenes)
  const t6 = new Date(Date.now() + 6 * 60000);
  const apertura = { modo: 'manual', dias: 1, hora: P.horaMadrid(t6) };
  const s = sol({ fecha: P.sumarDias(P.fechaMadrid(t6), 1), desde: '10:00', hasta: '11:00' });
  const datos = await carpeta({ perfil: { comprobar: Z, apertura }, solicitudes: [s], estado: { credenciales: { estado: 'error', peticion: Y }, reglas: REGLAS_PREVIAS } });
  const inicio = path.join(path.dirname(datos), 'perfil-inicio.json');
  const salida = path.join(path.dirname(datos), 'salida.txt');
  const bot = fileURLToPath(new URL('../bot/main.js', import.meta.url));
  const espera = async (comprobar) => {
    await writeFile(inicio, JSON.stringify({ comprobar, apertura }));
    await writeFile(salida, '');
    await new Promise((ok, mal) =>
      execFile(process.execPath, [bot, 'planificar', '--datos', datos, '--perfil-inicio', inicio], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: salida, GITHUB_EVENT_NAME: 'push' } }, (err) =>
        err ? mal(err) : ok(),
      ),
    );
    return Number(/espera=(\d+)/.exec(await readFile(salida, 'utf8'))[1]);
  };
  assert.equal(await espera(Y), 0); // sus secretos son los de Y, ya rechazada: no tiene nada que comprobar
  assert.ok((await espera(Z)) > 4 * 60, 'la que lleva Z espera a la apertura para comprobarla allí');
});

test('las horas del bot casan con lo que calcula la app', () => {
  const ahora = new Date('2026-12-09T10:00:00Z');
  const v = P.calcularHorasBot({ solicitudes: [sol({ fecha: '2026-12-17' })], estado: { reglas: REGLAS_PREVIAS }, perfil: {}, ahora });
  assert.ok(v.includes('|52 20 * * *|'), v); // 20:52 UTC = 21:52 en Madrid, 8 min antes de la apertura de las 22:00
  assert.ok(v.includes('|52 22 * * *|'), v); // 22:52 UTC = 23:52, por si abre a las 00:00
});
