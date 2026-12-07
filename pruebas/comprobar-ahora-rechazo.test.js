// Verificación (ronda 9): «Comprobar ahora» pulsado mientras la pasada en marcha ya leyó su perfil y entra con una
// contraseña que el Aulario rechaza. Reloj simulado y Aulario falso en 127.0.0.1 (nada sale fuera).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { calcularEspera, ejecutar, normalizarDoc, normalizarEstado, normalizarPerfil, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const pendientesDeLimpiar = [];
afterEach(async () => {
  while (pendientesDeLimpiar.length) await pendientesDeLimpiar.pop()();
});

const AVISO_RECHAZO = '⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.';
const DIA = { id: 'ddd001', fecha: '2026-12-17', desde: '16:00', hasta: '17:00', cabinas: [{ codigo: '101' }], alternativa: 'no' };

/** Un «repositorio» (la carpeta datos/) que comparten las pasadas, un reloj simulado y el Aulario falso. */
async function repositorio({ inicio, perfil, estado }) {
  let t = Date.parse(inicio);
  const reloj = { ahora: () => new Date(t), dormir: async (ms) => void (t += ms), ir: (iso) => void (t = Math.max(t, Date.parse(iso))) };
  const aul = await aularioFalso({ ahora: reloj.ahora, adelantoMin: 120 }); // usuario «lucia», contraseña buena: «buena»
  pendientesDeLimpiar.push(aul.cerrar);
  const raiz = await mkdtemp(path.join(tmpdir(), 'verif-v3-'));
  pendientesDeLimpiar.push(() => rm(raiz, { recursive: true, force: true }));
  const datos = path.join(raiz, 'datos');
  await mkdir(datos);
  const poner = (nombre, o) => writeFile(path.join(datos, nombre), JSON.stringify(o));
  const leer = async (nombre) => JSON.parse(await readFile(path.join(datos, nombre), 'utf8'));
  await poner('perfil.json', perfil);
  await poner('solicitudes.json', { version: 1, solicitudes: [DIA], anular: [] });
  if (estado) await poner('estado.json', estado);
  const avisos = [];
  /** Una ejecución del workflow: `comprobarAntes` = «comprobar» del perfil de su commit; `contrasena` = su secreto. */
  const pasada = ({ evento = 'push', contrasena, comprobarAntes, fetchImpl = fetch }) =>
    ejecutar({
      datos,
      evento,
      usuario: 'lucia',
      contrasena,
      comprobarAntes,
      ahora: reloj.ahora,
      dormir: reloj.dormir,
      cliente: new Aulario({ base: aul.base, dormir: reloj.dormir, fetchImpl }),
      notificar: async (_tema, m) => avisos.push(...m),
      log: () => {},
    });
  return { reloj, aul, datos, poner, leer, pasada, avisos, logins: () => aul.st.llamadas['login.php'] ?? 0 };
}

/** Lo que escribe «Comprobar ahora» en el perfil (app.js, comprobarAhora → guardarPerfil). */
const comprobarAhora = (p, marca) => ({ ...p, version: 1, comprobar: marca, soloComprobar: { marca, antes: typeof p.comprobar === 'string' ? p.comprobar : '' } });

/** fetch que, justo cuando la pasada pide login.php, ejecuta `antes` (p. ej. la app guarda en el repositorio). */
const alEntrar = (antes) => {
  let hecho = false;
  return async (url, op) => {
    if (!hecho && String(url).endsWith('login.php')) {
      hecho = true;
      await antes();
    }
    return fetch(url, op);
  };
};

/** fetch de un Aulario que no contesta (saturado). */
const sinRespuesta = async () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};

