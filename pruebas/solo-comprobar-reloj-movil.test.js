// «Comprobar ahora» y el reloj del móvil (ronda 10, hallazgos 2 y 4): «sin secretos nuevos» (soloComprobar) se decide con
// el updated_at de los secretos (reloj de GitHub, al segundo) contra la fecha de GitHub que guardó «Guardar y comprobar»
// (perfil.secretosEn), nunca contra la marca del móvil. Aquí hay DOS relojes: el de GitHub/Actions (el simulado, `t`) y el del móvil (t − desfase). La app se imita
// en el mismo orden que app.js: guardarCredenciales (GET clave + PUT usuario, GET clave + PUT contraseña, y luego la marca
// con el reloj del móvil) y comprobarAhora (GET /actions/secrets → P.cambiosComprobarAhora con el perfil del repositorio).
// Las pasadas siguen reservar.yml: secretos y COMPROBAR_ANTES (perfil del commit) al arrancar el job → planificar → sleep
// → «Releer los datos» → reservar. Aulario falso en 127.0.0.1 (nada sale fuera).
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

const AVISO = '⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.';
const RED_MS = 120; // ida o vuelta de una petición del móvil a api.github.com

/** Lo que «Guardar y comprobar» (app.js guardarCredenciales) escribe en el perfil además de la marca del móvil: la fecha
 *  de GitHub de los secretos que acaba de guardar (GET /actions/secrets → P.fechaSecretosCuenta). */
const extraGuardar = (leerSecretos) => ({ secretosEn: P.fechaSecretosCuenta(leerSecretos()) });

