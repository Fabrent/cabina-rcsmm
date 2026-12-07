// «Comprobar ahora» tras unos secretos nuevos sin perfil (ronda 9, C5): «Guardar y comprobar» guarda los secretos nuevos pero no llega a escribir
// el perfil; luego «Comprobar ahora» mientras una pasada programada (secretos viejos) espera la apertura de las 22:00.
// Se simula el flujo de reservar.yml paso a paso con el reloj simulado: planificar (COMPROBAR_ANTES del commit) →
// sleep → «Releer los datos» → reservar; y después la pasada push que lanzó el commit de «Comprobar ahora».
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { ejecutar, normalizarPerfil, planificar } from '../bot/main.js';
import * as P from '../lib/plan.js';
import { aularioFalso } from './aulario-falso.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false };
const SOL = { id: 'aaa111', fecha: '2026-12-17', desde: '16:00', hasta: '18:00', cabinas: [{ codigo: '101' }], alternativa: 'no' };
const X = '2026-12-01T18:00:00.000Z'; // la última comprobación de cuenta («ok», con la contraseña de entonces)

/** Lo que escribe la app al pulsar «Comprobar ahora» (app.js, comprobarAhora → guardarPerfil), con los secretos que ve. */
function perfilTrasComprobarAhora(p, marca, secretosVistos) {
  return { ...(p || {}), version: 1, ...P.cambiosComprobarAhora(p || {}, marca, secretosVistos) };
}

async function montar() {
  let t = Date.parse('2026-12-09T20:52:40Z'); // la pasada programada «52 20 * * *» (21:52 en Madrid)
  const ahora = () => new Date(t);
  const dormir = async (ms) => {
    t += ms;
  };
  // La persona cambió la contraseña en la web del Aulario: la vieja ya no vale
  const aul = await aularioFalso({ ahora, adelantoMin: 120, usuario: 'lucia', contrasena: 'nueva' });
  limpiar.push(aul.cerrar);
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-verif6-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  const rp = path.join(datos, 'perfil.json');
  // (secretosEn: la fecha que GitHub dio a los secretos con los que se contestó X)
  await writeFile(rp, JSON.stringify({ version: 1, nombre: 'Lucía', comprobar: X, secretosEn: '2026-11-20T10:00:00.000Z', avisos: { ntfy: 'cabina-prueba123' } }));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ version: 1, solicitudes: [SOL], anular: [] }));
  await writeFile(
    path.join(datos, 'estado.json'),
    JSON.stringify({
      credenciales: { estado: 'ok', mensaje: '', comprobado: X, peticion: X, nombre: 'Lucía' },
      reglas: REGLAS,
      reservasActualizado: '2026-12-09T20:00:00Z',
      catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: [{ codigo: '101', nombre: 'Cabina 1' }] },
    }),
  );
  const avisos = [];
  const pasada = ({ evento, usuario, contrasena, comprobarAntes, horasBot = null }) =>
    ejecutar({
      datos,
      evento,
      usuario,
      contrasena,
      comprobarAntes,
      horasBot,
      ahora,
      dormir,
      cliente: new Aulario({ base: aul.base, dormir }),
      notificar: async (_tema, m) => avisos.push(...m),
      log: () => {},
    });
  return {
    aul,
    datos,
    avisos,
    pasada,
    ahora,
    ir: (iso) => (t = Date.parse(iso)),
    avanzar: (ms) => (t += ms),
    leerPerfil: async () => JSON.parse(await readFile(rp, 'utf8')),
    ponerPerfil: (p) => writeFile(rp, JSON.stringify(p)),
  };
}

