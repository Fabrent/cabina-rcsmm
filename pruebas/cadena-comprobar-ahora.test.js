// La cadena de «Comprobar ahora» tras una contraseña rechazada (ronda 10, hallazgos 3 y 5): reloj simulado y Aulario
// falso en 127.0.0.1.
// W = «Comprobar ahora» que sustituye a A justo mientras la pasada P2 entra con la contraseña de A (mal escrita) y el
// Aulario la rechaza. (a) La push de W falla en GitHub antes de «Reservar» (no escribe estado). (b) Dos móviles.
// Se cuenta cuántas veces se entra en el Aulario con la contraseña ya rechazada y cuántos avisos salen.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { ejecutar, normalizarPerfil, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

const RECHAZO = '⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.';
const DIA = { id: 'v3d001', fecha: '2026-12-17', desde: '10:00', hasta: '11:00', cabinas: [{ codigo: '102' }], alternativa: 'no' };
const X = '2026-12-09T07:30:00.000Z'; // cuenta de antes, «ok»
const A = '2026-12-09T20:40:00.000Z'; // «Guardar y comprobar» con la contraseña mal escrita
// GET /actions/secrets: los dos secretos se guardaron justo antes de escribir A (al segundo)
const SECRETOS = [
  { name: 'AULARIO_USUARIO', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-12-09T20:39:58Z' },
  { name: 'AULARIO_CONTRASENA', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-12-09T20:39:59Z' },
];
/** Lo que escribe la app al pulsar «Comprobar ahora» (app.js comprobarAhora → guardarPerfil sobre lo releído). */
const pulsarComprobarAhora = (p, marca) => ({ ...(p || {}), version: 1, ...P.cambiosComprobarAhora(p || {}, marca, SECRETOS) });

async function montar() {
  let t = Date.parse('2026-12-09T07:30:30Z');
  const reloj = { ahora: () => new Date(t), dormir: async (ms) => void (t += ms), ir: (iso) => void (t = Math.max(t, Date.parse(iso))) };
  const aul = await aularioFalso({ ahora: reloj.ahora, adelantoMin: 120 }); // lucia / buena
  limpiar.push(aul.cerrar);
  const raiz = await mkdtemp(path.join(tmpdir(), 'cadena-comprobar-'));
  limpiar.push(() => rm(raiz, { recursive: true, force: true }));
  const datos = path.join(raiz, 'datos');
  await mkdir(datos);
  const poner = (n, o) => writeFile(path.join(datos, n), JSON.stringify(o));
  const leer = async (n) => JSON.parse(await readFile(path.join(datos, n), 'utf8'));
  await poner('perfil.json', { version: 1, nombre: 'Lucía', comprobar: X, avisos: { ntfy: 'cabina-v3' } });
  await poner('solicitudes.json', { version: 1, solicitudes: [DIA], anular: [] });
  const avisos = [];
  const contrasenas = []; // contraseña de cada login.php que llega al Aulario
  // Solo cuenta los login.php que llegan al Aulario (el cuerpo es JSON: aulario.js post())
  const fetchContado = (base = fetch) => async (url, op) => {
    const res = await base(url, op);
    if (String(url).endsWith('login.php')) contrasenas.push(JSON.parse(op.body).contrasena);
    return res;
  };
  const pasada = ({ evento = 'push', contrasena, comprobarAntes, horasBot = null, fetchImpl = fetch }) =>
    ejecutar({
      datos,
      evento,
      usuario: 'lucia',
      contrasena,
      comprobarAntes,
      horasBot,
      ahora: reloj.ahora,
      dormir: reloj.dormir,
      cliente: new Aulario({ base: aul.base, dormir: reloj.dormir, fetchImpl: fetchContado(fetchImpl) }),
      notificar: async (_t, m) => avisos.push(...m),
      log: () => {},
    });
  const r = { reloj, datos, poner, leer, pasada, avisos, contrasenas, malas: () => contrasenas.filter((c) => c === 'mala').length };
  // X «ok» (1 login con la buena)
  await r.pasada({ contrasena: 'buena', comprobarAntes: X });
  // A: secretos «mala», perfil con comprobar A; su push no obtiene respuesta del Aulario
  await r.poner('perfil.json', { ...(await r.leer('perfil.json')), ...P.cambiosGuardarCuenta(A, SECRETOS) });
  r.reloj.ir('2026-12-09T20:40:15Z');
  const espera = await planificar({ datos, evento: 'push', ahora: reloj.ahora(), comprobarAntes: A });
  r.reloj.ir(new Date(reloj.ahora().getTime() + espera * 1000).toISOString());
  const e1 = await r.pasada({
    contrasena: 'mala',
    comprobarAntes: A,
    fetchImpl: async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    },
  });
  assert.equal(e1.ultimaEjecucion.peticion, A);
  assert.ok(e1.ultimaEjecucion.fin);
  assert.equal(e1.credenciales.peticion, X); // sin contestar: la app enseña «No se pudo comprobar…» con «Comprobar ahora»
  assert.equal(r.malas(), 0);
  return r;
}

/** P2: la pasada programada (commit con A, secretos «mala») ya leyó el perfil A y entra; justo entonces `alEntrar`. */
async function pasadaP2(r, alEntrar) {
  r.reloj.ir('2026-12-09T22:52:35Z');
  const horasBot = P.calcularHorasBot({ solicitudes: [DIA], estado: JSON.parse(await readFile(path.join(r.datos, 'estado.json'), 'utf8')), perfil: normalizarPerfil(await r.leer('perfil.json')), ahora: r.reloj.ahora() });
  let hecho = false;
  const e2 = await r.pasada({
    evento: 'schedule',
    contrasena: 'mala',
    comprobarAntes: A,
    horasBot,
    fetchImpl: async (url, op) => {
      if (!hecho && String(url).endsWith('login.php')) {
        hecho = true;
        await alEntrar();
      }
      return fetch(url, op);
    },
  });
  assert.equal(e2.credenciales.estado, 'error');
  assert.equal(e2.credenciales.peticion, A);
  assert.equal(r.malas(), 1);
  assert.deepEqual(r.avisos, [RECHAZO]);
  return e2;
}

describe('la cadena de «Comprobar ahora» tras una contraseña rechazada', () => {
  test('(control) la push de W sí llega al bot: copia el rechazo sin entrar (arreglo 3)', async () => {
    const r = await montar();
    const W = '2026-12-09T22:52:40.000Z';
    await pasadaP2(r, async () => r.poner('perfil.json', pulsarComprobarAhora(await r.leer('perfil.json'), W)));
    r.reloj.ir('2026-12-09T22:53:05Z');
    const e3 = await r.pasada({ contrasena: 'mala', comprobarAntes: W });
    assert.equal(r.malas(), 1);
    assert.equal(e3.credenciales.peticion, W);
    assert.deepEqual(r.avisos, [RECHAZO]);
  });

  test('(a) la push de W falla en GitHub: nadie contesta W (HORAS_BOT «ninguna») y el «Comprobar ahora» siguiente no vuelve a entrar con la contraseña rechazada', async () => {
    const r = await montar();
    const W = '2026-12-09T22:52:40.000Z';
    const e2 = await pasadaP2(r, async () => r.poner('perfil.json', pulsarComprobarAhora(await r.leer('perfil.json'), W)));
    const perfilW = await r.leer('perfil.json');
    assert.deepEqual(perfilW.soloComprobar, { marca: W, antes: A, cadena: [A] });
    // La push de W: «Comprobar que este repositorio es privado» sin respuesta → exit 1; «Reservar» y «Guardar» saltados.
    // Queda: credenciales {error, A}, perfil W. W sin contestar: (credenciales.peticion < W) es lo que mira la app
    assert.ok((e2.credenciales.peticion || '') < W);
    assert.equal(e2.ultimaEjecucion.peticion, A);
    // El plan (y el bot) dan W por contestada con el rechazo de A: HORAS_BOT «ninguna» → no vendrá ninguna pasada
    assert.equal(P.comprobacionPendiente(normalizarPerfil(perfilW), e2), false);
    const hb = P.calcularHorasBot({ solicitudes: [DIA], estado: e2, perfil: normalizarPerfil(perfilW), ahora: r.reloj.ahora() });
    assert.equal(hb, P.HORAS_NINGUNA);
    assert.equal(P.proximaPasada(hb, r.reloj.ahora()), null);
    // Días después la persona pulsa «Comprobar ahora» (la app lo ofrece con «fallida»: ver e2e). Mismos secretos
    r.reloj.ir('2026-12-11T09:15:00Z');
    const W2 = '2026-12-11T09:15:00.000Z';
    await r.poner('perfil.json', pulsarComprobarAhora(perfilW, W2));
    { const solo = (await r.leer('perfil.json')).soloComprobar; assert.equal(solo?.marca, W2); assert.equal(solo?.antes, W); } // W2 sustituye a W (mismos secretos)
    const espera = await planificar({ datos: r.datos, evento: 'push', ahora: r.reloj.ahora(), comprobarAntes: W2 });
    r.reloj.ir(new Date(r.reloj.ahora().getTime() + espera * 1000).toISOString());
    const e4 = await r.pasada({ contrasena: 'mala', comprobarAntes: W2 });
    const diag = JSON.stringify({ contrasenas: r.contrasenas, avisos: r.avisos, cred: e4.credenciales });
    assert.equal(r.malas(), 1, `vuelve a entrar con la contraseña ya rechazada: ${diag}`);
    assert.deepEqual(r.avisos, [RECHAZO], `aviso repetido: ${diag}`);
  });

  test('(b) dos móviles pulsan «Comprobar ahora» mientras P2 entra; la push de W2 cancela la de W (pendiente) y no vuelve a entrar', async () => {
    const r = await montar();
    const W = '2026-12-09T22:52:40.000Z'; // móvil 1
    const W2 = '2026-12-09T22:52:44.000Z'; // móvil 2 (aún ve A «fallida»: botón activo); escribir() relee el perfil (W)
    await pasadaP2(r, async () => {
      await r.poner('perfil.json', pulsarComprobarAhora(await r.leer('perfil.json'), W));
      await r.poner('perfil.json', pulsarComprobarAhora(await r.leer('perfil.json'), W2));
    });
    { const solo = (await r.leer('perfil.json')).soloComprobar; assert.equal(solo?.marca, W2); assert.equal(solo?.antes, W); } // W2 sustituye a W (mismos secretos)
    r.reloj.ir('2026-12-09T22:53:05Z');
    const espera = await planificar({ datos: r.datos, evento: 'push', ahora: r.reloj.ahora(), comprobarAntes: W2 });
    r.reloj.ir(new Date(r.reloj.ahora().getTime() + espera * 1000).toISOString());
    const e3 = await r.pasada({ contrasena: 'mala', comprobarAntes: W2 });
    const diag = JSON.stringify({ contrasenas: r.contrasenas, avisos: r.avisos, cred: e3.credenciales });
    assert.equal(r.malas(), 1, `vuelve a entrar con la contraseña ya rechazada: ${diag}`);
    assert.deepEqual(r.avisos, [RECHAZO], `aviso repetido: ${diag}`);
  });

  test('(sin cambios) «Comprobar ahora» que sustituye a una cuenta nueva sin contestar (otros secretos) sí entra', async () => {
    // A rechazada; B = «Guardar y comprobar» con la buena (secretos de B: después de A); su push falló en GitHub;
    // «Comprobar ahora» W sustituye a B: los secretos (de B) son de antes de B → {W, antes B}: tiene que comprobarse
    const r = await montar();
    await pasadaP2(r, async () => {});
    const B = '2026-12-10T08:00:00.000Z';
    const W = '2026-12-10T08:10:00.000Z';
    const secretosB = [
      { name: 'AULARIO_USUARIO', updated_at: '2026-12-10T07:59:58Z' },
      { name: 'AULARIO_CONTRASENA', updated_at: '2026-12-10T07:59:59Z' },
    ];
    await r.poner('perfil.json', { ...(await r.leer('perfil.json')), ...P.cambiosGuardarCuenta(B, secretosB) });
    await r.poner('perfil.json', { ...(await r.leer('perfil.json')), ...P.cambiosComprobarAhora(await r.leer('perfil.json'), W, secretosB) });
    r.reloj.ir('2026-12-10T08:10:20Z');
    const e = await r.pasada({ contrasena: 'buena', comprobarAntes: W });
    assert.equal(e.credenciales.estado, 'ok');
    assert.equal(e.credenciales.peticion, W);
  });
});

describe('la regla de la cadena', () => {
  const W = '2026-12-09T22:52:40.000Z';
  const W2 = '2026-12-09T22:52:44.000Z';
  const W3 = '2026-12-09T23:10:00.000Z';
  const pA = { comprobar: A, soloComprobar: null, secretosEn: P.fechaSecretosCuenta(SECRETOS) };

  test('«Comprobar ahora» sobre otro sin secretos nuevos alarga la cadena (y normalizarPerfil la conserva)', () => {
    const pW = { ...pA, ...P.cambiosComprobarAhora(pA, W, SECRETOS) };
    assert.deepEqual(pW.soloComprobar, { marca: W, antes: A, cadena: [A] }); // un solo eslabón
    const pW2 = { ...pW, ...P.cambiosComprobarAhora(pW, W2, SECRETOS) };
    assert.deepEqual(pW2.soloComprobar, { marca: W2, antes: W, cadena: [A, W] });
    const pW3 = P.cambiosComprobarAhora(pW2, W3, SECRETOS);
    assert.deepEqual(pW3.soloComprobar, { marca: W3, antes: W2, cadena: [A, W, W2] });
    assert.deepEqual(P.normalizarPerfil(pW2).soloComprobar, { marca: W2, antes: W, cadena: [A, W] });
    // Un secreto guardado después de A (p. ej. «Guardar y comprobar» que no llegó a escribir el perfil): sin cadena
    const tarde = [SECRETOS[0], { name: 'AULARIO_CONTRASENA', updated_at: '2026-12-09T21:00:00Z' }];
    assert.equal(P.cambiosComprobarAhora(pW, W2, tarde).soloComprobar, null);
  });

  test('el rechazo de cualquier petición de la cadena es la respuesta; el de otra anterior, no', () => {
    const pW2 = P.normalizarPerfil({ comprobar: W2, soloComprobar: { marca: W2, antes: W, cadena: [A, W] } });
    const err = (peticion) => ({ credenciales: { estado: 'error', peticion } });
    assert.equal(P.comprobacionYaRechazada(pW2, err(A)), true);
    assert.equal(P.comprobacionYaRechazada(pW2, err(W)), true);
    assert.equal(P.comprobacionPendiente(pW2, err(A)), false);
    assert.equal(P.comprobacionYaRechazada(pW2, err('2026-12-09T20:00:00.000Z')), false); // antes de la cadena
    assert.equal(P.comprobacionYaRechazada(pW2, err('2026-12-09T21:00:00.000Z')), false); // entre dos de la cadena, pero no es de ella
    assert.equal(P.comprobacionYaRechazada(pW2, { credenciales: { estado: 'ok', peticion: A } }), false);
    assert.equal(P.calcularHorasBot({ solicitudes: [DIA], estado: err(A), perfil: pW2, ahora: new Date('2026-12-09T23:00:00Z') }), P.HORAS_NINGUNA);
  });

  test('una pasada lanzada con A que relee W2 (cadena W2 → W → A) la contesta ella: un solo login y un aviso', async () => {
    const r = await montar();
    r.reloj.ir('2026-12-09T22:52:35Z');
    // W y W2 llegaron mientras la pasada dormía (los trajo «Releer los datos»)
    const pW = { ...(await r.leer('perfil.json')), ...P.cambiosComprobarAhora(await r.leer('perfil.json'), W, SECRETOS) };
    await r.poner('perfil.json', { ...pW, ...P.cambiosComprobarAhora(pW, W2, SECRETOS) });
    const e = await r.pasada({ evento: 'schedule', contrasena: 'mala', comprobarAntes: A });
    assert.equal(e.credenciales.estado, 'error');
    assert.equal(e.credenciales.peticion, W2);
    assert.equal(r.malas(), 1);
    assert.deepEqual(r.avisos, [RECHAZO]);
    // y la push de W2 ya no entra ni avisa
    r.reloj.ir('2026-12-09T22:53:10Z');
    await r.pasada({ contrasena: 'mala', comprobarAntes: W2 });
    assert.equal(r.malas(), 1);
    assert.deepEqual(r.avisos, [RECHAZO]);
  });
});