async function mundo({ desfaseMs, inicio, contrasenaAulario }) {
  let t = Date.parse(inicio); // reloj de GitHub (servidores de la API y runners)
  const gh = () => new Date(t);
  const movil = () => new Date(t - desfaseMs); // el móvil va `desfaseMs` por detrás
  const avanzar = (ms) => void (t += ms);
  const ir = (iso) => void (t = Math.max(t, Date.parse(iso)));
  const dormir = async (ms) => void (t += ms);
  const aul = await aularioFalso({ ahora: gh, adelantoMin: 120, contrasena: contrasenaAulario });
  limpiar.push(aul.cerrar);
  const raiz = await mkdtemp(path.join(tmpdir(), 'reloj-movil-'));
  limpiar.push(() => rm(raiz, { recursive: true, force: true }));
  const datos = path.join(raiz, 'datos');
  await mkdir(datos);
  const rp = path.join(datos, 'perfil.json');
  const leerPerfil = async () => JSON.parse(await readFile(rp, 'utf8').catch(() => '{}'));
  const escribir = (nombre, o) => writeFile(path.join(datos, nombre), JSON.stringify(o));
  await escribir('perfil.json', { version: 1, nombre: 'Lucía', avisos: { ntfy: 'cabina-reloj-movil' } });
  await escribir('solicitudes.json', { version: 1, solicitudes: [], anular: [] });

  // Secretos de Actions: valor + updated_at como lo da GET /actions/secrets (hora de GitHub, al segundo, sin milésimas)
  const secretos = new Map();
  const putSecreto = (name, valor) => {
    avanzar(RED_MS); // la petición llega a GitHub
    secretos.set(name, { valor, updated_at: new Date(Math.floor(t / 1000) * 1000).toISOString().replace('.000Z', 'Z') });
    avanzar(RED_MS); // la respuesta vuelve al móvil
  };
  const getSecretos = () => {
    avanzar(RED_MS);
    const l = [...secretos].map(([name, s]) => ({ name, created_at: s.updated_at, updated_at: s.updated_at }));
    avanzar(RED_MS);
    return l;
  };

  /** app.js guardarCredenciales: guardarSecreto ×2 (GET public-key + PUT), las fechas de los secretos (GET
   *  /actions/secrets) y después la marca con el reloj del móvil. */
  async function guardarYComprobar(usuario, contrasena) {
    avanzar(2 * RED_MS); // GET public-key
    putSecreto('AULARIO_USUARIO', usuario);
    avanzar(2 * RED_MS); // GET public-key
    putSecreto('AULARIO_CONTRASENA', contrasena);
    const extra = extraGuardar(getSecretos);
    const marca = movil().toISOString();
    const p = await leerPerfil();
    await escribir('perfil.json', { ...(p || {}), version: 1, nombre: 'Lucía', comprobar: marca, soloComprobar: null, ...extra });
    return marca;
  }

  /** app.js comprobarAhora: secretosConFecha() y luego `marca = new Date()` del móvil; guardarPerfil con cambiosComprobarAhora. */
  async function comprobarAhora() {
    const vistos = getSecretos();
    const marca = movil().toISOString();
    const p = await leerPerfil();
    const nuevo = { ...(p || {}), version: 1, ...P.cambiosComprobarAhora(p || {}, marca, vistos) };
    await escribir('perfil.json', nuevo);
    return { marca, perfil: nuevo, vistos };
  }

  const avisos = [];
  /** Una ejecución de reservar.yml: los secretos y COMPROBAR_ANTES se fijan al arrancar el job. */
  function arrancar({ evento, horasBot = null, fetchImpl = fetch }) {
    return (async () => {
      const comprobarAntes = normalizarPerfil(await leerPerfil()).comprobar; // perfil del commit que la lanzó (GITHUB_SHA)
      const usuario = secretos.get('AULARIO_USUARIO')?.valor || '';
      const contrasena = secretos.get('AULARIO_CONTRASENA')?.valor || '';
      return {
        comprobarAntes,
        contrasena,
        planificar: () => planificar({ datos, evento, ahora: gh(), horasBot, comprobarAntes }),
        reservar: () =>
          ejecutar({
            datos,
            evento,
            usuario,
            contrasena,
            comprobarAntes,
            horasBot,
            ahora: gh,
            dormir,
            cliente: new Aulario({ base: aul.base, dormir, fetchImpl }),
            notificar: async (_tema, m) => avisos.push(...m),
            log: () => {},
          }),
      };
    })();
  }
  /** Ejecución completa (planificar → dormir → releer → reservar). */
  async function pasadaEntera(o) {
    const r = await arrancar(o);
    const espera = await r.planificar();
    avanzar(espera * 1000);
    return { est: await r.reservar(), espera, r };
  }
  return { aul, gh, movil, avanzar, ir, escribir, leerPerfil, guardarYComprobar, comprobarAhora, arrancar, pasadaEntera, avisos, secretos, logins: () => aul.st.llamadas['login.php'] ?? 0 };
}

const DIA = { id: 'dia017', fecha: '2026-12-17', desde: '16:00', hasta: '18:00', cabinas: [{ codigo: '101' }], alternativa: 'no' }; // abre el 09-12 a las 22:00 Madrid

/** Caso C5 de control (sin secretos nuevos) con fechas de verdad: la cuenta se guardó con «Guardar y comprobar» hace días;
 *  luego la contraseña se cambió en la web del Aulario y, con una pasada programada esperando las 22:00, «Comprobar ahora». */
