// Pruebas de la volea (bot/volea.js): la apertura de las 22:00 con tiempo, red y Aulario virtuales
// (pruebas/reloj-virtual.js, pruebas/red-virtual.js), con otras personas reservando a la vez.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { ejecutar, planificar } from '../bot/main.js';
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
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false, maxReservasDia: 2 };
const PREVIO = {
  credenciales: { estado: 'ok' },
  reglas: REGLAS,
  reservasActualizado: '2026-12-09T20:00:00Z',
  catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO },
};
const sol = (o = {}) => ({ id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera', ...o });

async function carpeta({ perfil = {}, solicitudes = [], anular = [], estado = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify(perfil));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes, anular }));
  if (estado) await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  return datos;
}

/** Una pasada que arranca a `inicio` (por defecto las 21:59:15 de Madrid) contra un Aulario virtual. `st`: mandos del
 *  Aulario falso; `red`: latencias, trabajadores, rivales…; `desfase`: reloj del Aulario − el del bot. */
async function apertura({ inicio = '2026-12-09T20:59:15Z', solicitudes = [sol()], estado = PREVIO, perfil = {}, falso = {}, st = {}, red = {}, desfase = 0, volea = true, datos = null, reloj = null } = {}) {
  const rv = reloj || relojVirtual(inicio);
  const aul = await aularioFalso({ ahora: () => new Date(rv.ahora().getTime() + desfase), adelantoMin: 120, sinServidor: true, ...falso });
  Object.assign(aul.st, st);
  const net = redVirtual(rv, aul, { desfase, ...red });
  const dir = datos || (await carpeta({ perfil, solicitudes, estado }));
  const avisos = [];
  const logs = [];
  const correr = (extra = {}) =>
    rv.conducir(
      ejecutar({
        datos: dir,
        evento: 'schedule',
        usuario: 'lucia',
        contrasena: 'buena',
        ahora: rv.ahora,
        dormir: rv.dormir,
        cliente: new Aulario({ base: aul.base, fetchImpl: net.fetch, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() }),
        notificar: async (tema, m) => avisos.push(...m),
        log: (...a) => logs.push(a.join(' ')),
        volea,
        ...extra,
      }),
    );
  const leerEstado = async () => JSON.parse(await readFile(path.join(dir, 'estado.json'), 'utf8'));
  return { rv, aul, net, datos: dir, avisos, logs, correr, leerEstado };
}

const mias = (aul) => aul.st.reservas.filter((r) => r.propia);
const rival = (ms, aula, o = {}) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00', ...o });
/** Aulario atascado: `trabajadores` atienden peticiones de `procesoMs`, y otras personas no paran de pedir desde 30 s
 *  antes de abrir (la cola crece: lo que llega más tarde espera más). */
const atascado = ({ trabajadores = 2, procesoMs = 2500, cada = 300, hasta = 60_000, rivales = [] } = {}) => ({
  trabajadores,
  proceso: () => procesoMs,
  ruido: { desde: T - 30_000, hasta: T + hasta, cada, proceso: procesoMs },
  rivales,
});
const reservasDe = (aul) => aul.st.registro.filter((x) => x.accion === 'reservar');
const rel = (iso) => Date.parse(iso) - T;

