// volea: el llenado con el reloj del Aulario adelantado o atrasado unos cientos de ms. La hora de la volea (la del
// Aulario en el reloj del bot) es T menos la mitad de la suma de los extremos del desfase estimado: si esa suma es
// impar, lleva ,5 ms. El temporizador de verdad del cliente (AbortSignal.timeout) solo admite esperas enteras: con
// una espera de 19999,5 ms lanza un RangeError antes de enviar nada. Aquí el temporizador valida igual que el de
// verdad (usa AbortSignal.timeout para eso) y espera con el reloj virtual. Mismo banco que
// pruebas/volea-llenado-aviso.test.js (tiempo, red y Aulario virtuales, sin sockets).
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
const DOS = [sol({ id: 'mmm111', desde: '10:00', hasta: '12:00' }), sol()];

async function carpeta() {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-llenado-esperas-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify({ avisos: { ntfy: 'cabina-prueba123' } }));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes: DOS, anular: [] }));
  await writeFile(path.join(datos, 'estado.json'), JSON.stringify(PREVIO));
  return datos;
}

/** La pasada de las 21:58 con el reloj del Aulario `desfase` ms por delante del del bot. `esperas`: las que pidió el
 *  cliente al temporizador; `rotas`: las que el temporizador de verdad no admite. */
async function apertura(desfase) {
  const rv = relojVirtual(new Date(T - 117_000).toISOString(), { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => new Date(rv.ahora().getTime() + desfase), adelantoMin: 120, sinServidor: true, maxNumero: 3 });
  Object.assign(aul.st, { maxDia: 3 });
  const net = redVirtual(rv, aul, { desfase });
  const datos = await carpeta();
  const e = { esperas: [], rotas: [], logs: [] };
  const temporizador = (ms) => {
    e.esperas.push(ms);
    try {
      AbortSignal.timeout(ms); // (solo para validar como el temporizador de verdad; espera el reloj virtual)
    } catch (err) {
      e.rotas.push(ms);
      throw err;
    }
    return rv.temporizador(ms);
  };
  const cli = new Aulario({ base: aul.base, fetchImpl: net.fetch, dormir: rv.dormir, temporizador, ahoraMs: () => rv.ahora().getTime() });
  e.estado = await rv.conducir(
    ejecutar({
      datos,
      evento: 'schedule',
      usuario: 'lucia',
      contrasena: 'buena',
      ahora: rv.ahora,
      dormir: rv.dormir,
      cliente: cli,
      notificar: async () => {},
      log: (...a) => e.logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
      volea: true,
    }),
  );
  return e;
}

const llenadoDe = (est) => est.aperturas?.at(-1)?.llenado || [];
const traza = (e) => `${JSON.stringify(llenadoDe(e.estado))}\nrotas: ${e.rotas.join(', ')}\n${e.logs.filter((l) => /\[volea\] (reloj|llenado|fin)/.test(l)).join('\n')}`;

describe('volea: el llenado pide esperas enteras al temporizador', () => {
  test('E1 con el Aulario 777 ms por delante (desfase estimado de suma impar: la hora de la volea lleva ,5), las búsquedas del llenado salen y cuentan', async () => {
    const e = await apertura(777);
    const d = e.estado.aulario?.desfase;
    // (la escena es la que se quiere: el desfase estimado da una hora de volea con medio milisegundo)
    assert.ok(d && Math.abs(d.lo + d.hi) % 2 === 1 && d.hi - d.lo <= 500, `desfase estimado: ${JSON.stringify(d)}`);
    assert.deepEqual(e.rotas, [], traza(e));
    const ll = llenadoDe(e.estado);
    assert.deepEqual(
      ll.map((p) => [p.t, p.franja]),
      [60, 120, 180].flatMap((t) => [
        [t, '10:00–12:00'],
        [t, '18:00–20:00'],
      ]),
      traza(e),
    );
    for (const p of ll) assert.ok(Number.isInteger(p.libres) && p.de === 4 && !p.r, traza(e));
    assert.ok(e.esperas.every((ms) => Number.isInteger(ms)), traza(e));
  });

  test('E2 con el Aulario en hora (suma par), lo mismo que antes: seis puntos con libres y ninguna espera con decimales', async () => {
    const e = await apertura(0);
    const d = e.estado.aulario?.desfase;
    assert.ok(d && (d.lo + d.hi) % 2 === 0, `desfase estimado: ${JSON.stringify(d)}`);
    assert.deepEqual(e.rotas, [], traza(e));
    const ll = llenadoDe(e.estado);
    assert.equal(ll.length, 6, traza(e));
    for (const p of ll) assert.ok(Number.isInteger(p.libres) && p.de === 4 && !p.r, traza(e));
  });
});
