// Pruebas de la volea, 4.ª tanda: un caso por cada hallazgo de la 3.ª revisión adversaria (tiempos y frenos).
// Mismo banco que pruebas/volea.test.js: tiempo, red y Aulario virtuales, sin sockets.
import assert from 'node:assert/strict';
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
const A_LAS_2158 = new Date(T - 117_000).toISOString(); // la pasada del despertador entra 2 min antes

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-r4-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

/** Como en volea-r3.test.js. */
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
  const leerEstado = async () => JSON.parse(await readFile(path.join(dir, 'estado.json'), 'utf8'));
  return { rv, aul, net, datos: dir, avisos, logs, correr, leerEstado };
}

const mias = (aul) => aul.st.reservas.filter((r) => r.propia);
const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar');
const rel = (iso) => Date.parse(iso) - T;
const traza = (e, est) => `${JSON.stringify(est.solicitudes)}\n${JSON.stringify(est.ultimaEjecucion)}\n${JSON.stringify(mias(e.aul))}\n${JSON.stringify(e.avisos)}\n${e.logs.join('\n')}`;
const respuesta = (rv, status, ms = 40, cuerpoTexto = '') =>
  new Promise((ok) => rv.programar(ms, () => ok({ ok: status >= 200 && status < 300, status, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString() }), text: async () => cuerpoTexto })));
const cuerpo = (op) => {
  try {
    return op?.body ? JSON.parse(op.body) : {};
  } catch {
    return {};
  }
};
const fichero = (url) => String(url).split('/').pop();
const RIVALES = [rival(700, '101'), rival(900, '102'), rival(1500, '103'), rival(2500, '201')];