async function casoC5Control(desfaseMs) {
  // El Aulario acepta «vieja» hasta que la persona la cambia en su web; aquí se cuentan solo los logins de después
  const m = await mundo({ desfaseMs, inicio: '2026-12-01T17:59:58.300Z', contrasenaAulario: 'vieja' });
  const A = await m.guardarYComprobar('lucia', 'vieja');
  const { est: est0 } = await m.pasadaEntera({ evento: 'push' }); // la push de A: «ok»
  assert.equal(est0.credenciales.estado, 'ok');
  assert.equal(est0.credenciales.peticion, A);
  // Días después: un día programado (abre el 09-12 a las 22:00 Madrid) y la contraseña cambiada en la web del Aulario
  await m.escribir('solicitudes.json', { version: 1, solicitudes: [DIA], anular: [] });
  m.ir('2026-12-09T20:52:40Z');
  const loginsAntes = m.logins();
  // Para contar los intentos con la contraseña ya no válida, el Aulario deja de aceptar «vieja»: otro Aulario falso
  const nuevo = await aularioFalso({ ahora: m.gh, adelantoMin: 120, contrasena: 'nueva' });
  limpiar.push(nuevo.cerrar);
  m.aul.base = nuevo.base; // (las pasadas que arrancan desde ahora usan este)
  const loginsRechazados = () => nuevo.st.llamadas['login.php'] ?? 0;

  // R1, programada de las 20:52 UTC: secretos («vieja») y COMPROBAR_ANTES = A al arrancar; duerme hasta las 21:59:15
  const r1 = await m.arrancar({ evento: 'schedule', horasBot: '|52 20 * * *|' });
  assert.equal(r1.comprobarAntes, A);
  const espera1 = await r1.planificar();
  assert.ok(espera1 > 300, `R1 duerme hasta la apertura (${espera1} s)`);
  // 20:56: «Comprobar ahora» (cuenta «ok», sin nada pendiente: botón activo). Su commit lanza la push W, en cola tras R1
  m.ir('2026-12-09T20:56:00Z');
  const ca = await m.comprobarAhora();
  // R1 se despierta (20:52:40 + espera), relee (ve W) y entra para reservar con la contraseña vieja
  m.ir(new Date(Date.parse('2026-12-09T20:52:40Z') + espera1 * 1000).toISOString());
  const est1 = await r1.reservar();
  // W: arranca al acabar R1 (secretos de ahora = los mismos, «vieja»; COMPROBAR_ANTES = W)
  m.avanzar(20_000);
  const { est: est2 } = await m.pasadaEntera({ evento: 'push' });
  return { A, secretos: Object.fromEntries([...m.secretos].map(([k, v]) => [k, v.updated_at])), W: ca.marca, soloComprobar: ca.perfil.soloComprobar, tras1: est1.credenciales, tras2: est2.credenciales, rechazados: loginsRechazados(), loginsAntes, avisos: m.avisos.slice() };
}

/** El caso del arreglo 3 (app aún sin leer el rechazo): «Guardar y comprobar» con una contraseña mal escrita; su pasada no
 *  obtiene respuesta del Aulario (la app: «No se pudo comprobar…, también puedes pedirlo con «Comprobar ahora»»); la
 *  pasada programada siguiente entra y el Aulario la rechaza; con la app aún sin ese estado, «Comprobar ahora». */
async function casoArreglo3(desfaseMs) {
  const m = await mundo({ desfaseMs, inicio: '2026-12-09T07:59:58.300Z', contrasenaAulario: 'buena' });
  const X = await m.guardarYComprobar('lucia', 'buena');
  await m.pasadaEntera({ evento: 'push' });
  await m.escribir('solicitudes.json', { version: 1, solicitudes: [DIA], anular: [] });
  const base = m.logins();
  // 21:51 Madrid: la contraseña nueva, mal escrita
  m.ir('2026-12-09T20:50:59.700Z');
  const A = await m.guardarYComprobar('lucia', 'mala');
  assert.ok(A > X);
  // P1, la push de A: espera a las 22:00 y el Aulario, saturado, no contesta → A sin contestar
  const sinRespuesta = async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  const { est: est1 } = await m.pasadaEntera({ evento: 'push', fetchImpl: sinRespuesta });
  assert.equal(est1.ultimaEjecucion.peticion, A);
  assert.equal(est1.ultimaEjecucion.resultado, 'error');
  // P2, la programada de las 22:52 UTC (commit con A, secretos «mala»): entra y el Aulario la rechaza
  m.ir('2026-12-09T22:52:40Z');
  const { est: est2 } = await m.pasadaEntera({ evento: 'schedule' });
  assert.equal(est2.credenciales.estado, 'error');
  assert.equal(est2.credenciales.peticion, A);
  // La app, abierta con el estado de P1 («fallida»: «Comprobar ahora» activo), lo pulsa
  m.avanzar(30_000);
  const ca = await m.comprobarAhora();
  // P3: la push de W (mismos secretos «mala»)
  m.avanzar(15_000);
  const { est: est3 } = await m.pasadaEntera({ evento: 'push' });
  return { A, W: ca.marca, soloComprobar: ca.perfil.soloComprobar, secretos: Object.fromEntries([...m.secretos].map(([k, v]) => [k, v.updated_at])), loginsMala: m.logins() - base, avisos: m.avisos.slice(), cred: est3.credenciales, resultado3: est3.ultimaEjecucion.resultado };
}

