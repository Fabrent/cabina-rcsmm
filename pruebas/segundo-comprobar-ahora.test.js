// «Comprobar ahora» W que sustituye a la petición A que una pasada en marcha acaba rechazando (caso n.º 3 de la ronda 9)
// y cuya ejecución push FALLA en GitHub antes de llegar al bot (ronda 10, hallazgo 5).
// ¿Queda W sin contestar con HORAS_BOT |ninguna|? ¿Un 2.º «Comprobar ahora» (W2, antes = W) vuelve a entrar con la
// contraseña rechazada y a avisar? Reloj simulado y Aulario falso en 127.0.0.1 (nada sale fuera).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { calcularEspera, cuentaDeLaEjecucion, ejecutar, normalizarDoc, normalizarEstado, normalizarPerfil } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

const RECHAZO = '⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.';
// Un día que abre a las 22:00 Madrid del 10 (7 días de antelación): pendiente en todo el recorrido (las reservas se paran)
const DIA = { id: 'v5dia1', fecha: '2026-12-18', desde: '10:00', hasta: '11:00', cabinas: [{ codigo: '102' }], alternativa: 'no' };

/** GET /actions/secrets tal cual: updated_at al segundo, nunca el valor. */
const secretosApi = (iso) => {
  const s = new Date(iso).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return [
    { name: 'AULARIO_USUARIO', created_at: s, updated_at: s },
    { name: 'AULARIO_CONTRASENA', created_at: s, updated_at: s },
  ];
};

async function montar({ inicio }) {
  let t = Date.parse(inicio);
  const reloj = { ahora: () => new Date(t), dormir: async (ms) => void (t += Math.max(0, ms)), ir: (iso) => void (t = Math.max(t, Date.parse(iso))) };
  const aul = await aularioFalso({ ahora: reloj.ahora, adelantoMin: 120 }); // lucia / «buena»
  limpiar.push(aul.cerrar);
  const raiz = await mkdtemp(path.join(tmpdir(), 'segundo-comprobar-'));
  limpiar.push(() => rm(raiz, { recursive: true, force: true }));
  // El «repositorio» y la copia de cada ejecución (checkout / «Releer los datos»: lo que había al leerlo)
  const repo = new Map();
  const poner = (n, o) => repo.set(n, JSON.stringify(o));
  const leer = (n) => JSON.parse(repo.get(n) || '{}');
  const avisos = [];
  let nCopia = 0;
  /** Una ejecución que lee los datos ahora; `durante` corre mientras entra (login.php), antes de guardar su estado. */
  async function pasada({ evento, contrasena, comprobarAntes, fetchImpl = fetch, durante = null }) {
    const datos = path.join(raiz, `c${++nCopia}`, 'datos');
    await mkdir(datos, { recursive: true });
    for (const [n, c] of repo) await writeFile(path.join(datos, n), c);
    let hecho = false;
    const f = async (url, op) => {
      if (durante && !hecho && String(url).endsWith('login.php')) {
        hecho = true;
        await durante();
      }
      return fetchImpl(url, op);
    };
    const est = await ejecutar({
      datos,
      evento,
      usuario: 'lucia',
      contrasena,
      comprobarAntes,
      ahora: reloj.ahora,
      dormir: reloj.dormir,
      cliente: new Aulario({ base: aul.base, dormir: reloj.dormir, fetchImpl: f }),
      notificar: async (_t, m) => avisos.push(...m),
      log: () => {},
    });
    // «Guardar el estado»: solo estado.json (perfil y días los pudo cambiar la app entretanto)
    repo.set('estado.json', await readFile(path.join(datos, 'estado.json'), 'utf8'));
    return est;
  }
  return { reloj, aul, poner, leer, pasada, avisos, logins: () => aul.st.llamadas['login.php'] ?? 0 };
}

const sinRespuesta = async () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};

