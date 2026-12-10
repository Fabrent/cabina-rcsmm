// volea: con el aviso lento (ntfy que no contesta: avisar() espera como mucho 10 s), la hora de fin que se guarda
// (ultimaEjecucion.fin y actualizado) es la de cuando acabó el llenado, la misma que con el aviso al momento: no la de
// cuando acabó el aviso. Mismo banco que pruebas/volea-llenado-aviso.test.js (tiempo, red y Aulario virtuales, sin sockets).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario, aFechaAulario } from '../bot/aulario.js';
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
const MANANA = sol({ id: 'mmm111', desde: '10:00', hasta: '12:00' });
const DOS = [MANANA, sol()];
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-llenado-aviso-lento-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

const cuerpo = (op) => {
  try {
    return op?.body ? JSON.parse(op.body) : {};
  } catch {
    return {};
  }
};

/** `busq`: cada búsqueda que sale del bot ({ t: ms desde T, fecha, desde }); `avisoEn`: cuándo
 *  salió el aviso (ms desde T); `cli`: el cliente del Aulario. `alPrincipio(e)`: antes de correr (p. ej. programar algo). */
async function apertura({ notificar = null, inicio = new Date(T - 117_000).toISOString(), solicitudes = DOS, estado = PREVIO, perfil = AVISOS, falso = {}, st = {}, red = {}, volea = true, procesar = null, envolverFetch = null, alPrincipio = null } = {}) {
  const rv = relojVirtual(inicio, { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3, ...falso });
  Object.assign(aul.st, { maxDia: 3, ...st });
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const net = redVirtual(rv, aul, red);
  const dir = await carpeta({ perfil, solicitudes, estado });
  const e = { rv, aul, datos: dir, avisos: [], logs: [], busq: [], avisoEn: null };
  const f0 = envolverFetch ? envolverFetch(net.fetch, rv, aul) : net.fetch;
  const f = (url, op = {}) => {
    const d = cuerpo(op);
    if (d.accion === 'buscarDisponibilidad') e.busq.push({ t: rv.ahora().getTime() - T, fecha: d.datetimepicker1, desde: d.datetimepicker2 });
    return f0(url, op);
  };
  e.cli = new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() });
  e.correr = () => {
    alPrincipio?.(e);
    return rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'workflow_dispatch',
        usuario: 'lucia',
        contrasena: 'buena',
        ahora: rv.ahora,
        dormir: rv.dormir,
        cliente: e.cli,
        notificar: async (tema, m) => {
          e.avisos.push(...m);
          e.avisoEn = rv.ahora().getTime() - T;
          if (notificar) await notificar(e, m);
        },
        log: (...a) => e.logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
        volea,
      }),
    );
  };
  return e;
}

const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
const finDe = (est) => Date.parse(est.ultimaEjecucion.fin) - T;
const llenadoDe = (est) => est.aperturas?.at(-1)?.llenado;
const traza = (e, est) => `${JSON.stringify(llenadoDe(est))}\n${JSON.stringify(est.solicitudes)}\n${e.logs.join('\n')}`;
const colgar = (op) => new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));
/** Las búsquedas (todas, o las que cumplan `cuales`) no contestan nunca: cada una espera hasta que el bot se rinde. */
const busquedasColgadas =
  (cuales = () => true) =>
  (f) =>
  (url, op = {}) => {
    const d = cuerpo(op);
    return d.accion === 'buscarDisponibilidad' && cuales(d) ? colgar(op) : f(url, op);
  };
/** Días ya abiertos (otra fecha) que la pasada intenta tras la apertura: con sus búsquedas colgadas, ~63 s cada uno. */
const otrosDias = (n) => Array.from({ length: n }, (_, i) => sol({ id: `otr${i}00`, fecha: `2026-12-1${i + 1}`, desde: '16:00', hasta: '17:00' }));
const deOtroDia = (d) => d.datetimepicker1 !== aFechaAulario(FECHA);
/** Otros que cogen cabinas después. */
const RIVALES = { rivales: [rival(90_000, '103'), rival(150_000, '201'), rival(100_000, '102', { desde: '10:00', hasta: '12:00' })] };

const enDisco = async (e) => JSON.parse(await readFile(path.join(e.datos, 'estado.json'), 'utf8'));

describe('volea: un aviso lento no cambia la hora de fin guardada', () => {
  const LENTO = 10_000; // lo más que espera avisar() (AbortSignal.timeout)
  const ESCENAS = [
    ['la pasada acaba pasado T+180 s (tres días más, con sus búsquedas colgadas)', { solicitudes: [...DOS, ...otrosDias(3)], envolverFetch: busquedasColgadas(deOtroDia) }],
    ['la pasada acaba antes de T+180 s (dos días más): el llenado sigue tras el aviso', { solicitudes: [...DOS, ...otrosDias(2)], envolverFetch: busquedasColgadas(deOtroDia) }],
    ['otros cogen cabinas después (la pasada acaba enseguida)', { red: RIVALES }],
  ];
  for (const [i, [nombre, sc]] of ESCENAS.entries()) {
    test(`S${i + 1} ${nombre}: aviso, llenado y hora de fin guardada, los mismos con el aviso al momento que tardando 10 s`, async () => {
      const rapido = await apertura(sc);
      const estR = await rapido.correr();
      const lento = await apertura({ ...sc, notificar: (e) => e.rv.dormir(LENTO) });
      const estL = await lento.correr();
      assert.ok(rapido.avisoEn != null && lento.avisoEn != null, 'sin aviso');
      assert.equal(lento.avisoEn, rapido.avisoEn);
      assert.deepEqual(estL.solicitudes, estR.solicitudes);
      assert.deepEqual(llenadoDe(estL), llenadoDe(estR), traza(lento, estL));
      assert.equal(finDe(estL), finDe(estR), `fin guardado T+${finDe(estL) / 1000} s con el aviso lento y T+${finDe(estR) / 1000} s al momento (aviso a T+${rapido.avisoEn / 1000} s)`);
      assert.equal(estL.actualizado, estR.actualizado);
      assert.deepEqual(await enDisco(lento), JSON.parse(JSON.stringify(estL)));
    });
  }
});