test('C5 · secretos nuevos sin marca en el perfil + «Comprobar ahora» con una pasada esperando: la contraseña guardada (buena) acaba «ok» y se reserva en la apertura', async () => {
  const e = await montar();
  // Secretos de GitHub (con su updated_at, como los da GET /actions/secrets)
  const secretos = { AULARIO_USUARIO: { valor: 'lucia', updated_at: '2026-11-20T10:00:00Z' }, AULARIO_CONTRASENA: { valor: 'vieja', updated_at: '2026-11-20T10:00:00Z' } };
  const vistos = () => Object.entries(secretos).map(([name, s]) => ({ name, updated_at: s.updated_at }));

  // 1) R1, pasada programada: secretos y COMPROBAR_ANTES (perfil de su commit) se fijan al empezar el job
  const perfilCommitR1 = await e.leerPerfil();
  const r1 = { usuario: secretos.AULARIO_USUARIO.valor, contrasena: secretos.AULARIO_CONTRASENA.valor, comprobarAntes: normalizarPerfil(perfilCommitR1).comprobar };
  const espera = await planificar({ datos: e.datos, evento: 'schedule', ahora: e.ahora(), horasBot: '|52 20 * * *|', comprobarAntes: r1.comprobarAntes });
  assert.equal(espera, 395, 'R1 duerme hasta 45 s antes de las 22:00 de Madrid');

  // 2) 20:55, mientras R1 duerme: «Guardar y comprobar» con la contraseña nueva. Los dos secretos se guardan…
  e.ir('2026-12-09T20:55:00Z');
  secretos.AULARIO_CONTRASENA = { valor: 'nueva', updated_at: '2026-12-09T20:55:00Z' };
  secretos.AULARIO_USUARIO = { valor: 'lucia', updated_at: '2026-12-09T20:55:00Z' };
  // …y guardarPerfil falla (sin red / 5xx): el perfil no cambia (sigue comprobar X; no hay commit ni pasada)
  assert.equal((await e.leerPerfil()).comprobar, X);

  // 3) 20:56: «Ahora no» y «Comprobar ahora» (activo: X está contestada «ok»). Su commit lanza la pasada push W,
  //    que espera en cola detrás de R1 (grupo «reservas»)
  e.ir('2026-12-09T20:56:00Z');
  const W = e.ahora().toISOString();
  await e.ponerPerfil(perfilTrasComprobarAhora(await e.leerPerfil(), W, vistos()));

  // 4) R1 se despierta, «Releer los datos» (git pull: ya ve W) y reserva con SUS secretos (los viejos)
  e.ir('2026-12-09T20:52:40Z');
  e.avanzar(espera * 1000);
  const est1 = await e.pasada({ evento: 'schedule', ...r1, horasBot: '|52 20 * * *|' });
  const tras1 = { credenciales: est1.credenciales, resultado: est1.ultimaEjecucion.resultado, logins: e.aul.st.llamadas['login.php'] ?? 0 };

  // 5) La pasada W arranca al acabar R1: secretos de ahora (la contraseña nueva, buena); COMPROBAR_ANTES = W
  e.avanzar(25_000);
  const w = { usuario: secretos.AULARIO_USUARIO.valor, contrasena: secretos.AULARIO_CONTRASENA.valor, comprobarAntes: W };
  const espera2 = await planificar({ datos: e.datos, evento: 'push', ahora: e.ahora(), comprobarAntes: W });
  e.avanzar(espera2 * 1000);
  const est2 = await e.pasada({ evento: 'push', ...w });

  const perfilFinal = normalizarPerfil(await e.leerPerfil());
  const horas = P.calcularHorasBot({ solicitudes: [SOL], estado: est2, perfil: perfilFinal, ahora: e.ahora() });
  const diag = JSON.stringify({ tras1, tras2: { credenciales: est2.credenciales, resultado: est2.ultimaEjecucion.resultado, solicitud: est2.solicitudes.aaa111 }, logins: e.aul.st.llamadas['login.php'] ?? 0, avisos: e.avisos, HORAS_BOT: horas, soloComprobar: perfilFinal.soloComprobar });
  console.log(`diagnóstico: ${diag}`);
  // La contraseña guardada es la buena: la cuenta acaba «ok» (no «rechazada»), sin aviso falso, y la cabina se reserva
  // en la apertura de las 22:00 (la pasada W llega a tiempo: R1 acaba enseguida)
  assert.equal(est2.credenciales.estado, 'ok', diag);
  assert.equal(est2.solicitudes.aaa111.estado, 'reservada', diag);
  assert.ok(est2.solicitudes.aaa111.conseguida < '2026-12-09T21:02:00.000Z', diag);
  assert.deepEqual(e.avisos.filter((m) => m.includes('no acepta')), [], diag);
  assert.notEqual(horas, P.HORAS_NINGUNA, diag);
});