/** Lo que hace la app al pulsar «Comprobar ahora»: guardarPerfil((p) => P.cambiosComprobarAhora(p, marca, secretos)). */
const pulsarComprobarAhora = (r, marca, secretos) => {
  const p = r.leer('perfil.json');
  r.poner('perfil.json', { ...p, version: 1, ...P.cambiosComprobarAhora(p, marca, secretos) });
  return r.leer('perfil.json');
};

async function hastaElFalloDeW() {
  const X = '2026-12-09T08:00:00.000Z';
  const r = await montar({ inicio: '2026-12-09T08:00:10Z' });
  r.poner('perfil.json', { version: 1, nombre: 'Lucía', comprobar: X, avisos: { ntfy: 'cabina-segundo' } });
  r.poner('solicitudes.json', { version: 1, solicitudes: [DIA], anular: [] });
  const e0 = await r.pasada({ evento: 'push', contrasena: 'buena', comprobarAntes: X });
  assert.equal(e0.credenciales.estado, 'ok');

  // 20:30:00 UTC: «Guardar y comprobar» con la contraseña mal escrita: secretos (al segundo) y luego perfil.comprobar = A
  const guardadosEn = '2026-12-09T20:30:00.400Z';
  const A = '2026-12-09T20:30:01.250Z';
  r.reloj.ir(A);
  r.poner('perfil.json', { ...r.leer('perfil.json'), ...P.cambiosGuardarCuenta(A, secretosApi(guardadosEn)) });
  // Su pasada push: el Aulario no contesta → acaba sin contestar A («No se pudo comprobar tu cuenta (Sin respuesta…)»)
  r.reloj.ir('2026-12-09T20:30:30Z');
  const e1 = await r.pasada({ evento: 'push', contrasena: 'mala', comprobarAntes: A, fetchImpl: sinRespuesta });
  assert.equal(e1.ultimaEjecucion.peticion, A);
  assert.ok(e1.ultimaEjecucion.fin);
  assert.equal(e1.credenciales.peticion, X);
  const hb1 = P.calcularHorasBot({ solicitudes: [DIA], estado: e1, perfil: P.normalizarPerfil(r.leer('perfil.json')), ahora: r.reloj.ahora() });
  assert.notEqual(hb1, P.HORAS_NINGUNA); // con A sin contestar: repescas

  // Repesca 21:52 UTC (programada; COMPROBAR_ANTES = A; secretos «mala»). Ya leyó el perfil A y entra; mientras, la app
  // (con lo último que leyó: A «fallida», «Comprobar ahora» activo) guarda W, que sustituye a A
  r.reloj.ir('2026-12-09T21:52:30Z');
  const W = '2026-12-09T21:52:33.000Z';
  let perfilW = null;
  const e2 = await r.pasada({
    evento: 'schedule',
    contrasena: 'mala',
    comprobarAntes: A,
    durante: async () => {
      perfilW = pulsarComprobarAhora(r, W, secretosApi(guardadosEn));
    },
  });
  assert.deepEqual(perfilW.soloComprobar, { marca: W, antes: A, cadena: [A] }, 'W: «sin secretos nuevos», sustituye a A');
  assert.equal(e2.credenciales.estado, 'error');
  assert.equal(e2.credenciales.peticion, A);
  assert.equal(r.logins(), 2, '1 login con «buena» (X) + 1 con «mala» (A)');
  assert.deepEqual(r.avisos, [RECHAZO]);

  // La ejecución push de W falla en GitHub antes de «Reservar» (p. ej. el paso de privacidad sin respuesta): nada más
  return { r, X, A, W, guardadosEn, perfilW, e2 };
}

test('W (caso n.º 3) cuya ejecución falla en GitHub: ninguna pasada la reintenta (HORAS_BOT |ninguna|): la app no puede prometer «El bot lo reintentará»', async () => {
  const { r, W, e2 } = await hastaElFalloDeW();
  const perfil = P.normalizarPerfil(r.leer('perfil.json'));
  assert.equal(perfil.comprobar, W);
  assert.notEqual(e2.credenciales.peticion, W, 'W sin contestar (la app: cuentaPedida() = W)');
  assert.equal(P.comprobacionPendiente(perfil, e2), false, 'para el bot y HORAS_BOT, W ya no está pendiente');
  const hb = P.calcularHorasBot({ solicitudes: [DIA], estado: e2, perfil, ahora: r.reloj.ahora() });
  assert.equal(hb, P.HORAS_NINGUNA, `HORAS_BOT = ${hb}`);
  assert.equal(P.proximaPasada(hb, r.reloj.ahora()), null, 'no hay «próxima pasada» que lo reintente');
});

