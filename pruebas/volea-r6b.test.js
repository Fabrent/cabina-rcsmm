// volea, 6.ª tanda (b): «aceptó antes de su hora» con el texto del plazo. Lo apunta un «sí» con el texto y un Date de
// antes de T (el 09-12: T−1 s, 383 ms) con cualquier espera y el texto entero, cortado o con entidades HTML; y también
// uno con Date del mismo segundo de T (si el Aulario pone Date al acabar, una atendida justo antes de T que acaba ya
// pasada T trae el texto y «T+0 s»). Sin Date, o con Date de T+1 s o después, no. Mismo banco que pruebas/volea-r6.test.js.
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

const T = Date.parse('2026-12-09T21:00:00Z');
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
const TEXTO_REAL = 'El tiempo máximo de anticipación para las reservas es de 7 días';

async function carpeta({ solicitudes = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-rev-acepta-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify({ avisos: { ntfy: 'cabina-prueba123' } }));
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
async function apertura({ estado = PREVIO, falso = {}, st = {}, red = {}, procesar = null, envolverFetch = null, desfase = 0 } = {}) {
  const rv = relojVirtual(new Date(T - 117_000).toISOString(), { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => new Date(rv.ahora().getTime() + desfase), adelantoMin: 120, sinServidor: true, maxNumero: 3, ...falso });
  Object.assign(aul.st, { maxDia: 3, ...st });
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const traza = [];
  const net = redVirtual(rv, aul, { desfase, traza, ...red });
  const dir = await carpeta({ solicitudes: [sol()], estado });
  const logs = [];
  const f = envolverFetch ? envolverFetch(net.fetch, rv, aul) : net.fetch;
  const est = await rv.conducir(
    ejecutar({
      datos: dir,
      evento: 'workflow_dispatch',
      usuario: 'lucia',
      contrasena: 'buena',
      ahora: rv.ahora,
      dormir: rv.dormir,
      cliente: new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() }),
      notificar: async () => {},
      log: (...a) => logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
      volea: true,
    }),
  );
  const okAntes = aul.st.registro.filter((x) => x.accion === 'reservar' && x.r.startsWith('ok') && Date.parse(x.cuando) < T);
  const reservas = traza.filter((x) => x.q === 'reservarDisponibilidad');
  return { est, logs, okAntes, llegaMin: Math.min(...reservas.map((x) => x.llega + desfase - T)), eventos: est.aperturas.at(-1)?.eventos || [] };
}
const busquedasColgadas = (f) => (url, op = {}) => {
  if (cuerpo(op).accion !== 'buscarDisponibilidad') return f(url, op);
  return new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));
};
/** El texto del plazo en un «sí» atendido antes de T (reloj del Aulario), como el 09-12. */
const conAviso = (texto) => (orig, aul) => (fichero, d) => {
  const out = orig(fichero, d);
  const u = aul.st.registro.at(-1);
  if (d.accion === 'reservarDisponibilidad' && out?.sigue_disponible && u?.r === 'ok' && Date.parse(u.cuando) < T) out.avisoEstado = texto;
  return out;
};
const acepta = (est) => est.aulario?.aceptaAntes === true;
const ver = (e) => `${JSON.stringify(e.est.aulario)}\n${e.eventos.join('\n')}`;

describe('volea, 6.ª tanda (b): «aceptó antes de su hora»: el texto del plazo en un «sí» no lo prueba', () => {
  const red = (o = {}) => ({ ida: 10, vuelta: 223, getPorCola: true, proceso: (d) => (d?.accion === 'reservarDisponibilidad' ? 150 : 700), dateAl: 'inicio', rivales: [], ...o });
  const reservaMs = (ms) => (d) => (d?.accion === 'reservarDisponibilidad' ? ms : 700);
  const abrir = (o) => apertura({ falso: { avisoNoAbierto: TEXTO_REAL }, st: { antesDeAbrir: 'acepta' }, procesar: conAviso(TEXTO_REAL), envolverFetch: busquedasColgadas, ...o });

  test('X1 como el 09-12 con otras esperas (300–1500 ms), Date T−1 y el texto entero, cortado o con entidades HTML: no se apunta', async () => {
    const textos = [TEXTO_REAL, 'El tiempo máximo de anticipación para las reservas es de 7 …', '<b>El tiempo m&aacute;ximo de anticipaci&oacute;n para las reservas es de 7 d&iacute;as</b>'];
    for (const total of [300, 383, 700, 1000, 1500])
      for (const tx of textos) {
        // ida 10 + proceso + vuelta 223 = total; Date al empezar a atenderla (T−1 s)
        const e = await abrir({ procesar: conAviso(tx), red: red({ proceso: reservaMs(Math.max(1, total - 233)) }) });
        assert.ok(e.okAntes.length > 0, `${total} ms: ${ver(e)}`);
        assert.ok(e.eventos.some((l) => / P .*→ ok .*hora Aulario T-1 s/.test(l)), `${total} ms\n${ver(e)}`);
        assert.equal(acepta(e.est), false, `${total} ms «${tx}»\n${ver(e)}`);
      }
  });

  test('X2 un «sí» con el texto pero sin Date: no se apunta', async () => {
    const sinDate = (f) => (url, op = {}) =>
      Promise.resolve(f(url, op)).then((r) => {
        if (cuerpo(op).accion !== 'reservarDisponibilidad') return r;
        const h = new Headers(r.headers);
        h.delete('date');
        return { ok: r.ok, status: r.status, headers: h, text: r.text };
      });
    const e = await abrir({ red: red(), envolverFetch: (f) => sinDate(busquedasColgadas(f)) });
    assert.ok(e.okAntes.length > 0, ver(e));
    assert.equal(acepta(e.est), false, ver(e));
  });

  test('X3 Date al acabar: atendida antes de T y acabada en el segundo de T («T+0 s», con el texto) o en T+1 s: no se apunta', async () => {
    const e = await abrir({ red: red({ proceso: reservaMs(600), dateAl: 'fin' }) });
    assert.ok(e.okAntes.length > 0, ver(e));
    assert.ok(e.eventos.some((l) => / P .*→ ok .*hora Aulario T\+0 s .*«El tiempo máximo de anticipación/.test(l)), ver(e));
    assert.equal(acepta(e.est), false, ver(e));
    const e2 = await abrir({ red: red({ proceso: reservaMs(1_400), dateAl: 'fin' }) });
    assert.ok(e2.okAntes.length > 0, ver(e2));
    assert.ok(!e2.eventos.some((l) => / P .*→ ok .*hora Aulario T(-1|\+0) s/.test(l)), ver(e2));
    assert.equal(acepta(e2.est), false, ver(e2));
  });

  test('X4 un «sí» sin el texto con Date del segundo de T (atendido pasada T, como los del 09-12): no se apunta', async () => {
    const e = await apertura({ st: { retrasoAperturaMs: 0 }, red: red({ proceso: reservaMs(400), dateAl: 'fin' }), envolverFetch: busquedasColgadas });
    assert.equal(e.okAntes.length, 0, ver(e));
    assert.ok(e.eventos.some((l) => /→ ok .*hora Aulario T\+0 s/.test(l)), ver(e));
    assert.equal(acepta(e.est), false, ver(e));
  });
});