describe('volea: apertura de las 22:00', () => {
  test('V1 Aulario rápido y nadie más: una sola reserva, en la 1.ª elegida, justo a su hora (sin reservar dos)', async () => {
    const e = await apertura({ perfil: { avisos: { ntfy: 'cabina-prueba123' } } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', `${JSON.stringify(s)}\n${e.logs.join('\n')}`);
    assert.equal(s.aula, 'Cabina 1');
    assert.deepEqual(
      mias(e.aul).map((r) => r.aula),
      ['101'],
    );
    const oks = reservasDe(e.aul).filter((x) => x.r.startsWith('ok'));
    assert.equal(oks.length, 1, JSON.stringify(reservasDe(e.aul)));
    assert.ok(rel(oks[0].cuando) >= 0 && rel(oks[0].cuando) < 600, `reservó a T+${rel(oks[0].cuando)} ms`);
    assert.ok(!reservasDe(e.aul).some((x) => x.r === 'ok' && rel(x.cuando) < 0), 'nada entra antes de su hora');
    assert.equal(est.aperturas.length, 1);
    assert.ok(est.aperturas[0].eventos.length > 0);
    assert.deepEqual(e.avisos, ['✅ Reservada Cabina 1 · jue 17 dic 18:00–20:00']);
    assert.equal(est.ultimaEjecucion.resultado, 'ok');
    assert.ok(!est.ultimaEjecucion.voleaError, est.ultimaEjecucion.voleaError);
  });

  test('V2 Aulario atascado y otros bots a las 22:00:00,05: la volea coge la 1.ª elegida; el modo de antes se queda sin nada', async () => {
    const red = atascado({ rivales: [rival(50, '101'), rival(100, '102'), rival(150, '103'), rival(2000, '201')] });
    const e = await apertura({ red });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', `${JSON.stringify(s)}\n${e.logs.join('\n')}`);
    assert.equal(s.aula, 'Cabina 1');
    assert.deepEqual(
      mias(e.aul).map((r) => r.aula),
      ['101'],
      'la de más (2.ª cabina a la vez) se anula',
    );
    assert.ok(!reservasDe(e.aul).some((x) => x.r.startsWith('ok') && rel(x.cuando) < 0), 'nada entra antes de su hora');
    // El mismo Aulario y los mismos bots con el modo de antes (buscar y luego reservar, esperas de 20-45 s)
    const antes = await apertura({ red: atascado({ rivales: [rival(50, '101'), rival(100, '102'), rival(150, '103'), rival(2000, '201')] }), volea: false });
    const est2 = await antes.correr();
    assert.equal(mias(antes.aul).length, 0, JSON.stringify(est2.solicitudes.aaa111));
    assert.ok(!antes.logs.some((l) => l.includes('[volea]')));
  });

  test('V3 Aulario que no mira el plazo al reservar: lo más pronto que llega es 250 ms antes y se apunta para no volver a adelantarse', async () => {
    const e = await apertura({ st: { antesDeAbrir: 'acepta' }, red: { proceso: () => 20 } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    const ok = reservasDe(e.aul).find((x) => x.r === 'ok');
    assert.ok(rel(ok.cuando) >= -300 && rel(ok.cuando) < 0, `entró a T${rel(ok.cuando)} ms`);
    assert.equal(est.aulario.aceptaAntes, true);
    // La siguiente apertura, sin disparos previos: nada llega antes de su hora
    const prev = { ...PREVIO, aulario: est.aulario };
    const e2 = await apertura({ estado: prev, st: { antesDeAbrir: 'acepta' }, red: { proceso: () => 20 } });
    const est2 = await e2.correr();
    assert.equal(est2.solicitudes.aaa111.estado, 'reservada');
    assert.ok(reservasDe(e2.aul).every((x) => rel(x.cuando) >= 0), JSON.stringify(reservasDe(e2.aul)));
    assert.deepEqual(est2.aperturas.at(-1).reloj.previos, [[], []]);
  });

  for (const [nombre, desfase] of [
    ['atrasado 4 min', -240_000],
    ['adelantado 5 s', 5_000],
    ['atrasado 1,7 s', -1_700],
  ]) {
    test(`V4 reloj del Aulario ${nombre}: dispara a SU hora (ni antes ni tarde)`, async () => {
      const e = await apertura({ desfase, red: { rivales: [rival(400, '101')] } });
      const est = await e.correr();
      const s = est.solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', `${JSON.stringify(s)}\n${e.logs.join('\n')}`);
      assert.equal(s.aula, 'Cabina 1');
      const ok = reservasDe(e.aul).find((x) => x.r === 'ok');
      // (el registro va con la hora del Aulario)
      assert.ok(rel(ok.cuando) >= 0 && rel(ok.cuando) < 400, `entró a T+${rel(ok.cuando)} ms`);
      const r = est.aperturas.at(-1).reloj;
      assert.ok(r.lo <= desfase && desfase <= r.hi, JSON.stringify(r));
    });
  }

  test('V5 el plazo se abre 3 s tarde: el «aún no» de después de su hora no da la cabina por cogida y entra en cuanto abre', async () => {
    const e = await apertura({ st: { retrasoAperturaMs: 3_000 } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', `${JSON.stringify(s)}\n${e.logs.join('\n')}`);
    assert.equal(s.aula, 'Cabina 1');
    const ok = reservasDe(e.aul).find((x) => x.r === 'ok');
    assert.ok(rel(ok.cuando) >= 3_000 && rel(ok.cuando) < 4_500, `entró a T+${rel(ok.cuando)} ms`);
    assert.equal(mias(e.aul).length, 1);
  });

  test('V6 «La cabina ya no está disponible» (texto de ocupada): pasa a la siguiente, no la toma por «aún no»', async () => {
    const e = await apertura({ st: { textoOcupada: 'La cabina ya no está disponible' }, red: { rivales: [rival(5, '101')] } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', `${JSON.stringify(s)}\n${e.logs.join('\n')}`);
    assert.equal(s.aula, 'Cabina 2');
    assert.deepEqual(
      mias(e.aul).map((r) => r.aula),
      ['102'],
    );
    assert.ok(reservasDe(e.aul).filter((x) => x.aula === '101').length <= 3, 'no insiste en la ocupada');
  });

  test('V7 un 502 del proxy (no llegó al Aulario) y otro coge esa cabina: la duda no para la franja, coge otra', async () => {
    const e = await apertura({ sol: undefined, st: { fallosReserva: ['rechazo-502'] }, red: { rivales: [rival(600, '101')] } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', `${JSON.stringify(s)}\n${e.logs.join('\n')}`);
    assert.equal(mias(e.aul).length, 1);
  });

  test('V8 contraseña rechazada al reservar: para enseguida y avisa una vez', async () => {
    const e = await apertura({ perfil: { avisos: { ntfy: 'cabina-prueba123' } }, st: { contrasenaReserva: 'otra' } });
    const est = await e.correr();
    assert.equal(est.credenciales.estado, 'error');
    assert.ok(reservasDe(e.aul).length === 0);
    assert.ok((e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] || 0) <= 4, JSON.stringify(e.aul.st.llamadas));
    assert.equal(e.avisos.filter((a) => a.includes('contraseña')).length, 1, JSON.stringify(e.avisos));
  });

  test('V9 tres franjas del mismo día con máximo 3 por día: las tres, sin «máximo» (la 2.ª cabina a la vez respeta el cupo)', async () => {
    const solicitudes = [
      sol({ id: 'fff111', desde: '10:00', hasta: '12:00' }),
      sol({ id: 'fff222', desde: '12:00', hasta: '13:30' }),
      sol({ id: 'fff333', desde: '16:00', hasta: '18:00' }),
    ];
    const red = atascado({ procesoMs: 1500, rivales: [] });
    const e = await apertura({ solicitudes, falso: { maxNumero: 3 }, st: { maxDia: 3 }, red });
    const est = await e.correr();
    for (const id of ['fff111', 'fff222', 'fff333']) assert.equal(est.solicitudes[id].estado, 'reservada', `${id}: ${JSON.stringify(est.solicitudes[id])}\n${e.logs.join('\n')}`);
    assert.equal(mias(e.aul).length, 3);
    // Los «máximo» que haya son de disparos de más a franjas ya conseguidas (nunca antes de tener las tres)
    const r = reservasDe(e.aul);
    const tercera = r.filter((x) => x.r === 'ok')[2];
    assert.ok(r.every((x) => x.r !== 'limite' || x.cuando >= tercera.cuando), JSON.stringify(r));
  });

  test('V10 carrera en el Aulario (dos disparos a la misma cabina entran los dos): anula la de más y lo cuenta', async () => {
    const e = await apertura({ perfil: { avisos: { ntfy: 'cabina-prueba123' } }, st: { duplicarProximas: 1 } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    assert.equal(mias(e.aul).length, 1, JSON.stringify(mias(e.aul)));
    assert.equal(est.solicitudes.aaa111.reservaId, mias(e.aul)[0].id);
    assert.ok(est.anuladas.some((a) => a.motivo === 'duplicada'));
    assert.ok(e.avisos.some((a) => a.startsWith('Conseguí 2 cabinas')), JSON.stringify(e.avisos));
    assert.ok(!e.avisos.some((a) => a.startsWith('🗑️')), JSON.stringify(e.avisos));
  });

  test('V11 la lista no se puede leer tras la volea y quedan dos reservas: la siguiente pasada anula la de más', async () => {
    const red = atascado({ rivales: [] });
    const e = await apertura({ red, st: { listaCaida: false } });
    // La lista se cae justo al abrir y vuelve a los 20 min
    e.rv.programar(T - e.rv.ahora().getTime(), () => (e.aul.st.listaCaida = true));
    e.rv.programar(T + 20 * 60_000 - e.rv.ahora().getTime(), () => (e.aul.st.listaCaida = false));
    const est = await e.correr();
    assert.equal(mias(e.aul).length, 2, JSON.stringify(mias(e.aul)));
    assert.equal(est.solicitudes.aaa111.volea.pendiente, true);
    // Siguiente pasada (23:52 en Madrid): entra aunque no haya nada más que hacer y anula la de más
    e.rv.avanzar(Date.parse('2026-12-09T22:52:00Z') - e.rv.ahora().getTime());
    const est2 = await e.correr();
    assert.equal(mias(e.aul).length, 1, JSON.stringify(mias(e.aul)));
    assert.equal(est2.solicitudes.aaa111.estado, 'reservada');
    assert.equal(est2.solicitudes.aaa111.aula, 'Cabina 1');
    assert.equal(est2.solicitudes.aaa111.volea.pendiente, false);
  });

  test('V12 una cabina que no se puede reservar («No puede reservar esta aula»): solo esa queda fuera', async () => {
    const e = await apertura({ st: { restringidas: new Map([['101', 'No puede reservar esta aula']]) } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', `${JSON.stringify(s)}\n${e.logs.join('\n')}`);
    assert.equal(s.aula, 'Cabina 2');
  });

  test('V13 día que no abre: topes de peticiones y nada secreto en el estado ni en el registro', async () => {
    const e = await apertura({ falso: { diasVistaReal: 6 } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'esperando', JSON.stringify(s));
    assert.equal(s.motivo, 'fuera_de_plazo');
    const reservas = e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] || 0;
    const busquedas = e.aul.st.llamadas['addpre.php:buscarDisponibilidad'] || 0;
    assert.ok(reservas + busquedas <= 200, `${reservas} reservas + ${busquedas} búsquedas`);
    const texto = JSON.stringify(await e.leerEstado()) + e.logs.join('\n');
    for (const secreto of ['buena', '4242', 'xyz', 'CMU_X50']) assert.ok(!texto.includes(secreto), `sale «${secreto}»`);
  });

  test('V14 "volea": false en el perfil: el modo de siempre', async () => {
    const e = await apertura({ perfil: { volea: false } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    assert.ok(!e.logs.some((l) => l.includes('[volea]')));
    assert.equal(est.aperturas.length, 0);
  });

  test('V15 un fallo dentro de la volea (no del Aulario): sigue por el camino de siempre y reserva', async () => {
    const e = await apertura({});
    const original = Aulario.prototype.reservar;
    let n = 0;
    Aulario.prototype.reservar = async function (...a) {
      if (n++ < 1) throw new TypeError('fallo de prueba');
      return original.apply(this, a);
    };
    try {
      const est = await e.correr();
      assert.equal(est.solicitudes.aaa111.estado, 'reservada', `${JSON.stringify(est.solicitudes.aaa111)}\n${e.logs.join('\n')}`);
      assert.match(est.ultimaEjecucion.voleaError || '', /fallo de prueba/);
      assert.equal(mias(e.aul).length, 1);
    } finally {
      Aulario.prototype.reservar = original;
    }
  });

  test('V16 reserva a mano a la vez (por si acaso): no se toca, se avisa', async () => {
    const red = atascado({ rivales: [rival(1_000, '201', { propia: true })] });
    const e = await apertura({ perfil: { avisos: { ntfy: 'cabina-prueba123' } }, red });
    const est = await e.correr();
    assert.ok(mias(e.aul).some((r) => r.aula === '201'), 'la suya sigue');
    assert.ok(mias(e.aul).some((r) => r.aula === '101'), 'y la del bot');
    assert.equal(mias(e.aul).length, 2, JSON.stringify(mias(e.aul)));
    assert.ok(e.avisos.some((a) => a.includes('no la toco')), JSON.stringify(e.avisos));
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
  });

  test('V17 la apertura de las 00:00 (2.ª posible) va por el camino de siempre', async () => {
    const prev = { ...PREVIO, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 3, ultimoIntento: '2026-12-09T21:10:00.000Z', vistaCerrada: '2026-12-09T21:10:00.000Z' } } };
    const e = await apertura({ inicio: '2026-12-09T22:59:15Z', estado: prev, falso: { adelantoMin: 0 } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', JSON.stringify(est.solicitudes.aaa111));
    assert.ok(!e.logs.some((l) => l.includes('[volea]')));
  });

  test('V18 dos franjas del mismo día (máximo 2): las dos, sin reservar de más', async () => {
    const solicitudes = [sol({ id: 'fff111', desde: '10:00', hasta: '12:00', cabinas: [{ codigo: '101' }] }), sol({ id: 'fff222', desde: '12:00', hasta: '13:30', cabinas: [{ codigo: '101' }] })];
    const e = await apertura({ solicitudes, st: { maxDia: 2 }, red: atascado({ procesoMs: 1200 }) });
    const est = await e.correr();
    assert.equal(est.solicitudes.fff111.estado, 'reservada', `${JSON.stringify(est.solicitudes.fff111)}\n${e.logs.join('\n')}`);
    assert.equal(est.solicitudes.fff222.estado, 'reservada', JSON.stringify(est.solicitudes.fff222));
    assert.equal(mias(e.aul).length, 2);
    const r = reservasDe(e.aul);
    const segunda = r.filter((x) => x.r === 'ok')[1];
    assert.ok(r.every((x) => x.r !== 'limite' || x.cuando >= segunda.cuando), JSON.stringify(r));
  });

  test('V20 planificar: con volea despierta 2 min antes de su apertura (45 s sin volea, o si no es la principal)', async () => {
    const datos = await carpeta({ solicitudes: [sol()], estado: PREVIO });
    const a = new Date('2026-12-09T20:52:00Z');
    assert.equal(await planificar({ datos, evento: 'schedule', ahora: a, volea: true }), 8 * 60 - 120);
    assert.equal(await planificar({ datos, evento: 'schedule', ahora: a }), 8 * 60 - 45);
    const sinVolea = await carpeta({ perfil: { volea: false }, solicitudes: [sol()], estado: PREVIO });
    assert.equal(await planificar({ datos: sinVolea, evento: 'schedule', ahora: a, volea: true }), 8 * 60 - 45);
    // La de las 00:00 (tras un «aún no» a las 22:00): sin volea
    const tras = { ...PREVIO, solicitudes: { aaa111: { estado: 'esperando', motivo: 'fuera_de_plazo', intentos: 3, ultimoIntento: '2026-12-09T21:10:00.000Z' } } };
    const noche = await carpeta({ solicitudes: [sol()], estado: tras });
    assert.equal(await planificar({ datos: noche, evento: 'schedule', ahora: new Date('2026-12-09T22:52:00Z'), volea: true }), 8 * 60 - 45);
  });

  test('V21 las normas del Aulario no contestan 2 min antes: sigue con las de la última vez y dispara a su hora', async () => {
    const red = { proceso: (d, t, f) => (f === 'addpre.php' && !d.accion ? 30_000 : 150), rivales: [rival(300, '101'), rival(400, '102')] };
    const e = await apertura({ inicio: '2026-12-09T20:58:00Z', red });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.ok(e.logs.some((l) => l.includes('sigo con las de la última vez')), e.logs.join('\n'));
    assert.equal(s.estado, 'reservada', `${JSON.stringify(s)}\n${e.logs.join('\n')}`);
    assert.equal(s.aula, 'Cabina 1');
    assert.equal(est.ultimaEjecucion.resultado, 'ok');
    assert.equal(est.credenciales.estado, 'ok');
    assert.deepEqual(est.reglas, PREVIO.reglas);
  });

  test('V22 sin las normas de la última vez, un fallo al leerlas para la pasada como siempre', async () => {
    const red = { proceso: (d, t, f) => (f === 'addpre.php' && !d.accion ? 30_000 : 150) };
    const e = await apertura({ inicio: '2026-12-09T20:58:00Z', red, estado: { ...PREVIO, reglas: null } });
    const est = await e.correr();
    assert.equal(est.ultimaEjecucion.resultado, 'error');
    assert.equal(mias(e.aul).length, 0);
  });

  test('V19 todas cogidas al abrir: «ocupadas», sin dar vueltas de más, y sigue mirando por si alguien anula', async () => {
    const e = await apertura({ red: { rivales: ['101', '102', '103', '201'].map((a, i) => rival(1 + i, a)) } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'sin_hueco', JSON.stringify(s));
    assert.equal(s.motivo, 'ocupadas');
    assert.ok((e.aul.st.llamadas['addpre.php:reservarDisponibilidad'] || 0) <= 12, JSON.stringify(e.aul.st.llamadas));
  });
});
