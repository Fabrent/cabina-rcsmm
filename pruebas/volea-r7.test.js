// volea, 7.ª tanda (el final de la volea): con las búsquedas colgadas como el 09-12, (X1) el día que abre unos
// segundos tarde no deja al centinela clavado en una cabina ya cogida hasta que conteste una búsqueda; con la lista
// atascada, (X2) la de más se anula igual, y (X3) la lista del final, que ya no espera a la búsqueda colgada, no pierde
// su sitio en la cola: anula la de más en cuanto el Aulario contesta, no 15 s después. Mismo banco que
// pruebas/volea-r6.test.js (tiempo, red y Aulario virtuales, sin sockets).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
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
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false, maxReservasDia: 3 };
const PREVIO = {
  credenciales: { estado: 'ok' },
  reglas: REGLAS,
  reservasActualizado: '2026-12-09T20:00:00Z',
  catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO },
};
const sol = (o = {}) => ({ id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera', ...o });
const MANANA = sol({ id: 'mmm111', desde: '10:00', hasta: '12:00' });
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };
// El texto de esta noche (el registro lo cortó a 60 caracteres: «… es de 7 …»; lo más probable, «días»)
const TEXTO_REAL = 'El tiempo máximo de anticipación para las reservas es de 7 días';

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-r7-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

/** Como en volea-r5.test.js. `envios`: instante (reloj local) de cada reserva que sale del bot. */
async function apertura({ inicio = new Date(T - 117_000).toISOString(), solicitudes = [sol()], estado = PREVIO, perfil = AVISOS, falso = {}, st = {}, red = {}, volea = true, procesar = null, envolverFetch = null, desfase = 0 } = {}) {
  const rv = relojVirtual(inicio, { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => new Date(rv.ahora().getTime() + desfase), adelantoMin: 120, sinServidor: true, maxNumero: 3, ...falso });
  Object.assign(aul.st, { maxDia: 3, ...st });
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const net = redVirtual(rv, aul, { desfase, ...red });
  const dir = await carpeta({ perfil, solicitudes, estado });
  const avisos = [];
  const logs = [];
  const envios = [];
  const f0 = envolverFetch ? envolverFetch(net.fetch, rv, aul) : net.fetch;
  const f = (url, op = {}) => {
    if (cuerpo(op).accion === 'reservarDisponibilidad') envios.push(rv.ahora().getTime());
    return f0(url, op);
  };
  const correr = (extra = {}) =>
    rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'workflow_dispatch',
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
  return { rv, aul, net, datos: dir, avisos, logs, envios, correr };
}

const cuerpo = (op) => {
  try {
    return op?.body ? JSON.parse(op.body) : {};
  } catch {
    return {};
  }
};
const mias = (aul) => aul.st.reservas.filter((r) => r.propia);
const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar');
const rel = (iso) => Date.parse(iso) - T;
const traza = (e, est) => `${JSON.stringify(est.solicitudes)}\n${JSON.stringify(est.aulario)}\n${JSON.stringify(est.anuladas)}\n${JSON.stringify(mias(e.aul))}\n${JSON.stringify(e.avisos)}\n${e.logs.join('\n')}`;
/** Las búsquedas no contestan nunca (como esta noche: la de antes, 5 s sin nada; la de después, 45 s): cada una espera
 *  hasta que el bot se rinde. */
const busquedasColgadas = (f) => (url, op = {}) => {
  if (cuerpo(op).accion !== 'buscarDisponibilidad') return f(url, op);
  return new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));
};

/** La lista de reservas (gestionpre.php sin acción) atascada: la que sale entre T y `hasta` espera en la cola hasta
 *  `hasta` y solo entonces se atiende (como la cola de un PHP saturado: la que llega antes sale antes). */
const listaAtascada = (hasta) => (f, rv) => (url, op = {}) => {
  const t = rv.ahora().getTime();
  if (!String(url).endsWith('gestionpre.php') || cuerpo(op).accion || t < T || t >= hasta) return f(url, op);
  return new Promise((ok, ko) => {
    if (op.signal?.aborted) return ko(op.signal.reason);
    let fuera = false;
    op.signal?.addEventListener('abort', () => ((fuera = true), ko(op.signal.reason)), { once: true });
    rv.programar(hasta - t, () => (fuera ? null : f(url, op).then(ok, ko)));
  });
};

describe('volea, 7.ª tanda: el final de la volea con las búsquedas colgadas', () => {
  test('X1 búsquedas colgadas, el día abre 4 s tarde con el texto de esta noche y otra persona coge la 1.ª al abrir: el centinela no se queda en ella, coge la 2.ª en segundos', async () => {
    const e = await apertura({
      falso: { avisoNoAbierto: TEXTO_REAL },
      st: { antesDeAbrir: 'aviso', retrasoAperturaMs: 4_000 },
      envolverFetch: busquedasColgadas,
      red: { rivales: [rival(4_000, '101'), rival(30_000, '103'), rival(30_000, '201')] },
    });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 2', traza(e, est));
    const ok = reservasDe(e.aul).find((x) => x.r.startsWith('ok'));
    assert.ok(ok && rel(ok.cuando) < 15_000, `la 2.ª entró a T+${ok ? rel(ok.cuando) : '—'} ms\n${traza(e, est)}`);
    assert.ok(!reservasDe(e.aul).some((x) => x.r.startsWith('ok') && rel(x.cuando) < 4_000), 'nada entra antes de que abra');
  });

  test('X2 las dos franjas resueltas en el primer segundo, la búsqueda colgada y la lista de reservas atascada casi 4 min: la de más se anula en esta pasada (como cuando la volea esperaba a la búsqueda)', async () => {
    const e = await apertura({ solicitudes: [MANANA, sol()], envolverFetch: (f, rv) => listaAtascada(T + 225_000)(busquedasColgadas(f), rv), red: { rivales: [] } });
    const est = await e.correr();
    for (const id of ['mmm111', 'aaa111']) assert.equal(est.solicitudes[id].estado, 'reservada', traza(e, est));
    assert.equal(mias(e.aul).length, 2, `la de más sigue en el Aulario\n${traza(e, est)}`);
    const dup = est.anuladas.filter((a) => a.motivo === 'duplicada');
    assert.equal(dup.length, 1, traza(e, est));
    assert.ok(rel(dup[0].cuando) < 240_000, `la de más se anuló a T+${rel(dup[0].cuando)} ms`);
  });

  test('X3 con la búsqueda colgada y la lista atascada algo más de 60 s, la lista del final no se corta antes que la de cuando la volea esperaba a la búsqueda: la de más se anula al desatascarse, no 15 s después', async () => {
    for (const hasta of [62_000, 75_000]) {
      const e = await apertura({ solicitudes: [MANANA, sol()], envolverFetch: (f, rv) => listaAtascada(T + hasta)(busquedasColgadas(f), rv), red: { rivales: [] } });
      const est = await e.correr();
      const dup = est.anuladas.filter((a) => a.motivo === 'duplicada');
      assert.equal(dup.length, 1, traza(e, est));
      assert.ok(rel(dup[0].cuando) < hasta + 2_000, `atascada hasta T+${hasta} ms: la de más se anuló a T+${rel(dup[0].cuando)} ms\n${traza(e, est)}`);
    }
  });
});
