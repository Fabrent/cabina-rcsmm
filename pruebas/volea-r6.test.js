// volea, 6.ª tanda: lo aprendido en la primera apertura de verdad con la volea (09-12, 22:00). El «aún no» del Aulario es
// «El tiempo máximo de anticipación para las reservas es de 7…» (plazo, no máximo); una reserva aceptada antes de su
// hora con ese texto prueba que el Aulario acepta antes (y, sabido eso, ninguna llega antes de su hora); una búsqueda
// colgada no retiene el final de la volea; y el texto del plazo queda guardado entero. Mismo banco que
// pruebas/volea-r5.test.js (tiempo, red y Aulario virtuales, sin sockets).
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
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-volea-r6-'));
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

describe('volea, 6.ª tanda: lo aprendido en la apertura de verdad del 09-12', () => {
  test('W1 «El tiempo máximo de anticipación para las reservas es de 7…» es plazo («aún no»), no máximo; un máximo de reservas de verdad sigue siendo «máximo»', () => {
    for (const t of [TEXTO_REAL, 'El tiempo máximo de anticipación para las reservas es de 7 …', 'EL TIEMPO MAXIMO DE ANTICIPACION PARA LAS RESERVAS ES DE 7 DIAS']) {
      assert.equal(P.clasificarAviso(t), 'fuera_de_plazo', t);
      assert.equal(P.avisoDePlazo(t), true, t);
      assert.equal(P.avisoDeLimite(t), false, t);
      assert.equal(P.clasificarReserva({ ok: false, motivo: 'ocupada', aviso: t }), 'aun_no', t);
    }
    for (const t of ['Ha superado el número máximo de reservas', 'Has alcanzado el número máximo de reservas por día', 'Ha superado el número máximo de reservas anticipadas']) {
      assert.equal(P.clasificarAviso(t), 'limite', t);
      assert.equal(P.avisoDePlazo(t), false, t);
      assert.equal(P.avisoDeLimite(t), true, t);
      assert.equal(P.clasificarReserva({ ok: false, motivo: 'ocupada', aviso: t }), 'limite', t);
    }
  });

  test('W2 el día abre 4 s tarde, la búsqueda de antes no contesta y las reservas dicen el texto de esta noche antes de abrir: no se rinde («máximo») y coge la 1.ª al abrir', async () => {
    const e = await apertura({
      falso: { avisoNoAbierto: TEXTO_REAL },
      st: { antesDeAbrir: 'aviso', retrasoAperturaMs: 4_000 },
      envolverFetch: busquedasColgadas,
      red: { rivales: [rival(5_500, '101'), rival(5_500, '102'), rival(6_000, '201'), rival(6_000, '103')] },
    });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    assert.ok(reservasDe(e.aul).some((x) => x.r === 'aun_no'), 'el Aulario dijo «aún no» con su texto');
    assert.ok(!reservasDe(e.aul).some((x) => x.r.startsWith('ok') && rel(x.cuando) < 4_000), 'nada entra antes de que abra');
  });

  test('W3 sin volea (el camino de siempre), el día abre 90 s tarde y el Aulario dice el texto de esta noche (en la búsqueda, o en el «no» de la reserva con la búsqueda ya enseñando cabinas): «aún no», sigue pasado el minuto de la ráfaga (la prórroga) y reserva al abrir', async () => {
    for (const enReserva of [false, true]) {
      // (en la reserva: la búsqueda no mira el plazo y la reserva sí. Con «ocupadas» la ráfaga lo dejaría al minuto)
      const procesar = !enReserva
        ? null
        : (orig, aul) => (fichero, d) => {
            if (d.accion !== 'buscarDisponibilidad') return orig(fichero, d);
            const r = aul.st.retrasoAperturaMs;
            aul.st.retrasoAperturaMs = 0;
            try {
              return orig(fichero, d);
            } finally {
              aul.st.retrasoAperturaMs = r;
            }
          };
      const e = await apertura({ volea: false, falso: { avisoNoAbierto: TEXTO_REAL }, st: { antesDeAbrir: 'aviso', retrasoAperturaMs: 90_000 }, procesar });
      const est = await e.correr();
      const s = est.solicitudes.aaa111;
      assert.equal(s.estado, 'reservada', `${enReserva ? 'en la reserva' : 'en la búsqueda'}\n${traza(e, est)}`);
      assert.equal(s.aula, 'Cabina 1', traza(e, est));
      assert.ok(reservasDe(e.aul).some((x) => x.r.startsWith('ok') && rel(x.cuando) >= 90_000), 'reservada al abrir, pasado el minuto');
      if (enReserva) assert.ok(reservasDe(e.aul).some((x) => x.r === 'aun_no'), 'la reserva dijo «aún no» con su texto');
    }
  });

  test('W4 como esta noche: aceptada a T−0,25 s (Date de antes de T, 383 ms, con el texto del plazo): no prueba que acepte antes de su hora (no se apunta y la apertura siguiente sigue con previos); con «acepta antes» apuntado, sin previos y con el primer disparo en T + margen − desfase o después', async () => {
    // El Aulario acepta la reserva antes de su hora, pero avisa del plazo (como esta noche)
    const conAviso = (orig, aul) => (fichero, d) => {
      const out = orig(fichero, d);
      if (d.accion === 'reservarDisponibilidad' && out?.sigue_disponible && aul.st.registro.at(-1)?.r === 'ok' && rel(aul.st.registro.at(-1).cuando) < 0) out.avisoEstado = TEXTO_REAL;
      return out;
    };
    // Reservas de 383 ms (ida 10, proceso 150, vuelta 223) con Date al empezar a atenderla; lo demás, lento (también la
    // página pública): la hora del Aulario sale imprecisa, como esta noche (previos a T−0,25, T−0,1 y T+0,06 s). La
    // búsqueda de antes no contesta (Aulario «atascado»: la 2.ª cabina sale a la vez)
    const red = { ida: 10, vuelta: 223, getPorCola: true, proceso: (d) => (d?.accion === 'reservarDisponibilidad' ? 150 : 700), dateAl: 'inicio', rivales: [] };
    const e = await apertura({ falso: { avisoNoAbierto: TEXTO_REAL }, st: { antesDeAbrir: 'acepta' }, procesar: conAviso, red, envolverFetch: busquedasColgadas });
    const est = await e.correr();
    const ok = reservasDe(e.aul).find((x) => x.r === 'ok');
    assert.ok(ok && rel(ok.cuando) < 0, `aceptada antes de su hora: ${JSON.stringify(reservasDe(e.aul))}\n${traza(e, est)}`);
    assert.ok(est.aperturas[0].eventos.some((l) => / P .*→ ok .*hora Aulario T-1 s \(0\.383 s\) «El tiempo máximo de anticipación/.test(l)), est.aperturas[0].eventos.join('\n'));
    assert.notEqual(est.aulario?.aceptaAntes, true, traza(e, est));
    // La siguiente apertura con lo de esta: sigue con previos
    const e1 = await apertura({ estado: { ...PREVIO, aulario: est.aulario }, falso: { avisoNoAbierto: TEXTO_REAL }, st: { antesDeAbrir: 'acepta' }, procesar: conAviso, red, envolverFetch: busquedasColgadas });
    const est1 = await e1.correr();
    assert.ok(est1.aperturas.at(-1).reloj.previos.flat().length > 0, JSON.stringify(est1.aperturas.at(-1).reloj));
    // Con «acepta antes» apuntado (p. ej. una respuesta que volvió antes de T): sin previos, y ninguna reserva sale antes
    // de T + margen − lo
    const aulario = { ...est.aulario, aceptaAntes: true, visto: new Date(T - 86400e3).toISOString() };
    const e2 = await apertura({ estado: { ...PREVIO, aulario }, falso: { avisoNoAbierto: TEXTO_REAL }, st: { antesDeAbrir: 'acepta' }, procesar: conAviso, red, envolverFetch: busquedasColgadas });
    const est2 = await e2.correr();
    const ap = est2.aperturas.at(-1);
    assert.deepEqual(ap.reloj.previos, [[], []], JSON.stringify(ap.reloj));
    assert.ok(e2.envios.length > 0);
    const primero = Math.min(...e2.envios) - T;
    assert.ok(primero >= V.MARGEN_MS - ap.reloj.lo - 1, `primer disparo a T+${primero} ms; desfase ${ap.reloj.lo}…${ap.reloj.hi} ms\n${e2.logs.join('\n')}`);
    assert.ok(reservasDe(e2.aul).every((x) => rel(x.cuando) >= 0), JSON.stringify(reservasDe(e2.aul)));
    assert.equal(est2.solicitudes.aaa111.estado, 'reservada', traza(e2, est2));
  });

  test('W5 como esta noche: las dos franjas resueltas en el primer segundo y las búsquedas colgadas (45 s): la volea acaba, lee la lista y anula la de más en unos segundos, sin esperar a la búsqueda', async () => {
    const e = await apertura({ solicitudes: [MANANA, sol()], envolverFetch: busquedasColgadas, red: { rivales: [] } });
    const est = await e.correr();
    for (const id of ['mmm111', 'aaa111']) assert.equal(est.solicitudes[id].estado, 'reservada', traza(e, est));
    assert.equal(est.solicitudes.mmm111.aula, 'Cabina 1', traza(e, est));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', traza(e, est));
    assert.equal(mias(e.aul).length, 2, traza(e, est));
    const dup = est.anuladas.filter((a) => a.motivo === 'duplicada');
    assert.equal(dup.length, 1, traza(e, est));
    assert.ok(rel(dup[0].cuando) < 10_000, `la de más se anuló a T+${rel(dup[0].cuando)} ms\n${traza(e, est)}`);
    assert.ok(rel(est.aperturas.at(-1).fin) < 10_000, `la volea acabó a T+${rel(est.aperturas.at(-1).fin)} ms`);
  });

  test('W6 lo mismo, pero con un disparo previo que entró y cuya respuesta tarda 15 s: la volea sí lo espera (no lo da por dudoso), y luego no espera a la búsqueda colgada', async () => {
    // El día abre 0,5 s antes: el 1.er previo entra, pero su respuesta se queda 15 s en el camino. Las reservas tardan
    // 0,4 s: cuando sale la búsqueda de después (que se cuelga) la franja aún no está resuelta
    let primera = true;
    const envolverFetch = (f, rv) => {
      const g = busquedasColgadas(f);
      return (url, op = {}) => {
        const p = g(url, op);
        if (cuerpo(op).accion !== 'reservarDisponibilidad' || !primera) return p;
        primera = false;
        return p.then((r) => new Promise((ok) => rv.programar(15_000, () => ok(r))));
      };
    };
    const e = await apertura({ st: { retrasoAperturaMs: -500 }, envolverFetch, red: { proceso: () => 400, rivales: [] } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    // La respuesta de 15 s sí contó (un «sí» del Aulario): se queda la mejor y la de más se anula sin preguntar
    assert.equal(s.aula, 'Cabina 1', traza(e, est));
    assert.deepEqual(mias(e.aul).map((r) => r.aula), ['101'], traza(e, est));
    assert.ok(est.anuladas.some((a) => a.motivo === 'duplicada'), traza(e, est));
    const fin = rel(est.aperturas.at(-1).fin);
    assert.ok(fin >= 14_000 && fin < 25_000, `la volea acabó a T+${fin} ms\n${traza(e, est)}`);
  });

  test('W7 el texto del plazo queda guardado entero (estado.aulario.textoPlazo, con su fecha) y el registro enseña más que antes', async () => {
    const largo = `${TEXTO_REAL}. Podrá reservar a partir de las 22:00 horas del día anterior al último día del plazo que marca el centro.`;
    const e = await apertura({ falso: { avisoNoAbierto: largo }, st: { antesDeAbrir: 'aviso', retrasoAperturaMs: 2_000 }, red: { rivales: [] } });
    const est = await e.correr();
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', traza(e, est));
    assert.equal(est.aulario?.textoPlazo?.texto, largo, traza(e, est));
    const visto = Date.parse(est.aulario.textoPlazo.visto);
    assert.ok(visto >= T - 10_000 && visto <= T + 10_000, est.aulario.textoPlazo.visto);
    // En el registro, 120 caracteres (antes 60)
    const linea = est.aperturas[0].eventos.find((l) => l.includes('«El tiempo máximo'));
    assert.ok(linea, est.aperturas[0].eventos.join('\n'));
    assert.ok(linea.includes(`«${largo.slice(0, 119)}…»`), linea);
  });

  test('W8 con «acepta antes» apuntado y el día enseñando cabinas antes de su hora (abre 10 s antes y la 1.ª ya está cogida): ni disparo de ya mismo ni cambio de cabina antes de la hora; ninguna reserva llega antes de T', async () => {
    const estado = { ...PREVIO, aulario: { aceptaAntes: true, visto: new Date(T - 86_400_000).toISOString() } };
    const e = await apertura({ estado, st: { retrasoAperturaMs: -10_000 }, red: { rivales: [rival(-9_000, '101')] } });
    const est = await e.correr();
    const s = est.solicitudes.aaa111;
    assert.equal(s.estado, 'reservada', traza(e, est));
    assert.equal(s.aula, 'Cabina 2', traza(e, est));
    const ap = est.aperturas.at(-1);
    assert.deepEqual(ap.reloj.previos, [[], []], JSON.stringify(ap.reloj));
    assert.ok(reservasDe(e.aul).every((x) => rel(x.cuando) >= 0), `${JSON.stringify(reservasDe(e.aul))}\n${e.logs.join('\n')}`);
    const primero = Math.min(...e.envios) - T;
    assert.ok(primero >= V.MARGEN_MS - ap.reloj.lo - 1, `primer disparo a T+${primero} ms; desfase ${ap.reloj.lo}…${ap.reloj.hi} ms\n${e.logs.join('\n')}`);
  });
});
