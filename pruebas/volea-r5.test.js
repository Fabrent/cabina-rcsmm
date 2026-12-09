// Pruebas de la volea, 5.ª tanda: un caso por cada hallazgo de las revisiones adversarias 4.ª y 5.ª (entrar en el Aulario y frenos).
// Mismo banco que pruebas/volea.test.js: tiempo, red y Aulario virtuales, sin sockets.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-r5-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

/** Como en volea-r4.test.js; `ir(iso)` adelanta el reloj (para una 2.ª pasada sobre los mismos datos) y `desfase` es el
 *  reloj del Aulario − el local (los rivales llegan a su hora del Aulario). */
async function apertura({ inicio = '2026-12-09T20:59:15Z', solicitudes = [sol()], estado = PREVIO, perfil = AVISOS, falso = {}, st = {}, red = {}, volea = true, procesar = null, envolverFetch = null, desfase = 0 } = {}) {
  const rv = relojVirtual(inicio, { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => new Date(rv.ahora().getTime() + desfase), adelantoMin: 120, sinServidor: true, maxNumero: 3, ...falso });
  Object.assign(aul.st, st);
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const net = redVirtual(rv, aul, { desfase, ...red });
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
  const ir = (iso) => rv.avanzar(Date.parse(iso) - rv.ahora().getTime());
  return { rv, aul, net, datos: dir, avisos, logs, correr, ir };
}

const mias = (aul) => aul.st.reservas.filter((r) => r.propia);
const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar');
const rel = (iso) => Date.parse(iso) - T;
const traza = (e, est) => `${JSON.stringify(est.solicitudes)}\n${JSON.stringify(est.ultimaEjecucion)}\n${JSON.stringify(mias(e.aul))}\n${JSON.stringify(e.avisos)}\n${e.logs.join('\n')}`;
/** Respuesta de la red (p. ej. de un limitador delante, con la hora oficial en Date). */
const respuesta = (rv, status, ms = 40, cuerpoTexto = '', cabeceras = {}) =>
  new Promise((ok) => rv.programar(ms, () => ok({ ok: status >= 200 && status < 300, status, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString(), ...cabeceras }), text: async () => cuerpoTexto })));
const cortada = (rv, ms = 40) =>
  new Promise((_, ko) =>
    rv.programar(ms, () => {
      const e = new TypeError('fetch failed');
      e.cause = { code: 'ECONNRESET' };
      ko(e);
    }),
  );
const cuerpo = (op) => {
  try {
    return op?.body ? JSON.parse(op.body) : {};
  } catch {
    return {};
  }
};
const fichero = (url) => String(url).split('/').pop();
const RIVALES = [rival(700, '101'), rival(900, '102'), rival(1500, '103'), rival(2500, '201')];
const NO_ENTRA = 'no me dejó entrar a tiempo';

