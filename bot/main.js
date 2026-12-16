#!/usr/bin/env node
// Bot de reservas de cabinas del RCSMM (Aulario de CÓDEX).
// Lo ejecuta GitHub Actions dentro del repositorio privado («espacio») de cada persona:
//   node bot/main.js planificar --datos <carpeta>   → segundos de espera hasta una apertura cercana
//   node bot/main.js reservar   --datos <carpeta>   → hace el trabajo y escribe <carpeta>/estado.json
// Lee perfil.json y solicitudes.json (los escribe la app) y solo escribe estado.json.

import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as P from '../lib/plan.js';
import { Aulario, ErrorAulario } from './aulario.js';
import { avisar } from './avisos.js';
import { acabarLlenado, anotarLlenado, avisarFallosDeLimpieza, cancelarLlenado, esperarLlenado, limpiarDuplicadas, reservaDeCabina, V as VOLEA, volea, voleaPorRevisar } from './volea.js';

export const ARCHIVOS = { perfil: 'perfil.json', solicitudes: 'solicitudes.json', estado: 'estado.json' };

const VENTANA_RAFAGA_MS = 60_000; // tras la apertura sigue intentándolo 1 minuto
const PAUSA_RAFAGA_MS = 4_000;
const PAUSA_PRORROGA_MS = 12_000; // tras el primer minuto, si el Aulario no contesta, vueltas más espaciadas
// Si a su hora el Aulario aún no deja (su reloj puede ir unos minutos tarde), tras el primer minuto se sigue mirando
// cada 30 s hasta 10 min después. Cuenta como «aún no» el aviso de plazo, una lista vacía y un aviso que no se conoce
const PRORROGA_FUERA_PLAZO_MS = 10 * 60_000;
const PAUSA_FUERA_PLAZO_MS = 30_000;
const MOTIVOS_SIN_ABRIR = new Set(['fuera_de_plazo', 'sin_resultados', 'aviso']);
const RED_LISTA_PRORROGA = { intentos: 1, timeoutMs: 8_000 }; // la lista antes de cada vuelta de la prórroga: sin colgarse
const ESPERA_INTERNA_MAX_MS = 150_000; // el bot solo espera por sí mismo aperturas muy cercanas
const ANTELACION_ARRANQUE_S = 45; // el paso "sleep" despierta al bot 45 s antes de la apertura
// …y 2 min antes si la apertura va con volea: entrar en el Aulario puede tardar si ya va atascado antes de las 22:00
// (siempre por debajo de ESPERA_INTERNA_MAX_MS: si no, la pasada no esperaría por sí misma a la apertura)
const ANTELACION_VOLEA_S = 120;
const ESPERA_MAX_NO_PROGRAMADA_MIN = 10; // si la app guarda algo justo antes de una apertura, esa pasada hace de francotirador
const AGRUPAR_MS = 30_000; // aperturas a menos de 30 s entre sí van en la misma ráfaga
const RECIEN_ABIERTA_MS = 5 * 60_000; // si GitHub arrancó tarde y la apertura fue hace menos de esto, ráfaga igualmente
const MARGEN_APERTURA_MS = 2_000; // lo de antes de una apertura (lista, anulaciones) acaba como tarde esto antes
const RED_RAFAGA = { intentos: 1, timeoutMs: 45_000 }; // en la ráfaga: una espera larga mejor que tres cortas (buscar no repite nada)
const RED_COMPARTIDA = { intentos: 1, timeoutMs: 20_000 }; // ráfaga con otros días esperando su turno
// Tras una volea (bot/volea.js) el Aulario puede ir atascado: esperas largas, como un navegador
const RED_VOLEA = { intentos: 1, timeoutMs: 60_000 };
const ESPERA_RESERVA_VOLEA_MS = 90_000;
const TURNO_COMPARTIDO_MS = 25_000; // en una ráfaga compartida, tras una «ocupada» se cede el turno si ya lleva esto
// Una pasada HH:52 se encarga de las aperturas de HH+1:00 a HH+1:45 (antelación en horas, de 15 en 15 min):
// tras una ráfaga espera a la siguiente, y el presupuesto llega hasta la última
const OTRA_APERTURA_MAX_MS = 50 * 60_000;
// …y como esa pasada atiende objetivos hasta las HH+1:54, una apertura «huérfana» (su pasada ya debió empezar)
// está a menos de esto de cualquier momento posterior: es lo que espera por ella una pasada lanzada desde la app
const HUERFANA_MAX_MS = 64 * 60_000;
// Tras una espera dentro de la pasada más larga que esto, lo que la app guardó entretanto (días quitados, pausa)
// se relee un poco antes de la apertura, como hace el paso «Releer los datos» de reservar.yml tras el sleep
const RELEER_SI_ESPERA_MS = 3 * 60_000;
const RELEER_ANTES_MS = 40_000;
// …y si lo leído al arrancar es de más de 45 s antes de la apertura (la pasada despertó antes por la volea), se relee
// también aunque al final no vaya la volea o los pasos de antes fuesen lentos, mientras queden al menos 20 s (el git pull
// suele tardar 1-2 s; si tarda sus 15 s máximos, la volea empieza igual antes de la hora, con menos preparación)
const RELEER_DATOS_VIEJOS_MS = RELEER_ANTES_MS + 5_000;
const RELEER_MIN_MS = 20_000;
const PRESUPUESTO_PASADA_MS = 50 * 60_000; // ninguna pasada trabaja más de esto (sin contar la espera inicial)
const ESPERA_DUDOSA_MS = 10 * 60_000; // tras una respuesta dudosa, ni en esa pasada ni en estos minutos se reserva otra vez ese día
// Con más días en la misma ráfaga, una reserva colgada no puede dejar a los demás sin su minuto
// (la duda se resuelve con la lista: tras una respuesta dudosa no se vuelve a reservar ese día)
const ESPERA_RESERVA_COMPARTIDA_MS = 30_000;
const LISTA_FRESCA_MS = 2 * 60_000; // lo ya abierto se compara con una lista de hace menos de esto
const REPESCA_FUERA_PLAZO_MS = 4 * 3600e3; // «fuera de plazo» ya pasada la apertura: se mira otra vez en las repescas
const MAX_CANDIDATAS = 3;
const MAX_INTENTOS_PASADA = 25;
const MAX_INTENTOS_RAFAGA = 50;
const MAX_INTENTOS_TOTAL = 120;
const CATALOGO_CADUCA_MS = 3 * 86400e3;
const RESERVAS_CADUCAN_MS = 6 * 3600e3;
const ETIQUETAS_CADUCAN_MS = 7 * 86400e3;
const ETIQUETAS = ['Texto45', 'Texto46', 'Texto47', 'Texto48', 'Texto49', 'Texto50', 'Texto51', 'Texto52', 'Texto53', 'Texto54', 'Texto55', 'Texto56', 'Texto57', 'Texto98', 'Texto103', 'Texto104'];
// En la ráfaga se repite con estos motivos; con 'confirmar' y 'por_confirmar' solo se vuelve a mirar la lista
const MOTIVOS_RAFAGA = new Set(['fuera_de_plazo', 'sin_resultados', 'aviso', 'ocupadas', 'horario', 'respuesta', 'confirmar', 'por_confirmar', 'red', 'http', 'formato']);

// ---------------------------------------------------------------- lectura y normalización

