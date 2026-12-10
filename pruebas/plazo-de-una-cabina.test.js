// Textos de plazo de una sola cabina (no del día) y el texto del plazo que guarda la volea: casos que «anticipación»
// como plazo toca de lado. Mismo banco que pruebas/volea-r6.test.js (tiempo, red y Aulario virtuales, sin sockets).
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
const TEXTO_REAL = 'El tiempo máximo de anticipación para las reservas es de 7 días';

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-rev-clasif-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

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
const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar');
const traza = (e, est) => `${JSON.stringify(est.solicitudes)}\n${JSON.stringify(est.aulario)}\n${JSON.stringify(mias(e.aul))}\n${JSON.stringify(reservasDe(e.aul))}\n${e.logs.join('\n')}`;

describe('textos de plazo: de una cabina o del día', () => {
  // Un texto de plazo propio de una cabina (no del día): las demás sí se pueden reservar
  for (const [nombre, texto] of [
    ['antelación', 'Esta cabina solo se puede reservar con 2 días de antelación'],
    ['anticipación', 'El tiempo máximo de anticipación para reservar esta cabina es de 2 días'],
  ]) {
    test(`C1 (${nombre}) camino de siempre, día ya abierto: un «no» con texto de plazo de UNA cabina no impide probar la siguiente libre`, async () => {
      const e = await apertura({ inicio: new Date(T + 6 * 60_000).toISOString(), volea: false, st: { restringidas: new Map([['101', texto]]) } });
      const est = await e.correr();
      const s = est.solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', traza(e, est));
      assert.equal(s.aula, 'Cabina 2', traza(e, est));
    });
  }

  test('C2 camino de siempre en la apertura (22:00, sin volea): la 1.ª dice un plazo propio y la 2.ª está libre → la 2.ª enseguida', async () => {
    const e = await apertura({ volea: false, st: { restringidas: new Map([['101', 'Esta cabina solo se puede reservar con 2 días de antelación']]) } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 2', traza(e, est));
    const ok = reservasDe(e.aul).find((x) => x.r === 'ok');
    assert.ok(ok && Date.parse(ok.cuando) - T < 5_000, `la 2.ª a T+${ok && Date.parse(ok.cuando) - T} ms`);
  });

  // El texto del plazo que la volea ya apuntó (estado.aulario.textoPlazo) es el del día: con él, a esperar sin gastar otra
  // reserva en la siguiente cabina; otro texto de plazo, aunque haya uno apuntado, deja probar la siguiente
  const APUNTADO = { ...PREVIO, aulario: { textoPlazo: { texto: TEXTO_REAL, visto: '2026-12-08T21:00:05.000Z' } } };
  test('C4 camino de siempre, día ya abierto: la 1.ª dice el texto del plazo ya apuntado → a esperar, sin probar la 2.ª', async () => {
    const e = await apertura({ inicio: new Date(T + 6 * 60_000).toISOString(), volea: false, estado: APUNTADO, st: { restringidas: new Map([['101', TEXTO_REAL]]) } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'esperando', traza(e, est));
    assert.equal(s.motivo, 'fuera_de_plazo', traza(e, est));
    assert.ok(reservasDe(e.aul).length >= 1 && reservasDe(e.aul).every((x) => x.aula === '101'), traza(e, est));
  });

  test('C5 camino de siempre, día ya abierto: con el del plazo apuntado, otro texto de plazo de UNA cabina deja probar la siguiente', async () => {
    const e = await apertura({ inicio: new Date(T + 6 * 60_000).toISOString(), volea: false, estado: APUNTADO, st: { restringidas: new Map([['101', 'Esta cabina solo se puede reservar con 2 días de antelación']]) } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 2', traza(e, est));
  });

  test('D1 la búsqueda de antes dice otra cosa con el día cerrado y las reservas el texto del plazo: queda guardado el del plazo (el que el registro corta)', async () => {
    const OTRO = 'No hay aulas disponibles para la fecha seleccionada';
    const procesar = (orig) => (fichero, d) => {
      const out = orig(fichero, d);
      if (d.accion === 'buscarDisponibilidad' && out?.avisoEstado === TEXTO_REAL) return { ...out, avisoEstado: OTRO };
      return out;
    };
    const e = await apertura({ falso: { avisoNoAbierto: TEXTO_REAL }, st: { antesDeAbrir: 'aviso', retrasoAperturaMs: 2_000 }, procesar, red: { rivales: [] } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    assert.ok(reservasDe(e.aul).some((x) => x.r === 'aun_no'), 'alguna reserva dijo el texto del plazo');
    assert.equal(est.aulario?.textoPlazo?.texto, TEXTO_REAL, traza(e, est));
  });
});
