// Pruebas de la volea, 3.ª tanda: un caso por cada hallazgo de la 2.ª revisión adversaria (lo que antes salía mal).
// Mismo banco que pruebas/volea.test.js: tiempo, red y Aulario virtuales, sin sockets.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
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
const PREVIO = {
  credenciales: { estado: 'ok' },
  reglas: REGLAS,
  reservasActualizado: '2026-12-09T20:00:00Z',
  catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO },
};
const sol = (o = {}) => ({ id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera', ...o });
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };
const AVISO_CERRADO = 'Todavía no se puede reservar con tanta antelación';

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-r3-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

/** Como en volea-r2.test.js; `envolverFetch(fetch, rv, aul)` también recibe el Aulario falso. */
async function apertura({ inicio = '2026-12-09T20:59:15Z', solicitudes = [sol()], estado = PREVIO, perfil = AVISOS, falso = {}, st = {}, red = {}, volea = true, procesar = null, envolverFetch = null } = {}) {
  const rv = relojVirtual(inicio, { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3, ...falso });
  Object.assign(aul.st, st);
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const net = redVirtual(rv, aul, red);
  const dir = await carpeta({ perfil, solicitudes, estado });
  const avisos = [];
  const logs = [];
  const f = envolverFetch ? envolverFetch(net.fetch, rv, aul) : net.fetch;
  const correr = (extra = {}) =>
    rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'schedule',
        usuario: 'lucia',
        contrasena: 'buena',
        ahora: rv.ahora,
        dormir: rv.dormir,
        cliente: new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() }),
        notificar: async (tema, m) => avisos.push(...m),
        log: (...a) => logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
        volea,
        ...extra,
      }),
    );
  // Lo que guarda la app a esa hora (síncrono: la pasada lo ve en cuanto relea)
  const enT = (ms, fn) => rv.programar(T + ms - rv.ahora().getTime(), fn);
  const escribir = (k, obj) => writeFileSync(path.join(dir, k), JSON.stringify(obj));
  const ir = (iso) => rv.avanzar(Date.parse(iso) - rv.ahora().getTime());
  const leerEstado = async () => JSON.parse(await readFile(path.join(dir, 'estado.json'), 'utf8'));
  return { rv, aul, net, datos: dir, avisos, logs, correr, enT, escribir, ir, leerEstado };
}

const mias = (aul) => aul.st.reservas.filter((r) => r.propia);
const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
const atascado = ({ trabajadores = 2, procesoMs = 2500, cada = 300, hasta = 60_000, rivales = [] } = {}) => ({
  trabajadores,
  proceso: () => procesoMs,
  ruido: { desde: T - 30_000, hasta: T + hasta, cada, proceso: procesoMs },
  rivales,
});
const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar');
const traza = (e, est) => `${JSON.stringify(est.solicitudes)}\n${JSON.stringify(mias(e.aul))}\n${JSON.stringify(e.avisos)}\n${e.logs.filter((l) => l.includes('[volea]')).join('\n')}`;
const respuesta = (rv, status, ms = 40) =>
  new Promise((ok) => rv.programar(ms, () => ok({ ok: status >= 200 && status < 300, status, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString() }), text: async () => '' })));
const cuerpo = (op) => {
  try {
    return op?.body ? JSON.parse(op.body) : {};
  } catch {
    return {};
  }
};
const eventos = (est) =>
  (est.aperturas?.[0]?.eventos || [])
    .map((l) => {
      const m = /^#(\d+) T([+-][\d.]+) (\S+) .*?→ (\S+)/.exec(l);
      return m ? { n: Number(m[1]), t: Math.round(Number(m[2]) * 1000), q: m[3], r: m[4] } : null;
    })
    .filter(Boolean);
/** Avisos «tienes también …» (los que nombran reservas que el bot no toca) */
const tambien = (avisos) => avisos.filter((m) => m.includes('tienes también'));