describe('volea: 5.ª tanda, entrar en el Aulario (hallazgos de la 4.ª revisión)', () => {
  test('E1 la pasada arranca tarde (T+70 s, T+150 s) y el 1.er intento de entrar falla (502 o conexión cortada): entra como siempre y reserva', async () => {
    for (const [nodeEn, cual, falla] of [
      [70_000, 'selcentro.php', (rv) => respuesta(rv, 502, 40, '<html>Bad gateway</html>')],
      [150_000, 'login.php', (rv) => cortada(rv)],
    ]) {
      let n = 0;
      const envolverFetch = (f, rv) => (url, op = {}) => (fichero(url) === cual && n++ === 0 ? falla(rv) : f(url, op));
      const e = await apertura({ inicio: new Date(T + nodeEn).toISOString(), envolverFetch, red: { rivales: [rival(50, '101'), rival(100, '102')] }, st: { maxDia: 3 } });
      const est = await e.correr({ evento: 'workflow_dispatch' });
      const s = est.solicitudes.aaa111;
      assert.equal(est.ultimaEjecucion.resultado, 'ok', `${cual} a T+${nodeEn / 1000} s\n${traza(e, est)}`);
      assert.equal(s.estado, 'reservada', `${cual} a T+${nodeEn / 1000} s\n${traza(e, est)}`);
      assert.ok(!e.avisos.some((m) => m.includes(NO_ENTRA)), JSON.stringify(e.avisos));
    }
  });

  test('E2 abre 6,5 s antes y otro coge la 1.ª cabina en ese momento: tras su «no», mira y se lleva la 2.ª (sin insistir en la cogida)', async () => {
    const red = { rivales: [rival(-5850, '101'), rival(50, '102'), rival(100, '103'), rival(150, '201')] };
    const e = await apertura({ inicio: '2026-12-09T20:58:00Z', red, st: { maxDia: 3, retrasoAperturaMs: -6500 } });
    const est = await e.correr({ evento: 'workflow_dispatch' });
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 2', traza(e, est));
    const ok = reservasDe(e.aul).find((x) => x.r.startsWith('ok'));
    assert.ok(rel(ok.cuando) < 0, `antes de que llegue la multitud de las 22:00: ${JSON.stringify(ok)}`);
  });

  test('E3 entrar no contesta (se cuelga) de las 21:57:30 a las 21:59:15: la petición colgada no se come la volea y reserva la 1.ª a su hora', async () => {
    const proceso = (d, srv, f) => ((f === 'selcentro.php' || f === 'login.php') && srv >= T - 150_000 && srv < T - 45_000 ? 600_000 : 150);
    const e = await apertura({ inicio: A_LAS_2158, red: { trabajadores: 50, proceso, rivales: RIVALES } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    assert.ok(rel(reservasDe(e.aul).find((x) => x.r.startsWith('ok')).cuando) < 1_000, JSON.stringify(reservasDe(e.aul)));
  });

  test('E4 las normas devuelven «{}» (sin sesión) de 21:57:50 a 21:59:00: vuelve a entrar, las lee y reserva a su hora', async () => {
    let entradas = 0;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      if (fichero(url) === 'login.php') entradas++;
      if (fichero(url) === 'addpre.php' && !cuerpo(op).accion && t >= T - 130_000 && t < T - 60_000) return respuesta(rv, 200, 40, '{}');
      return f(url, op);
    };
    const e = await apertura({ inicio: A_LAS_2158, envolverFetch, red: { rivales: RIVALES } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(est.ultimaEjecucion.resultado, 'ok', traza(e, est));
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    assert.ok(entradas <= 9, `veces que entró: ${entradas}`);
  });

  test('E5 entra, pero el Aulario no da sesión de verdad («{}» a todo): el aviso dice que entró y falló después, no que no le dejó entrar', async () => {
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const d = cuerpo(op);
      if ((fichero(url) === 'addpre.php' || fichero(url) === 'gestionpre.php') && d.alldata && rv.ahora().getTime() < T + 20 * 60_000) return respuesta(rv, 200, 40, '{}');
      return f(url, op);
    };
    const e = await apertura({ inicio: A_LAS_2158, envolverFetch });
    const est = await e.correr();
    assert.equal(est.ultimaEjecucion.resultado, 'error', traza(e, est));
    assert.equal(reservasDe(e.aul).length, 0);
    assert.ok(e.avisos.some((m) => m.includes('Entré en el Aulario, pero falló') && m.includes('jue 17 dic 18:00–20:00')), JSON.stringify(e.avisos));
    assert.ok(!e.avisos.some((m) => m.includes(NO_ENTRA)), JSON.stringify(e.avisos));
  });

  test('E6 502 al momento al entrar desde las 21:58 hasta las 21:59:40: reintenta sin martillear y entra a tiempo de reservar a su hora', async () => {
    let entradas = 0;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if (fichero(url) !== 'selcentro.php') return f(url, op);
      entradas++;
      return rv.ahora().getTime() < T - 20_000 ? respuesta(rv, 502, 40, '<html>Bad gateway</html>') : f(url, op);
    };
    const e = await apertura({ inicio: A_LAS_2158, envolverFetch, red: { rivales: RIVALES } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    assert.ok(entradas <= 20, `peticiones para entrar en 1 min 37 s de 502: ${entradas}`);
  });

  test('E7 dos pasadas seguidas no consiguen entrar para la misma apertura: un solo aviso', async () => {
    const proceso = (d, srv, f) => ((f === 'selcentro.php' || f === 'login.php') && srv >= T - 150_000 && srv < T + 400_000 ? 600_000 : 150);
    const e = await apertura({ inicio: A_LAS_2158, red: { trabajadores: 50, proceso } });
    const a = await e.correr();
    assert.equal(a.ultimaEjecucion.resultado, 'error', traza(e, a));
    assert.equal(e.avisos.filter((m) => m.includes(NO_ENTRA)).length, 1, JSON.stringify(e.avisos));
    // La pasada de detrás (en cola) arranca a T+100 s y tampoco entra
    e.ir(new Date(T + 100_000).toISOString());
    const b = await e.correr({ evento: 'workflow_dispatch' });
    assert.equal(b.ultimaEjecucion.resultado, 'error', traza(e, b));
    assert.equal(e.avisos.filter((m) => m.includes(NO_ENTRA)).length, 1, `sin repetir el aviso: ${JSON.stringify(e.avisos)}`);
  });

  test('E8 entrar va lento pero contesta (55 s cada petición) desde las 21:58: no corta el login a T−10 s y reserva la 1.ª a su hora', async () => {
    const proceso = (d, srv, f) => ((f === 'selcentro.php' || f === 'login.php') && srv < T ? 55_000 : 150);
    const e = await apertura({ inicio: A_LAS_2158, red: { trabajadores: 50, proceso, rivales: RIVALES } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
  });

  test('E9 la pasada arranca a las 21:59 y entrar tarda 25 s cada petición: el login espera al menos lo que ya tardó el Aulario y reserva la 1.ª a su hora', async () => {
    const proceso = (d, srv, f) => ((f === 'selcentro.php' || f === 'login.php') && srv < T ? 25_000 : 150);
    const e = await apertura({ inicio: new Date(T - 60_000).toISOString(), red: { trabajadores: 50, proceso, rivales: RIVALES } });
    const est = await e.correr({ evento: 'workflow_dispatch' });
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
  });

  test('E11 la pasada arranca a las 21:59, la lista de centros tarda 20 s y el login 47 s (la cola crece hacia las 22:00): ya iba lento, así que el login no se corta a T−10 s y reserva', async () => {
    const proceso = (d, srv, f) => (f === 'selcentro.php' && srv < T ? 20_000 : f === 'login.php' && srv < T ? 47_000 : 150);
    const e = await apertura({ inicio: new Date(T - 60_000).toISOString(), red: { trabajadores: 50, proceso, rivales: [rival(9_000, '101'), rival(9_100, '102')] } });
    const est = await e.correr({ evento: 'workflow_dispatch' });
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
  });

  test('E10 un limitador rechaza (403) entrar desde las 21:58 hasta las 21:59:19: espera su freno sin pasar de 20 s, entra y reserva la 1.ª a su hora', async () => {
    let entradas = 0;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if (fichero(url) !== 'selcentro.php' && fichero(url) !== 'login.php') return f(url, op);
      entradas++;
      return rv.ahora().getTime() < T - 41_000 ? respuesta(rv, 403, 30) : f(url, op);
    };
    const e = await apertura({ inicio: A_LAS_2158, envolverFetch, red: { rivales: RIVALES } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    assert.ok(entradas <= 10, `peticiones para entrar: ${entradas}`);
  });
});

// ——— Frenos y búsquedas (escenas de la revisión; perfil sin avisos y pasada desde las 21:58) ———
const PARA_FRENOS = { inicio: '2026-12-09T20:58:00Z', perfil: {} };
/** Solo la búsqueda de T−6 s (la S) recibe un 429 al momento; todo lo demás, normal. */
const s429 = (f, rv) => (url, op = {}) => {
  const t = rv.ahora().getTime();
  if (cuerpo(op).accion === 'buscarDisponibilidad' && t > T - 7000 && t < T - 5000) return respuesta(rv, 429, 30);
  return f(url, op);
};
const lineasVolea = (e, n = 40) => e.logs.filter((l) => l.includes('[volea]')).slice(0, n).join('\n');
/** Limitador por IP y página tipo mod_evasive: más de `max` golpes a la misma página en el mismo segundo → la IP queda
 *  bloqueada `bloqueoMs` (403, con la hora oficial), y cada petición durante el bloqueo lo alarga. */
const evasivo = ({ max = 3, bloqueoMs = 10_000 } = {}) => (f, rv) => {
  const nodos = new Map();
  let bloqueadoEn = -Infinity;
  return (url, op = {}) => {
    const t = rv.ahora().getTime();
    const seg = Math.floor(t / 1000);
    const uri = (op.method || 'GET') !== 'GET' ? fichero(url) : '/';
    if (t - bloqueadoEn < bloqueoMs) {
      bloqueadoEn = t;
      return respuesta(rv, 403, 20);
    }
    const n = nodos.get(uri) || { ts: seg, n: 0 };
    if (seg !== n.ts) n.n = 0;
    n.ts = seg;
    n.n++;
    nodos.set(uri, n);
    if (n.n > max) {
      bloqueadoEn = t;
      return respuesta(rv, 403, 20);
    }
    return f(url, op);
  };
};

describe('volea: 5.ª tanda, frenos y búsquedas (hallazgos de la 4.ª revisión)', () => {
  test('F1 el día abre a T+20 s («aún no» con texto) y la S de T−6 s da un 429 suelto: no se queda disparando a la 1.ª ya cogida y reserva al abrir', async () => {
    const L = 20_000;
    const red = { trabajadores: 4, proceso: () => 150, rivales: [rival(L + 50, '101'), rival(L + 400, '102'), rival(L + 2500, '201'), rival(L + 8000, '103')] };
    const e = await apertura({ ...PARA_FRENOS, red, st: { retrasoAperturaMs: L, antesDeAbrir: 'aviso' }, envolverFetch: s429 });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', lineasVolea(e));
    const tras = reservasDe(e.aul).filter((x) => x.aula === '101' && Date.parse(x.cuando) > T + L + 50).length;
    assert.ok(tras <= 3, `disparos a la 101 ya cogida: ${tras}`);
    assert.ok(Date.parse(reservasDe(e.aul).find((x) => x.r.startsWith('ok')).cuando) < T + L + 2500, 'reserva en los primeros segundos de abrir');
  });

  test('F2 en hora, la S da un 429 suelto y otros cogen 101/102 a las 22:00: la búsqueda de T+0,05 s vuelve a mirar y entra en la 201 antes de que vuele', async () => {
    const red = { trabajadores: 4, proceso: () => 150, rivales: [rival(0, '101'), rival(5, '102'), rival(800, '201'), rival(2500, '103')] };
    const e = await apertura({ ...PARA_FRENOS, red, envolverFetch: s429 });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', lineasVolea(e));
    assert.ok(mias(e.aul).some((r) => r.aula === '201'), JSON.stringify(mias(e.aul)));
  });

  test('F3 Aulario atascado (PHP 2 s, cola) y un limitador delante contesta 429 al momento a la S: ese 429 no cuenta como «Aulario rápido» y la 2.ª cabina sale a la vez', async () => {
    const red = {
      trabajadores: 4,
      proceso: () => 2000,
      ruido: { desde: T - 40_000, hasta: T + 40_000, cada: 400, proceso: 2000 },
      rivales: [rival(-200, '101'), rival(50, '102'), rival(250, '201'), rival(900, '103')],
    };
    const e = await apertura({ ...PARA_FRENOS, red, envolverFetch: s429 });
    const est = await e.correr();
    const reloj = e.logs.find((l) => l.includes('reloj del Aulario')) || '';
    assert.ok(!/Aulario rápido \((?:[0-9]|[1-9][0-9]) ms\)/.test(reloj), reloj);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', reloj);
    assert.ok(mias(e.aul).some((r) => r.aula === '102'), JSON.stringify(mias(e.aul)));
  });

  test('F4 un cortafuegos rechaza (403) todo lo que se envía de T−10 s a T+45 s, sin alargarse: el freno no pasa de 20 s y coge la que queda al acabar', async () => {
    const W = 45_000;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      return (op.method || 'GET') !== 'GET' && t >= T - 10_000 && t < T + W ? respuesta(rv, 403, 30) : f(url, op);
    };
    const red = { trabajadores: 4, proceso: () => 150, rivales: [rival(W + 1000, '101'), rival(W + 4000, '102'), rival(W + 8000, '201'), rival(W + 15_000, '103')] };
    const e = await apertura({ ...PARA_FRENOS, red, envolverFetch });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', e.logs.filter((l) => /freno|403|\[volea\]/.test(l)).slice(0, 40).join('\n'));
  });

  test('F5 el día abre a T+150 s («aún no» con texto), sin limitador: el «no» a secas de la cabina ya cogida despierta la búsqueda y entra en la que queda', async () => {
    const L = 150_000;
    const red = { trabajadores: 4, proceso: () => 150, rivales: [rival(L + 50, '101'), rival(L + 400, '102'), rival(L + 2500, '201'), rival(L + 8000, '103')] };
    const e = await apertura({ ...PARA_FRENOS, red, st: { retrasoAperturaMs: L, antesDeAbrir: 'aviso' } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', e.logs.filter((l) => l.includes('[volea]')).slice(-30).join('\n'));
    const ok = reservasDe(e.aul).find((x) => x.r.startsWith('ok'));
    assert.ok(Date.parse(ok.cuando) < T + L + 8000, ok.cuando);
  });

  test('F6 la búsqueda de T−6 s recibe un 429 con Retry-After de 60 s y la 1.ª entra a su hora: la volea acaba enseguida, sin esperar a esa búsqueda', async () => {
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      if (cuerpo(op).accion === 'buscarDisponibilidad' && t > T - 7000 && t < T - 5000) return respuesta(rv, 429, 30, '', { 'retry-after': '60' });
      return f(url, op);
    };
    const e = await apertura({ ...PARA_FRENOS, red: { trabajadores: 4, proceso: () => 150 }, envolverFetch });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', lineasVolea(e));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', lineasVolea(e));
    const fin = est.aperturas.at(-1).fin;
    assert.ok(rel(fin) < 10_000, `la volea acabó a T+${rel(fin) / 1000} s\n${lineasVolea(e)}`);
  });

  test('F7 el reloj del Aulario va 1,2 s atrasado y un limitador delante (con la hora oficial) da un 429 a la 1.ª búsqueda: esa hora no estropea el reloj del Aulario, ni se queda vigilando', async () => {
    for (const [pauta, rivales, cabina] of [
      ['101@0 102@+150 201@+400 103@+900', [rival(0, '101'), rival(150, '102'), rival(400, '201'), rival(900, '103')], null],
      ['101@+80 102@+300', [rival(80, '101'), rival(300, '102')], 'Cabina 1'],
    ]) {
      let k = 0;
      let posts = 0;
      const envolverFetch = (f, rv) => (url, op = {}) => {
        if ((op.method || 'GET') !== 'GET') posts++;
        return cuerpo(op).accion === 'buscarDisponibilidad' && ++k === 1 ? respuesta(rv, 429, 30) : f(url, op);
      };
      const e = await apertura({ ...PARA_FRENOS, desfase: -1200, red: { trabajadores: 4, proceso: () => 150, rivales }, envolverFetch });
      const est = await e.correr();
      const reloj = e.logs.find((l) => l.includes('reloj del Aulario')) || '';
      const [, lo, hi] = reloj.match(/desfase entre (-?\d+) y (-?\d+) ms/) || [];
      assert.ok(Number(lo) <= -1200 && -1200 <= Number(hi), `${pauta}\n${reloj}`);
      assert.equal(est.solicitudes.aaa111.estado, 'reservada', `${pauta}\n${reloj}\n${lineasVolea(e)}`);
      if (cabina) assert.equal(est.solicitudes.aaa111.aula, cabina, `${pauta}\n${reloj}\n${lineasVolea(e)}`);
      assert.ok(posts <= 30, `${pauta}: ${posts} peticiones`);
    }
  });

  test('F8 el día abre 6,5 s antes, otro coge la 1.ª en ese momento y hay un limitador por página (más de 3 por segundo, 10 s de bloqueo): no pasa de ese ritmo y entra en la 2.ª', async () => {
    for (const m of [300, 800]) {
      const red = { trabajadores: 4, proceso: () => 150, rivales: [rival(-5850, '101'), rival(m, '102'), rival(m + 50, '103'), rival(m + 100, '201'), rival(m + 150, '101')] };
      const e = await apertura({ ...PARA_FRENOS, red, st: { maxDia: 3, retrasoAperturaMs: -6500 }, envolverFetch: evasivo() });
      const est = await e.correr();
      assert.equal(est.solicitudes.aaa111.estado, 'reservada', `multitud a T+${m} ms\n${lineasVolea(e)}`);
      assert.equal(est.solicitudes.aaa111.aula, 'Cabina 2', `multitud a T+${m} ms\n${lineasVolea(e)}`);
    }
  });

  test('F10 Aulario atascado (PHP 2 s) y reloj con mucha duda (el disparo principal sale a T+2,2 s): el ritmo de «lejos de la hora» no retrasa los previos de las 22:00', async () => {
    const red = { ida: 70, vuelta: 79, trabajadores: 8, getPorCola: true, dateAl: 'inicio', proceso: () => 2000, ruido: { desde: T - 30_000, hasta: T + 19_000, cada: 1000, proceso: 2000 }, rivales: [rival(0, '102'), rival(600, '101'), rival(2000, '201')] };
    const e = await apertura({ ...PARA_FRENOS, red, st: { antesDeAbrir: 'aviso' } });
    const est = await e.correr();
    const reloj = e.logs.find((l) => l.includes('reloj del Aulario')) || '';
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', `${reloj}\n${lineasVolea(e)}`);
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', `${reloj}\n${lineasVolea(e)}`);
  });

  test('F11 el día abre tarde y la vigilancia va con un solo carril: al abrir, no se salta la cabina que el otro carril tenía apartada', async () => {
    for (const [caso, L, antesDeAbrir, proc, dos, conS429] of [
      ['20 s tarde, «aún no» con texto, PHP 1,7 s, dos franjas', 20_000, 'aviso', 1700, true, false],
      ['60 s tarde, «no» a secas, un 429 a la 1.ª búsqueda, una franja', 60_000, 'no', 150, false, true],
    ]) {
      const sols = dos ? [sol(), sol({ id: 'bbb222', desde: '10:00', hasta: '12:00' })] : [sol()];
      const rivales = sols.flatMap((x) => [rival(L + 50, '101', { desde: x.desde, hasta: x.hasta }), rival(L + 300, '103', { desde: x.desde, hasta: x.hasta })]);
      let k = 0;
      const envolverFetch = conS429 ? (f, rv) => (url, op = {}) => (cuerpo(op).accion === 'buscarDisponibilidad' && ++k === 1 ? respuesta(rv, 429, 30) : f(url, op)) : null;
      const e = await apertura({ ...PARA_FRENOS, solicitudes: sols, red: { ida: 30, vuelta: 30, trabajadores: 6, proceso: () => proc, rivales }, st: { antesDeAbrir, retrasoAperturaMs: L }, envolverFetch });
      const est = await e.correr();
      for (const x of sols) assert.equal(est.solicitudes[x.id].aula, 'Cabina 2', `${caso} · ${x.id}\n${lineasVolea(e, 60)}`);
    }
  });

  test('F12 el día abre 1,5 s tarde («aún no» con texto) y un cortafuegos rechaza las búsquedas hasta T+30 s: la cabina que dice «no» se da por cogida y entra en la siguiente al momento', async () => {
    const L = 1500;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      return cuerpo(op).accion === 'buscarDisponibilidad' && t >= T - 10_000 && t < T + 30_000 ? respuesta(rv, 403, 30) : f(url, op);
    };
    const e = await apertura({ ...PARA_FRENOS, red: { ida: 30, vuelta: 30, trabajadores: 6, proceso: () => 150, rivales: [rival(L + 100, '101')] }, st: { antesDeAbrir: 'aviso', retrasoAperturaMs: L }, envolverFetch });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 2', lineasVolea(e, 60));
    const ok = reservasDe(e.aul).find((x) => x.r.startsWith('ok'));
    assert.ok(rel(ok.cuando) < 10_000, `entró a T+${rel(ok.cuando) / 1000} s`);
    const a101 = reservasDe(e.aul).filter((x) => x.aula === '101' && !x.r.startsWith('aun_no')).length;
    assert.ok(a101 <= 5, `disparos a la 101 ya cogida tras abrir: ${a101}`);
  });

  test('F13 el día abre 6,5 s antes, otro coge la 1.ª en ese momento, el Aulario va lento (PHP 1,55 s) y solo queda cupo para una: cambia a la 2.ª de la lista (la del otro carril), sin reservas de más', async () => {
    const ya = [0, 1].map((k) => ({ propia: true, id: String(8000 + k), aula: '201', fecha: FECHA, desde: `${String(9 + 2 * k).padStart(2, '0')}:00`, hasta: `${String(10 + 2 * k).padStart(2, '0')}:00` }));
    const red = { trabajadores: 8, proceso: () => 1550, rivales: [rival(-5850, '101'), rival(4000, '102'), rival(4050, '103'), rival(4100, '201')] };
    const e = await apertura({ ...PARA_FRENOS, red, st: { maxDia: 3, retrasoAperturaMs: -6500, reservas: ya } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', lineasVolea(e, 60));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 2', lineasVolea(e, 60));
    assert.equal(mias(e.aul).filter((r) => r.desde === '18:00').length, 1, JSON.stringify(mias(e.aul)));
  });

  test('F14 tres franjas el mismo día (cupo 3), la búsqueda de T−6 s da un 429 suelto y el día abre 0,3 s antes: el «atasco» por ese 429 no quita los previos a la 3.ª franja y entran las tres en la 1.ª', async () => {
    const H = [['10:00', '12:00'], ['14:00', '16:00'], ['18:00', '20:00']];
    const sols = H.map(([desde, hasta], k) => sol({ id: ['aaa111', 'bbb222', 'ccc333'][k], desde, hasta }));
    const rivales = H.flatMap(([desde, hasta], k) => [rival(5 * k, '101', { desde, hasta }), rival(30 + 5 * k, '102', { desde, hasta }), rival(700 + 5 * k, '201', { desde, hasta })]);
    const e = await apertura({ ...PARA_FRENOS, solicitudes: sols, red: { rivales }, st: { maxDia: 3, retrasoAperturaMs: -300 }, envolverFetch: s429 });
    const est = await e.correr();
    for (const x of sols) assert.equal(est.solicitudes[x.id].aula, 'Cabina 1', `${x.id}\n${lineasVolea(e, 60)}`);
  });

  test('F15 lo mismo con cupo 6 al día (cabe la 2.ª cabina de cada franja): los previos de las tres franjas van antes que la 2.ª cabina, entran las tres en la 1.ª y sin reservas de más', async () => {
    const H = [['10:00', '12:00'], ['14:00', '16:00'], ['18:00', '20:00']];
    const sols = H.map(([desde, hasta], k) => sol({ id: ['aaa111', 'bbb222', 'ccc333'][k], desde, hasta }));
    for (const [L, m] of [[-300, 0], [-1000, 50], [-8000, 0]]) {
      const rivales = H.flatMap(([desde, hasta], k) => [rival(m + 5 * k, '101', { desde, hasta }), rival(m + 30 + 5 * k, '102', { desde, hasta }), rival(m + 700 + 5 * k, '201', { desde, hasta })]);
      const e = await apertura({ ...PARA_FRENOS, solicitudes: sols, red: { rivales }, falso: { maxNumero: 6 }, st: { maxDia: 6, retrasoAperturaMs: L }, envolverFetch: s429 });
      const est = await e.correr();
      for (const x of sols) assert.equal(est.solicitudes[x.id].aula, 'Cabina 1', `abre ${L} ms · ${x.id}\n${lineasVolea(e, 60)}`);
      for (const [desde] of H) assert.equal(mias(e.aul).filter((r) => r.desde === desde).length, 1, `abre ${L} ms · ${desde}: ${JSON.stringify(mias(e.aul))}`);
    }
  });

  test('F9 la búsqueda enseña las cabinas antes de abrir, la reserva dice «no» a secas hasta su hora, dos franjas y un limitador por página: lo de antes de la hora no lo hace saltar y la 1.ª franja entra a su hora', async () => {
    // Búsqueda sin plazo (como V9); reservar antes de la hora: «no» a secas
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
    const DOS = [sol(), sol({ id: 'bbb222', desde: '10:00', hasta: '12:00' })];
    // Las de las 10:00 vuelan en el primer segundo y 1,5 s; las de las 18:00, más tarde (ahí no se mira el ritmo de las 22:00)
    const o10 = { desde: '10:00', hasta: '12:00' };
    const rivales = [rival(150, '101', o10), rival(400, '102', o10), rival(900, '201', o10), rival(1500, '103', o10), rival(40_000, '101'), rival(41_000, '102'), rival(42_000, '201'), rival(43_000, '103')];
    let antes403 = 0;
    const lim = evasivo();
    const envolverFetch = (f, rv) => {
      const g = lim(f, rv);
      return async (url, op = {}) => {
        const t = rv.ahora().getTime();
        const r = await g(url, op);
        if (r.status === 403 && t < T - 1000) antes403++;
        return r;
      };
    };
    const e = await apertura({ ...PARA_FRENOS, solicitudes: DOS, red: { trabajadores: 4, proceso: () => 150, rivales }, procesar: sinPlazo, st: { maxDia: 3 }, envolverFetch });
    const est = await e.correr();
    assert.equal(antes403, 0, lineasVolea(e, 60));
    assert.equal(est.solicitudes.bbb222.estado, 'reservada', lineasVolea(e, 60));
    assert.equal(est.solicitudes.bbb222.aula, 'Cabina 1', lineasVolea(e, 60));
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', lineasVolea(e, 60));
  });
});
