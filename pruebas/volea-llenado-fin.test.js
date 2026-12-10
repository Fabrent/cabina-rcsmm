// volea: el final de la pasada con el llenado pendiente. El llenado solo mira y solo sirve si se guarda: no puede
// alargar el proceso sin medir nada (la contraseña salió mala en la pasada), ni seguir buscando cuando el estado no se
// pudo guardar, ni convertir en fallo una pasada ya guardada si lo que falla es guardar solo los puntos. Mismo banco que
// pruebas/volea-llenado-aviso.test.js (tiempo, red y Aulario virtuales, sin sockets).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario, aFechaAulario } from '../bot/aulario.js';
import { ejecutar } from '../bot/main.js';
import { V } from '../bot/volea.js';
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
const AVISOS = { avisos: { ntfy: 'cabina-prueba123' } };
const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
const RIVALES = { rivales: [rival(90_000, '103'), rival(150_000, '201'), rival(100_000, '102', { desde: '10:00', hasta: '12:00' })] };

async function carpeta({ perfil = {}, solicitudes = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-llenado-fin-'));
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

/** Como en volea-llenado-aviso.test.js. `pet`: cada petición que sale del bot ({ t: ms desde T, accion }); `avisoEn`:
 *  cuándo salió el aviso; `finEn`: cuándo acabó ejecutar() (ms desde T: en Actions, cuándo acaba el paso «Reservar»). */
async function apertura({ notificar = null, solicitudes = DOS, red = {}, procesar = null } = {}) {
  const rv = relojVirtual(new Date(T - 117_000).toISOString(), { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3 });
  Object.assign(aul.st, { maxDia: 3 });
  if (procesar) aul.procesar = procesar(aul.procesar, aul, rv);
  const net = redVirtual(rv, aul, red);
  const dir = await carpeta({ perfil: AVISOS, solicitudes, estado: PREVIO });
  const e = { rv, aul, datos: dir, avisos: [], logs: [], pet: [], avisoEn: null, finEn: null };
  const f = (url, op = {}) => {
    e.pet.push({ t: rv.ahora().getTime() - T, accion: cuerpo(op).accion || 'otra' });
    return net.fetch(url, op);
  };
  e.cli = new Aulario({ base: aul.base, fetchImpl: f, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() });
  e.correr = () => {
    const p = ejecutar({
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
      volea: true,
    }).finally(() => (e.finEn = rv.ahora().getTime() - T));
    return rv.conducir(p);
  };
  return e;
}

async function sinLlenado(fn) {
  const antes = V.LLENADO_S;
  V.LLENADO_S = [];
  try {
    return await fn();
  } finally {
    V.LLENADO_S = antes;
  }
}

const enDisco = async (e) => JSON.parse(await readFile(path.join(e.datos, 'estado.json'), 'utf8'));
const finDe = (est) => Date.parse(est.ultimaEjecucion.fin) - T;
const llenadoDe = (est) => est.aperturas?.at(-1)?.llenado;
const traza = (e) => e.logs.join('\n');

describe('volea: el final de la pasada con el llenado pendiente', () => {
  test('F1 la contraseña sale mala tras la volea (en otro día ya abierto): sin medir nada, el llenado no alarga la pasada ni cambia su hora de fin', async () => {
    const otro = sol({ id: 'otr000', fecha: '2026-12-11', desde: '16:00', hasta: '17:00' });
    const sc = {
      solicitudes: [...DOS, otro],
      procesar: (orig) => (fichero, d) => (d.accion === 'reservarDisponibilidad' && d.datetimepicker1 !== aFechaAulario(FECHA) ? { PasswordOK: { Clave: 0 } } : orig(fichero, d)),
    };
    const a = await apertura(sc);
    const con = await a.correr();
    const b = await apertura(sc);
    const sin = await sinLlenado(() => b.correr());
    assert.equal(con.solicitudes.otr000.motivo, 'contrasena', traza(a));
    assert.equal(con.ultimaEjecucion.resultado, 'credenciales_incorrectas');
    assert.ok(a.avisos.some((m) => m.includes('no acepta tu usuario o contraseña')), JSON.stringify(a.avisos));
    assert.equal(llenadoDe(con), undefined, 'con la contraseña mala no se mide');
    assert.deepEqual(a.pet.filter((p) => p.t > a.avisoEn), []);
    // (antes: esperaba sin hacer nada hasta T+60 s y guardaba esa hora como la de fin de la pasada)
    assert.equal(a.finEn, b.finEn, `ejecutar acabó a T+${a.finEn / 1000} s (sin llenado, T+${b.finEn / 1000} s)`);
    assert.equal(finDe(await enDisco(a)), finDe(sin));
  });

  test('F2 si el estado no se puede guardar, el llenado no sigue buscando (nadie lo guardaría) ni deja el proceso vivo', async () => {
    // (sin rivales: sus temporizadores son del banco, no del bot)
    const e = await apertura();
    await mkdir(path.join(e.datos, 'estado.json.tmp')); // (escribir el estado falla: EISDIR)
    await assert.rejects(e.correr(), /EISDIR/);
    assert.equal(e.avisos.length, 0);
    const n = e.pet.length;
    // (en Actions, node no acaba mientras quede algo pendiente: antes, un temporizador hasta T+186 s y búsquedas a T+60,
    //  120 y 180 s)
    await e.rv.conducir(e.rv.dormir(20_000));
    assert.equal(e.rv.pendientes(), 0, 'nada pendiente 20 s después');
    await e.rv.conducir(e.rv.dormir(10 * 60_000));
    assert.deepEqual(e.pet.slice(n), [], 'ninguna petición después');
  });

  test('F3 si solo falla el segundo guardado (el de los puntos), la pasada no falla: en disco queda el primero y el registro lo dice', async () => {
    const e = await apertura({ red: RIVALES, notificar: async (x) => mkdir(path.join(x.datos, 'estado.json.tmp')) });
    const est = await e.correr();
    assert.equal(est.ultimaEjecucion.resultado, 'ok');
    assert.ok(llenadoDe(est)?.length, traza(e));
    const disco = await enDisco(e);
    assert.equal(disco.solicitudes.aaa111.estado, 'reservada');
    assert.equal(llenadoDe(disco), undefined);
    assert.ok(finDe(disco) < 60_000, `fin T+${finDe(disco) / 1000} s`);
    assert.ok(e.logs.some((l) => /no se pudo guardar/i.test(l) && /llenado/.test(l)), traza(e));
  });
});