describe('volea: 3.ª tanda (hallazgos de la 2.ª revisión)', () => {
  test('S1 ella reserva a mano otra cabina a la vez: la solicitud lleva la del bot y el aviso nombra solo la suya', async () => {
    // Otros cogen Cabina 1 y 2 a las 22:00:00,005; ella coge Cabina 3 a mano (por la cola) a las 22:00:00,15; el bot, Aula 20
    const red = { trabajadores: 4, proceso: () => 300, rivales: [rival(5, '101'), rival(5, '102'), rival(150, '103', { propia: true })] };
    const e = await apertura({ red });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    const delBot = mias(e.aul).find((r) => r.aula === '201');
    assert.ok(delBot, traza(e, est));
    assert.ok(mias(e.aul).some((r) => r.aula === '103'), 'la suya no se toca');
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.reservaId, delBot.id, `lleva la del bot (Aula 20), no la suya\n${traza(e, est)}`);
    assert.equal(s.aula, 'Aula 20');
    assert.ok(e.avisos.some((m) => m.startsWith('✅ Reservada Aula 20')), JSON.stringify(e.avisos));
    assert.ok(tambien(e.avisos).some((m) => m.includes('Cabina 3')), JSON.stringify(e.avisos));
    assert.ok(!tambien(e.avisos).some((m) => m.includes('Aula 20')), `nunca la que lleva la solicitud: ${JSON.stringify(e.avisos)}`);
  });

  test('S2 con una hecha a mano: la de más del bot seguro se anula igual y la dudosa (502 que entró) cuenta', async () => {
    // 101: 502 pero guardada (dudosa); 102: «sí»; ella, Aula 20 a mano por la cola a las 22:00:01
    const red = atascado({ procesoMs: 1500, rivales: [rival(1_000, '201', { propia: true })] });
    const e = await apertura({ red, st: { fallosReserva: ['commit-502'] } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.deepEqual(mias(e.aul).map((r) => r.aula).sort(), ['101', '201'], traza(e, est));
    assert.ok(est.anuladas.some((a) => a.motivo === 'duplicada' && /Cabina 2/.test(a.descripcion)), JSON.stringify(est.anuladas));
    assert.equal(s.estado, 'reservada');
    assert.equal(s.aula, 'Cabina 1');
    assert.ok(tambien(e.avisos).some((m) => m.includes('Aula 20') && m.includes('no la toco')), JSON.stringify(e.avisos));
    // «Conseguí» solo si la que se queda es seguro del bot (aquí la dudosa: pudo ser suya)
    assert.ok(e.avisos.some((m) => m.includes('me quedo con Cabina 1 y he anulado Cabina 2')), JSON.stringify(e.avisos));
    assert.ok(!e.avisos.some((m) => m.startsWith('Conseguí')), JSON.stringify(e.avisos));
  });

  test('S3 la lista trae la misma reserva dos veces: no se anula la única', async () => {
    const repetir = (orig) => (f, d) => {
      const salida = orig(f, d);
      if (f === 'gestionpre.php' && !d.accion && Array.isArray(salida?.ReservasManualesFuturas)) {
        const filas = salida.ReservasManualesFuturas.filter((r) => r && r.Aula !== undefined);
        return { ...salida, ReservasManualesFuturas: [...salida.ReservasManualesFuturas, ...filas.map((r) => ({ ...r }))] };
      }
      return salida;
    };
    const e = await apertura({ procesar: repetir });
    const est = await e.correr();
    assert.equal(mias(e.aul).length, 1, traza(e, est));
    assert.deepEqual(est.anuladas, []);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    assert.ok(!e.avisos.some((m) => m.startsWith('Conseguí')), JSON.stringify(e.avisos));
  });

  test('S4 una dudosa mejor que entra tarde no cambia la que ya se anunció: avisa de ella, sin contradecirse', async () => {
    // 101: «registrada, aún no confirmada» y entra tarde; 101 otra vez: 502 sin guardar; 102: 502 guardada; 201: «sí»
    const e = await apertura({
      inicio: '2026-12-09T20:58:20Z',
      solicitudes: [sol({ cabinas: [{ codigo: '101' }, { codigo: '102' }, { codigo: '201' }] })],
      st: { maxDia: 3, fallosReserva: ['tardio-aun-no', 'rechazo-502', 'commit-502'] },
    });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    const lleva = s.aula;
    // Lo que se anunció (✅ y «me quedo con») es la que lleva la solicitud; el «tienes también» nombra otra
    assert.ok(e.avisos.some((m) => m.startsWith(`✅ Reservada ${lleva}`)), `${lleva}: ${JSON.stringify(e.avisos)}`);
    for (const m of e.avisos.filter((x) => x.includes('me quedo con'))) assert.ok(m.includes(`me quedo con ${lleva}`), JSON.stringify(e.avisos));
    assert.ok(!tambien(e.avisos).some((m) => m.includes(lleva)), JSON.stringify(e.avisos));
    // Pasada de las 23:53: sigue con la misma, sin avisos nuevos
    e.ir('2026-12-09T22:53:10Z');
    e.avisos.length = 0;
    const est2 = await e.correr();
    assert.equal(est2.solicitudes.aaa111.aula, lleva);
    assert.deepEqual(e.avisos, []);
  });

  test('S5 carrera en la misma cabina (ella y el bot entran a la vez con un solo «sí»): se anula como mucho una', async () => {
    const carrera = (orig, aul, rv) => (f, d) => {
      if (d.accion === 'reservarDisponibilidad' && d.Codigo_Aula === '102') {
        const st = aul.st;
        const suya = st.reservas.find((r) => r.detalle === 'A MANO' && r.aula === '102');
        if (suya && rv.ahora().getTime() - Date.parse(suya.en) < 1_500) {
          st.reservas = st.reservas.filter((r) => r !== suya);
          const salida = orig(f, d);
          st.reservas.splice(st.reservas.length - (salida?.sigue_disponible ? 1 : 0), 0, suya);
          return salida;
        }
      }
      return orig(f, d);
    };
    const e = await apertura({ red: atascado({ trabajadores: 3, procesoMs: 1200, cada: 500 }), procesar: carrera });
    // Ella coge Cabina 2 a mano a las 22:00:02,8
    e.enT(2_800, () => {
      const st = e.aul.st;
      st.reservas.push({ propia: true, id: String(st.siguienteId++), aula: '102', fecha: FECHA, desde: '18:00', hasta: '20:00', detalle: 'A MANO', en: e.rv.ahora().toISOString() });
    });
    const est = await e.correr();
    const en102 = mias(e.aul).filter((r) => r.aula === '102');
    if (reservasDe(e.aul).filter((x) => x.aula === '102' && x.r === 'ok').length === 1) {
      assert.ok(en102.length >= 1, `le queda una Cabina 2\n${traza(e, est)}`);
      assert.ok(est.anuladas.filter((a) => /Cabina 2/.test(a.descripcion)).length <= 1, JSON.stringify(est.anuladas));
    }
    assert.ok(mias(e.aul).some((r) => r.aula === '101'), traza(e, est));
  });

  test('S6 grupo de las 22:00 con un reintento día a día: una pausa guardada a T−60 s se ve (relectura a T−40 s)', async () => {
    const otra = sol({ id: 'ccc333', fecha: '2026-12-16' });
    const estado = { ...PREVIO, solicitudes: { ccc333: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 12, ultimoIntento: '2026-12-08T21:10:00.000Z', vistaCerrada: '2026-12-08T21:10:00.000Z', mensaje: 'Todavía no' } } };
    const e = await apertura({ inicio: new Date(T - 100_000).toISOString(), solicitudes: [sol(), otra], estado, falso: { diasVistaReal: 6 } });
    e.enT(-60_000, () => e.escribir('perfil.json', { ...AVISOS, pausado: true }));
    const est = await e.correr();
    assert.equal(mias(e.aul).length, 0, traza(e, est));
    assert.equal(reservasDe(e.aul).length, 0, JSON.stringify(reservasDe(e.aul)));
    assert.ok(e.logs.some((l) => l.includes('pausó el bot')), e.logs.join('\n'));
  });

  test('S7 entrar en el Aulario va lento antes de las 22:00 (quedan menos de 40 s): la pausa de T−60 s también se ve', async () => {
    const red = { trabajadores: 50, proceso: (datos, srv) => (srv < T - 30_000 ? 15_000 : 150) };
    const e = await apertura({ inicio: new Date(T - 100_000).toISOString(), red });
    e.enT(-60_000, () => e.escribir('perfil.json', { ...AVISOS, pausado: true }));
    const est = await e.correr();
    assert.equal(mias(e.aul).length, 0, traza(e, est));
    assert.equal(reservasDe(e.aul).length, 0, JSON.stringify(reservasDe(e.aul)));
  });

  test('S8 la 1.ª anulación de la de más da 503 y la siguiente de la pasada entra: sin aviso de fallo', async () => {
    let n = 0;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if (String(url).includes('gestionpre.php') && cuerpo(op).accion === 'borrarDisponibilidad' && n++ === 0) return respuesta(rv, 503, 60);
      return f(url, op);
    };
    const e = await apertura({ st: { duplicarProximas: 1 }, envolverFetch, estado: { ...PREVIO, reglas: { ...REGLAS, maxReservasDia: 2 } } });
    const est = await e.correr();
    assert.equal(mias(e.aul).length, 1, traza(e, est));
    assert.ok(e.avisos.some((m) => m.startsWith('Conseguí 2 cabinas')), JSON.stringify(e.avisos));
    assert.ok(!e.avisos.some((m) => m.startsWith('Tienes una reserva de más')), `sin aviso de fallo (sí se anuló): ${JSON.stringify(e.avisos)}`);
    assert.equal(est.solicitudes.aaa111.volea.pendiente, false);
  });

  test('S9 la anulación entra pero no llega la respuesta (504) y la lista no se puede leer: aviso cierto, y luego «ya no está»', async () => {
    let hecho = false;
    const envolverFetch = (f, rv, aul) => async (url, op = {}) => {
      if (!hecho && String(url).includes('gestionpre.php') && cuerpo(op).accion === 'borrarDisponibilidad') {
        hecho = true;
        await f(url, op); // el PHP la anula…
        aul.st.listaCaida = true; // …y la lista no se puede leer en un rato
        rv.programar(10 * 60_000, () => (aul.st.listaCaida = false));
        return respuesta(rv, 504, 60);
      }
      return f(url, op);
    };
    const e = await apertura({ st: { duplicarProximas: 1 }, envolverFetch, estado: { ...PREVIO, reglas: { ...REGLAS, maxReservasDia: 2 } } });
    const est = await e.correr();
    assert.equal(mias(e.aul).length, 1, traza(e, est));
    assert.ok(e.avisos.some((m) => m.includes('de más') && m.includes('no me lo confirmó')), JSON.stringify(e.avisos));
    assert.ok(!e.avisos.some((m) => m.includes('no pude anularla')), JSON.stringify(e.avisos));
    // Siguiente pasada: ya no está; se le dice (una vez) y se deja de mirar
    e.ir('2026-12-09T22:52:00Z');
    e.avisos.length = 0;
    const est2 = await e.correr();
    assert.ok(e.avisos.some((m) => m.startsWith('Ya no está la reserva de más')), JSON.stringify(e.avisos));
    assert.equal(est2.solicitudes.aaa111.volea.pendiente, false);
    assert.equal(est2.solicitudes.aaa111.estado, 'reservada');
    e.ir('2026-12-10T07:52:00Z');
    e.avisos.length = 0;
    await e.correr();
    assert.deepEqual(e.avisos, []);
  });

  test('S10 el «aún no» llega sin PasswordOK con el texto que dio la búsqueda de antes: «aún no», no «dudosa»', async () => {
    const sinClave = (orig) => (f, d) => {
      const r = orig(f, d);
      if (d.accion === 'reservarDisponibilidad' && r?.avisoEstado === AVISO_CERRADO && r.sigue_disponible === false) {
        const { PasswordOK, ...resto } = r;
        return resto;
      }
      return r;
    };
    const e = await apertura({ st: { antesDeAbrir: 'aviso' }, procesar: sinClave });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    const previos = eventos(est).filter((x) => x.q === 'P');
    assert.ok(previos.some((x) => x.r === 'aun_no'), JSON.stringify(est.aperturas?.[0]?.eventos));
    assert.ok(previos.every((x) => x.r === 'aun_no' || x.r === 'ok'), JSON.stringify(est.aperturas?.[0]?.eventos));
    assert.equal(mias(e.aul).length, 1);
  });

  test('S11 la reserva que lleva desaparece y tiene otra para esas horas: sigue reservada con esa, y se le dice', async () => {
    const estado = { ...PREVIO, solicitudes: { aaa111: { estado: 'reservada', reservaId: '777', aula: 'Cabina 1', reserva: { fecha: FECHA, desde: '18:00', hasta: '20:00', aula: 'Cabina 1' } } } };
    const e = await apertura({ inicio: '2026-12-10T08:00:00Z', estado, volea: false, st: { reservas: [{ propia: true, id: '9500', aula: '201', fecha: FECHA, desde: '18:00', hasta: '20:00', detalle: 'A MANO' }] } });
    let s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada');
    assert.equal(s.faltas, 1, 'una sola lista sin ella no basta');
    e.rv.avanzar(7 * 3600e3);
    s = (await e.correr()).solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', JSON.stringify(s));
    assert.equal(s.reservaId, '9500');
    assert.equal(s.aula, 'Aula 20');
    assert.ok(e.avisos.some((m) => m.includes('ya no aparece') && m.includes('sigues teniendo Aula 20')), JSON.stringify(e.avisos));
    assert.ok(!e.avisos.some((m) => m === '⚠️ Tu reserva de Cabina 1 · jue 17 dic 18:00 ya no aparece en el Aulario'), JSON.stringify(e.avisos));
  });

  test('S12 camino de siempre: tras su «sí», la solicitud lleva la que acaba de hacer, no una que ella hizo a la vez', async () => {
    const red = { trabajadores: 4, proceso: () => 200, rivales: [rival(300, '201', { propia: true })] };
    const e = await apertura({ red, volea: false });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    const delBot = mias(e.aul).find((r) => r.aula !== '201');
    assert.ok(mias(e.aul).some((r) => r.aula === '201'), `la suya sigue\n${traza(e, est)}`);
    assert.ok(delBot, traza(e, est));
    assert.equal(s.estado, 'reservada');
    assert.equal(s.reservaId, delBot.id, traza(e, est));
  });
});
