// volea: cómo se llenan las cabinas, lo que queda apuntado. El registro dice lo mismo que estado.aperturas[…].llenado
// (también cuando una búsqueda de la prórroga contesta justo antes de un momento: ese minuto ya está, no se vuelve a
// buscar) y «de» no cambia a mitad de la serie porque la pasada actualice el catálogo. Mismo banco que
// pruebas/volea-llenado.test.js (tiempo, red y Aulario virtuales, sin sockets).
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

async function carpeta({ perfil = {}, solicitudes = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-llenado-datos-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular: [] }));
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

/** Como en volea-llenado.test.js. `busq`: cada búsqueda que sale del bot ({ t: ms desde T, fecha, desde }). */
async function apertura({ solicitudes = DOS, estado = PREVIO, red = {}, envolverFetch = null } = {}) {
  const rv = relojVirtual(new Date(T - 117_000).toISOString(), { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3 });
  Object.assign(aul.st, { maxDia: 3 });
  const net = redVirtual(rv, aul, red);
  const dir = await carpeta({ perfil: { avisos: { ntfy: 'cabina-prueba123' } }, solicitudes, estado });
  const e = { rv, aul, logs: [], busq: [] };
  const f0 = envolverFetch ? envolverFetch(net.fetch) : net.fetch;
  const f = (url, op = {}) => {
    const d = cuerpo(op);
    if (d.accion === 'buscarDisponibilidad') e.busq.push({ t: rv.ahora().getTime() - T, fecha: d.datetimepicker1, desde: d.datetimepicker2 });
    return f0(url, op);
  };
  const cli = new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() });
  e.correr = () =>
    rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'workflow_dispatch',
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

const rival = (ms, aula) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00' });
const llenadoDe = (est) => est.aperturas?.at(-1)?.llenado || [];
const traza = (e, est) => `${JSON.stringify(llenadoDe(est))}\n${e.logs.filter((l) => l.includes('[volea] llenado')).join('\n')}`;
/** Lo que dicen las líneas «[volea] llenado T+m s · …» de cada momento (no las de la prórroga): { t, franja }. */
const dichos = (e) =>
  e.logs.flatMap((l) => {
    const m = /\[volea\] llenado T\+(\d+) s · (.*)$/.exec(l);
    return m ? m[2].split(' · ').map((x) => ({ t: Number(m[1]), franja: x.split(': ')[0] })) : [];
  });

describe('volea: cómo se llenan las cabinas, lo que queda apuntado', () => {
  test('D1 una búsqueda de la ráfaga que contesta justo antes de T+180 s ya apunta ese minuto: el momento no vuelve a buscar esa franja y el registro dice lo mismo que el estado', async () => {
    // Todas cogidas al abrir y las búsquedas tardan 42 s: la última de la ráfaga sale a T+137,8 s y contesta a T+179,8 s
    // (t: 180 para 18:00–20:00); al momento de T+180 s solo le queda 10:00–12:00
    const e = await apertura({ red: { rivales: ['101', '102', '103', '201'].map((a, i) => rival(5 + i, a)), proceso: (d) => (d.accion === 'buscarDisponibilidad' ? 42_000 : 150) } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'sin_hueco', traza(e, est));
    const ll = llenadoDe(est);
    assert.ok(ll.some((p) => p.origen && p.t === 180 && p.franja === '18:00–20:00'), traza(e, est));
    // Lo que el registro da por medido en cada momento está apuntado (y al revés)
    const propios = ll.filter((p) => !p.origen).map((p) => ({ t: p.t, franja: p.franja }));
    assert.deepEqual(dichos(e), propios, traza(e, est));
    // Sin peticiones de más: desde T+180 s, ninguna búsqueda de 18:00–20:00
    assert.deepEqual(e.busq.filter((b) => b.t >= 180_000 && b.desde === '18:00'), [], traza(e, est));
    // Uno por franja y minuto
    const minutos = ll.map((p) => `${p.franja}@${Math.floor(p.t / 60)}`);
    assert.equal(new Set(minutos).size, minutos.length, traza(e, est));
  });

  test('D2 «de» es el mismo en toda la serie aunque la pasada actualice el catálogo antes del último momento (sin cambiar el Aulario)', async () => {
    // El catálogo guardado no trae la 201 y todas las de la tarde se cogen al abrir: la ráfaga de después apunta lo que
    // ven sus búsquedas (la 201 no cuenta) y, al acabar, la pasada añade la 201 al catálogo, antes del momento de T+180 s
    const sin201 = { ...PREVIO, catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO.filter((a) => a.codigo !== '201') } };
    const e = await apertura({ estado: sin201, red: { rivales: ['101', '102', '103', '201'].map((a, i) => rival(5 + i, a)) } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'sin_hueco', traza(e, est));
    assert.ok(est.catalogo.aulas.some((a) => a.codigo === '201'), 'la pasada sí actualizó el catálogo');
    const ll = llenadoDe(est).filter((p) => p.r == null);
    // (de la ráfaga, con el catálogo de antes, y del momento de T+180 s, con la pasada ya acabada)
    assert.ok(ll.some((p) => p.origen) && ll.some((p) => !p.origen && p.t === 180), traza(e, est));
    assert.deepEqual([...new Set(ll.map((p) => p.de))], [3], traza(e, est));
  });
});