test('tras eso, un 2.º «Comprobar ahora» (W2) no vuelve a entrar con la contraseña ya rechazada ni avisa otra vez', async () => {
  const { r, W, guardadosEn } = await hastaElFalloDeW();
  // La app ofrece «Comprobar ahora» («No se pudo comprobar… también puedes pedirlo con «Comprobar ahora»»): W2
  r.reloj.ir('2026-12-09T22:10:00Z');
  const W2 = '2026-12-09T22:10:00.500Z';
  const perfilW2 = pulsarComprobarAhora(r, W2, secretosApi(guardadosEn)); // los secretos siguen siendo los de A
  assert.equal(perfilW2.soloComprobar?.marca, W2);
  const pw2 = normalizarPerfil(perfilW2);
  const prev = normalizarEstado(r.leer('estado.json'));
  console.log(`   W2: soloComprobar = ${JSON.stringify(perfilW2.soloComprobar)}; cuentaDeLaEjecucion = ${JSON.stringify(cuentaDeLaEjecucion(pw2, prev, W2))}`);
  // Su pasada push (COMPROBAR_ANTES = W2; mismos secretos «mala»)
  const espera = calcularEspera({ perfil: pw2, doc: normalizarDoc(r.leer('solicitudes.json')), estado: prev, ahora: r.reloj.ahora(), maxMin: 10, comprobarAntes: W2 });
  r.reloj.ir(new Date(r.reloj.ahora().getTime() + espera * 1000).toISOString());
  const logins0 = r.logins();
  const e3 = await r.pasada({ evento: 'push', contrasena: 'mala', comprobarAntes: W2 });
  console.log(`   pasada de W2: credenciales = ${JSON.stringify({ estado: e3.credenciales.estado, peticion: e3.credenciales.peticion })}; logins nuevos = ${r.logins() - logins0}; avisos = ${r.avisos.length}`);
  assert.equal(e3.credenciales.estado, 'error');
  assert.equal(e3.credenciales.peticion, W2);
  assert.equal(r.logins() - logins0, 0, `la pasada de W2 entra otra vez con la contraseña rechazada (${r.logins() - logins0} login)`);
  assert.deepEqual(r.avisos, [RECHAZO], `avisos: ${JSON.stringify(r.avisos)}`);
});

test('sin fallo de GitHub: W2 desde otro móvil (aún enseña A «fallida») sustituye en la cola a la de W; tampoco vuelve a entrar', async () => {
  const { r, W, guardadosEn } = await hastaElFalloDeW();
  // Justo después de P2, con la ejecución de W pendiente en la cola: otro móvil, abierto antes de P2 y de W (A «fallida»,
  // «Comprobar ahora» activo), lo pulsa. guardarPerfil parte del perfil del repositorio (W) → W2 sustituye a W. Su push es
  // la nueva pendiente: GitHub cancela la de W (una sola pendiente en el grupo «reservas»)
  r.reloj.ir('2026-12-09T21:52:50Z');
  const W2 = '2026-12-09T21:52:50.700Z';
  const perfilW2 = pulsarComprobarAhora(r, W2, secretosApi(guardadosEn));
  assert.equal(perfilW2.soloComprobar?.marca, W2);
  assert.equal(perfilW2.soloComprobar?.antes, W);
  r.reloj.ir('2026-12-09T21:53:10Z');
  const logins0 = r.logins();
  const e3 = await r.pasada({ evento: 'push', contrasena: 'mala', comprobarAntes: W2 });
  assert.equal(e3.credenciales.peticion, W2);
  assert.equal(r.logins() - logins0, 0, `la pasada de W2 entra otra vez con la contraseña rechazada (${r.logins() - logins0} login)`);
  assert.deepEqual(r.avisos, [RECHAZO], `avisos: ${JSON.stringify(r.avisos)}`);
});

