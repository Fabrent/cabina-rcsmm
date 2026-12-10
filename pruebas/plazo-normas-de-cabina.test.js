// Textos de plazo que son normas de UNA cabina, no del día: el camino de siempre prueba hasta 3 cabinas, y dos normas
// distintas delante, o la norma de una cabina apuntada por la volea como «texto del plazo», no le hacen dejar de probar la
// libre que viene detrás. Solo es «el plazo del día» el mismo texto en dos cabinas, el que dijo la búsqueda o el que la
// volea apuntó sin que fuese de una sola cabina. Mismo banco que pruebas/plazo-de-una-cabina.test.js (tiempo, red y
// Aulario virtuales, sin sockets).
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
const PREVIO = { credenciales: { estado: 'ok' }, reglas: REGLAS, reservasActualizado: '2026-12-09T20:00:00Z', catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO } };
const sol = (o = {}) => ({ id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera', ...o });
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };
const NORMA = 'Esta cabina solo se puede reservar con 2 días de antelación';

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-normas-de-cabina-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

/** Una pasada que empieza en `inicio` sobre la carpeta `datos` (la crea si no se da). `rivalesAntes`: reservas de otras
 *  personas que ya están al empezar. */
async function pasada({ inicio = new Date(T - 117_000).toISOString(), datos = null, solicitudes = [sol()], estado = PREVIO, st = {}, red = {}, volea = true, rivalesAntes = [] } = {}) {
  const rv = relojVirtual(inicio, { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3 });
  Object.assign(aul.st, { maxDia: 3, ...st });
  for (const r of rivalesAntes) aul.st.reservas.push({ propia: false, id: String(aul.st.siguienteId++), ...r });
  const net = redVirtual(rv, aul, red);
  const dir = datos || (await carpeta({ perfil: AVISOS, solicitudes, estado }));
  const e = { rv, aul, datos: dir, avisos: [], logs: [] };
  e.correr = () =>
    rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'workflow_dispatch',
        usuario: 'lucia',
        contrasena: 'buena',
        ahora: rv.ahora,
        dormir: rv.dormir,
        cliente: new Aulario({ base: aul.base, fetchImpl: net.fetch, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() }),
        notificar: async (tema, m) => e.avisos.push(...m),
        log: (...a) => e.logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
        volea,
      }),
    );
  return e;
}

const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar');
const traza = (e, est) => `${JSON.stringify(est.solicitudes)}\n${JSON.stringify(est.aulario)}\n${JSON.stringify(reservasDe(e.aul))}\n${e.logs.join('\n')}`;
const YA_ABIERTO = new Date(T + 6 * 60_000).toISOString(); // (sin volea: el día ya abrió hace rato)

describe('normas de plazo de una cabina en el camino de siempre', () => {
  test('K1 día ya abierto: las DOS cabinas elegidas tienen cada una su norma de plazo (textos distintos) → se prueba la 3.ª, libre, y entra', async () => {
    const restringidas = new Map([
      ['101', NORMA],
      ['102', 'Esta cabina solo se puede reservar con 3 días de antelación'],
    ]);
    const e = await pasada({ inicio: YA_ABIERTO, volea: false, st: { restringidas } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Aula 20', traza(e, est));
  });

  test('K2 día ya abierto: la norma de una cabina que la volea apuntó como de una sola cabina (delDia: false) no impide probar la siguiente', async () => {
    const estado = { ...PREVIO, aulario: { textoPlazo: { texto: NORMA, visto: '2026-12-08T21:00:00.000Z', delDia: false } } };
    const e = await pasada({ inicio: YA_ABIERTO, volea: false, estado, st: { restringidas: new Map([['101', NORMA]]) } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 2', traza(e, est));
  });

  test('K3 en la apertura (sin volea), dos cabinas dicen el plazo del día y luego abre: la norma propia de la 1.ª no frena a la 2.ª, libre', async () => {
    // La búsqueda ya enseña cabinas a las 22:00, pero hasta T+40 s toda reserva dice el texto del plazo del día (X); desde
    // entonces la 101 dice su norma (Y) y las demás reservan. La prórroga entra en la 102 enseguida, sin esperar a las 00:00
    // porque «ese día ya dijo un texto de plazo»
    const X = 'Todavía no se puede reservar con tanta antelación';
    const ABRE = T + 40_000;
    const e = await pasada({ volea: false, red: { rivales: [] } });
    const ahora = () => e.rv.ahora().getTime();
    const orig = e.aul.procesar;
    e.aul.procesar = (fichero, d) => {
      if (d.accion === 'reservarDisponibilidad' && (ahora() < ABRE || d.Codigo_Aula === '101')) {
        e.aul.st.registro.push({ cuando: e.rv.ahora().toISOString(), accion: 'reservar', aula: d.Codigo_Aula, r: ahora() < ABRE ? 'plazo-dia' : 'norma' });
        return { PasswordOK: { Clave: 4242 }, sigue_disponible: false, avisoEstado: ahora() < ABRE ? X : NORMA };
      }
      return orig(fichero, d);
    };
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 2', traza(e, est));
    const ok = reservasDe(e.aul).find((x) => x.r === 'ok');
    assert.ok(ok && Date.parse(ok.cuando) - ABRE < 60_000, `la 102 a T+${ok && Date.parse(ok.cuando) - T} ms`);
  });
});

describe('la norma de una cabina en la volea', () => {
  test('K4 la cabina preferida tiene su norma: la volea entra en la 2.ª, y esa norma no queda como el plazo del día para las pasadas siguientes', async () => {
    const datos = await carpeta({ perfil: AVISOS, solicitudes: [sol()], estado: PREVIO });
    // (como el 09-12: la búsqueda de antes de la hora no contesta; el primer texto de plazo es el de una reserva)
    const p1 = await pasada({ datos, st: { restringidas: new Map([['101', NORMA]]), caidoHasta: new Date(T + 1_000).toISOString() } });
    const est1 = await p1.correr();
    assert.equal(est1.solicitudes.aaa111.estado, 'reservada', traza(p1, est1));
    assert.equal(est1.solicitudes.aaa111.aula, 'Cabina 2', traza(p1, est1));
    // Pasada siguiente, otro día ya abierto: la 102 ya cogida por otra persona, la 101 con su norma y la 201 libre
    const FECHA2 = '2026-12-16';
    await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes: [sol(), sol({ id: 'bbb222', fecha: FECHA2 })], anular: [] }));
    const p2 = await pasada({
      inicio: new Date(T + 30 * 60_000).toISOString(),
      datos,
      volea: false,
      st: { restringidas: new Map([['101', NORMA]]) },
      rivalesAntes: [{ aula: '102', fecha: FECHA2, desde: '18:00', hasta: '20:00' }, ...p1.aul.st.reservas.filter((r) => r.propia)],
    });
    const est2 = await p2.correr();
    const s = est2.solicitudes.bbb222;
    assert.equal(s.estado, 'reservada', `${traza(p2, est2)}\n--- pasada 1:\n${traza(p1, est1)}`);
    assert.equal(s.aula, 'Aula 20', traza(p2, est2));
  });
});