describe('«Comprobar ahora» y el reloj del móvil que hizo «Guardar y comprobar»', () => {
  test('C5 control, relojes iguales: soloComprobar {W, A}; la pasada que esperaba contesta W y no hay 2.º login con la contraseña rechazada', async () => {
    const r = await casoC5Control(0);
    const diag = JSON.stringify(r);
    assert.deepEqual(r.soloComprobar, { marca: r.W, antes: r.A, cadena: [r.A] }, diag);
    assert.equal(r.rechazados, 1, diag);
    assert.equal(r.tras2.estado, 'error', diag);
    assert.equal(r.tras2.peticion, r.W, diag);
    assert.deepEqual(r.avisos, [AVISO], diag);
  });

  test('C5 control, móvil 1,5 s por detrás de GitHub: lo mismo (sin secretos nuevos, un solo login con la contraseña rechazada)', async () => {
    const r = await casoC5Control(1500);
    const diag = JSON.stringify(r);
    console.log(`  diagnóstico C5 (1,5 s): ${diag}`);
    assert.deepEqual(r.soloComprobar, { marca: r.W, antes: r.A, cadena: [r.A] }, `«Comprobar ahora» cree que los secretos cambiaron después de A: ${diag}`);
    assert.equal(r.rechazados, 1, `logins con la contraseña rechazada: ${r.rechazados} — ${diag}`);
  });

  test('arreglo 3, relojes iguales: la push de W copia el rechazo (1 login con «mala», 1 aviso)', async () => {
    const r = await casoArreglo3(0);
    const diag = JSON.stringify(r);
    assert.deepEqual(r.soloComprobar, { marca: r.W, antes: r.A, cadena: [r.A] }, diag);
    assert.equal(r.loginsMala, 1, diag);
    assert.deepEqual(r.avisos, [AVISO], diag);
    assert.equal(r.cred.peticion, r.W, diag);
    assert.equal(r.resultado3, 'credenciales_incorrectas', diag);
  });

  test('arreglo 3, móvil 1,5 s por detrás de GitHub: igual (sin 2.º login con «mala» ni 2.º aviso)', async () => {
    const r = await casoArreglo3(1500);
    const diag = JSON.stringify(r);
    console.log(`  diagnóstico arreglo 3 (1,5 s): ${diag}`);
    assert.deepEqual(r.soloComprobar, { marca: r.W, antes: r.A, cadena: [r.A] }, diag);
    assert.equal(r.loginsMala, 1, `logins con «mala»: ${r.loginsMala} — ${diag}`);
    assert.deepEqual(r.avisos, [AVISO], `avisos: ${diag}`);
  });

  test('móvil 0,5 s por detrás: soloComprobar no puede depender de en qué parte del segundo cayó el PUT (comparando con la marca del móvil fallaba en ~40 % de los casos)', async () => {
    // El PUT de la contraseña llega a GitHub a hh:mm:ss + f; la marca del móvil es ese instante + vuelta (120 ms) − desfase
    const res = [];
    for (const f of [0.05, 0.2, 0.35, 0.5, 0.65, 0.8, 0.95]) {
      const put = Date.parse('2026-12-01T18:00:00.000Z') + f * 1000;
      const updated = new Date(Math.floor(put / 1000) * 1000).toISOString().replace('.000Z', 'Z');
      const sec = [
        { name: 'AULARIO_USUARIO', updated_at: updated },
        { name: 'AULARIO_CONTRASENA', updated_at: updated },
      ];
      const A = new Date(put + RED_MS - 500).toISOString();
      res.push({ f, ok: !!P.cambiosComprobarAhora({ comprobar: A, ...extraGuardar(() => sec) }, '2026-12-09T20:56:00.000Z', sec).soloComprobar });
    }
    console.log(`  0,5 s por detrás → soloComprobar según la fracción de segundo del PUT: ${JSON.stringify(res)}`);
    assert.ok(res.every((x) => x.ok), JSON.stringify(res));
  });
});