test('(control) la cadena de «Comprobar ahora» solo incluye peticiones con los secretos de ahora y se compara por igualdad', () => {
  const A = '2026-12-09T20:30:01.250Z';
  const W = '2026-12-09T21:52:33.000Z';
  const W2 = '2026-12-09T22:10:00.500Z';
  const W3 = '2026-12-09T22:20:00.000Z';
  const viejos = secretosApi('2026-12-09T20:30:00.400Z'); // los de A
  const pW = { comprobar: W, soloComprobar: { marca: W, antes: A, cadena: [A] }, secretosEn: P.fechaSecretosCuenta(viejos) };
  const c2 = P.cambiosComprobarAhora(pW, W2, viejos);
  assert.equal(c2.comprobar, W2);
  assert.equal(c2.soloComprobar.antes, W);
  const c3 = P.cambiosComprobarAhora({ ...pW, ...c2 }, W3, viejos);
  assert.equal(c3.soloComprobar.antes, W2);
  for (const pet of [A, W, W2]) assert.equal(P.comprobacionYaRechazada(P.normalizarPerfil({ comprobar: W3, soloComprobar: c3.soloComprobar }), { credenciales: { estado: 'error', peticion: pet } }), true, pet);
  // Una petición que no es de la cadena (p. ej. otra cuenta guardada desde otro móvil), aunque su marca caiga en medio: no
  const otra = '2026-12-09T21:00:00.000Z';
  assert.equal(P.comprobacionYaRechazada(P.normalizarPerfil({ comprobar: W3, soloComprobar: c3.soloComprobar }), { credenciales: { estado: 'error', peticion: otra } }), false);
  assert.equal(P.comprobacionYaRechazada(P.normalizarPerfil({ comprobar: W3, soloComprobar: c3.soloComprobar }), { credenciales: { estado: 'ok', peticion: A } }), false);
  // Secretos guardados entre A y W (W los vio: sin «soloComprobar», con su fecha): A ya no es de la cadena (su rechazo
  // era de otra contraseña); W sí
  const pWn = { comprobar: W, ...P.cambiosComprobarAhora(pW, W, secretosApi('2026-12-09T21:00:00Z')) };
  assert.equal(pWn.soloComprobar, null);
  const c2b = P.cambiosComprobarAhora(pWn, W2, secretosApi('2026-12-09T21:00:00Z'));
  assert.deepEqual(c2b.soloComprobar, { marca: W2, antes: W, cadena: [W] });
  assert.equal(P.comprobacionYaRechazada(P.normalizarPerfil({ comprobar: W2, soloComprobar: c2b.soloComprobar }), { credenciales: { estado: 'error', peticion: A } }), false);
  // Secretos guardados después de W: nada de «sin secretos nuevos»
  assert.equal(P.cambiosComprobarAhora(pW, W2, secretosApi('2026-12-09T22:00:00Z')).soloComprobar, null);
});

test('(control) con secretos guardados después de A (contraseña nueva), W2 sí entra a comprobarlos', async () => {
  const { r } = await hastaElFalloDeW();
  r.reloj.ir('2026-12-09T22:10:00Z');
  const W2 = '2026-12-09T22:10:00.500Z';
  // «Guardar y comprobar» guardó los secretos (buena) a las 22:05 pero no llegó a escribir el perfil; luego «Comprobar ahora»
  const perfilW2 = pulsarComprobarAhora(r, W2, secretosApi('2026-12-09T22:05:00Z'));
  assert.equal(perfilW2.soloComprobar, null);
  const logins0 = r.logins();
  const e3 = await r.pasada({ evento: 'push', contrasena: 'buena', comprobarAntes: W2 });
  assert.equal(r.logins() - logins0, 1);
  assert.equal(e3.credenciales.estado, 'ok');
  assert.equal(e3.credenciales.peticion, W2);
});
