// Pruebas de la volea, 2.ª tanda: un caso por cada hallazgo de la revisión adversaria (lo que antes salía mal).
// Mismo banco que pruebas/volea.test.js: tiempo, red y Aulario virtuales, sin sockets.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario, retryAfterMs } from '../bot/aulario.js';
import { ejecutar } from '../bot/main.js';
import { V } from '../bot/volea.js';
import * as P from '../lib/plan.js';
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
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false, maxReservasDia: 2 };
const PREVIO = {
  credenciales: { estado: 'ok' },
  reglas: REGLAS,
  reservasActualizado: '2026-12-09T20:00:00Z',
  catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO },
};
const sol = (o = {}) => ({ id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera', ...o });
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-r2-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

/** Como en volea.test.js, y además: `procesar(orig, aul, rv)` cambia lo que contesta el Aulario (sin pasar de la
 *  cola), y `envolverFetch(fetch, rv)` lo que pasa en la red antes de llegar (p. ej. un proxy que da 502 o un 403). */
async function apertura({ inicio = '2026-12-09T20:59:15Z', solicitudes = [sol()], estado = PREVIO, perfil = {}, falso = {}, st = {}, red = {}, desfase = 0, volea = true, procesar = null, envolverFetch = null } = {}) {
  const rv = relojVirtual(inicio);
  const aul = await aularioFalso({ ahora: () => new Date(rv.ahora().getTime() + desfase), adelantoMin: 120, sinServidor: true, ...falso });
  Object.assign(aul.st, st);
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const net = redVirtual(rv, aul, { desfase, ...red });
  const dir = await carpeta({ perfil, solicitudes, estado });
  const avisos = [];
  const logs = [];
  const f = envolverFetch ? envolverFetch(net.fetch, rv) : net.fetch;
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
  const leerEstado = async () => JSON.parse(await readFile(path.join(dir, 'estado.json'), 'utf8'));
  return { rv, aul, net, datos: dir, avisos, logs, correr, leerEstado };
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
const rel = (iso) => Date.parse(iso) - T;
const okEn = (aul) => reservasDe(aul).find((x) => x.r === 'ok');
const traza = (e, est) => `${JSON.stringify(est.solicitudes)}\n${e.logs.filter((l) => l.includes('[volea]')).join('\n')}`;
/** Una respuesta HTTP sin cuerpo útil al cabo de `ms` (virtuales). */
const respuesta = (rv, status, ms = 40, cabeceras = {}) =>
  new Promise((ok) => rv.programar(ms, () => ok({ ok: status >= 200 && status < 300, status, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString(), ...cabeceras }), text: async () => '' })));
const cuerpo = (op) => {
  try {
    return op?.body ? JSON.parse(op.body) : {};
  } catch {
    return {};
  }
};
/** Las líneas de la volea guardadas en estado.json («#7 T+0.145 R aaa111 101 → ok http 200 … (0.230 s)») */
const eventos = (est) =>
  (est.aperturas?.[0]?.eventos || [])
    .map((l) => {
      const m = /^#(\d+) T([+-][\d.]+) (\S+) .*?→ (\S+).*\(([\d.]+) s\)/.exec(l);
      return m ? { n: Number(m[1]), t: Math.round(Number(m[2]) * 1000), q: m[3], r: m[4], ms: Math.round(Number(m[5]) * 1000) } : null;
    })
    .filter(Boolean);
/** Orden de preferencia de la franja de prueba (101, 102 y luego el resto del catálogo) */
const rango = (aula) => ['Cabina 1', 'Cabina 2', 'Aula 20', 'Cabina 3'].indexOf(aula);

describe('volea, 2.ª tanda: lo que la revisión encontró', () => {
  test('R1 «La fecha supera los días de antelación» antes de abrir es «aún no», no «máximo»: reserva la 1.ª y avisa', async () => {
    for (const texto of ['La fecha supera los días de antelación permitidos', 'Todavía no se puede reservar con tanta antelación (máximo 7 días)']) {
      assert.equal(P.clasificarReserva({ ok: false, aviso: texto }), 'aun_no', texto);
      const e = await apertura({ falso: { avisoNoAbierto: texto }, st: { antesDeAbrir: 'aviso', retrasoAperturaMs: 300 }, perfil: AVISOS, red: { rivales: [rival(6000, '101'), rival(6000, '102'), rival(6000, '201'), rival(6000, '103')] } });
      const est = await e.correr();
      const s = est.solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', traza(e, est));
      assert.equal(s.aula, 'Cabina 1');
      assert.deepEqual(e.avisos, ['✅ Reservada Cabina 1 · jue 17 dic 18:00–20:00']);
    }
    // Con la fecha ya abierta, un máximo de verdad sigue siendo «máximo»
    assert.equal(P.clasificarReserva({ ok: false, aviso: 'Has alcanzado el número máximo de reservas por día' }), 'limite');
  });

  test('R2 un 429/403 a las 22:00 no tira la apertura: se calla un poco y sigue por el camino de siempre (no peor que antes)', async () => {
    for (const status of [429, 403]) {
      const envolverFetch = (f, rv) => (url, op = {}) => {
        const t = rv.ahora().getTime();
        if (op.method === 'POST' && url.endsWith('addpre.php') && t > T - 1000 && t < T + 1500) return respuesta(rv, status);
        return f(url, op);
      };
      const res = {};
      for (const volea of [true, false]) {
        const e = await apertura({ volea, envolverFetch, red: { rivales: [rival(3000, '101'), rival(3000, '102')] } });
        const est = await e.correr();
        res[volea] = { s: est.solicitudes.aaa111, ok: okEn(e.aul), e, est };
      }
      const { s, ok, e, est } = res.true;
      assert.equal(s.estado, 'reservada', traza(e, est));
      assert.equal(res.false.s.estado, 'reservada');
      assert.ok(rango(s.aula) <= rango(res.false.s.aula), `${s.aula} vs ${res.false.s.aula}`);
      assert.ok(rel(ok.cuando) <= rel(res.false.ok.cuando), `volea T+${rel(ok.cuando)} vs antes T+${rel(res.false.ok.cuando)}`);
    }
  });

  test('R3 limitador tipo mod_evasive (3.ª petición en 1 s → 403 y 10 s bloqueado, alargándose con cada una): reserva igualmente', async () => {
    const procesar = (orig, aul, rv) => {
      const golpes = new Map();
      const hasta = new Map();
      return (fichero, datos) => {
        if (fichero.startsWith('__')) return orig(fichero, datos);
        const t = rv.ahora().getTime();
        if ((hasta.get(fichero) || 0) > t) {
          hasta.set(fichero, t + 10_000);
          return { __http: 403 };
        }
        const g = (golpes.get(fichero) || []).filter((x) => x > t - 1000);
        g.push(t);
        golpes.set(fichero, g);
        if (g.length > 2) {
          hasta.set(fichero, t + 10_000);
          return { __http: 403 };
        }
        return orig(fichero, datos);
      };
    };
    for (const retraso of [500, 1500]) {
      const e = await apertura({ procesar, st: { retrasoAperturaMs: retraso }, red: { rivales: [rival(3000, '101'), rival(3100, '102')] } });
      const est = await e.correr();
      const s = est.solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', `retraso ${retraso}: ${traza(e, est)}`);
      assert.equal(mias(e.aul).length, 1);
    }
  });

  test('R4 el proxy da 502 a todo (sin llegar al Aulario) durante 8 s a las 22:00: no se queda «por confirmar», reserva', async () => {
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      if (op.method === 'POST' && url.endsWith('addpre.php') && t > T - 300 && t < T + 8000) return respuesta(rv, 502);
      return f(url, op);
    };
    const e = await apertura({ envolverFetch, perfil: AVISOS, red: { rivales: [rival(8050, '101'), rival(8100, '102')] } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(mias(e.aul).length, 1);
    assert.ok(e.avisos[0]?.startsWith('✅ Reservada'), JSON.stringify(e.avisos));
  });

  test('R5 una reserva que ella hace a mano en una cabina con respuesta dudosa del bot no se anula: se le avisa', async () => {
    let n502 = 0;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const d = cuerpo(op);
      if (op.method === 'POST' && d.accion === 'reservarDisponibilidad' && d.Codigo_Aula === '102' && n502 < 1) {
        n502++;
        return respuesta(rv, 502, 80);
      }
      return f(url, op);
    };
    const red = { trabajadores: 8, proceso: (d) => (d.accion === 'reservarDisponibilidad' && d.Codigo_Aula === '101' ? 3000 : 150), rivales: [rival(900, '102', { propia: true })] };
    const e = await apertura({ red, envolverFetch, perfil: AVISOS });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    assert.deepEqual(est.anuladas, [], 'la suya no se toca');
    assert.deepEqual(mias(e.aul).map((r) => r.aula).sort(), ['101', '102']);
    assert.ok(e.avisos.some((m) => m.includes('tienes también Cabina 2') && m.includes('no la toco')), JSON.stringify(e.avisos));
  });

  test('R6 …y tampoco horas después, en otra pasada (la del bot solo tuvo 502 en esa cabina)', async () => {
    const procesar = (orig) => (f, d) => (d.accion === 'reservarDisponibilidad' && d.Codigo_Aula === '102' ? { __http: 502 } : orig(f, d));
    const red = { trabajadores: 4, proceso: () => 1700, rivales: [rival(40 * 60_000, '102', { propia: true })] };
    const e = await apertura({ red, procesar, perfil: AVISOS });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', traza(e, est));
    e.rv.avanzar(Date.parse('2026-12-09T22:52:00Z') - e.rv.ahora().getTime());
    e.avisos.length = 0;
    const est2 = await e.correr();
    assert.deepEqual(est2.anuladas, []);
    assert.deepEqual(mias(e.aul).map((r) => r.aula).sort(), ['101', '102']);
    assert.ok(e.avisos.some((m) => m.includes('tienes también Cabina 2')), JSON.stringify(e.avisos));
  });

  test('R7 la búsqueda de antes no contesta (Aulario saturado): se toma por atascado y la 2.ª cabina sale enseguida', async () => {
    const red = { trabajadores: 2, proceso: (d, t, f) => (f === '__nada' ? 2000 : 300), ruido: { desde: T - 60_000, hasta: T + 60_000, cada: 400, proceso: 2000 }, rivales: [rival(-1000, '101'), rival(150, '102'), rival(300, '201'), rival(450, '103')] };
    const e = await apertura({ inicio: '2026-12-09T20:58:00Z', red });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.ok(e.logs.some((l) => /Aulario atascado/.test(l)), e.logs.filter((l) => l.includes('reloj del')).join('\n'));
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 2');
  });

  test('R8 cuatro franjas el mismo día: los previos no retrasan los principales (las cuatro, en la 1.ª)', async () => {
    const horas = [
      ['09:00', '10:00'],
      ['10:00', '12:00'],
      ['12:00', '13:30'],
      ['16:00', '18:00'],
    ];
    const solicitudes = horas.map(([desde, hasta], i) => sol({ id: `fff${i}00`, desde, hasta }));
    const rivales = horas.map(([desde, hasta]) => ({ t: T + 400, aula: '101', fecha: FECHA, desde, hasta }));
    const e = await apertura({ solicitudes, red: { trabajadores: 8, ida: 5, vuelta: 5, proceso: () => 120, rivales }, falso: { maxNumero: 0 } });
    const est = await e.correr();
    for (const s of solicitudes) assert.equal(est.solicitudes[s.id].aula, 'Cabina 1', `${s.id}: ${traza(e, est)}`);
  });

  test('R9 el Aulario abre un poco tarde (150 ms – 3 s): sigue a por la 1.ª elegida, y antes que el modo de siempre', async () => {
    for (const retraso of [150, 400, 900, 2500, 3000]) {
      const red = { rivales: [rival(1200, '102'), rival(1200, '201'), rival(1200, '103')] };
      const e = await apertura({ st: { retrasoAperturaMs: retraso }, red });
      const est = await e.correr();
      const s = est.solicitudes.aaa111;
      assert.equal(s.aula, 'Cabina 1', `retraso ${retraso}: ${traza(e, est)}`);
      assert.ok(rel(okEn(e.aul).cuando) < 4750, `retraso ${retraso}: T+${rel(okEn(e.aul).cuando)}`);
    }
    // Y con búsquedas que no traen texto (vacías) o lentas
    for (const [falso, red] of [
      [{ avisoNoAbierto: '' }, { rivales: [rival(1200, '102'), rival(1200, '201'), rival(1200, '103')] }],
      [{}, { proceso: (d) => (d.accion === 'buscarDisponibilidad' ? 2500 : 150), rivales: [rival(1200, '102'), rival(1200, '201'), rival(1200, '103')] }],
    ]) {
      const e = await apertura({ falso, st: { retrasoAperturaMs: 2500 }, red });
      const est = await e.correr();
      assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', traza(e, est));
    }
  });

  test('R10 el día abre a los 90 s: la volea sigue vigilando y reserva la 1.ª en cuanto deja', async () => {
    const e = await apertura({ st: { retrasoAperturaMs: 90_000, antesDeAbrir: 'aviso' } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1');
    const ok = rel(okEn(e.aul).cuando);
    assert.ok(ok >= 90_000 && ok < 95_000, `T+${ok}`);
  });

  test('R11 la página pública con la hora mal (3 min atrasada o 5 s adelantada): manda la hora del PHP', async () => {
    for (const fechaGet of [(rv) => new Date(rv.ahora().getTime() - 180_000), (rv) => new Date(rv.ahora().getTime() + 5_000), () => new Date(T - 180_000)]) {
      const envolverFetch = (f, rv) => async (url, op = {}) => {
        const r = await f(url, op);
        if ((op.method || 'GET') !== 'GET') return r;
        return { ...r, headers: new Headers({ date: fechaGet(rv).toUTCString() }) };
      };
      const e = await apertura({ envolverFetch, red: { rivales: [rival(1500, '101'), rival(1600, '102'), rival(1700, '201'), rival(1800, '103')] } });
      const est = await e.correr();
      assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', traza(e, est));
      const ok = rel(okEn(e.aul).cuando);
      assert.ok(ok >= 0 && ok < 600, `T+${ok}`);
    }
  });

  test('R12 antes de abrir, un «PasswordOK» que no casa no es contraseña mal: ni aviso falso ni bot apagado', async () => {
    const procesar = (orig, aul, rv) => (fichero, datos) => (datos.accion === 'reservarDisponibilidad' && rv.ahora().getTime() < T ? { PasswordOK: { Clave: 0 }, sigue_disponible: false } : orig(fichero, datos));
    const e = await apertura({ procesar, perfil: AVISOS, red: { proceso: () => 20, rivales: [rival(3000, '101')] } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    assert.equal(est.credenciales.estado, 'ok');
    assert.deepEqual(e.avisos, ['✅ Reservada Cabina 1 · jue 17 dic 18:00–20:00']);
  });

  test('R13 tres franjas y el plazo abre 150 s tarde: los disparos de la volea no agotan los intentos de la ráfaga', async () => {
    const franjas = [sol({ id: 'fff111', desde: '10:00', hasta: '12:00' }), sol({ id: 'fff222', desde: '12:00', hasta: '13:30' }), sol({ id: 'fff333', desde: '16:00', hasta: '18:00' })];
    const reglas = { ...REGLAS, maxReservasDia: 3 };
    const L = 150_000;
    const rivales = franjas.flatMap((s) => [rival(L + 500, '101', { desde: s.desde, hasta: s.hasta }), rival(L + 1000, '102', { desde: s.desde, hasta: s.hasta }), rival(L + 20_000, '103', { desde: s.desde, hasta: s.hasta }), rival(L + 20_000, '201', { desde: s.desde, hasta: s.hasta })]);
    const e = await apertura({ solicitudes: franjas, estado: { ...PREVIO, reglas }, falso: { maxNumero: 3 }, st: { maxDia: 3, retrasoAperturaMs: L }, red: { rivales }, inicio: '2026-12-09T20:58:00Z' });
    const est = await e.correr();
    for (const s of franjas) assert.equal(est.solicitudes[s.id].estado, 'reservada', `${s.id}: ${traza(e, est)}`);
  });

  test('R14 grupo de las 22:00 con un día que no es «el que abre»: todo el grupo por el camino de siempre (nadie espera a la volea)', async () => {
    const S1 = sol();
    const S3 = sol({ id: 'ccc333', fecha: '2026-12-16' });
    const estado = { ...PREVIO, solicitudes: { ccc333: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 12, ultimoIntento: '2026-12-08T21:10:00.000Z', vistaCerrada: '2026-12-08T21:10:00.000Z', mensaje: 'Todavía no' } } };
    const rivales = ['101', '102', '103', '201'].map((a, i) => ({ t: T + 15_000 + i * 50, aula: a, fecha: '2026-12-16', desde: '18:00', hasta: '20:00' }));
    const e = await apertura({ solicitudes: [S1, S3], estado, falso: { diasVistaReal: 6 }, red: { rivales } });
    const est = await e.correr();
    assert.equal(est.solicitudes.ccc333.estado, 'reservada', traza(e, est));
    const b16 = e.aul.st.busquedas.filter((b) => b.fecha === '2026-12-16').map((b) => rel(b.cuando));
    assert.ok(b16[0] < 2000, `primera búsqueda del 16-12 a T+${b16[0]} ms`);
  });

  test('R15 una pausa (o un día quitado) guardada 90 s antes de las 22:00 se respeta aunque la pasada empezase antes', async () => {
    for (const cambio of [(dir) => writeFile(path.join(dir, 'perfil.json'), JSON.stringify({ pausado: true })), (dir) => writeFile(path.join(dir, 'solicitudes.json'), JSON.stringify({ solicitudes: [], anular: [] }))]) {
      const e = await apertura({ inicio: '2026-12-09T20:58:00Z' });
      e.rv.programar(T - 90_000 - e.rv.ahora().getTime(), () => cambio(e.datos));
      await e.correr();
      assert.equal(mias(e.aul).length, 0, e.logs.join('\n'));
      assert.equal(reservasDe(e.aul).length, 0);
    }
  });

  test('R16 en pausa, si una volea dejó reservas por revisar, siguen las repescas (HORAS_BOT no es «ninguna»)', () => {
    const ahora = new Date('2026-12-09T21:10:00Z');
    const estado = { ...PREVIO, solicitudes: { aaa111: { estado: 'por_confirmar', volea: { en: '2026-12-09T21:00:00.000Z', base: [], ok: ['101', '102'], dudas: [], pendiente: true } } } };
    const base = { solicitudes: [sol()], anular: [], estado, perfil: { pausado: true }, ahora };
    assert.notEqual(P.calcularHorasBot(base), P.HORAS_NINGUNA ?? '|ninguna|');
    assert.match(P.calcularHorasBot(base), /^\|\d/);
    // Ya revisada (o pasadas 12 h): en pausa, nada
    const revisada = { ...estado, solicitudes: { aaa111: { ...estado.solicitudes.aaa111, volea: { ...estado.solicitudes.aaa111.volea, pendiente: false } } } };
    assert.equal(P.calcularHorasBot({ ...base, estado: revisada }), '|ninguna|');
    assert.equal(P.calcularHorasBot({ ...base, ahora: new Date('2026-12-10T10:00:00Z') }), '|ninguna|');
  });

  test('R17 una reserva que entra y se queda sin contestar: la lista lo dice y llega el ✅ (sin esperar a otra pasada)', async () => {
    const e = await apertura({ solicitudes: [sol({ cabinas: [{ codigo: '101' }], alternativa: 'no' })], st: { fallosReserva: ['commit-colgar'] }, perfil: AVISOS });
    e.rv.programar(T + 60_000 - e.rv.ahora().getTime(), () => (e.aul.st.listaCaida = true));
    e.rv.programar(T + 40 * 60_000 - e.rv.ahora().getTime(), () => (e.aul.st.listaCaida = false));
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.deepEqual(e.avisos, ['✅ Reservada Cabina 1 · jue 17 dic 18:00–20:00']);
    assert.ok(eventos(est).some((x) => x.q === 'L' && x.r === 'lista' && x.t < 20_000), `mira la lista a los pocos segundos: ${est.aperturas[0].eventos.join('\n')}`);
  });

  test('R18 Aulario lento para todo: no se lee la lista por cada reserva sin contestar (sería más cola)', async () => {
    const e = await apertura({ red: atascado({ procesoMs: 8000, cada: 1000, rivales: [rival(50, '101'), rival(50, '102')] }), inicio: '2026-12-09T20:58:00Z' });
    const est = await e.correr();
    const L = eventos(est).filter((x) => x.q === 'L' && x.t < V.VENTANA_MS);
    assert.ok(eventos(est).length > 3, est.aperturas[0].eventos.join('\n'));
    assert.equal(L.length, 0, est.aperturas[0].eventos.join('\n'));
  });

  test('R19 Aulario atascado con la hora imprecisa (la Date de cuando empieza a atender y la página por la cola): sigue cogiendo la 1.ª', async () => {
    const red = { ...atascado({ rivales: [rival(50, '101'), rival(100, '102'), rival(150, '103'), rival(2000, '201')] }), dateAl: 'inicio', getPorCola: true };
    const e = await apertura({ red });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1');
    assert.ok(!reservasDe(e.aul).some((x) => x.r.startsWith('ok') && rel(x.cuando) < 0), 'nada entra antes de su hora');
  });

  test('R20 calentar conexiones: como mucho dos peticiones a la página a la vez (un limitador por página no salta)', async () => {
    const gets = [];
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if ((op.method || 'GET') === 'GET') gets.push(rv.ahora().getTime() - T);
      return f(url, op);
    };
    const e = await apertura({ envolverFetch });
    await e.correr();
    for (const t of gets) assert.ok(gets.filter((x) => x >= t && x < t + 1000).length <= 2, `GETs: ${gets.join(', ')}`);
  });

  test('R21 momentoDisparo: con la hora del Aulario muy imprecisa pero compatible con ir en hora, previos a su hora', () => {
    const T0 = 1_000_000_000_000;
    const ancho = P.momentoDisparo(T0, { n: 5, lo: -2580, hi: 260 }, { MARGEN_MS: 60, PREVIOS_MS: [250, 100] });
    assert.equal(ancho.principal, T0 + 60 + 2580, 'el principal, como siempre: en hora en el peor caso');
    assert.deepEqual(ancho.previos, [T0 - 250, T0 - 100, T0 + 60]);
    assert.ok(ancho.enHora);
    // Estrecha: como siempre
    const estrecha = P.momentoDisparo(T0, { n: 4, lo: -120, hi: 80 }, { MARGEN_MS: 60, PREVIOS_MS: [250, 100] });
    assert.deepEqual(estrecha.previos, [T0 + 120 - 250, T0 + 120 - 100]);
    assert.ok(!estrecha.enHora);
    // Ancha pero sin el 0 (el Aulario va atrasado seguro): como siempre
    const atrasado = P.momentoDisparo(T0, { n: 4, lo: -3000, hi: -1000 }, { MARGEN_MS: 60, PREVIOS_MS: [250, 100] });
    assert.deepEqual(atrasado.previos, [T0 + 3000 - 250, T0 + 3000 - 100]);
    assert.equal(P.desfaseEnHora({ n: 1, lo: -100, hi: 100 }), false);
    assert.equal(P.desfaseEnHora({ n: 1, lo: -900, hi: 100 }), true);
    assert.equal(P.desfaseEnHora({ n: 0, motivo: 'sin_muestras' }), false);
  });

  test('R22 cliente: tras un 403/429 se calla (3 s, luego 12 s si sigue; o lo que pida Retry-After) y no crece por las que iban en camino', async () => {
    assert.equal(retryAfterMs('7', 0), 7000);
    assert.equal(retryAfterMs(new Date(60_000).toUTCString(), 0), 60_000);
    assert.equal(retryAfterMs('', 0), 0);
    assert.equal(retryAfterMs('mañana', 0), 0);
    let ahora = 0;
    const dormidas = [];
    const dormir = async (ms) => {
      dormidas.push(ms);
      ahora += ms;
    };
    const cola = [];
    const fetchImpl = async () => {
      const r = cola.shift() || { status: 200 };
      ahora += 50;
      return { ok: r.status === 200, status: r.status, headers: new Headers(r.h || {}), text: async () => '{}' };
    };
    const cli = new Aulario({ base: 'http://aulario.test/', fetchImpl, dormir, ahoraMs: () => ahora, temporizador: () => ({ signal: undefined, cancelar() {} }) });
    cola.push({ status: 429 });
    await assert.rejects(cli.post('addpre.php', {}, { intentos: 1 }));
    await cli.post('addpre.php', {}, { intentos: 1 });
    assert.ok(dormidas.at(-1) >= 2900 && dormidas.at(-1) <= 3000, JSON.stringify(dormidas));
    // Tras esperar, otro freno: más espera
    cola.push({ status: 403 });
    await assert.rejects(cli.post('addpre.php', {}, { intentos: 1 }));
    await cli.post('addpre.php', {}, { intentos: 1 });
    assert.ok(dormidas.at(-1) >= 11_900 && dormidas.at(-1) <= 12_000, JSON.stringify(dormidas));
    // Retry-After manda (hasta un minuto)
    ahora += 120_000;
    cola.push({ status: 429, h: { 'retry-after': '30' } });
    await assert.rejects(cli.post('addpre.php', {}, { intentos: 1 }));
    await cli.post('addpre.php', {}, { intentos: 1 });
    assert.ok(dormidas.at(-1) >= 29_900 && dormidas.at(-1) <= 30_000, JSON.stringify(dormidas));
  });

  test('R23 los topes de la volea: nunca más de 10 en vuelo ni de 10 por segundo, y sin disparos nuevos pasados 90 s', async () => {
    const tormenta = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      if (op.method === 'POST' && url.endsWith('addpre.php') && t > T - 300 && t < T + 20_000) return respuesta(rv, 502);
      return f(url, op);
    };
    for (const caso of [
      { red: { rivales: ['101', '102', '103', '201'].map((a, i) => rival(1 + i, a)) } },
      { envolverFetch: tormenta, red: { rivales: [rival(25_000, '101')] } },
      { st: { retrasoAperturaMs: 120_000, antesDeAbrir: 'aviso' } },
    ]) {
      const e = await apertura(caso);
      const est = await e.correr();
      const ev = eventos(est).filter((x) => x.q !== 'H');
      assert.ok(ev.length > 5, est.aperturas[0].eventos.join('\n'));
      for (const x of ev) {
        const enVuelo = ev.filter((y) => y.t <= x.t && y.t + y.ms > x.t).length;
        const enUnSeg = ev.filter((y) => y.t > x.t - 1000 && y.t <= x.t).length;
        assert.ok(enVuelo <= V.EN_VUELO_MAX, `en vuelo ${enVuelo} a T+${x.t}`);
        assert.ok(enUnSeg <= V.POR_1S, `${enUnSeg} en 1 s a T+${x.t}`);
      }
      // Sin disparos nuevos pasado VENTANA_MS, salvo con el día «aún no» (vigilancia hasta que abra)
      const tope = caso.st?.retrasoAperturaMs ? V.CERRADA_MAX_MS : V.VENTANA_MS;
      const tiros = ev.filter((x) => x.q === 'R' || x.q === 'P');
      assert.ok(tiros.every((x) => x.t <= tope + 1000), `último disparo a T+${Math.max(...tiros.map((x) => x.t))}`);
    }
  });
});