test('fechaSecretosCuenta + cambiosComprobarAhora: se compara con la fecha de GitHub guardada en el perfil, no con el reloj del móvil', () => {
  const sec = (u, c) => [
    { name: 'AULARIO_USUARIO', updated_at: u },
    { name: 'AULARIO_CONTRASENA', updated_at: c },
    { name: 'OTRO', updated_at: '2026-12-09T23:00:00Z' }, // otros secretos no cuentan
  ];
  const W = '2026-12-09T22:00:00.000Z';
  assert.equal(P.fechaSecretosCuenta(sec('2026-12-09T20:51:00Z', '2026-12-09T20:51:01Z')), '2026-12-09T20:51:01.000Z');
  assert.equal(P.fechaSecretosCuenta(null), null);
  assert.equal(P.fechaSecretosCuenta([{ name: 'AULARIO_USUARIO', updated_at: '2026-12-09T20:51:00Z' }]), null);
  assert.equal(P.fechaSecretosCuenta([{ name: 'AULARIO_USUARIO' }, { name: 'AULARIO_CONTRASENA', updated_at: 'x' }]), null);
  // Móvil 1,5 s atrasado: marca A antes que la fecha de GitHub de sus propios secretos; con secretosEn sí son «de antes»
  const A = '2026-12-09T20:50:59.700Z';
  const enA = P.fechaSecretosCuenta(sec('2026-12-09T20:51:00Z', '2026-12-09T20:51:01Z'));
  assert.equal(P.cambiosComprobarAhora({ comprobar: A }, W, sec('2026-12-09T20:51:00Z', '2026-12-09T20:51:01Z')).soloComprobar, null); // (sin el dato: no se sabe)
  assert.deepEqual(P.cambiosComprobarAhora({ comprobar: A, secretosEn: enA }, W, sec('2026-12-09T20:51:00Z', '2026-12-09T20:51:01Z')).soloComprobar, { marca: W, antes: A, cadena: [A] });
  // Tras otro «Comprobar ahora» (el perfil conserva secretosEn): igual
  assert.deepEqual(P.cambiosComprobarAhora({ comprobar: '2026-12-09T21:30:00.000Z', secretosEn: enA }, W, sec('2026-12-09T20:51:00Z', '2026-12-09T20:51:01Z')).soloComprobar, { marca: W, antes: '2026-12-09T21:30:00.000Z', cadena: ['2026-12-09T21:30:00.000Z'] });
  // Secretos guardados después (perfil sin escribir): null, también con secretosEn
  assert.equal(P.cambiosComprobarAhora({ comprobar: A, secretosEn: enA }, W, sec('2026-12-09T20:51:00Z', '2026-12-09T20:55:00Z')).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora({ comprobar: A, secretosEn: enA }, W, sec('2026-12-09T20:55:00Z', '2026-12-09T20:51:01Z')).soloComprobar, null);
  // Sin secretos o sin saberlo: null
  assert.equal(P.cambiosComprobarAhora({ comprobar: A, secretosEn: enA }, W, null).soloComprobar, null);
  assert.equal(P.cambiosComprobarAhora({ comprobar: A, secretosEn: enA }, W, sec('2026-12-09T20:51:00Z', '2026-12-09T20:51:01Z').slice(1)).soloComprobar, null);
  // secretosEn de un «Guardar y comprobar» anterior que quedó (p. ej. una versión vieja de la app no lo puso): solo puede
  // ser más vieja que los secretos de ahora → null (lo prudente)
  assert.equal(P.cambiosComprobarAhora({ comprobar: '2026-12-09T21:00:00.000Z', secretosEn: '2026-12-01T10:00:00.000Z' }, W, sec('2026-12-09T20:51:00Z', '2026-12-09T20:51:01Z')).soloComprobar, null);
});