async function leer(ruta, avisos) {
  try {
    return JSON.parse(await readFile(ruta, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') avisos.push(`No se pudo leer ${path.basename(ruta)}`);
    return null;
  }
}

/** Lo que guardó la app (perfil y días), tal cual, para ver luego si cambió (null si no se puede leer). */
async function huellaDatos(ruta) {
  const leerTal = (k) => readFile(ruta(k), 'utf8').catch((e) => (e?.code === 'ENOENT' ? '' : Promise.reject(e)));
  try {
    return `${await leerTal('perfil')}\n${await leerTal('solicitudes')}`;
  } catch {
    return null;
  }
}

async function escribirAtomico(ruta, datos) {
  await mkdir(path.dirname(ruta), { recursive: true });
  const tmp = `${ruta}.tmp`;
  await writeFile(tmp, `${JSON.stringify(datos, null, 2)}\n`);
  await rename(tmp, ruta);
}

export const normalizarPerfil = P.normalizarPerfil;
export const normalizarDoc = P.normalizarDoc;

export function normalizarEstado(e) {
  const o = e && typeof e === 'object' ? e : {};
  return {
    version: 1,
    actualizado: o.actualizado || null,
    credenciales: o.credenciales && typeof o.credenciales === 'object' ? o.credenciales : { estado: 'pendiente' },
    reglas: o.reglas && typeof o.reglas === 'object' ? o.reglas : null,
    catalogo: o.catalogo && Array.isArray(o.catalogo.aulas) ? o.catalogo : { actualizado: null, aulas: [], servicios: [] },
    reservas: Array.isArray(o.reservas) ? o.reservas : [],
    reservasActualizado: o.reservasActualizado || null,
    solicitudes: o.solicitudes && typeof o.solicitudes === 'object' && !Array.isArray(o.solicitudes) ? o.solicitudes : {},
    anuladas: Array.isArray(o.anuladas) ? o.anuladas.slice(-100) : [],
    centro: o.centro || null,
    ultimaEjecucion: o.ultimaEjecucion || null,
    // Lo apuntado en las últimas aperturas con volea (tiempos, respuestas) y lo aprendido del Aulario
    aperturas: Array.isArray(o.aperturas) ? o.aperturas.slice(-VOLEA.APERTURAS_MAX) : [],
    aulario: o.aulario && typeof o.aulario === 'object' && !Array.isArray(o.aulario) ? o.aulario : {},
  };
}

const edad = (iso, t) => (iso && !Number.isNaN(Date.parse(iso)) ? t - Date.parse(iso) : Infinity);

/** Valores sueltos de la configuración del centro (números y textos cortos; sin los textos largos). */
function configCentro(cfg) {
  const out = {};
  for (const [k, v] of Object.entries(cfg && typeof cfg === 'object' ? cfg : {})) {
    if (Object.keys(out).length >= 80 || !/^[A-Za-z0-9_]{1,60}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string' && v.length <= 40 && !/[<>]/.test(v)) out[k] = v;
  }
  return out;
}

function primerNombre(completo) {
  const s = P.limpiarTexto(completo, 80);
  if (!s) return '';
  const parte = s.includes(',') ? s.split(',')[1] : s;
  const n = (parte.trim().split(/\s+/)[0] || '').toLowerCase();
  return n ? n[0].toUpperCase() + n.slice(1, 20) : '';
}

// ---------------------------------------------------------------- planificar

/** Siguiente apertura posible que aún no ha llegado (con normas aparte para no lectivos hay dos). */
const siguienteApertura = (s, reglas, ajuste, t) => P.aperturasDe(s, reglas, ajuste).lista.find((x) => x > t && x < P.inicioDe(s)) || null;

/** Siguiente apertura posible a la que merece la pena esperar, si aún no se vio abierto. Con `probarYa`, solo si
 *  ya se probó después de la última que pasó (si no, se prueba ya: p. ej. abrió a las 22:00 y no se ha mirado desde
 *  entonces). Sin lista de reservas no se puede probar lo ya abierto, así que entonces se espera a la apertura. */
function otraApertura(s, e, reglas, ajuste, t, probarYa = true) {
  if (e?.vistaAbierta) return null;
  const ua = P.ultimaApertura(s, reglas, ajuste, t);
  if (probarYa && ua && !(Date.parse(e?.ultimoIntento) >= ua.getTime())) return null;
  return siguienteApertura(s, reglas, ajuste, t);
}

/** ¿Se encarga de ese objetivo otra pasada programada de HORAS_BOT que aún no ha empezado?
 *  (horaCronUTC reparte cada apertura a una sola pasada). Sin la variable (null), no se sabe: como si no. */
export function deOtraPasada(c, ahora, horasBot) {
  if (horasBot == null) return false;
  const todas = horasBot === '' || horasBot === P.HORAS_TODAS;
  if (!todas && !String(horasBot).includes(`|${P.cronDeHora(P.horaCronUTC(c))}|`)) return false; // esa pasada no está: mejor esperar aquí
  return P.pasadaDe(c) > ahora; // la pasada HH:52 UTC a la que toca aún no ha empezado
}

/** Qué comprobación de cuenta puede contestar una ejecución cuyos secretos cubren `comprobarAntes` (la marca del commit
 *  que la lanzó, o la ya rechazada de su cadena: comprobacionDeLaEjecucion; null = sin ese dato, la del perfil). Los
 *  secretos se fijan al arrancar: una petición posterior puede traer una contraseña que esta ejecución no tiene
 *  (`pedidaTarde`); la contesta la ejecución que lanzó ese cambio. Pero esta sí contesta la suya (`cubierta`) si es
 *  posterior a la última contestada: así no pierde la apertura para la que esperaba. */
export function cuentaDeLaEjecucion(perfil, previo, comprobarAntes) {
  // «Comprobar ahora» no cambia los secretos: si la petición del commit es de su cadena (la que sustituyó, u otra de antes
  // con esos mismos secretos), los de esta ejecución siguen siendo los de ahora y la contesta ella (si no, la pasada
  // siguiente volvería a probar una contraseña ya rechazada)
  const solo = perfil.soloComprobar;
  const sinSecretosNuevos = !!solo && solo.marca === perfil.comprobar && P.mismosSecretos(solo, comprobarAntes);
  const pedidaTarde = comprobarAntes != null && (perfil.comprobar || '') !== comprobarAntes && !sinSecretosNuevos;
  const ultima = Date.parse(previo.credenciales?.peticion) || 0;
  const cubierta = pedidaTarde && comprobarAntes && Date.parse(comprobarAntes) > ultima ? comprobarAntes : null;
  const pideComprobar = pedidaTarde ? !!cubierta : P.comprobacionPendiente(perfil, previo);
  return { pedidaTarde, cubierta, pideComprobar };
}

/** Una marca de petición tal como la escribe la app (toISOString); la línea de órdenes solo saca esto a GITHUB_OUTPUT. */
const RE_MARCA = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** COMPROBAR_ANTES de una ejecución (la comprobación de cuenta que cubren sus secretos), del perfil del commit que la
 *  lanzó (`perfilInicio`) y del estado al arrancar: su `comprobar`. Si es un «Comprobar ahora» cuyos secretos ya se
 *  rechazaron en otra petición de su cadena (P.comprobacionYaRechazada), esa petición rechazada: los mismos secretos
 *  cubren las dos, y así esta ejecución no da por «cubierta» la suya (cuentaDeLaEjecucion) ni vuelve a entrar con esa
 *  contraseña aunque, antes de «Releer los datos», la app guarde otra cuenta (un perfil ya sin esa cadena). Su respuesta
 *  ya se sabe: el rechazo. '' si no hay ninguna que valga (entonces no cubre ninguna). */
export function comprobacionDeLaEjecucion(perfilInicio, estado) {
  const comprobar = perfilInicio?.comprobar || '';
  if (!RE_MARCA.test(comprobar)) return '';
  if (!P.comprobacionYaRechazada(perfilInicio, estado)) return comprobar;
  const rechazada = estado.credenciales.peticion;
  return RE_MARCA.test(rechazada) ? rechazada : '';
}

/** Segundos que conviene dormir antes de lanzar `reservar` (solo en pasadas programadas). */
export function calcularEspera({ perfil, doc, estado, ahora, maxMin = P.ESPERA_MAX_MIN, horasBot = null, comprobarAntes = null, programada = true, volea = false }) {
  // Con la contraseña rechazada, esperar solo si esta ejecución va a poder comprobar otra (la misma regla que al reservar)
  if (perfil.pausado || (estado.credenciales?.estado === 'error' && !cuentaDeLaEjecucion(perfil, estado, comprobarAntes).pideComprobar)) return 0;
  const limite = ahora.getTime() + maxMin * 60000;
  let mejor = null;
  let deMejor = null;
  const suyas = []; // (ms) las aperturas que atiende esta pasada: no las de otra pasada de HORAS_BOT que aún no ha empezado
  for (const s of doc.solicitudes) {
    if (P.validarSolicitud(s).length) continue;
    const est = estado.solicitudes[s.id];
    if (!P.estaPendiente(s, est, ahora)) continue;
    const { cuando } = P.proximoObjetivo(s, est, estado.reglas, perfil.apertura, ahora);
    // Una apertura de hace nada que aún no tuvo su ráfaga (GitHub arrancó tarde): ya, sin dormir hasta la siguiente
    if (objetivoReciente(s, est, estado.reglas, perfil.apertura, ahora, cuando)) return 0;
    // Con normas aparte para no lectivos queda otra apertura posible, conteste lo que conteste el Aulario a la primera
    const otra = otraApertura(s, est, estado.reglas, perfil.apertura, ahora);
    for (const c of [cuando, otra]) {
      if (!c || c <= ahora || deOtraPasada(c, ahora, horasBot)) continue;
      suyas.push(c.getTime());
      if (c.getTime() <= limite && (!mejor || c < mejor)) {
        mejor = c;
        deMejor = s;
      }
    }
  }
  if (!mejor) return 0;
  // Con antelación en horas, el «sleep» no pasa de largo los cuartos de hora de por medio: un día que la app añada
  // mientras tanto y abra en uno de ellos lo atiende esta pasada (la push de ese cambio va en cola detrás de ella y
  // llegaría tarde). Desde el corte espera el propio bot, que relee antes de cada cuarto de hora (aperturas →
  // aperturaPosibleAntes). Pero sin quitarle a la pasada nada de lo que atendería arrancando para `mejor` (su presupuesto
  // cuenta desde que arranca): sus aperturas conocidas hasta donde le llegaría, también las de después del objetivo, y la
  // prórroga de la última si el Aulario no contesta (RECIEN_ABIERTA_MS). Una pasada push llega hasta sus huérfanas
  // (HUERFANA_MAX_MS) y alarga su presupuesto para la prórroga de cada una. El corte, en el primer cuarto desde el que
  // llega a todo eso (no siempre el primero: p. ej. con el objetivo a más de 50 min); si desde ninguno, sin corte
  const arranque = ANTELACION_ARRANQUE_S * 1000;
  const alcance = programada ? PRESUPUESTO_PASADA_MS : HUERFANA_MAX_MS;
  const ultima = Math.max(...suyas.filter((c) => c <= mejor.getTime() - arranque + alcance));
  const cubrir = ultima + (programada ? RECIEN_ABIERTA_MS : 0);
  let corte = cuartoAntes(estado.reglas, perfil.apertura, deMejor, ahora.getTime() + arranque, mejor.getTime());
  while (corte && corte - arranque + alcance < cubrir) corte = cuartoAntes(estado.reglas, perfil.apertura, deMejor, corte, mejor.getTime());
  // Con volea (y si lo que despierta es su apertura principal), un poco antes
  const conVolea = volea && perfil.volea !== false && !corte && esAperturaPrincipal(deMejor, estado.reglas, perfil.apertura, mejor.getTime());
  return Math.max(0, Math.floor(((corte ?? mejor.getTime()) - ahora.getTime()) / 1000) - (conVolea ? ANTELACION_VOLEA_S : ANTELACION_ARRANQUE_S));
}

export async function planificar({ datos, evento, ahora = new Date(), horasBot = null, comprobarAntes = null, volea = false }) {
  const avisos = [];
  const perfil = normalizarPerfil(await leer(path.join(datos, ARCHIVOS.perfil), avisos));
  const doc = normalizarDoc(await leer(path.join(datos, ARCHIVOS.solicitudes), avisos));
  const estado = normalizarEstado(await leer(path.join(datos, ARCHIVOS.estado), avisos));
  // Las pasadas programadas pueden esperar hasta ~1 h; las lanzadas desde la app solo unos minutos
  const maxMin = evento === 'schedule' ? P.ESPERA_MAX_MIN : ESPERA_MAX_NO_PROGRAMADA_MIN;
  return calcularEspera({ perfil, doc, estado, ahora, maxMin, horasBot: evento === 'schedule' ? horasBot : null, comprobarAntes, programada: evento === 'schedule', volea });
}

// ---------------------------------------------------------------- reservar

export async function ejecutar({
  datos,
  evento = 'manual',
  usuario = '',
  contrasena = '',
  centroPreferido = '',
  ahora = () => new Date(),
  dormir = (ms) => new Promise((r) => setTimeout(r, ms)),
  cliente = null,
  notificar = avisar,
  log = (...a) => console.log(...a),
  enmascarar = () => {},
  horasBot = null,
  comprobarAntes = null,
  actualizarDatos = async () => {}, // en GitHub: trae lo que la app guardó mientras la pasada esperaba (git pull)
  // Disparos directos en la apertura (bot/volea.js): la línea de órdenes la activa; `"volea": false` en el perfil la quita
  volea: conVolea = process.env.CABINA_VOLEA_FORZADA === '1',
} = {}) {
  const ruta = (k) => path.join(datos, ARCHIVOS[k]);
  // (lo que tenía guardado la app al empezar la pasada, tal cual: si luego cambia, la app guardó algo mientras tanto, y
  //  en GitHub la pasada que eso lanzó espera a que acabe esta; ver mirarApp en bot/volea.js)
  const huellaInicio = huellaDatos(ruta);
  const avisosLectura = [];
  const perfil = normalizarPerfil(await leer(ruta('perfil'), avisosLectura));
  const doc = normalizarDoc(await leer(ruta('solicitudes'), avisosLectura));
  const previo = normalizarEstado(await leer(ruta('estado'), avisosLectura));
  const estado = structuredClone(previo);
  const { pedidaTarde, cubierta, pideComprobar } = cuentaDeLaEjecucion(perfil, previo, comprobarAntes);
  const peticion = pedidaTarde ? cubierta || previo.credenciales?.peticion || null : perfil.comprobar || null;
  const resumen = { evento, inicio: ahora().toISOString(), peticion, resultado: 'en_curso' };
  if (avisosLectura.length) resumen.avisos = avisosLectura;
  estado.ultimaEjecucion = resumen;
  const t0 = ahora().getTime();
  const ctx = {
    estado,
    previo,
    perfil,
    doc,
    ahora,
    dormir,
    contrasena,
    log,
    evento,
    horasBot: evento === 'schedule' ? horasBot : null,
    pedidaTarde,
    cubierta,
    pideComprobar,
    peticion,
    inicio: t0,
    datosEn: t0, // cuándo se leyó lo que guardó la app (al arrancar; luego, la última relectura)
    fin: t0 + PRESUPUESTO_PASADA_MS,
    cli: null,
    vistas: new Map(),
    contrasenaMal: false,
    intentos: 0,
    listaOk: false, // la lista de reservas se leyó bien en esta pasada
    listaEn: 0,
    rafagas: new Set(), // `${id}@${ms}`: ráfagas ya hechas en esta pasada (una por día y apertura)
    plazoEnReserva: new Map(), // día → el texto del plazo del día que dijo su reserva (el ya apuntado, o en dos cabinas), normalizado
    anulaciones: new Map(), // id → { descripcion, estaba, enviada }: lo visto en el primer intento de esta pasada
    anularPend: [], // anulaciones pedidas desde la app que esta pasada tiene que hacer
    anularReleidas: 0, // de ellas, las que la app pidió mientras la pasada esperaba (releerDatos)
    ruta,
    actualizarDatos,
    descartadas: new Set(), // días que la app quitó mientras la pasada esperaba una apertura
    pausadaDurante: false, // la app pausó el bot mientras la pasada esperaba una apertura
    pendientes: [], // lo que esta pasada intenta reservar (también lo que la app añade mientras espera: releerDatos)
    rechazoCopiado: false, // contestó «Comprobar ahora» con el rechazo de la petición a la que sustituyó (sin entrar)
    volea: !!conVolea && perfil.volea !== false,
    muestras: [], // hora del Aulario (cabeceras Date) de las últimas respuestas: { t0, t1, fecha }
    mensajes: [], // avisos que no salen de comparar estados (p. ej. reservas de más anuladas)
    intentando: new Map(), // id → cuántas cosas lo intentan ahora mismo (ráfaga, intento): el llenado de una volea espera
    llenados: [], // cómo se llenan las cabinas tras una volea (bot/volea.js): se espera después del aviso
    // (y mientras, mira si la app guardó algo desde que empezó la pasada: la pasada que eso lanza espera a que acabe
    //  esta; ver mirarApp)
    huellaInicio,
    datosCambiados: async (antes) => {
      const h0 = await antes;
      if (h0 == null) return false;
      await actualizarDatos();
      const h1 = await huellaDatos(ruta);
      return h1 != null && h1 !== h0;
    },
  };
  try {
    await trabajar(ctx, { usuario, centroPreferido, cliente, enmascarar });
  } catch (e) {
    resumen.resultado = 'error';
    resumen.error = e instanceof ErrorAulario ? e.message : `Error inesperado: ${e?.message || e}`;
    if (!(e instanceof ErrorAulario)) resumen.inesperado = true;
    log(`✖ ${resumen.error}`);
    // Murió antes de disparar con una apertura encima: sin esto nadie se enteraría (la solicitud sigue «pendiente»)
    const sinEntrar = (ctx.aperturaSinEntrar || []).filter((s) => !P.FINALES.has(estado.solicitudes[s.id]?.estado));
    // (una vez por apertura y franjas: si la pasada siguiente también falla, no se repite)
    const marca = sinEntrar.length ? `${new Date(ctx.aperturaSinEntrarT).toISOString()}|${sinEntrar.map((s) => s.id).sort().join(',')}` : '';
    if (sinEntrar.length && estado.aulario?.sinEntrarAvisado !== marca) {
      const franjas = [...new Set(sinEntrar.map((s) => `${P.fechaCorta(s.fecha)} ${s.desde}–${s.hasta}`))].join(', ');
      const como = e instanceof ErrorAulario && e.motivo === 'red' ? 'no contestaba' : 'dio un error';
      const que = ctx.entro ? `Entré en el Aulario, pero falló justo antes de la apertura (${franjas}): ${como}` : `El Aulario no me dejó entrar a tiempo para la apertura (${franjas}): ${como}`;
      ctx.mensajes.push(`⚠️ ${que}. Si puedes, mira tú en la app oficial; lo intento otra vez en la siguiente pasada.`);
      estado.aulario = { ...(estado.aulario || {}), sinEntrarAvisado: marca };
    }
  } finally {
    // Tras una volea, lo que falte de medir cómo se llenan las cabinas ya puede salir: la pasada no hace nada más en el
    // Aulario (se espera después del aviso: ver abajo)
    acabarLlenado(ctx);
    resumen.fin = ahora().toISOString();
    if (ctx.cli) resumen.peticiones = ctx.cli.peticiones;
    if (ctx.errorLista) resumen.errorLista = ctx.errorLista; // por qué no se pudo leer la lista de reservas (la última vez)
    estado.actualizado = resumen.fin;
    try {
      await escribirAtomico(ruta('estado'), estado);
    } catch (err) {
      cancelarLlenado(ctx); // (sin el estado guardado, lo que se midiese no lo guardaría nadie: que no alargue el proceso)
      throw err;
    }
  }
  // Con una comprobación posterior pendiente, el rechazo de esta (contraseña ya sustituida) no se avisa: avisa la siguiente
  const mensajes = [...mensajesDeCambios(previo, estado, doc, { avisarCuenta: !pedidaTarde && !ctx.rechazoCopiado }), ...ctx.mensajes];
  // Tras una volea, lo que quede de medir cómo se llenan las cabinas (acotado: ver esperarLlenado) sigue mientras sale el
  // aviso, sin retrasarlo ni al estado de arriba; luego se guarda otra vez (solo cambian estado.aperturas[…].llenado, las
  // peticiones y la hora de fin: la de cuando acabó el llenado, no la de después de un aviso lento)
  const llenado = esperarLlenado(ctx).then(
    (hay) => (hay ? ahora().toISOString() : null),
    (err) => {
      log(`[volea] llenado: fallo inesperado: ${err?.message || err}`); // (no pasa: solo mira; nunca tira la pasada)
      return null;
    },
  );
  try {
    if (mensajes.length && perfil.avisos.ntfy) await notificar(perfil.avisos.ntfy, mensajes);
  } finally {
    const finLlenado = await llenado;
    if (finLlenado) {
      resumen.fin = finLlenado;
      if (ctx.cli) resumen.peticiones = ctx.cli.peticiones;
      estado.actualizado = resumen.fin;
      try {
        await escribirAtomico(ruta('estado'), estado);
      } catch (err) {
        // (lo de la pasada ya quedó guardado arriba y avisado: si solo falla guardar los puntos, la pasada no falla por ello)
        log(`[volea] llenado: no se pudo guardar (${err?.message || err}); el estado de la pasada ya estaba guardado`);
      }
    }
  }
  return estado;
}

async function trabajar(ctx, { usuario, centroPreferido, cliente, enmascarar }) {
  const { estado, previo, perfil, doc, ahora, contrasena, log } = ctx;
  const resumen = estado.ultimaEjecucion;
  const t = ahora();
  const hoy = P.fechaMadrid(t);

  // 1) Solo con los datos: limpiar, validar, caducar
  const ids = new Set(doc.solicitudes.map((s) => s.id));
  for (const id of Object.keys(estado.solicitudes)) if (!ids.has(id)) delete estado.solicitudes[id];
  const vivas = [];
  for (const s of doc.solicitudes) {
    if (typeof s.id !== 'string' || !s.id) continue;
    const e = (estado.solicitudes[s.id] ||= { estado: 'pendiente', intentos: 0 });
    const errores = P.validarSolicitud(s);
    if (errores.length) {
      Object.assign(e, { estado: 'invalida', motivo: 'invalida', mensaje: errores.join('. '), proximo: null, dudosa: undefined });
      continue;
    }
    if (P.FINALES.has(e.estado)) continue;
    if (P.inicioDe(s) <= t) {
      const dudosa = e.estado === 'por_confirmar';
      const mensaje = dudosa ? 'Mira en el Aulario si la tienes' : e.intentos ? e.mensaje || 'No se consiguió a tiempo' : 'La hora ya pasó';
      Object.assign(e, { estado: 'caducada', motivo: dudosa ? 'sin_confirmar' : 'caducada', mensaje, proximo: null, dudosa: undefined });
      continue;
    }
    vivas.push(s);
  }

  if (!usuario || !contrasena) {
    estado.credenciales = { estado: 'falta', mensaje: 'Faltan el usuario o la contraseña del Aulario', comprobado: t.toISOString(), peticion: ctx.peticion };
    resumen.resultado = 'sin_credenciales';
    return;
  }
  const { pideComprobar } = ctx;
  if (previo.credenciales?.estado === 'error' && !pideComprobar) {
    // No insistir con una contraseña rechazada: podría bloquear la cuenta.
    // «Comprobar ahora» sobre la petición rechazada (mismos secretos): se contesta con ese rechazo (ya avisado)
    if (P.comprobacionYaRechazada(perfil, previo)) {
      estado.credenciales = { ...previo.credenciales, peticion: perfil.comprobar };
      ctx.rechazoCopiado = true;
    }
    resumen.resultado = 'credenciales_incorrectas';
    return;
  }
  // Reservas de más de una volea (o respuestas que pudieron entrar tarde): se miran aunque esté en pausa
  const revisarVolea = voleaPorRevisar(estado, t.getTime());
  if (perfil.pausado && !pideComprobar && !doc.anular.length && !revisarVolea) {
    resumen.resultado = 'pausado';
    return;
  }

  // 2) ¿Hace falta entrar en el Aulario?
  const anularPend = (ctx.anularPend = doc.anular.filter((a) => !estado.anuladas.some((x) => x.id === a.id)));
  const antes = clasificar(vivas, ctx, t, previo.reglas);
  const catalogoViejo = !estado.catalogo.aulas.length || edad(estado.catalogo.actualizado, t) > CATALOGO_CADUCA_MS;
  const reservasViejas = edad(estado.reservasActualizado, t) > RESERVAS_CADUCAN_MS;
  // (también una apertura de más adelante en esta pasada que no va a atender nadie más: ver colaDeAperturas)
  const reservando = !perfil.pausado && (antes.abiertas.length > 0 || antes.inminentes.length > 0 || colaDeAperturas(ctx, vivas, previo.reglas, t).length > 0);
  // Reservas ya conseguidas: de vez en cuando se mira si siguen ahí (p. ej. si se anuló desde la app oficial)
  const reservadasFuturas = doc.solicitudes.some((s) => estado.solicitudes[s.id]?.estado === 'reservada' && s.fecha >= hoy);
  const necesita =
    pideComprobar ||
    reservando ||
    anularPend.length > 0 ||
    revisarVolea ||
    (vivas.length > 0 && (!estado.reglas || catalogoViejo || reservasViejas)) ||
    (reservadasFuturas && reservasViejas);
  if (!necesita) {
    if (!perfil.pausado) marcarFuturas(ctx, antes.futuras);
    resumen.resultado = perfil.pausado ? 'pausado' : 'nada_que_hacer';
    return;
  }

  // 3) Entrar
  const cli = (ctx.cli = cliente || new Aulario({ centroPreferido, dormir: ctx.dormir }));
  // Cada respuesta trae la hora del Aulario (cabecera Date): sirve para disparar a su hora en la volea
  cli.ahoraMs = () => ctx.ahora().getTime();
  cli.observar = (m) => {
    if (!m?.fecha) return;
    ctx.muestras.push({ t0: m.t0, t1: m.t1, fecha: m.fecha, post: !!m.fichero, ...(m.status === 403 || m.status === 429 ? { frenada: m.status } : {}) });
    if (ctx.muestras.length > 40) ctx.muestras.shift();
  };
  // Con una apertura encima (volea), entrar no puede comerse la apertura: una sola espera larga por petición (como
  // RED_VOLEA) y, si el Aulario no contesta, se reintenta hasta T + TARDE_MS en vez de dar la pasada por perdida.
  // Pasado ese rato (p. ej. la pasada arrancó tarde), se entra como siempre: 3 intentos (un fallo suelto no la tira)
  const cercaEntrar = primeraApertura(antes.inminentes);
  const enVentana = () => !!(ctx.volea && cercaEntrar) && ctx.ahora().getTime() + 2_000 < cercaEntrar + VOLEA.TARDE_MS;
  // Cada petición para entrar espera hasta 60 s (un Aulario lento contesta tarde, pero contesta). Pasada la ventana (p. ej.
  // la pasada arrancó tarde) y con la apertura encima, dos intentos de 60 s (un fallo suelto no la tira); sin volea, como siempre
  // (una que, con 60 s, acabaría ya fuera de la ventana no tendría otro intento detrás: espera hasta 90 s; esperar no suma
  //  cola, y cortarla deja la pasada sin entrar con el Aulario lento pero contestando, p. ej. detrás del relevo de selcentro)
  const espera = () => (ctx.ahora().getTime() + 2_000 + 60_000 >= cercaEntrar + VOLEA.TARDE_MS ? 90_000 : 60_000);
  const opEntrar = () => (enVentana() ? { intentos: 1, timeoutMs: espera() } : ctx.volea && cercaEntrar ? { intentos: 2, timeoutMs: 60_000 } : {});
  // El login no se duplica (no se sabe si una 2.ª sesión tira la 1.ª). Si sale con tiempo de sobra y en esta pasada algo
  // para entrar ya se quedó sin respuesta (15 s o más esperando, y nada: no un fallo de conexión al momento), no espera
  // más allá de T − 10 s (si se vuelve a colgar, el siguiente aún llega a la volea). Si no se colgó nada antes, o si el
  // Aulario ya tardó 5 s o más en contestar en esta pasada (va lento pero contesta), espera lo de siempre: cortarlo solo
  // repetiría la espera (y le sumaría cola)
  let sinRespuesta = false;
  const opLogin = () => {
    const op = opEntrar();
    const hastaT = cercaEntrar - 10_000 - ctx.ahora().getTime();
    if (!enVentana() || hastaT < 20_000 || !sinRespuesta) return op;
    const tardo = Math.max(0, ...ctx.muestras.filter((m) => m.post && !m.frenada).map((m) => m.t1 - m.t0));
    return tardo >= 5_000 ? op : { ...op, timeoutMs: Math.min(60_000, hastaT) };
  };
  // La lista de centros (selcentro.php, sin sesión) que a T − 8 s aún no contestó no se corta (si va lenta, aún puede
  // llegar): se pide otra vez a la vez y vale la primera que conteste bien (si la 1.ª se quedó colgada, la nueva aún llega)
  const centroConRelevo = async () => {
    const tRelevo = cercaEntrar - 8_000;
    // (opEntrar, sin llamarla: cada petición, la lista y, si hace falta, la ficha del centro, toma su espera al salir)
    const p1 = cli.buscarCentro(centroPreferido, opEntrar);
    if (!enVentana() || tRelevo - ctx.ahora().getTime() < 5_000) return p1;
    let hecho = null;
    const r1 = p1.then(
      (v) => (hecho = { v }),
      (e) => (hecho = { e }),
    );
    while (!hecho && ctx.ahora().getTime() < tRelevo) await Promise.race([r1, ctx.dormir(Math.min(1_000, tRelevo - ctx.ahora().getTime()))]);
    if (hecho) {
      if ('e' in hecho) throw hecho.e;
      return hecho.v;
    }
    // (si aún espera el freno de un 403/429, no está colgada: otra a la vez esperaría lo mismo y saldrían las dos juntas)
    if ((cli.frenadoHasta?.() ?? 0) > ctx.ahora().getTime()) return p1;
    log('El Aulario aún no contesta para entrar; lo pido otra vez sin cortar lo de antes');
    try {
      return await Promise.any([p1, cli.buscarCentro(centroPreferido, opEntrar)]);
    } catch (agg) {
      // (una página de error o una lista vacía de la 2.ª no pesa más que la 1.ª sin respuesta: se sigue intentando; un
      //  403/429 u otro error sí manda)
      const e = agg.errors;
      throw e.find((x) => !(x instanceof ErrorAulario) || !['red', 'formato', 'centro'].includes(x.motivo)) || e.find((x) => x.motivo === 'red') || e[1];
    }
  };
  ctx.aperturaSinEntrar = ctx.volea && cercaEntrar && !perfil.pausado ? antes.inminentes.map((x) => x.s) : null; // si muere antes de disparar, se le dice
  ctx.aperturaSinEntrarT = cercaEntrar;
  // (cuándo sale lo que se pide ahora: el cliente espera antes el freno de un 403/429, si lo hay)
  const salida = () => Math.max(ctx.ahora().getTime(), cli.frenadoHasta?.() ?? 0);
  try {
    for (let fallos = 0; ; fallos++) {
      let desde = salida();
      try {
        if (!cli.centro) await centroConRelevo();
        desde = salida();
        await cli.login(usuario, contrasena, opLogin());
        break;
      } catch (e2) {
        // (también un 403/429 de un limitador: el cliente ya espera su freno antes de la siguiente)
        const frenada = e2 instanceof ErrorAulario && (e2.status === 403 || e2.status === 429);
        // Sin respuesta de verdad: esperó un buen rato y nada. Un fallo de conexión al momento (DNS, conexión rechazada o
        // cortada) no es un cuelgue: no hace cortar el login siguiente (si va lento, contesta; cortarlo lo repetiría)
        if (e2 instanceof ErrorAulario && e2.motivo === 'red' && !e2.status && ctx.ahora().getTime() - desde >= 15_000) sinRespuesta = true;
        if (!(enVentana() && e2 instanceof ErrorAulario && (e2.motivo === 'red' || frenada))) throw e2;
        // Sin martillear: lejos de la hora, cada vez más espaciado (2, 4, 8 s, sin pasar de T − 15 s); luego, cada 2 s
        const falta = cercaEntrar - 15_000 - ctx.ahora().getTime();
        const pausa = falta > 0 ? Math.max(2_000, Math.min(2_000 * 2 ** Math.min(fallos, 2), falta)) : 2_000;
        log(`No se pudo entrar en el Aulario (${e2.message}); lo intento otra vez en ${Math.round(pausa / 1000)} s`);
        await ctx.dormir(pausa);
      }
    }
  } catch (e) {
    if (e instanceof ErrorAulario && (e.motivo === 'credenciales' || e.motivo === 'rol')) {
      // Con una comprobación pedida mientras esperaba, la contraseña de esta ejecución puede ser la vieja: no se da por mala
      estado.credenciales = { estado: ctx.pedidaTarde && !ctx.cubierta ? 'pendiente' : 'error', motivo: e.motivo, mensaje: e.message, comprobado: t.toISOString(), peticion: ctx.peticion };
      resumen.resultado = 'credenciales_incorrectas';
      return;
    }
    throw e;
  }
  enmascarar(cli.sesion.clave);
  enmascarar(cli.sesion.pass);
  ctx.entro = true; // (para el aviso si luego muere antes de disparar: entró, pero el Aulario falló después)
  if (cli.centro.conocido) log(`La lista de centros del Aulario falla (${cli.centro.conocido}); entré con la ficha de ${cli.centro.nombre} (el Aulario la confirmó), como la app oficial`);
  estado.centro = { nombre: cli.centro.nombre };

  // 4) Normas del conservatorio
  // Con volea y una apertura encima, una sola espera que acabe antes de ella; si el Aulario va tan atascado que no
  // contesta, se sigue con las normas de la última vez (la contraseña ya la aceptó al entrar): la apertura no espera
  const cerca = primeraApertura(antes.inminentes);
  const redAntes = ctx.volea ? redHasta(ctx, cerca, VOLEA.ANTES_MS + 1_000) : undefined;
  let cfg;
  let reentradas = 0;
  for (let vez = 0; ; vez++) {
    try {
      cfg = await cli.cargarConfig(vez && ctx.volea ? redHasta(ctx, cerca, VOLEA.ANTES_MS + 1_000) : redAntes);
      break;
    } catch (e) {
      const planB = ctx.volea && cerca && previo.reglas && e instanceof ErrorAulario;
      // Sin sesión ('{}'): una vez más (si de verdad no hubiera sesión, los disparos darían «dudosas» que no son)
      if (planB && e.motivo === 'sesion' && !vez) continue;
      // …y si sigue y aún queda rato hasta la apertura, se vuelve a entrar (sesión nueva) tras una pausa: un «{}» de unos
      // segundos no puede tirar la pasada minutos antes de abrir (si no vuelve a entrar, sigue la sesión de antes)
      if (planB && e.motivo === 'sesion' && reentradas < 8 && cerca - ctx.ahora().getTime() > 35_000) {
        reentradas++;
        log(`El Aulario no devolvió las normas (${e.message}); entro otra vez en 10 s`);
        await ctx.dormir(10_000);
        try {
          await cli.login(usuario, contrasena, { intentos: 1, timeoutMs: Math.max(1_000, Math.min(20_000, cerca - 25_000 - ctx.ahora().getTime())) });
          enmascarar(cli.sesion.clave);
          enmascarar(cli.sesion.pass);
        } catch (e3) {
          if (!(e3 instanceof ErrorAulario)) throw e3;
          log(`No se pudo volver a entrar (${e3.message}); sigo con la sesión de antes`);
        }
        continue;
      }
      // Sin respuesta, un 403/429 (el cliente ya se calla lo que toca) o un texto de error del PHP: las de la última vez
      if (!(planB && ['red', 'http', 'formato'].includes(e.motivo))) throw e;
      ctx.log(`No se pudieron leer las normas del Aulario (${e.message}); sigo con las de la última vez`);
      resumen.aviso = 'El Aulario no contestó al leer sus normas; se usaron las de la última vez';
      cfg = null;
      break;
    }
  }
  if (!cfg) {
    estado.credenciales = { ...previo.credenciales, estado: 'ok', mensaje: '', comprobado: t.toISOString(), peticion: ctx.peticion, rol: cli.sesion.tipousuario };
    return trabajarConReglas(ctx, { antes, vivas, hoy, t, catalogoViejo, anularPend, pideComprobar, reglas: previo.reglas });
  }
  let etiquetas = previo.reglas?.etiquetas;
  let etiquetasActualizado = previo.reglas?.etiquetasActualizado || null;
  // (con una apertura a menos de 3 min y etiquetas de antes, se refrescan en otra pasada: la apertura no espera)
  const aperturaEncima = ctx.volea && cerca && cerca - ctx.ahora().getTime() < 180_000;
  if (!etiquetas || (edad(etiquetasActualizado, t) > ETIQUETAS_CADUCAN_MS && !aperturaEncima)) {
    try {
      // (la espera se recalcula: las normas pueden haberse comido el margen)
      const tx = await cli.textos(ctx.volea ? redHasta(ctx, cerca, VOLEA.ANTES_MS + 1_000) : undefined);
      etiquetas = Object.fromEntries(ETIQUETAS.filter((k) => tx[k] != null && tx[k] !== '').map((k) => [k, P.limpiarTexto(tx[k], 80)]));
      etiquetasActualizado = t.toISOString();
    } catch {
      etiquetas ||= {};
    }
  }
  const reglas = P.normalizarReglas(cfg.cfg, cli.sesion.tipousuario);
  reglas.unidadTiempo = etiquetas.Texto51 || 'min';
  reglas.minutosPorUnidad = P.minutosPorUnidad(etiquetas.Texto51);
  reglas.textos = P.textosReglas(reglas, etiquetas);
  reglas.avisoCentro = P.limpiarTexto(cli.sesion.tipousuario === 'PROF' ? cfg.cfg.TextoAPPProfesores : cfg.cfg.TextoAPPAlumnos, 800);
  reglas.etiquetas = etiquetas;
  reglas.etiquetasActualizado = etiquetasActualizado;
  reglas.config = configCentro(cfg.cfg);
  reglas.actualizado = t.toISOString();
  estado.reglas = reglas;
  estado.credenciales = {
    estado: 'ok',
    mensaje: '',
    comprobado: t.toISOString(),
    peticion: ctx.peticion,
    nombre: primerNombre(cfg.usuario?.NombreCompleto),
    rol: cli.sesion.tipousuario,
  };
  estado.catalogo.servicios = cfg.servicios;
  return trabajarConReglas(ctx, { antes, vivas, hoy, t, catalogoViejo, anularPend, pideComprobar, reglas });
}

/** Desde la lista de reservas hasta el final de la pasada, con las normas ya leídas (o las de la última vez). */
async function trabajarConReglas(ctx, { antes, vivas, hoy, t, catalogoViejo, anularPend, pideComprobar, reglas }) {
  const { estado, perfil, ahora } = ctx;
  const resumen = estado.ultimaEjecucion;

  // 5) Reservas que ya tiene en el Aulario (si falla, se sigue: lo importante es no perder la apertura,
  //    así que con una apertura cerca se espera como mucho hasta un poco antes; con volea, hasta antes de que empiece)
  await refrescarSeguro(ctx, redHasta(ctx, primeraApertura(antes.inminentes), ctx.volea ? VOLEA.ANTES_MS + 1_000 : MARGEN_APERTURA_MS));

  // 6) Reconciliar las solicitudes con las reservas reales
  if (ctx.listaOk) reconciliar(ctx, vivas, hoy);

  // 7) Qué toca ahora
  const pendientes = (ctx.pendientes = vivas.filter((s) => !P.FINALES.has(estado.solicitudes[s.id].estado)));
  const plan = !perfil.pausado && !reglas.bloqueado ? clasificar(pendientes, ctx, ahora(), reglas) : null;
  const proxima = primeraApertura(plan?.inminentes || []);

  // 8) Anulaciones pedidas desde la app. Con una apertura cerca, antes de ella solo las que caben (una anulación
  //    puede liberar el máximo de reservas para lo que se abre); el resto, después de la ráfaga.
  await anulaciones(ctx, anularPend, proxima);
  // …y las reservas de más que dejó una volea anterior (si no hay una apertura encima: si no, después)
  if (!proxima || proxima - ahora().getTime() > 90_000) await limpiarDuplicadasSeguro(ctx);

  // 9) Reservar
  if (perfil.pausado) {
    // Pausado: solo se comprobó la cuenta o se anuló algo.
  } else if (reglas.bloqueado) {
    for (const s of pendientes) {
      const e = estado.solicitudes[s.id];
      if (!P.FINALES.has(e.estado)) Object.assign(e, { estado: 'bloqueado', motivo: 'bloqueado', mensaje: 'El conservatorio tiene cerradas las reservas ahora mismo', proximo: null });
    }
  } else if (!ctx.contrasenaMal) {
    marcarFuturas(ctx, plan.futuras);
    const anuladasAntes = estado.anuladas.length;
    // Primero las aperturas inminentes (lo que más prisa corre); luego las anulaciones que no cabían antes y los días
    // que ya estaban abiertos. Las huérfanas lejanas de una pasada push, al final (siguientesAperturas)
    ctx.aperturaSinEntrar = null; // de aquí en adelante, lo que pase lo cuentan los avisos de siempre
    if (plan.inminentes.length) await aperturas(ctx, plan.inminentes, pendientes, reglas, { huerfanas: false });
    if (proxima) await anularPendientes(ctx);
    // Una anulación puede haber liberado el máximo de reservas: lo que en esta pasada dio «máximo», otra vez
    if (estado.anuladas.length > anuladasAntes) await reintentarLimite(ctx, pendientes);
    // Lo ya abierto no corre prisa: sin la lista de reservas de esta pasada no se toca
    // (con una lista vieja podría duplicar una reserva hecha a mano o que entró tarde)
    if (plan.abiertas.length && (!ctx.listaOk || ahora().getTime() - ctx.listaEn > LISTA_FRESCA_MS)) {
      // (p. ej. tras esperar a una apertura: entretanto pudo reservar algo a mano)
      const reconciliada = ctx.listaOk;
      if ((await refrescarSeguro(ctx)) && !reconciliada) reconciliar(ctx, vivas, hoy);
    }
    if (plan.abiertas.length && !ctx.listaOk) resumen.aviso = 'No se pudo leer tu lista de reservas del Aulario; lo pendiente se intentará en la siguiente pasada';
    const tope = Math.min(ctx.intentos + MAX_INTENTOS_PASADA, MAX_INTENTOS_TOTAL);
    for (const s of plan.abiertas) {
      if (!ctx.listaOk || ctx.contrasenaMal || ctx.pausadaDurante || ctx.intentos >= tope || ahora().getTime() >= ctx.fin) break;
      if (ctx.descartadas.has(s.id)) continue;
      const e = estado.solicitudes[s.id];
      if (P.FINALES.has(e.estado)) continue;
      if (reglas.bloqueadoHoy && s.fecha === P.fechaMadrid(ahora())) {
        Object.assign(e, { estado: 'no_permitido', motivo: 'hoy', mensaje: 'El conservatorio no deja reservar para el mismo día', proximo: null });
        continue;
      }
      await intentarSeguro(ctx, s);
    }
    await siguientesAperturas(ctx, pendientes, reglas);
    // Las anulaciones que la app pidió mientras esperaba y no cupieron antes de ninguna apertura, ya
    if (ctx.anularReleidas) await anularPendientes(ctx);
    // …y si la anulación entró más tarde (en el hueco antes de otra apertura de esta pasada), también
    if (estado.anuladas.length > anuladasAntes) await reintentarLimite(ctx, pendientes);
    // Lo que estaba por confirmar y ya sale en la última lista leída: entró
    if (ctx.listaOk) {
      for (const s of pendientes) {
        const e = estado.solicitudes[s.id];
        const r = e.estado === 'por_confirmar' && P.reservaQueCubre(estado.reservas, s);
        if (r) marcarReservada(ctx, e, r);
      }
    }
    // Para que la app pueda decir cuándo será el siguiente intento fino
    for (const s of pendientes) {
      const e = estado.solicitudes[s.id];
      if (P.FINALES.has(e.estado) || e.proximo) continue;
      const { cuando } = P.proximoObjetivo(s, e, reglas, perfil.apertura, ahora());
      if (cuando) e.proximo = cuando.toISOString();
    }
  }
  if (ctx.contrasenaMal) {
    estado.credenciales = { ...estado.credenciales, estado: 'error', motivo: 'contrasena', mensaje: 'El Aulario rechazó la contraseña al confirmar', comprobado: ahora().toISOString() };
  }

  // Reservas de más de una volea (también de la de esta pasada si entraron tarde): con la última lista leída
  if (!ctx.contrasenaMal) await limpiarDuplicadasSeguro(ctx);
  // …y, una vez, las que siguen sin poder anularse
  if (!ctx.contrasenaMal && ctx.listaOk) avisarFallosDeLimpieza(ctx);

  // 10) Lista de cabinas para la app
  if (!ctx.contrasenaMal && (catalogoViejo || pideComprobar || ctx.vistas.size)) await actualizarCatalogo(ctx, catalogoViejo || pideComprobar);

  resumen.resultado = ctx.contrasenaMal ? 'credenciales_incorrectas' : 'ok';
}

function clasificar(sols, ctx, t, reglas, horizonte = ESPERA_INTERNA_MAX_MS) {
  const abiertas = [];
  const inminentes = [];
  const futuras = [];
  const ajuste = ctx.perfil.apertura;
  for (const s of sols) {
    const e = ctx.estado.solicitudes[s.id];
    if (P.FINALES.has(e?.estado)) continue;
    const { cuando } = P.proximoObjetivo(s, e, reglas, ajuste, t);
    const reciente = objetivoReciente(s, e, reglas, ajuste, t, cuando);
    if (reciente) {
      // Apertura (o reintento fino) de hace muy poco: GitHub arrancó tarde, el login tardó… Ráfaga igualmente
      inminentes.push({ s, cuando: reciente });
    } else if (!cuando) {
      // Ya abierta. Si queda otra apertura posible cerca (no lectivos), se espera a ella aunque la primera
      // contestase otra cosa que «fuera de plazo»: los textos del Aulario no se conocen
      const otra = otraApertura(s, e, reglas, ajuste, t, ctx.listaOk);
      if (otra && otra - t <= horizonte) inminentes.push({ s, cuando: otra });
      else abiertas.push(s);
    } else if (cuando - t <= horizonte) {
      inminentes.push({ s, cuando });
    } else if (
      e?.motivo === 'fuera_de_plazo' &&
      P.ultimaApertura(s, reglas, ajuste, t) &&
      (objetivoPerdido(s, e, reglas, ajuste, t) || (ctx.evento === 'schedule' && edad(e.ultimoIntento, t) >= REPESCA_FUERA_PLAZO_MS))
    ) {
      // Ya pasó la apertura calculada y el Aulario aún decía que no. Se vuelve a mirar si su siguiente intento
      // se quedó sin hacer (GitHub arrancó muy tarde) y en las repescas, por si abre a otra hora del día
      abiertas.push(s);
    } else {
      futuras.push({ s, cuando });
    }
  }
  const orden = (a, b) => (a.fecha + a.desde < b.fecha + b.desde ? -1 : 1);
  abiertas.sort(orden);
  return { abiertas, inminentes, futuras };
}

/** Objetivo que pasó hace menos de RECIEN_ABIERTA_MS y aún no tuvo su ráfaga (o null).
 *  Incluye los que recalcula proximoObjetivo: 2.ª apertura posible y misma hora del día siguiente. */
function objetivoReciente(s, e, reglas, ajuste, t, cuando) {
  const ap = cuando ? P.proximoObjetivo(s, e, reglas, ajuste, new Date(t.getTime() - RECIEN_ABIERTA_MS)).cuando : P.ultimaApertura(s, reglas, ajuste, t);
  if (!ap || ap > t || t - ap >= RECIEN_ABIERTA_MS) return null;
  const u = Date.parse(e?.ultimoIntento);
  if (u >= ap.getTime() + VENTANA_RAFAGA_MS / 2) return null; // otra pasada ya hizo esa ráfaga
  if (u >= ap.getTime() && !MOTIVOS_RAFAGA.has(e?.motivo)) return null; // la hizo y acabó en algo que no se arregla insistiendo (máximo, solape…)
  if (Date.parse(e?.vistaAbierta) < ap.getTime()) return null; // ya estaba abierta antes: esa no fue su apertura
  return ap;
}

/** El objetivo que quedó pendiente tras el último intento («fuera de plazo») ya pasó sin intentarse. */
function objetivoPerdido(s, e, reglas, ajuste, t) {
  const u = Date.parse(e?.ultimoIntento);
  if (!Number.isFinite(u)) return false;
  const prev = P.proximoObjetivo(s, e, reglas, ajuste, new Date(u)).cuando;
  return !!prev && prev <= t;
}

/** Primera apertura (ms) de una lista de inminentes, o null. */
function primeraApertura(inminentes) {
  return inminentes.length ? Math.min(...inminentes.map((x) => x.cuando.getTime())) : null;
}

/** Con una apertura en `apertura` (ms), una sola espera que acabe `antesMs` antes de ella; sin apertura cerca, lo normal. */
function redHasta(ctx, apertura, antesMs = MARGEN_APERTURA_MS) {
  if (!apertura) return undefined;
  // Apertura pasada hace rato (GitHub arrancó tarde): la ráfaga ya llega tarde, y sin la lista podría repetir una reserva
  // hecha entretanto (a mano, o por una pasada que no llegó a guardar su estado). Mejor esperar la lista como en la ráfaga.
  if (ctx.ahora().getTime() - apertura > 30_000) return RED_COMPARTIDA;
  const margen = apertura - antesMs - ctx.ahora().getTime();
  if (margen > 70_000) return undefined; // los 3 intentos normales (como mucho ~63 s) caben
  return { intentos: 1, timeoutMs: Math.max(1000, Math.min(20_000, margen - 500)) };
}

/** Aperturas que esta pasada atiende después de lo ya abierto: lo que vuelve a abrirse dentro de ella (p. ej. tras
 *  contestar «aún no») y, en las pasadas lanzadas desde la app, las aperturas cuya pasada programada ya debió empezar
 *  y no está (GitHub la saltó, o aún no estaba en HORAS_BOT): nadie más las va a atender. */
function colaDeAperturas(ctx, sols, reglas, t, { huerfanas = true } = {}) {
  const programada = ctx.evento === 'schedule';
  const ms = t.getTime();
  const corto = Math.min(ctx.fin - ms, programada ? OTRA_APERTURA_MAX_MS : ESPERA_MAX_NO_PROGRAMADA_MIN * 60000);
  // Las huérfanas, medidas desde que arrancó esta pasada (así no se van encadenando unas tras otras)
  const conHuerfanas = huerfanas && !programada;
  const largo = conHuerfanas ? ctx.inicio + HUERFANA_MAX_MS - ms : corto;
  const horizonte = Math.max(corto, largo);
  if (horizonte <= 0) return [];
  return clasificar(
    sols.filter((s) => !ctx.descartadas.has(s.id)),
    ctx,
    t,
    reglas,
    horizonte,
  )
    .inminentes.filter((x) => !ctx.rafagas.has(`${x.s.id}@${x.cuando.getTime()}`))
    .filter((x) => (x.cuando - ms <= corto ? !deOtraPasada(x.cuando, t, ctx.horasBot) : conHuerfanas && P.pasadaDe(x.cuando) <= t));
}

async function siguientesAperturas(ctx, pendientes, reglas) {
  if (ctx.contrasenaMal || ctx.pausadaDurante) return;
  const resto = pendientes.filter((s) => !ctx.descartadas.has(s.id) && !P.FINALES.has(ctx.estado.solicitudes[s.id].estado));
  const cola = colaDeAperturas(ctx, resto, reglas, ctx.ahora());
  // (con `pendientes`, no `resto`: así también cuenta lo que la app añada mientras tanto)
  if (cola.length) await aperturas(ctx, cola, pendientes, reglas);
}

function marcarFuturas(ctx, futuras) {
  for (const { s, cuando } of futuras) {
    const e = ctx.estado.solicitudes[s.id];
    if (!e || P.FINALES.has(e.estado) || e.estado === 'por_confirmar') continue;
    e.proximo = cuando.toISOString();
    if (e.motivo !== 'fuera_de_plazo') Object.assign(e, { estado: 'esperando', motivo: 'apertura', mensaje: '' });
    else e.estado = 'esperando';
  }
}

/** ¿Es el texto del plazo que apuntó la volea (estado.aulario.textoPlazo, el de esta pasada o el de otra apertura)? No
 *  si lo dijo una sola cabina (`delDia: false`): puede ser una norma suya, no la del día */
function plazoConocido(ctx, aviso) {
  const p = ctx.estado.aulario?.textoPlazo;
  return !!p?.texto && p.delDia !== false && P.normalizar(P.limpiarTexto(aviso, 300)) === P.normalizar(p.texto);
}

function marcar(e, estado, motivo, mensaje) {
  Object.assign(e, { estado, motivo, mensaje: P.limpiarTexto(mensaje, 400), proximo: null });
  return e;
}

function marcarReservada(ctx, e, r, nota = '') {
  Object.assign(e, {
    estado: 'reservada',
    motivo: '',
    mensaje: nota,
    aula: r.aula || e.aula || '',
    reservaId: r.id || null,
    reserva: { fecha: r.fecha, desde: r.desde, hasta: r.hasta, aula: r.aula || '' },
    proximo: null,
    conseguida: e.conseguida || ctx.ahora().toISOString(),
    dudosa: undefined,
    revisar: undefined,
    faltas: undefined,
  });
  return e;
}

/** No se sabe si la reserva entró: no se vuelve a probar a ciegas (podría acabar en dos reservas). */
function marcarDudosa(ctx, e, aula, tipo, mensaje) {
  Object.assign(e, {
    estado: 'por_confirmar',
    motivo: tipo === 'aceptada' ? 'confirmar' : 'por_confirmar',
    mensaje,
    aula: aula.nombre || e.aula || '',
    proximo: null,
    dudosa: { tipo, aula: aula.codigo, cuando: ctx.ahora().toISOString() },
  });
  return e;
}

async function refrescarReservas(ctx, op) {
  ctx.estado.reservas = await ctx.cli.misReservas(op);
  ctx.estado.reservasActualizado = ctx.ahora().toISOString();
  ctx.listaOk = true;
  ctx.listaEn = ctx.ahora().getTime();
}

async function refrescarSeguro(ctx, op) {
  try {
    await refrescarReservas(ctx, op);
    return true;
  } catch (err) {
    ctx.log(`No se pudo leer la lista de reservas: ${err?.message || err}`);
    ctx.errorLista = P.limpiarTexto(err?.message || String(err), 200);
    return false;
  }
}

function reconciliar(ctx, vivas, hoy) {
  const { estado, doc } = ctx;
  const manana = P.sumarDias(hoy, 1);
  const enLista = new Set(estado.reservas.map((r) => r.id));
  for (const s of doc.solicitudes) {
    const e = estado.solicitudes[s.id];
    if (e?.estado !== 'reservada') continue;
    if (!e.reservaId) {
      // Reservada sin número (el Aulario tardó en listarla): se completa en cuanto aparece
      const r = P.reservaQueCubre(estado.reservas, s);
      if (r) Object.assign(e, { reservaId: r.id, aula: r.aula || e.aula, reserva: { fecha: r.fecha, desde: r.desde, hasta: r.hasta, aula: r.aula || '' } });
      continue;
    }
    if (enLista.has(e.reservaId)) {
      delete e.faltas;
      continue;
    }
    if (!(e.reserva?.fecha >= manana)) continue;
    // Una sola lista sin ella puede ser un fallo puntual: hacen falta dos pasadas seguidas
    e.faltas = (e.faltas || 0) + 1;
    if (e.faltas < 2) continue;
    // Si aún tiene otra para esas horas (p. ej. una que hizo ella a la vez, o una de más de la volea), sigue reservada con esa
    const otra = P.reservaQueCubre(estado.reservas, s);
    if (otra) {
      ctx.mensajes.push(`⚠️ Tu reserva de ${e.aula || 'cabina'} · ${P.fechaCorta(s.fecha)} ${s.desde} ya no aparece en el Aulario; sigues teniendo ${otra.aula || 'otra cabina'} a esa hora.`);
      marcarReservada(ctx, e, otra, e.mensaje || '');
    } else Object.assign(e, { estado: 'anulada', motivo: 'desaparecida', mensaje: 'Ya no aparece en tus reservas del Aulario', faltas: undefined });
  }
  for (const s of vivas) {
    const e = estado.solicitudes[s.id];
    if (P.FINALES.has(e.estado)) continue;
    const r = P.reservaQueCubre(estado.reservas, s);
    if (r) marcarReservada(ctx, e, r, e.estado === 'por_confirmar' ? '' : 'Ya tenías esta reserva en el Aulario');
  }
}

async function anulaciones(ctx, lista, apertura = null) {
  for (const a of lista) {
    if (ctx.contrasenaMal) break;
    // Antes de una apertura: solo si cabe entera (anular + releer la lista), con una espera corta cada cosa
    let op;
    if (apertura) {
      const margen = apertura - MARGEN_APERTURA_MS - ctx.ahora().getTime();
      if (margen < 4000) break;
      op = { intentos: 1, timeoutMs: Math.min(20_000, Math.floor((margen - 1000) / 2)) };
    }
    try {
      await anularUna(ctx, a.id, op);
    } catch (err) {
      // Queda pendiente y se reintenta en la siguiente pasada; no debe parar las reservas
      ctx.log(`No se pudo anular ${a.id}: ${err?.message || err}`);
    }
  }
}

/** Las anulaciones pedidas que aún no se han hecho en esta pasada (con una apertura en `apertura`, solo las que caben
 *  antes). Devuelve si se hizo alguna. */
async function anularPendientes(ctx, apertura = null) {
  const antes = ctx.estado.anuladas.length;
  const quedan = ctx.anularPend.filter((a) => !ctx.estado.anuladas.some((x) => x.id === a.id));
  if (quedan.length) await anulaciones(ctx, quedan, apertura);
  return ctx.estado.anuladas.length > antes;
}

/** Tras liberar hueco anulando: lo que en esta pasada se intentó antes de la última anulación y acabó en «máximo de
 *  reservas», una vez más. Ese día abrió hace rato (pudo reservarse a mano o entrar tarde entretanto): como con lo ya
 *  abierto, solo con una lista de reservas fresca. */
async function reintentarLimite(ctx, pendientes) {
  const liberada = ctx.estado.anuladas.at(-1)?.cuando || '';
  const candidatas = pendientes.filter((s) => {
    const e = ctx.estado.solicitudes[s.id];
    const u = e?.ultimoIntento || '';
    return !ctx.descartadas.has(s.id) && e.estado === 'sin_hueco' && e.motivo === 'limite' && Date.parse(u) >= ctx.inicio && u < liberada;
  });
  if (!candidatas.length || ctx.contrasenaMal || ctx.pausadaDurante) return;
  intentando(ctx, candidatas, 1); // (también mientras lee la lista de antes)
  try {
    if ((!ctx.listaOk || ctx.ahora().getTime() - ctx.listaEn > LISTA_FRESCA_MS) && !(await refrescarSeguro(ctx))) return;
    for (const s of candidatas) {
      if (ctx.contrasenaMal || ctx.pausadaDurante || ctx.intentos >= MAX_INTENTOS_TOTAL) return;
      await intentarSeguro(ctx, s, { red: RED_RAFAGA });
    }
  } finally {
    intentando(ctx, candidatas, -1);
  }
}

/** «Cabina 2 · vie 11 dic 10:00» de una reserva: de la lista, de la de antes de la pasada o de la solicitud que la tiene. */
function descripcionReserva(ctx, id) {
  const r = ctx.estado.reservas.find((x) => x.id === id) || ctx.previo.reservas.find((x) => x.id === id);
  if (r) return `${r.aula} · ${P.fechaCorta(r.fecha)} ${r.desde}`;
  const e = Object.values(ctx.estado.solicitudes).find((x) => x.reservaId === id && x.reserva?.fecha);
  return e ? `${e.aula || e.reserva.aula || 'Cabina'} · ${P.fechaCorta(e.reserva.fecha)} ${e.reserva.desde}` : '';
}

async function anularUna(ctx, id, op) {
  const { estado, cli } = ctx;
  // Lo de antes del primer intento de esta pasada: si se reintenta (p. ej. falló la lista de después), ya no saldría
  if (!ctx.anulaciones.has(id)) ctx.anulaciones.set(id, { descripcion: descripcionReserva(ctx, id), estaba: estado.reservas.some((x) => x.id === id), enviada: false });
  const a = ctx.anulaciones.get(id);
  // Aunque no salga en la lista se pide igual: la lista puede ir con retraso. Si ya se aceptó en esta pasada, solo se comprueba.
  if (!a.enviada) {
    const r = await cli.anular(id, ctx.contrasena, op);
    if (r.motivo === 'contrasena') {
      ctx.contrasenaMal = true;
      return;
    }
    a.enviada = !!r.ok;
  }
  await refrescarReservas(ctx, op);
  if (estado.reservas.some((x) => x.id === id)) {
    ctx.log('La anulación no se confirmó; se reintentará.');
    a.enviada = false;
    return;
  }
  const registro = { id, cuando: ctx.ahora().toISOString(), ok: true, descripcion: a.descripcion };
  if (!a.estaba) registro.mensaje = 'Ya no estaba en el Aulario';
  estado.anuladas.push(registro);
  for (const e of Object.values(estado.solicitudes)) {
    if (e.reservaId === id && e.estado === 'reservada') Object.assign(e, { estado: 'anulada', motivo: 'anulada', mensaje: 'Anulada desde la app', faltas: undefined });
  }
}

async function intentarSeguro(ctx, s, opciones) {
  const e = ctx.estado.solicitudes[s.id];
  intentando(ctx, [s], 1);
  try {
    await intentar(ctx, s, opciones);
  } catch (err) {
    if (e.dudosa) e.mensaje = 'No se pudo comprobar si la reserva entró; se mirará en la siguiente pasada';
    else marcar(e, 'error', err instanceof ErrorAulario ? err.motivo : 'error', err?.message || 'Error al reservar');
  } finally {
    intentando(ctx, [s], -1);
  }
  return e;
}

/** Marca (d = 1) o desmarca (d = −1) unas solicitudes como «se están intentando» (ctx.intentando). */
function intentando(ctx, sols, d) {
  for (const { id } of sols) {
    const n = (ctx.intentando.get(id) || 0) + d;
    if (n > 0) ctx.intentando.set(id, n);
    else ctx.intentando.delete(id);
  }
}

/** `esperaMs`: cuánto esperar a `reservar`; `red`: intentos y espera de búsqueda y lista (ráfaga);
 *  `cederEn` (ms): en una ráfaga compartida, tras una «ocupada» se deja el turno a los demás. */
async function intentar(ctx, s, { esperaMs, red, cederEn } = {}) {
  const { estado, cli } = ctx;
  const e = estado.solicitudes[s.id];
  ctx.intentos++;
  e.intentos = (e.intentos || 0) + 1;
  e.ultimoIntento = ctx.ahora().toISOString();

  // La última respuesta fue dudosa: antes de nada, mirar si la reserva llegó a entrar
  if (e.dudosa) {
    const desde = Date.parse(e.dudosa.cuando) || 0;
    const t = ctx.ahora().getTime();
    // El Aulario puede guardarla tarde: una lista de unos segundos después no prueba que no entrase.
    // En la misma pasada, o hasta pasados unos minutos, solo se vuelve a mirar la lista (en la ráfaga, en cada vuelta).
    const reciente = desde >= ctx.inicio || t - desde < ESPERA_DUDOSA_MS;
    const releer = ctx.listaEn <= desde || (reciente && t - ctx.listaEn >= PAUSA_RAFAGA_MS / 2);
    if (releer && !(await refrescarSeguro(ctx, red))) {
      e.mensaje = 'No se pudo comprobar si la reserva entró; se mirará en la siguiente pasada';
      return e;
    }
    const hecha = P.reservaQueCubre(estado.reservas, s);
    if (hecha) return marcarReservada(ctx, e, hecha);
    if (reciente) return e;
    // Lista de otra pasada, bastante después, y no está: no entró. Por si acaso, antes de probar otra cabina se mira
    // (una sola vez) que la de entonces no salga ocupada justo en ese horario.
    if (!e.dudosa.revisada) e.revisar = { aula: e.dudosa.aula };
    delete e.dudosa;
  }

  const ya = P.reservaQueCubre(estado.reservas, s);
  if (ya) return marcarReservada(ctx, e, ya, 'Ya tenías esta reserva en el Aulario');
  const cruce = P.reservaQueSolapa(estado.reservas, s);
  if (cruce) return marcar(e, 'sin_hueco', 'solape', `Ya tienes otra reserva que se cruza: ${cruce.aula || 'cabina'} ${cruce.desde}–${cruce.hasta}`);

  const r = await cli.buscar(s.fecha, s.desde, s.hasta, {}, red);
  anotarLlenado(ctx, s, r); // (tras una volea: cuántas había libres, sin peticiones de más)
  const aulas = P.agruparAulas(r.aulas);
  for (const [k, v] of aulas) ctx.vistas.set(k, v);
  if (r.aviso) {
    // Como la app oficial: con un aviso del Aulario no se enseñan cabinas ni se puede reservar
    const m = P.clasificarAviso(r.aviso);
    if (m === 'fuera_de_plazo') {
      e.vistaCerrada = ctx.ahora().toISOString(); // última vez que aún no dejaba (sirve para afinar la hora de apertura)
      return marcar(e, 'esperando', 'fuera_de_plazo', r.aviso);
    }
    return marcar(e, 'sin_hueco', ['limite', 'bloqueado', 'horario'].includes(m) ? m : 'aviso', r.aviso);
  }
  if (!aulas.size) return marcar(e, 'sin_hueco', 'sin_resultados', 'El Aulario no devolvió cabinas para ese horario');
  e.vistaAbierta ||= ctx.ahora().toISOString(); // primera vez que el Aulario enseñó cabinas para ese día
  if (e.revisar) {
    // La cabina de una respuesta dudosa, ocupada justo en tu horario: lo más probable es que sea tu reserva
    const v = aulas.get(String(e.revisar.aula));
    const a0 = P.aMin(s.desde);
    const b0 = P.aMin(s.hasta);
    if (v?.ocupado.some(([i, f]) => i === a0 && f === b0)) {
      marcarDudosa(ctx, e, v, 'sin_respuesta', `${v.nombre} sale ocupada justo en tu horario: puede que la reserva entrase. Se comprobará en tu lista.`);
      // Si la siguiente lista (en otra pasada) tampoco la trae, era de otra persona: entonces se prueba otra cabina
      e.dudosa.revisada = true;
      delete e.revisar;
      return e;
    }
    delete e.revisar;
  }
  const candidatas = P.elegirCandidatas(aulas, s);
  if (!candidatas.length) {
    const nombres = (s.cabinas || []).map((c) => aulas.get(String(c.codigo))?.nombre || c.nombre || c.codigo);
    return marcar(e, 'sin_hueco', 'ocupadas', s.alternativa === 'no' && nombres.length ? `Ocupadas: ${nombres.join(', ')}` : 'No hay ninguna cabina libre que encaje');
  }
  let ultimoNo = '';
  let plazoNo = ''; // el primer «no» con el texto del plazo
  const plazos = new Map(); // texto de plazo (normalizado) → cuántas cabinas lo dijeron
  for (const a of candidatas.slice(0, MAX_CANDIDATAS)) {
    let res;
    try {
      res = await cli.reservar({ fecha: s.fecha, desde: s.desde, hasta: s.hasta, codigoAula: a.codigo, contrasena: ctx.contrasena, detalle: ctx.perfil.detalle, esperaMs });
    } catch (err) {
      if (!(err instanceof ErrorAulario)) throw err;
      // No llegó a salir (DNS, conexión rechazada…): no pudo entrar; se repite como cualquier fallo de red
      if (err.noEnviada) return marcar(e, 'error', 'red', err.message);
      res = { ok: false, motivo: 'sin_respuesta', mensaje: err.message };
    }
    if (res.ok) {
      const leida = await refrescarSeguro(ctx, red);
      // La que acaba de hacer (esa cabina, esas horas): la lleva la solicitud aunque otra cubra la franja (p. ej. una que
      // ella hizo a mano a la vez). Tras una volea de esta franja, es del bot seguro (la limpieza de reservas de más
      // puede anularla si entra tarde una mejor de la volea)
      const mia = leida ? reservaDeCabina(ctx, s, a.codigo, e.volea) : null;
      const nueva = leida && (mia || P.reservaQueCubre(estado.reservas, s));
      if (mia && e.volea) (e.volea.extra ||= []).push(String(mia.id));
      if (nueva) return marcarReservada(ctx, e, nueva);
      return marcarDudosa(ctx, e, a, 'aceptada', 'El Aulario aceptó la reserva, pero aún no sale en tu lista; se comprobará');
    }
    if (res.motivo === 'contrasena') {
      ctx.contrasenaMal = true;
      return marcar(e, 'error', 'contrasena', res.mensaje);
    }
    if (res.motivo === 'ocupada') {
      // Un «no» con el texto del plazo es «aún no» (la búsqueda ya enseñaba cabinas, pero la reserva mira el plazo): ni
      // ocupada ni máximo. Si es el texto del plazo que ya apuntó la volea (en esta pasada o en otra apertura) o lo dicen
      // dos cabinas, es el día (las demás dirían lo mismo): a esperar, como con el aviso de la búsqueda (y la prórroga), y
      // en lo que queda de pasada basta con una. Si no (puede ser una norma de esa cabina), se prueba la siguiente
      if (P.avisoDePlazo(res.aviso)) {
        plazoNo ||= res.aviso;
        // (el mismo texto: dos normas distintas de dos cabinas no son el plazo del día)
        const n = P.normalizar(P.limpiarTexto(res.aviso, 300));
        plazos.set(n, (plazos.get(n) || 0) + 1);
        if (plazoConocido(ctx, res.aviso) || plazos.get(n) >= 2 || ctx.plazoEnReserva.get(s.fecha) === n) {
          ctx.plazoEnReserva.set(s.fecha, n);
          break;
        }
      } else ultimoNo = res.mensaje || '';
      // Ráfaga compartida: no acaparar el minuto de los demás; la siguiente vuelta busca de nuevo
      if (cederEn && ctx.ahora().getTime() >= cederEn) {
        if (plazoNo) break;
        return marcar(e, 'sin_hueco', 'ocupadas', 'Se ocuparon justo antes de reservar');
      }
      await ctx.dormir(300);
      continue;
    }
    // Respuesta rara o sin respuesta: la reserva pudo entrar. Se comprueba antes de probar nada más.
    if (!(await refrescarSeguro(ctx, red))) return marcarDudosa(ctx, e, a, 'sin_respuesta', 'El Aulario no respondió con claridad; se comprobará si la reserva entró');
    const hecha = P.reservaQueCubre(estado.reservas, s);
    if (hecha) return marcarReservada(ctx, e, hecha);
    const m = P.clasificarAviso(res.mensaje);
    // Parece un «no», pero la respuesta era rara: si en la próxima búsqueda esa cabina sale ocupada justo en tu
    // horario, se tratará como dudosa en vez de reservar otra
    if (m === 'fuera_de_plazo' || m === 'limite' || m === 'bloqueado') e.revisar = { aula: a.codigo };
    if (m === 'fuera_de_plazo') return marcar(e, 'esperando', 'fuera_de_plazo', res.mensaje);
    if (m === 'limite' || m === 'bloqueado') return marcar(e, 'sin_hueco', m, res.mensaje);
    // Ni sí ni no: pudo entrar y guardarse tarde. No se prueba otra cabina hasta comprobarlo.
    return marcarDudosa(ctx, e, a, 'sin_respuesta', 'El Aulario no respondió con claridad; se comprobará si la reserva entró');
  }
  // Si el «no» venía con un texto de máximo de reservas, es eso (y no tiene sentido insistir en la ráfaga)
  if (ultimoNo && P.avisoDeLimite(ultimoNo)) return marcar(e, 'sin_hueco', 'limite', ultimoNo);
  // Alguna dijo el texto del plazo y ninguna entró: «aún no», a esperar (y la prórroga)
  if (plazoNo) {
    e.vistaCerrada = ctx.ahora().toISOString();
    return marcar(e, 'esperando', 'fuera_de_plazo', plazoNo);
  }
  return marcar(e, 'sin_hueco', 'ocupadas', 'Se ocuparon justo antes de reservar');
}

/** Aperturas de esta pasada: espera a cada una y la ataca con una ráfaga. Con `huerfanas: false`, tras cada ráfaga solo
 *  encadena las aperturas cercanas (las huérfanas lejanas de una pasada push quedan para siguientesAperturas). */
async function aperturas(ctx, inminentes, pendientes, reglas, { huerfanas = true } = {}) {
  const hechas = new Set();
  let cola = inminentes;
  while (cola.length && !ctx.contrasenaMal && !ctx.pausadaDurante) {
    const objetivo = cola.reduce((m, x) => (x.cuando < m ? x.cuando : m), cola[0].cuando);
    // Una huérfana (pasada lanzada desde la app) puede caer algo después del presupuesto normal: se le hace sitio
    if (ctx.evento !== 'schedule' && objetivo.getTime() <= ctx.inicio + HUERFANA_MAX_MS) ctx.fin = Math.max(ctx.fin, objetivo.getTime() + RECIEN_ABIERTA_MS);
    if (objetivo.getTime() > ctx.fin) {
      marcarFuturas(ctx, cola);
      break;
    }
    let grupo = cola.filter((x) => x.cuando - objetivo < AGRUPAR_MS);
    marcarFuturas(ctx, cola.filter((x) => !grupo.includes(x)));
    let ms = objetivo - ctx.ahora();
    let releido = false;
    if (ms > 0) ctx.log(`Esperando a la apertura (${Math.round(ms / 1000)} s)…`);
    // En el hueco hasta la apertura, las anulaciones que queden (solo si caben enteras antes). Después se vuelve a medir
    // aunque no saliera ninguna: una que no contesta también gasta su espera
    if (ms > 30_000) {
      await anularPendientes(ctx, objetivo.getTime());
      ms = objetivo - ctx.ahora();
    }
    if (ms > RELEER_SI_ESPERA_MS) {
      // Con antelación en horas cada día abre a su hora: también se despierta antes de cada apertura posible de por medio,
      // por si la app añadió un día que abre ahí (la pasada push de ese cambio va en cola detrás de esta y llegaría
      // tarde). Lo que abra antes del objetivo pasa delante; lo que abra con él, a su ráfaga
      const corte = aperturaPosibleAntes(ctx, reglas, grupo[0].s, objetivo.getTime());
      if (corte) {
        await ctx.dormir(corte - RELEER_ANTES_MS - ctx.ahora().getTime());
        const nuevas = await releerDatos(ctx);
        if (ctx.pausadaDurante) break;
        cola = [...cola.filter((x) => !ctx.descartadas.has(x.s.id)), ...colaDeAperturas(ctx, nuevas, reglas, ctx.ahora(), { huerfanas })];
        continue;
      }
      // Espera larga sin pasar por «Releer los datos»: antes de la ráfaga, lo que la app guardó entretanto
      await ctx.dormir(ms - RELEER_ANTES_MS);
      grupo = await releerGrupo(ctx, grupo, objetivo, reglas);
      if (!grupo) break;
      ms = objetivo - ctx.ahora();
      releido = true;
    }
    const T = objetivo.getTime();
    // La volea solo si va todo el grupo: lo de fuera (p. ej. un reintento día a día) no puede esperar a que acabe
    const voleaDe = (g) => (ctx.volea && g.length && g.every((x) => esAperturaPrincipal(x.s, reglas, ctx.perfil.apertura, T)) ? g : []);
    let listaFrescaMs = LISTA_FRESCA_MS;
    if (!releido && ctx.volea && T - ctx.datosEn > RELEER_DATOS_VIEJOS_MS && ms > RELEER_MIN_MS) {
      // La volea despierta 2 min antes: lo que la app guardó entretanto (una pausa, un día quitado, una reserva hecha a
      // mano), antes de disparar. También si al final va todo por el camino de siempre (p. ej. con un reintento día a día
      // en el grupo) o si entrar en el Aulario fue lento y ya quedan menos de 40 s
      if (ms > RELEER_ANTES_MS) await ctx.dormir(ms - RELEER_ANTES_MS);
      grupo = await releerGrupo(ctx, grupo, objetivo, reglas);
      if (!grupo) break;
      ms = objetivo - ctx.ahora();
      listaFrescaMs = 30_000;
    }
    if (grupo.length) {
      // La ráfaga decide con la lista de reservas (ya la tiene, se cruza): tras una espera larga del propio bot (desde el
      // corte del «sleep», hasta otra apertura de la pasada o una huérfana), no con la de hace rato, que no trae lo que se
      // reservó entretanto a mano (lo duplicaría, o reservaría encima). Como al arrancar: una espera corta que acaba antes
      // de la apertura; si no se puede leer, se sigue con la que había (la apertura no espera)
      const deVolea = voleaDe(grupo);
      if (ctx.ahora().getTime() - ctx.listaEn > listaFrescaMs) {
        // (con volea, que acabe antes de que empiece: sus pasos de antes de la hora valen más que la lista)
        await refrescarSeguro(ctx, redHasta(ctx, T, deVolea.length ? VOLEA.ANTES_MS + 1_000 : MARGEN_APERTURA_MS));
        ms = objetivo - ctx.ahora();
      }
      if (deVolea.length) {
        // Volea: empieza unos segundos antes (hora del Aulario, conexiones) y dispara a su hora. Lo que no se resuelva
        // ahí sigue en la ráfaga de siempre (con esperas largas: el Aulario puede ir atascado)
        if (ms > VOLEA.ANTES_MS) await ctx.dormir(ms - VOLEA.ANTES_MS);
        const siguen = await voleaSegura(
          ctx,
          deVolea.map((x) => x.s),
          T,
        );
        const resto = [...siguen, ...grupo.filter((x) => !deVolea.includes(x)).map((x) => x.s)].filter((s) => !P.FINALES.has(ctx.estado.solicitudes[s.id]?.estado));
        if (resto.length && !ctx.contrasenaMal) await rafaga(ctx, resto, new Date(Math.max(ctx.ahora().getTime() + VENTANA_RAFAGA_MS, T + 150_000)), T);
      } else {
        if (ms > 0) await ctx.dormir(ms + 250);
        await rafaga(
          ctx,
          grupo.map((x) => x.s),
          new Date(ctx.ahora().getTime() + VENTANA_RAFAGA_MS),
        );
      }
    }
    for (const x of grupo) {
      hechas.add(x.s.id);
      ctx.rafagas.add(`${x.s.id}@${x.cuando.getTime()}`);
    }
    // ¿Otra apertura dentro de esta misma pasada? (p. ej. antelación en horas y dos días a horas cercanas)
    const resto = pendientes.filter((s) => !hechas.has(s.id) && !P.FINALES.has(ctx.estado.solicitudes[s.id].estado));
    cola = colaDeAperturas(ctx, resto, reglas, ctx.ahora(), { huerfanas });
  }
}

/** Tras una espera del propio bot, antes de una ráfaga o volea: lo que la app guardó entretanto (días quitados, días
 *  nuevos que abren con este grupo, anulaciones que caben antes). Devuelve el grupo al día, o null si la app pausó el bot. */
async function releerGrupo(ctx, grupo, objetivo, reglas) {
  const releidas = ctx.anularReleidas;
  const nuevas = await releerDatos(ctx);
  if (ctx.pausadaDurante) return null;
  const g = grupo.filter((x) => !ctx.descartadas.has(x.s.id));
  // Lo que la app añadió entretanto y abre ahora (p. ej. un día quitado y vuelto a poner: id nuevo), a esta ráfaga
  const t = ctx.ahora();
  for (const x of clasificar(nuevas, ctx, t, reglas, objetivo - t + AGRUPAR_MS).inminentes) if (x.cuando - objetivo < AGRUPAR_MS) g.push(x);
  // Una anulación pedida a la vez (p. ej. para hacer sitio a un día de esta ráfaga: máximo de reservas), si cabe antes
  if (ctx.anularReleidas > releidas && objetivo - ctx.ahora() > 30_000) await anularPendientes(ctx, objetivo.getTime());
  return g;
}

// ---------------------------------------------------------------- volea (bot/volea.js)

const AYUDAS = { marcar, marcarDudosa, marcarReservada, refrescarSeguro, anularUna, MOTIVOS_RAFAGA };

/** La volea solo va en la apertura principal con antelación en días (22:00 de la víspera): la única comprobada.
 *  Las otras (00:00, no lectivos, día a día, ajuste a mano, antelación en horas) siguen con la ráfaga de siempre. */
function esAperturaPrincipal(s, reglas, ajuste, T) {
  const a = P.aperturasDe(s, reglas, ajuste);
  return a.origen === 'dias' && a.lista[0]?.getTime() === T;
}

/** La volea, sin que un fallo suyo pare la pasada: si algo se rompe, lo que quede pendiente va por el camino de siempre.
 *  Lo que pudo entrar (un «sí» o una respuesta que no llegó) queda por confirmar: la ráfaga mira la lista antes. */
async function voleaSegura(ctx, lista, T) {
  try {
    return await volea(ctx, lista, T, AYUDAS);
  } catch (err) {
    ctx.estado.ultimaEjecucion.voleaError ||= P.limpiarTexto(err?.message || String(err), 200);
    ctx.log(`[volea] fallo: ${err?.message || err}; sigue el modo de siempre`);
    for (const s of lista) {
      const e = ctx.estado.solicitudes[s.id];
      const v = e?.volea;
      if (!e || P.FINALES.has(e.estado) || e.dudosa || !v || !(v.ok.length || v.dudas.length)) continue;
      const c = v.ok[0] ?? v.dudas[0];
      const nombre = ctx.estado.catalogo.aulas.find((a) => String(a.codigo) === String(c))?.nombre || String(c);
      marcarDudosa(ctx, e, { codigo: c, nombre }, v.ok.length ? 'aceptada' : 'sin_respuesta', 'El Aulario pudo aceptar la reserva; se comprobará en tu lista');
    }
    return lista.filter((s) => !P.FINALES.has(ctx.estado.solicitudes[s.id]?.estado));
  }
}

async function limpiarDuplicadasSeguro(ctx) {
  try {
    await limpiarDuplicadas(ctx, AYUDAS);
  } catch (err) {
    ctx.log(`[volea] no se pudieron revisar las reservas de más: ${err?.message || err}`);
  }
}

const CUARTO_MS = P.PASO_MIN * 60_000;

/** Con antelación en horas, un día abre a su hora de inicio (de cuarto en cuarto de hora) menos la antelación: la primera
 *  de esas horas posterior a `desde` (ms) que no va con el objetivo `hasta` (ms), o null. */
function cuartoAntes(reglas, ajuste, s, desde, hasta) {
  if (!reglas || P.aperturasDe(s, reglas, ajuste).origen !== 'horas') return null;
  const desfase = (((reglas.horasVista * 3600e3) % CUARTO_MS) + CUARTO_MS) % CUARTO_MS;
  const t = (Math.floor((desde + desfase) / CUARTO_MS) + 1) * CUARTO_MS - desfase;
  return t < hasta - AGRUPAR_MS ? t : null;
}

/** La primera de esas horas que deja releer antes (ahora + RELEER_ANTES_MS) y no va con el objetivo `hasta` (ms), o null. */
const aperturaPosibleAntes = (ctx, reglas, s, hasta) => cuartoAntes(reglas, ctx.perfil.apertura, s, ctx.ahora().getTime() + RELEER_ANTES_MS, hasta);

/** Trae lo que la app guardó mientras la pasada esperaba y lo relee: días quitados (no se reservan), días nuevos,
 *  anulaciones nuevas y pausa. Los días nuevos (p. ej. uno quitado y vuelto a poner: la app no edita, le da id nuevo)
 *  entran en esta pasada: la que lanzó ese cambio espera en cola detrás de esta y puede llegar tarde a su apertura; los
 *  encontrará en estado.json. Las anulaciones nuevas, también: pueden ser para hacer sitio a uno de esos días (máximo de
 *  reservas), y si esperasen a la pasada de detrás, el día se intentaría antes en el máximo. Devuelve los días nuevos.
 *  Si no se puede, se sigue con lo de antes. */
async function releerDatos(ctx) {
  try {
    await ctx.actualizarDatos();
  } catch {
    /* sin red o sin git: lo de antes */
  }
  const avisos = [];
  const leidoEn = ctx.ahora().getTime();
  const p = await leer(ctx.ruta('perfil'), avisos);
  const d = await leer(ctx.ruta('solicitudes'), avisos);
  if (avisos.length || !p || !d) return [];
  ctx.datosEn = leidoEn;
  if (normalizarPerfil(p).pausado) {
    ctx.log('La app pausó el bot mientras esperaba: no se reserva nada más en esta pasada.');
    ctx.pausadaDurante = true;
  }
  const releido = normalizarDoc(d);
  for (const a of releido.anular) {
    if (ctx.anularPend.some((x) => x.id === a.id) || ctx.estado.anuladas.some((x) => x.id === a.id)) continue;
    ctx.anularPend.push(a);
    ctx.anularReleidas++;
  }
  const leidas = releido.solicitudes;
  const siguen = new Set(leidas.map((s) => s.id));
  for (const s of ctx.doc.solicitudes) if (!siguen.has(s.id)) ctx.descartadas.add(s.id);
  const conocidas = new Set(ctx.doc.solicitudes.map((s) => s.id));
  const nuevas = [];
  for (const s of leidas) {
    if (typeof s.id !== 'string' || !s.id || conocidas.has(s.id) || P.validarSolicitud(s).length || !P.estaPendiente(s, null, ctx.ahora())) continue;
    conocidas.add(s.id);
    ctx.doc.solicitudes.push(s);
    ctx.estado.solicitudes[s.id] = { estado: 'pendiente', intentos: 0 };
    ctx.pendientes.push(s);
    nuevas.push(s);
  }
  return nuevas;
}

/** ¿Le hace falta a esta solicitud un intento de verdad en la ráfaga? (una dudosa solo relee la lista) */
const necesitaTurno = (e) => !!e && !P.FINALES.has(e.estado) && !e.dudosa;

/** Justo después de una apertura: reintenta unas cuantas veces seguidas. `apertura` (ms): tras una volea, su hora
 *  (las prórrogas cuentan desde ella, y las esperas son largas: el Aulario puede ir atascado). Mientras dura, esos días
 *  «se están intentando» (ctx.intentando). */
async function rafaga(ctx, lista, hasta, apertura = null) {
  intentando(ctx, lista, 1);
  try {
    await vueltas(ctx, lista, hasta, apertura);
  } finally {
    intentando(ctx, lista, -1);
  }
}

async function vueltas(ctx, lista, hasta, apertura) {
  let quedan = lista.slice();
  const tope = Math.min(ctx.intentos + MAX_INTENTOS_RAFAGA * Math.max(1, lista.length), MAX_INTENTOS_TOTAL);
  const inicio = apertura ?? ctx.ahora().getTime();
  const trasVolea = apertura != null;
  // Si el Aulario va tan saturado que aún no ha contestado nada, se sigue unos minutos más
  const sinRespuesta = new Set(lista.map((s) => s.id));
  const cerrados = new Set(); // días que en esta ráfaga el Aulario aún «no dejaba» (siguen en la prórroga aunque fallen)
  // Tras una volea, los días que ella vio sin abrir siguen en la prórroga aunque la 1.ª vuelta no tenga respuesta
  if (trasVolea) for (const s of lista) if (MOTIVOS_SIN_ABRIR.has(ctx.estado.solicitudes[s.id]?.motivo)) cerrados.add(s.id);
  while (quedan.length && !ctx.contrasenaMal && ctx.intentos < tope) {
    const siguen = [];
    for (const s of quedan) {
      // Con otros días que aún necesitan su intento, nadie acapara el turno (esperas cortas y se cede tras una «ocupada»)
      const otros = quedan.some((x) => x !== s && necesitaTurno(ctx.estado.solicitudes[x.id]));
      const op = trasVolea
        ? { esperaMs: ESPERA_RESERVA_VOLEA_MS, red: RED_VOLEA, cederEn: otros ? ctx.ahora().getTime() + TURNO_COMPARTIDO_MS : undefined }
        : otros
          ? { esperaMs: ESPERA_RESERVA_COMPARTIDA_MS, red: RED_COMPARTIDA, cederEn: ctx.ahora().getTime() + TURNO_COMPARTIDO_MS }
          : { red: RED_RAFAGA };
      const e = await intentarSeguro(ctx, s, op);
      if (e.motivo !== 'red') sinRespuesta.delete(s.id);
      if (e.estado !== 'reservada' && MOTIVOS_RAFAGA.has(e.motivo)) siguen.push(s);
      if (ctx.contrasenaMal || ctx.intentos >= tope) break;
    }
    quedan = siguen;
    const t = ctx.ahora().getTime();
    const prorrogaRed = quedan.some((s) => sinRespuesta.has(s.id)) ? inicio + RECIEN_ABIERTA_MS : 0;
    for (const s of quedan) if (MOTIVOS_SIN_ABRIR.has(ctx.estado.solicitudes[s.id]?.motivo)) cerrados.add(s.id);
    const sinAbrir = quedan.filter((s) => cerrados.has(s.id));
    const prorrogaPlazo = sinAbrir.length ? inicio + PRORROGA_FUERA_PLAZO_MS : 0;
    const limite = Math.max(hasta.getTime(), prorrogaRed, prorrogaPlazo);
    if (!quedan.length || t >= limite || t >= ctx.fin) break;
    let pausa = PAUSA_RAFAGA_MS;
    if (t >= hasta.getTime() && t < prorrogaRed) pausa = PAUSA_PRORROGA_MS;
    else if (t >= hasta.getTime()) {
      // Pasado el minuto solo siguen los días que aún «no deja»
      quedan = sinAbrir;
      pausa = PAUSA_FUERA_PLAZO_MS;
    }
    await ctx.dormir(pausa);
    // Entretanto pudo reservarse a mano: en la prórroga se decide con una lista de ahora (si falla, con la que había)
    if (pausa === PAUSA_FUERA_PLAZO_MS) await refrescarSeguro(ctx, RED_LISTA_PRORROGA);
  }
}

async function actualizarCatalogo(ctx, completo) {
  const { estado, cli } = ctx;
  let base = new Map(estado.catalogo.aulas.map((a) => [a.codigo, a]));
  if (completo) {
    const hoy = P.fechaMadrid(ctx.ahora());
    for (const f of [P.sumarDias(hoy, 1), P.sumarDias(hoy, 2), P.sumarDias(hoy, 3)]) {
      try {
        const r = await cli.buscar(f, '12:00', '13:00', {});
        const m = P.agruparAulas(r.aulas);
        if (m.size) {
          base = new Map();
          for (const [k, v] of m) ctx.vistas.set(k, v);
          break;
        }
      } catch {
        break;
      }
    }
  }
  if (!ctx.vistas.size && !base.size) return;
  for (const a of ctx.vistas.values()) base.set(a.codigo, { codigo: a.codigo, nombre: a.nombre, servicios: a.servicios, info: a.info });
  estado.catalogo = { ...estado.catalogo, actualizado: ctx.ahora().toISOString(), aulas: [...base.values()].sort(P.compararNombre).slice(0, 500) };
}

function mensajesDeCambios(previo, estado, doc, { avisarCuenta = true } = {}) {
  const out = [];
  const porId = new Map(doc.solicitudes.map((s) => [s.id, s]));
  for (const [id, e] of Object.entries(estado.solicitudes)) {
    const s = porId.get(id);
    if (!s) continue;
    const antes = previo.solicitudes[id]?.estado;
    if (e.estado === 'reservada' && antes !== 'reservada') {
      out.push(`✅ Reservada ${e.aula || 'la cabina'} · ${P.fechaCorta(s.fecha)} ${e.reserva?.desde || s.desde}–${e.reserva?.hasta || s.hasta}`);
    } else if (e.estado === 'por_confirmar' && e.motivo === 'confirmar' && antes !== 'por_confirmar') {
      out.push(`⏳ El Aulario aceptó ${e.aula || 'la cabina'} · ${P.fechaCorta(s.fecha)} ${s.desde}–${s.hasta}, pero aún no sale en tu lista. Lo vuelvo a comprobar.`);
    } else if (e.estado === 'anulada' && e.motivo === 'desaparecida' && antes !== 'anulada') {
      out.push(`⚠️ Tu reserva de ${e.aula || 'cabina'} · ${P.fechaCorta(s.fecha)} ${s.desde} ya no aparece en el Aulario`);
    } else if (e.estado === 'caducada' && e.motivo === 'sin_confirmar' && antes !== 'caducada') {
      out.push(`❓ No pude confirmar si entró la reserva de ${P.fechaCorta(s.fecha)} ${s.desde}–${s.hasta}. Míralo en el Aulario.`);
    } else if (e.estado === 'sin_hueco' && (e.motivo === 'ocupadas' || e.motivo === 'sin_resultados') && (antes == null || antes === 'pendiente' || antes === 'esperando')) {
      out.push(`😕 Al abrirse no quedaba cabina para ${P.fechaCorta(s.fecha)} ${s.desde}–${s.hasta}. Lo sigo intentando por si alguien anula.`);
    } else if (e.estado === 'caducada' && antes !== 'caducada' && (e.intentos || 0) > 0) {
      out.push(`😕 No conseguí cabina para ${P.fechaCorta(s.fecha)} ${s.desde}–${s.hasta}`);
    }
  }
  for (const a of estado.anuladas) {
    // Las reservas de más de una volea tienen su propio aviso (ctx.mensajes)
    if (a.ok && a.descripcion && a.motivo !== 'duplicada' && !previo.anuladas.some((x) => x.id === a.id)) out.push(`🗑️ Anulada: ${a.descripcion}`);
  }
  // Cada contraseña rechazada, una vez (también la nueva que se guardó tras otra rechazada)
  const otraPeticion = (estado.credenciales?.peticion || null) !== (previo.credenciales?.peticion || null);
  if (avisarCuenta && estado.credenciales?.estado === 'error' && (previo.credenciales?.estado !== 'error' || otraPeticion)) {
    out.push('⚠️ El Aulario no acepta tu usuario o contraseña. Cámbialos en la app.');
  }
  return out;
}

function resumenConsola(estado) {
  const cuenta = {};
  for (const e of Object.values(estado.solicitudes)) cuenta[e.estado] = (cuenta[e.estado] || 0) + 1;
  const partes = Object.entries(cuenta).map(([k, v]) => `${k}: ${v}`);
  return `Solicitudes → ${partes.join(' · ') || 'ninguna'} | cuenta: ${estado.credenciales?.estado || '¿?'}`;
}

// ---------------------------------------------------------------- línea de comandos

/** git pull del espacio (como el paso «Releer los datos»). Sin los secretos en el entorno de git. */
function traerDatos(datos, rama) {
  return new Promise((ok) =>
    execFile(
      'git',
      ['-C', datos, 'pull', '-q', '--ff-only', 'origin', rama],
      { timeout: 15_000, env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '', GIT_TERMINAL_PROMPT: '0' } },
      () => ok(),
    ),
  );
}

async function main(argv) {
  const [orden, ...resto] = argv;
  const opt = {};
  for (let i = 0; i < resto.length; i++) {
    if (resto[i].startsWith('--')) {
      opt[resto[i].slice(2)] = resto[i + 1];
      i++;
    }
  }
  const datos = path.resolve(opt.datos || 'datos');
  const evento = opt.evento || process.env.GITHUB_EVENT_NAME || 'manual';

  if (orden === 'planificar') {
    // La comprobación de cuenta que cubren los secretos de esta ejecución: la del perfil del commit que la lanzó
    // (--perfil-inicio; los secretos se fijan después). Sin él (un reservar.yml antiguo, un «Re-run»), la del descargado.
    // (Con la de un «Comprobar ahora» ya rechazado, la rechazada de su cadena: comprobacionDeLaEjecucion)
    const fuente = opt['perfil-inicio'] ? path.resolve(opt['perfil-inicio']) : path.join(datos, ARCHIVOS.perfil);
    const inicio = normalizarPerfil(await leer(fuente, []));
    const marca = comprobacionDeLaEjecucion(inicio, normalizarEstado(await leer(path.join(datos, ARCHIVOS.estado), [])));
    const espera = await planificar({ datos, evento, horasBot: process.env.HORAS_BOT ?? null, comprobarAntes: marca, volea: process.env.CABINA_VOLEA !== '0' });
    console.log(`Espera hasta la apertura: ${espera} s`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `espera=${espera}\ncomprobar=${marca}\n`);
    return;
  }
  if (orden === 'reservar') {
    let cliente = null;
    const base = process.env.AULARIO_BASE_PRUEBAS;
    if (base) {
      if (!/^http:\/\/127\.0\.0\.1:\d{2,5}\/$/.test(base)) throw new Error('AULARIO_BASE_PRUEBAS solo admite http://127.0.0.1:<puerto>/');
      cliente = new Aulario({ base, centroPreferido: process.env.AULARIO_CENTRO || '' });
    }
    const enGitHub = process.env.GITHUB_ACTIONS === 'true';
    const enmascarar = (v) => {
      if (enGitHub && typeof v === 'string' && v.length >= 4 && v !== 'undefined' && !/[\r\n]/.test(v)) console.log(`::add-mask::${v}`);
    };
    const estado = await ejecutar({
      datos,
      evento,
      usuario: process.env.AULARIO_USUARIO || '',
      contrasena: process.env.AULARIO_CONTRASENA || '',
      centroPreferido: process.env.AULARIO_CENTRO || '',
      cliente,
      enmascarar,
      horasBot: process.env.HORAS_BOT ?? null,
      comprobarAntes: process.env.COMPROBAR_ANTES ?? null,
      actualizarDatos: enGitHub && process.env.GITHUB_REF_NAME ? () => traerDatos(datos, process.env.GITHUB_REF_NAME) : undefined,
      volea: process.env.CABINA_VOLEA !== '0', // CABINA_VOLEA=0: sin volea (lo mismo que "volea": false en el perfil)
    });
    const u = estado.ultimaEjecucion;
    console.log(`Resultado: ${u.resultado}${u.error ? ` — ${u.error}` : ''}`);
    console.log(resumenConsola(estado));
    if (u.inesperado) process.exitCode = 1;
    return;
  }
  console.error('Uso: node bot/main.js planificar|reservar --datos <carpeta> [--evento schedule|push|workflow_dispatch]');
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`✖ ${e?.message || e}`);
    process.exitCode = 1;
  });
}