describe('verificación v3: «Comprobar ahora» y la contraseña que la pasada en marcha acaba rechazando', () => {
  test('cuenta nueva (mal escrita) cuya 1.ª comprobación no tuvo respuesta: el 2.º «Comprobar ahora» no repite el login rechazado', async () => {
    const X = '2026-12-09T08:00:00.000Z'; // la cuenta de antes, comprobada «ok»
    const perfilX = { version: 1, nombre: 'Lucía', comprobar: X, avisos: { ntfy: 'cabina-verif' } };
    const r = await repositorio({ inicio: '2026-12-09T08:00:20Z', perfil: perfilX });
    // P0: la push de X, con la contraseña de entonces (normas, catálogo y cuenta «ok»)
    const est0 = await r.pasada({ contrasena: 'buena', comprobarAntes: X });
    assert.equal(est0.credenciales.estado, 'ok');
    assert.equal(r.logins(), 1);

    // A (21:51 Madrid): «Guardar y comprobar» con la contraseña nueva mal escrita → secretos «mala»; soloComprobar: null
    const A = '2026-12-09T20:51:00.000Z';
    const perfilA = { ...perfilX, comprobar: A, soloComprobar: null };
    await r.poner('perfil.json', perfilA);
    // P1: la push de A. Espera a la apertura de las 22:00 y el Aulario, saturado, no contesta
    r.reloj.ir('2026-12-09T20:51:20Z');
    const espera1 = await planificar({ datos: r.datos, evento: 'push', ahora: r.reloj.ahora(), comprobarAntes: A });
    r.reloj.ir(new Date(r.reloj.ahora().getTime() + espera1 * 1000).toISOString());
    const est1 = await r.pasada({ contrasena: 'mala', comprobarAntes: A, fetchImpl: sinRespuesta });
    assert.equal(est1.ultimaEjecucion.peticion, A);
    assert.equal(est1.ultimaEjecucion.resultado, 'error');
    assert.match(est1.ultimaEjecucion.error, /Sin respuesta del Aulario/);
    assert.ok(est1.ultimaEjecucion.fin);
    assert.equal(est1.credenciales.peticion, X); // sin contestar → la app: «No se pudo comprobar tu cuenta (Sin respuesta…)»
    assert.equal(r.logins(), 1);

    // P2: la pasada programada siguiente (commit con A, secretos «mala»). Ya en «Reservar» (leyó el perfil A) entra; justo
    // entonces la app (por la regla de ultimaEjecucion, «fallida» aunque haya una pasada en marcha, con «Comprobar ahora»
    // activo) guarda W, que sustituye a A
    r.reloj.ir('2026-12-09T22:52:40Z');
    const W = '2026-12-09T22:52:45.000Z';
    const est2 = await r.pasada({
      evento: 'schedule',
      contrasena: 'mala',
      comprobarAntes: A,
      fetchImpl: alEntrar(async () => r.poner('perfil.json', comprobarAhora(perfilA, W))),
    });
    assert.equal(est2.credenciales.estado, 'error');
    assert.equal(est2.credenciales.peticion, A);
    assert.equal(r.logins(), 2);
    assert.deepEqual(r.avisos, [AVISO_RECHAZO]);
    const perfilW = await r.leer('perfil.json');
    assert.deepEqual(perfilW.soloComprobar, { marca: W, antes: A });

    // P3: la push de W (mismos secretos: «Comprobar ahora» no los cambia), en cola detrás de P2
    r.reloj.ir('2026-12-09T22:53:00Z');
    const espera3 = await planificar({ datos: r.datos, evento: 'push', ahora: r.reloj.ahora(), comprobarAntes: W });
    r.reloj.ir(new Date(r.reloj.ahora().getTime() + espera3 * 1000).toISOString());
    const est3 = await r.pasada({ contrasena: 'mala', comprobarAntes: W });
    assert.equal(est3.credenciales.estado, 'error');
    assert.equal(r.logins(), 2, `P3 vuelve a entrar con la contraseña ya rechazada (logins con «mala»: ${r.logins() - 1}; P3 esperó ${espera3} s)`);
    assert.deepEqual(r.avisos, [AVISO_RECHAZO], `avisos: ${JSON.stringify(r.avisos)}`);
    // W queda contestada con ese rechazo (la app enseña el rechazo, no «Comprobando…» ni «No se pudo comprobar»)
    assert.equal(est3.credenciales.peticion, W);
    assert.equal(est3.ultimaEjecucion.peticion, W);
    assert.equal(est3.ultimaEjecucion.resultado, 'credenciales_incorrectas');
    assert.equal(espera3, 0);
    assert.equal(P.calcularHorasBot({ solicitudes: [DIA], estado: est3, perfil: P.normalizarPerfil(perfilW), ahora: r.reloj.ahora() }), P.HORAS_NINGUNA);
    // Ya contestada: la pasada siguiente tampoco entra ni avisa
    r.reloj.ir('2026-12-09T23:52:30Z');
    await r.pasada({ evento: 'schedule', contrasena: 'mala', comprobarAntes: W });
    assert.equal(r.logins(), 2);
    assert.deepEqual(r.avisos, [AVISO_RECHAZO]);
  });

  test('cuenta «ok»: la pasada en marcha (ya leyó el perfil) entra para reservar y el Aulario rechaza la contraseña; «Comprobar ahora» entretanto no repite el login', async () => {
    const X = '2026-12-09T08:00:00.000Z';
    const W = '2026-12-09T22:59:16.000Z';
    const perfilX = { version: 1, comprobar: X, avisos: { ntfy: 'cabina-verif' } };
    const r = await repositorio({ inicio: '2026-12-09T08:00:20Z', perfil: perfilX });
    await r.pasada({ contrasena: 'buena', comprobarAntes: X });
    // La contraseña se cambió en la web del Aulario (el secreto sigue con la vieja). La pasada de la apertura entra a
    // reservar; mientras entra, «Comprobar ahora» (W sustituye a X)
    r.reloj.ir('2026-12-09T20:59:15Z');
    const est2 = await r.pasada({ evento: 'schedule', contrasena: 'vieja', comprobarAntes: X, fetchImpl: alEntrar(async () => r.poner('perfil.json', comprobarAhora(perfilX, W))) });
    assert.equal(est2.credenciales.estado, 'error');
    assert.equal(est2.credenciales.peticion, X);
    r.reloj.ir('2026-12-09T20:59:40Z');
    const est3 = await r.pasada({ contrasena: 'vieja', comprobarAntes: W });
    assert.equal(r.logins(), 2, `logins: ${r.logins()} (1 con la buena + 1 con la vieja)`);
    assert.deepEqual(r.avisos, [AVISO_RECHAZO]);
    assert.equal(est3.credenciales.estado, 'error');
    assert.equal(est3.credenciales.peticion, W);
  });

  test('la push de ese «Comprobar ahora» no espera a una apertura (hasta 10 min) para volver a probar la contraseña ya rechazada', () => {
    const A = '2026-12-09T20:40:00.000Z';
    const W = '2026-12-09T20:52:30.000Z';
    const reglas = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
    const espera = calcularEspera({
      perfil: normalizarPerfil({ comprobar: W, soloComprobar: { marca: W, antes: A } }),
      doc: normalizarDoc({ solicitudes: [DIA] }), // abre a las 22:00 Madrid (21:00 UTC)
      estado: normalizarEstado({ credenciales: { estado: 'error', motivo: 'credenciales', peticion: A }, reglas }),
      ahora: new Date('2026-12-09T20:52:40Z'),
      maxMin: 10, // push
      comprobarAntes: W,
    });
    assert.equal(espera, 0, `espera ${espera} s antes de entrar otra vez con la contraseña rechazada`);
  });

  test('(sin cambios) «Comprobar ahora» tras guardar otra contraseña después del rechazo: sí se comprueba', async () => {
    const A = '2026-12-09T20:51:00.000Z'; // rechazada
    const B = '2026-12-09T21:10:00.000Z'; // «Guardar y comprobar» con la buena (sin contestar aún)
    const W = '2026-12-09T21:12:00.000Z'; // «Comprobar ahora» que sustituye a B
    const r = await repositorio({
      inicio: '2026-12-09T21:12:20Z',
      perfil: { version: 1, comprobar: W, soloComprobar: { marca: W, antes: B }, avisos: { ntfy: 'cabina-verif' } },
      estado: { credenciales: { estado: 'error', motivo: 'credenciales', peticion: A } },
    });
    const est = await r.pasada({ contrasena: 'buena', comprobarAntes: W });
    assert.equal(r.logins(), 1);
    assert.equal(est.credenciales.estado, 'ok');
    assert.equal(est.credenciales.peticion, W);
  });

  test('(control) si «Comprobar ahora» llega antes de que la pasada lea su perfil, esa pasada contesta W y no hay 2.º login', async () => {
    const X = '2026-12-09T08:00:00.000Z';
    const A = '2026-12-09T20:51:00.000Z';
    const W = '2026-12-09T22:55:00.000Z'; // mientras P2 duerme
    const perfilA = { version: 1, comprobar: A, soloComprobar: null, avisos: { ntfy: 'cabina-verif' } };
    const r = await repositorio({
      inicio: '2026-12-09T22:59:15Z',
      perfil: comprobarAhora(perfilA, W), // «Releer los datos» ya lo trajo
      estado: { credenciales: { estado: 'ok', peticion: X }, ultimaEjecucion: { peticion: A, resultado: 'error', error: 'Sin respuesta del Aulario', fin: '2026-12-09T21:00:50.000Z' } },
    });
    const est2 = await r.pasada({ evento: 'schedule', contrasena: 'mala', comprobarAntes: A });
    assert.equal(est2.credenciales.peticion, W);
    r.reloj.ir('2026-12-09T22:59:30Z');
    await r.pasada({ contrasena: 'mala', comprobarAntes: W });
    assert.equal(r.logins(), 1);
    assert.deepEqual(r.avisos, [AVISO_RECHAZO]);
  });
});
