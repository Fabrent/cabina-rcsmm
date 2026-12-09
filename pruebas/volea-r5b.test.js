// volea, 5.ª tanda (b): entrar con solo el login lento y con el relevo de la lista de centros (hallazgos de la revisión
// final). Mismo banco que pruebas/volea-r5.test.js (tiempo, red y Aulario virtuales, sin sockets).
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
const FECHA = '2026-12-17';
const CATALOGO = [
  { codigo: '101', nombre: 'Cabina 1', servicios: 'Piano vertical' },
  { codigo: '102', nombre: 'Cabina 2', servicios: 'Piano vertical' },
  { codigo: '103', nombre: 'Cabina 3', servicios: 'Piano de cola' },
  { codigo: '201', nombre: 'Aula 20', servicios: 'Piano vertical, Atril' },
];
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false, maxReservasDia: 3 };
const PREVIO = { credenciales: { estado: 'ok' }, reglas: REGLAS, reservasActualizado: '2026-12-09T20:00:00Z', catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO } };
const sol = { id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera' };

async function pasada({ T, inicio, estado, falso, loginMs, envolverFetch = null }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-r5b-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify({}));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes: [sol], anular: [] }));
  await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  const rv = relojVirtual(inicio, { maxMs: 6 * 3600e3 });
  const aul = await aularioFalso({ ahora: rv.ahora, sinServidor: true, maxNumero: 3, ...falso });
  aul.st.maxDia = 3;
  const rival = (ms, aula) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00' });
  const proceso = (d, srv, f) => (f === 'login.php' && srv >= T - 150_000 && srv < T + 60_000 ? loginMs : 150);
  const net = redVirtual(rv, aul, { trabajadores: 60, proceso, rivales: [rival(700, '101'), rival(900, '102'), rival(20_000, '103'), rival(40_000, '201')] });
  const logs = [];
  const est = await rv.conducir(
    ejecutar({
      datos,
      evento: 'workflow_dispatch',
      usuario: 'lucia',
      contrasena: 'buena',
      ahora: rv.ahora,
      dormir: rv.dormir,
      cliente: new Aulario({ base: aul.base, fetchImpl: envolverFetch ? envolverFetch(net.fetch, rv) : net.fetch, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() }),
      notificar: async () => {},
      log: (...a) => logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
      volea: true,
    }),
  );
  const logins = aul.st.llamadas['login.php'] || aul.st.llamadas.login || 0;
  return { est, logs, aul, logins };
}

describe('volea: 5.ª tanda (b), entrar con solo el login lento y relevo de la lista de centros', () => {
  test('E12 la pasada de las 23:53 entra a T−42 s para la apertura de las 00:00 y solo el login tarda 35 s: no lo corta y reserva la 1.ª', async () => {
    const T = Date.parse('2026-12-09T23:00:00Z');
    const estado = { ...PREVIO, solicitudes: { aaa111: { estado: 'pendiente', motivo: 'fuera_de_plazo', intentos: 1 } } };
    const { est, logs } = await pasada({ T, inicio: new Date(T - 42_000).toISOString(), estado, falso: { adelantoMin: 0 }, loginMs: 35_000 });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', logs.join('\n'));
  });
  test('E13 GitHub arranca la pasada a T−50 s y solo el login tarda 45 s: no lo corta y reserva la 1.ª a su hora', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    const { est, logs } = await pasada({ T, inicio: new Date(T - 50_000).toISOString(), estado: PREVIO, falso: { adelantoMin: 120 }, loginMs: 45_000 });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', logs.join('\n'));
  });
  test('E14 entrar no contesta hasta T−10 s y la petición de relevo de selcentro recibe una página de error (200, no JSON): no da la pasada por perdida, entra después y reserva', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    const envolverFetch = (f, rv) => (url, op = {}) => {
      const t = rv.ahora().getTime();
      if (String(url).split('/').pop() !== 'selcentro.php') return f(url, op);
      if (t < T - 10_000) return new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));
      if (t < T - 5_000) return new Promise((ok) => rv.programar(40, () => ok({ ok: true, status: 200, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString() }), text: async () => '<html>Too many connections</html>' })));
      return f(url, op);
    };
    const { est, logs } = await pasada({ T, inicio: new Date(T - 117_000).toISOString(), estado: PREVIO, falso: { adelantoMin: 120 }, loginMs: 150, envolverFetch });
    assert.equal(est.ultimaEjecucion.resultado, 'ok', `${JSON.stringify(est.ultimaEjecucion)}\n${logs.join('\n')}`);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
  });
});