test('C5 (control) · sin secretos nuevos: la pasada que esperaba contesta «Comprobar ahora» y no hay un 2.º login con la contraseña rechazada', async () => {
  const e = await montar();
  const secretos = [
    { name: 'AULARIO_USUARIO', updated_at: '2026-11-20T10:00:00Z' },
    { name: 'AULARIO_CONTRASENA', updated_at: '2026-11-20T10:00:00Z' },
  ];
  const espera = await planificar({ datos: e.datos, evento: 'schedule', ahora: e.ahora(), horasBot: '|52 20 * * *|', comprobarAntes: X });
  e.ir('2026-12-09T20:56:00Z');
  const W = e.ahora().toISOString();
  await e.ponerPerfil(perfilTrasComprobarAhora(await e.leerPerfil(), W, secretos));
  e.ir('2026-12-09T20:52:40Z');
  e.avanzar(espera * 1000);
  const est1 = await e.pasada({ evento: 'schedule', usuario: 'lucia', contrasena: 'vieja', comprobarAntes: X, horasBot: '|52 20 * * *|' });
  assert.equal(est1.credenciales.estado, 'error');
  assert.equal(est1.credenciales.peticion, W);
  e.avanzar(25_000);
  const est2 = await e.pasada({ evento: 'push', usuario: 'lucia', contrasena: 'vieja', comprobarAntes: W });
  assert.equal(e.aul.st.llamadas['login.php'], 1, 'no vuelve a probar la contraseña rechazada');
  assert.equal(est2.ultimaEjecucion.resultado, 'credenciales_incorrectas');
});

test('cambiosComprobarAhora: «soloComprobar» solo si GitHub no ha vuelto a guardar los secretos de la cuenta desde los de la petición a la que sustituye', () => {
  const M = '2026-12-09T20:56:00.000Z';
  const EN = '2026-11-20T10:00:00.000Z';
  const sec = (u, c) => [
    { name: 'AULARIO_USUARIO', updated_at: u },
    { name: 'AULARIO_CONTRASENA', updated_at: c },
    { name: 'OTRO', updated_at: '2026-12-09T20:55:30Z' },
  ];
  const viejos = sec('2026-11-20T10:00:00Z', '2026-11-20T10:00:00Z');
  const pX = { comprobar: X, secretosEn: EN };
  assert.deepEqual(P.cambiosComprobarAhora(pX, M, viejos), { comprobar: M, soloComprobar: { marca: M, antes: X, cadena: [X] }, secretosEn: EN });
  // «Guardar y comprobar» seguido, con el móvil 8 s por detrás de GitHub: los secretos parecen de después de su marca,
  // pero su fecha es la que guardó
  const G = '2026-12-09T20:50:00.400Z';
  const pG = { comprobar: G, secretosEn: '2026-12-09T20:50:08.000Z' };
  assert.deepEqual(P.cambiosComprobarAhora(pG, M, sec('2026-12-09T20:50:08Z', '2026-12-09T20:50:08Z')).soloComprobar, { marca: M, antes: G, cadena: [G] });
  // …y con el móvil 30 s por delante: unos secretos guardados después (perfil sin escribir) no pasan por los de entonces
  const pA = { comprobar: '2026-12-09T20:50:30.000Z', secretosEn: '2026-12-09T20:50:00.000Z' };
  assert.equal(P.cambiosComprobarAhora(pA, M, sec('2026-12-09T20:50:00Z', '2026-12-09T20:50:10Z')).soloComprobar, null);
  // Secretos guardados después de esa petición (perfil sin escribir), uno solo, sin su fecha, o no se sabe: null
  assert.equal(P.cambiosComprobarAhora(pX, M, sec('2026-11-20T10:00:00Z', '2026-12-09T20:55:00Z')).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora(pX, M, sec('2026-12-09T20:55:00Z', '2026-11-20T10:00:00Z')).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora(pX, M, null).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora(pX, M, [{ name: 'AULARIO_USUARIO' }, { name: 'AULARIO_CONTRASENA' }]).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora(pX, M, viejos.slice(1)).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora({ comprobar: X }, M, viejos).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora({}, M, viejos).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora(null, M, viejos).comprobar, M);
});