describe('volea: 4.ª tanda (hallazgos de la 3.ª revisión)', () => {
  test('V1 entrar en el Aulario tarda 30 s por petición hasta las 21:59:45: la pasada no se rinde a T−54 s y reserva a su hora', async () => {
    const red = { trabajadores: 50, proceso: (d, srv, f) => ((f === 'selcentro.php' || f === 'login.php') && srv < T - 15_000 ? 30_000 : 150), rivales: RIVALES };
    const e = await apertura({ inicio: A_LAS_2158, red });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    assert.equal(est.ultimaEjecucion.resultado, 'ok');
  });

  test('V2 el Aulario no deja entrar hasta pasada la apertura: la pasada se rinde pasado T+60 s, sin martillear, y se le dice', async () => {
    let entradas = 0;
    const envolverFetch = (f) => (url, op = {}) => {
      if (fichero(url) === 'selcentro.php') entradas++;
      return f(url, op);
    };
    const red = { trabajadores: 50, proceso: (d, srv, f) => (f === 'selcentro.php' && srv < T + 300_000 ? 600_000 : 150) };
    const e = await apertura({ inicio: A_LAS_2158, red, envolverFetch });
    const est = await e.correr();
    assert.equal(est.ultimaEjecucion.resultado, 'error', traza(e, est));
    assert.ok(e.rv.ahora().getTime() >= T + 60_000, `siguió intentándolo hasta T+60 s (acabó a T+${(e.rv.ahora().getTime() - T) / 1000} s)`);
    assert.ok(entradas <= 4, `peticiones para entrar: ${entradas}`);
    assert.ok(e.avisos.some((m) => m.includes('no me dejó entrar a tiempo') && m.includes('jue 17 dic 18:00–20:00')), JSON.stringify(e.avisos));
  });

  test('V3 el día abre a las 22:07:30 y la búsqueda no contesta en 60 s tras la volea: la ráfaga sigue en la prórroga y reserva', async () => {
    const L = 7.5 * 60_000;
    const red = { trabajadores: 200, proceso: (d, srv) => (d?.accion === 'buscarDisponibilidad' && srv >= T + 5 * 60_000 && srv < T + L ? 65_000 : 150), rivales: [rival(L + 1000, '101'), rival(L + 2000, '102'), rival(L + 3000, '103'), rival(L + 40_000, '201')] };
    const e = await apertura({ inicio: '2026-12-09T20:58:00Z', red, st: { maxDia: 3, retrasoAperturaMs: L, antesDeAbrir: 'aviso' } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(mias(e.aul).length, 1);
  });

  test('V4 un cortafuegos rechaza (403) solo las búsquedas: los disparos no se callan por ello y reserva', async () => {
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      if (fichero(url) === 'addpre.php' && cuerpo(op).accion === 'buscarDisponibilidad' && t > T - 10_000 && t < T + 30_000) return respuesta(rv, 403, 30);
      return f(url, op);
    };
    const red = { trabajadores: 4, proceso: () => 150, rivales: [rival(0, '101'), rival(5, '102'), rival(2000, '201'), rival(6000, '103')] };
    const e = await apertura({ red, envolverFetch });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    const ok = reservasDe(e.aul).find((x) => x.r.startsWith('ok'));
    assert.ok(ok && rel(ok.cuando) < 2000, `entra antes de que se acaben las cabinas: ${JSON.stringify(ok)}\n${traza(e, est)}`);
  });

  test('V5 un 403 rápido a la búsqueda de antes no hace creer que el Aulario va atascado: una sola reserva, sin anular nada', async () => {
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      if (fichero(url) === 'addpre.php' && cuerpo(op).accion === 'buscarDisponibilidad' && t > T - 7_000 && t < T - 5_000) return respuesta(rv, 403, 30);
      return f(url, op);
    };
    const e = await apertura({ red: { trabajadores: 6, proceso: () => 150 }, envolverFetch });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    assert.equal(reservasDe(e.aul).filter((x) => x.r.startsWith('ok')).length, 1, JSON.stringify(reservasDe(e.aul)));
    assert.deepEqual(est.anuladas, []);
    assert.ok(e.logs.some((l) => l.includes('Aulario rápido')), e.logs.filter((l) => l.includes('[volea] reloj')).join('\n'));
  });

  test('V6 normas lentas y etiquetas de hace más de una semana a las 21:58: los textos no se comen la apertura', async () => {
    const lat = { normas: [25_000, 25_000, 15_000], textos: [25_000, 25_000, 19_000] };
    const proceso = (d, srv, f) => {
      if (f === 'addpre.php' && !d?.accion) return lat.normas.shift() ?? 150;
      if (f === 'IdiomasTextos.php') return lat.textos.shift() ?? 150;
      return 150;
    };
    const estado = { ...PREVIO, reglas: { ...REGLAS, etiquetas: { Texto51: 'minutos' }, etiquetasActualizado: '2026-11-30T20:00:00Z' } };
    const e = await apertura({ inicio: A_LAS_2158, estado, red: { trabajadores: 50, proceso, rivales: RIVALES } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    assert.ok(rel(reservasDe(e.aul)[0].cuando) < 500, JSON.stringify(reservasDe(e.aul)));
  });

  test('V7 las normas de las 21:58 dan un 429, un «{}» suelto o un error PHP: se sigue con las de la última vez (o se repite) y reserva', async () => {
    for (const [caso, falla] of [
      ['429', (rv) => respuesta(rv, 429)],
      ['{} una vez', (rv) => respuesta(rv, 200, 40, '{}')],
      ['error PHP', (rv) => respuesta(rv, 200, 40, 'Warning: mysqli_connect(): Too many connections')],
    ]) {
      let n = 0;
      const envolverFetch = (f, rv) => (url, op = {}) => {
        if (fichero(url) === 'addpre.php' && !cuerpo(op).accion && n++ === 0) return falla(rv);
        return f(url, op);
      };
      const e = await apertura({ inicio: A_LAS_2158, envolverFetch, red: { rivales: RIVALES } });
      const est = await e.correr();
      assert.equal(est.solicitudes.aaa111.estado, 'reservada', `${caso}\n${traza(e, est)}`);
      assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', caso);
    }
  });

  test('V7b sin sesión de verdad («{}» a todo lo que la lleva): no dispara a ciegas ni deja «por confirmar» lo que no salió', async () => {
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const d = cuerpo(op);
      if ((fichero(url) === 'addpre.php' || fichero(url) === 'gestionpre.php') && d.alldata && rv.ahora().getTime() < T + 20 * 60_000) return respuesta(rv, 200, 40, '{}');
      return f(url, op);
    };
    const e = await apertura({ inicio: A_LAS_2158, envolverFetch });
    const est = await e.correr();
    assert.equal(est.ultimaEjecucion.resultado, 'error', traza(e, est));
    assert.equal(reservasDe(e.aul).length, 0);
    assert.notEqual(est.solicitudes.aaa111?.estado, 'por_confirmar');
  });

  test('V8 el Aulario abre 6,5 s antes de su hora: la búsqueda de T−6 s lo ve y se reserva ya, sin esperar a las 22:00', async () => {
    const red = { trabajadores: 4, proceso: () => 150, rivales: [rival(-6000, '101'), rival(-5000, '102'), rival(-3000, '103'), rival(-1000, '201')] };
    const e = await apertura({ red, st: { retrasoAperturaMs: -6500 } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    const ok = reservasDe(e.aul).find((x) => x.r.startsWith('ok'));
    assert.ok(rel(ok.cuando) < -5000, JSON.stringify(ok));
  });

  test('V9 la búsqueda enseña cabinas antes de la hora pero la reserva sí mira el plazo: los disparos de su hora no se pierden', async () => {
    // Búsqueda sin plazo; reservar antes de la hora: «aún no» con texto. Otros cogen 101/102/103 a T+150…170 ms
    const sinPlazo = (orig, aul) => (f, d) => {
      if (f === 'addpre.php' && d.accion === 'buscarDisponibilidad') {
        const r0 = aul.st.retrasoAperturaMs;
        aul.st.retrasoAperturaMs = -3600e3;
        try {
          return orig(f, d);
        } finally {
          aul.st.retrasoAperturaMs = r0;
        }
      }
      return orig(f, d);
    };
    const red = { trabajadores: 4, proceso: () => 150, rivales: [rival(150, '101'), rival(160, '102'), rival(170, '103'), rival(400, '201')] };
    const e = await apertura({ red, procesar: sinPlazo, st: { antesDeAbrir: 'aviso' } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    // Ninguna reserva entró antes de su hora
    assert.ok(reservasDe(e.aul).filter((x) => x.r.startsWith('ok')).every((x) => rel(x.cuando) >= 0), JSON.stringify(reservasDe(e.aul)));
  });

  test('V10 cliente: un 403/429 a una búsqueda calla las búsquedas, no las reservas; uno a una reserva, todo', async () => {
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
    await assert.rejects(cli.post('addpre.php', { accion: 'buscarDisponibilidad' }, { intentos: 1 }));
    const antes = dormidas.length;
    await cli.post('addpre.php', { accion: 'reservarDisponibilidad' }, { intentos: 1 });
    assert.equal(dormidas.length, antes, `la reserva no espera: ${JSON.stringify(dormidas)}`);
    await cli.post('addpre.php', { accion: 'buscarDisponibilidad' }, { intentos: 1 });
    assert.ok(dormidas.at(-1) >= 2800 && dormidas.at(-1) <= 3000, `la búsqueda sí: ${JSON.stringify(dormidas)}`);
    // Un 403 a una reserva calla todo (también las búsquedas)
    ahora += 120_000;
    cola.push({ status: 403 });
    await assert.rejects(cli.post('addpre.php', { accion: 'reservarDisponibilidad' }, { intentos: 1 }));
    const n = dormidas.length;
    await cli.post('addpre.php', { accion: 'buscarDisponibilidad' }, { intentos: 1 });
    assert.equal(dormidas.length, n + 1);
    assert.ok(dormidas.at(-1) >= 2900, JSON.stringify(dormidas));
  });
});
