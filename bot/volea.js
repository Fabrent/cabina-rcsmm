// Volea: lo que hace el bot en una apertura disputada.
// - Reserva directa (sin buscar antes): una sola vuelta por la cola del Aulario en vez de dos.
// - A la hora del reloj del Aulario (cabeceras Date), con un par de disparos que llegan justo antes de su hora (si va
//   atascado cogen sitio en la cola; si no, los rechaza) y el principal justo después.
// - Todas las franjas a la vez y, si el cupo del día lo permite sin dejar a otra sin sitio, dos cabinas por franja.
// - Ninguna reserva se corta antes de 150 s (cortar no deshace nada en el servidor: solo pierde la respuesta y el sitio).
// - Lee bien cada respuesta: «ocupada» → otra cabina; «aún no» → la misma otra vez; «sin respuesta» → la misma (y la
//   lista dice si entró: si no sale, deja de contar para el cupo).
// - Al acabar lee la lista y anula las reservas de más que sabe seguro que hizo el bot (un «sí» del Aulario). Una que
//   pudo hacer él sin saberlo (sin respuesta clara) o una hecha a mano, nunca: avisa.
// - Nada de antes de la hora es definitivo («máximo», «contraseña», un «no» sin texto): se vuelve a probar a su hora.
//   La contraseña la decide el camino de siempre (la volea nunca da la cuenta por mala).
// - Si el Aulario frena (403/429) o algo se tuerce, lo pendiente sigue por el camino de siempre en la misma pasada.
// - Topes de peticiones a la vez, por segundo y en total. Todo queda apuntado (consola y estado.aperturas).
import * as P from '../lib/plan.js';
import { ErrorAulario } from './aulario.js';

export const V = {
  ANTES_MS: 12_000, // la volea empieza esto antes de la apertura (hora del Aulario, búsqueda, conexiones)
  SONDAS: 3, // muestras de la hora del Aulario (GET de la página de la app), apuntando a cambios de segundo
  SONDA_MS: 2_500,
  BUSQUEDA_ANTES_MS: 6_000, // búsqueda informativa: qué contesta el Aulario justo antes de abrir
  CALENTAR_ANTES_MS: 1_500, // conexiones abiertas para los disparos del primer momento
  CONEXIONES_MAX: 2, // (pocas: varias peticiones seguidas a la misma página pueden hacer saltar un limitador del servidor)
  MARGEN_MS: 60,
  SIN_RELOJ_MS: 400,
  PREVIOS_MS: [250, 100], // carril 0: llegan como mucho esto antes de la hora del Aulario
  PREVIOS_C1_MS: [150], // carril 1
  ADELANTO_MAX_MS: 10_000, // con el reloj del Aulario adelantado, como mucho esto antes de las 22:00 del bot
  ATRASO_MAX_MS: 8 * 60_000, // …y con él atrasado, como mucho esto después
  SOLO_GET_MAX_MS: 3_000, // con la hora sacada solo de la página pública (ninguna respuesta del PHP), como mucho esto
  MUESTRA_RECIENTE_MS: 20_000, // para saber si va atascado, solo cuenta una respuesta de hace menos de esto
  ACEPTA_ANTES_CADUCA_MS: 14 * 86400e3, // «aceptó una reserva antes de su hora» (sin previos) se vuelve a probar pasado esto
  ENTRE_CARRILES_MS: 15,
  // Segunda cabina a la vez: con el Aulario atascado (respuestas de más de LENTO_MS, o la búsqueda de antes sin contestar)
  // sale enseguida; con el Aulario rápido espera a ver qué dice la primera (2 × su tiempo, entre MIN y MAX) para no
  // reservar dos sin necesidad
  LENTO_MS: 1_500,
  RETRASO_C1_MIN_MS: 300,
  RETRASO_C1_MAX_MS: 1_500,
  ESPERA_RESERVA_MS: 150_000,
  LECTURA_MS: 60_000,
  BUSQUEDA_MS: 45_000,
  VENTANA_MS: 90_000, // sin disparos nuevos pasado esto desde el principal…
  CERRADA_MAX_MS: 6 * 60_000, // …salvo con el día «aún no» confirmado por el Aulario: hasta T + esto
  DUDOSO_MS: 5_000, // un «no» atendido en los primeros segundos puede ser «aún no»: se mira con una búsqueda
  TARDIA_MS: 2_000, // un «aún no» con Date de al menos T + esto se atendió seguro después de la hora
  ESPERA_BUSQUEDA_MS: 2_000, // …que tiene esto para contestar (y entretanto se vuelve a probar esa cabina) …
  NO_DUDOSO_MAX: 4, // …y al menos tantos «no» seguidos: entonces se toma como «ocupada»
  CLAVE_MAX: 3, // respuestas «contraseña» (rarísimas: el login acaba de entrar) antes de dejárselo al camino de siempre
  ESPERA_HERMANAS_MS: 8_000, // tras un «ocupada», lo que siga en vuelo en esa cabina tiene esto para contestar
  DUDA_LISTA_MS: 1_000, // tras una respuesta dudosa, la lista (¿entró?) se lee como pronto esto después
  DUDA_LISTA_REINTENTO_MS: 3_000,
  DUDA_LISTA_TIMEOUT_MS: 20_000,
  VUELO_LARGO_MS: 8_000, // una reserva sin contestar tanto rato pudo entrar ya (se guarda y la respuesta se atasca): se mira la lista…
  VUELO_LISTA_CADA_MS: 5_000, // …como mucho una vez cada esto (no descarta nada: aún puede entrar)
  BUSCAR_ABRIR_MS: 2_000,
  BUSCAR_ABIERTA_MS: 5_000,
  BUSCAR_TRAS_NO_MS: 400, // abierto y con «no» desde la última búsqueda (lo libre cambia deprisa): otra enseguida…
  BUSCAR_RAPIDAS: 4, // …como mucho tantas veces seguidas
  REDISPARO_AUN_NO: [150, 300, 500, 800, 1000],
  REDISPARO_DUDA: [500, 1000, 2000, 3000],
  NO_ENVIADA_MS: 500,
  NO_ENVIADA_MAX: 5,
  EN_VUELO_MAX: 10,
  POR_1S: 10,
  POR_1S_ANTES: 3, // hasta 1 s antes del primer disparo de su hora (F.primero)
  POR_10S: 30,
  POR_APERTURA: 140, // disparos y búsquedas mientras el día está abierto o por saber
  POR_FRANJA: 30,
  CERRADA_TOPE: 150, // disparos y búsquedas con el día «aún no» confirmado (vigilancia hasta que abra; un solo carril por día)
  ORDEN_MAX: 15,
  TARDE_MS: 60_000, // si la volea empezaría más tarde que esto, mejor el camino de siempre
  FIN_MAX_MS: 9 * 60_000, // todo acaba como tarde T + esto (lo que siga en vuelo, se mira en la lista)
  LIMPIAR_INTENTOS: 3,
  LIMPIAR_PAUSA_MS: 15_000,
  GUARDAR_VOLEA_MS: P.GUARDAR_VOLEA_MS, // e.volea (para limpiar reservas de más que entren tarde) dura esto
  REVISAR_TARDE_MS: 20 * 60_000, // una lista leída tanto después de la volea ya trae lo que entrase tarde
  EVENTOS_MAX: 160,
  APERTURAS_MAX: 2,
  // Tras la volea, cómo se llenan las cabinas (solo mira): cuántas quedan libres a T + estos s (hora del Aulario)
  LLENADO_S: [60, 120, 180],
  LLENADO_FRANJAS: 3,
  LLENADO_ESPERA_MS: 20_000, // las búsquedas de un momento, un intento cada una y todas acabadas como tarde esto después
  LLENADO_ENTRE_MS: 1_000, // (escalonadas: una por segundo)
  LLENADO_MAX: 30,
  LLENADO_APP_MS: 15_000, // con la pasada ya acabada, cada cuánto se mira si la app guardó algo (ver mirarApp)
};

/** Ritmo con el día «aún no» confirmado: rápido al principio (puede abrir con unos segundos de retraso), luego menos. */
const ritmoCerrada = (dt) => (dt < 30_000 ? 1_000 : dt < 120_000 ? 3_000 : 6_000);
/** …y el de las búsquedas mientras tanto (los disparos del centinela ya dicen si abrió). */
const ritmoBusquedaCerrada = (dt) => (dt < 30_000 ? 2_000 : dt < 120_000 ? 6_000 : 12_000);

const iso = (t) => new Date(t).toISOString();
const texto = (x, n = 80) => P.limpiarTexto(String(x ?? ''), n);
const hasta = (ctx, t) => ctx.dormir(Math.max(0, t - ctx.ahora().getTime()));
/** Como hasta(), pero se corta en cuanto la búsqueda de antes ve el día ya abierto (F.yaAbierta). */
async function hastaSalvoAbierta(ctx, F, t) {
  while (!F.yaAbierta && ctx.ahora().getTime() < t) await ctx.dormir(Math.min(50, t - ctx.ahora().getTime()));
}

/** Ataca una apertura. Devuelve las solicitudes que siguen pendientes para el camino de siempre (ráfaga). */
export async function volea(ctx, lista, T, h) {
  if (ctx.ahora().getTime() > T + V.TARDE_MS) return lista;
  const F = crear(ctx, T, h);
  const clasicas = [];
  for (const s of [...lista].sort((a, b) => (a.fecha + a.desde).localeCompare(b.fecha + b.desde))) preparar(ctx, F, s, clasicas);
  if (!F.franjas.length) return clasicas;
  const anuladasAntes = ctx.estado.anuladas.length;
  try {
    await antes(ctx, F);
    await fuego(ctx, F);
  } finally {
    F.cerrado = true;
  }
  await cerrar(ctx, F);
  if (ctx.contrasenaMal) return [];
  // Cómo se llenan las cabinas, en segundo plano: lo que siga no espera por ello (la pasada, solo antes de guardar)
  llenado(ctx, F, lista);
  // Al anular reservas de más se libera cupo: lo que dio «máximo» (quizá por ellas) vuelve a probarse enseguida.
  // Si el Aulario frenó (403/429), también: el camino de siempre busca antes y va a su ritmo
  const liberado = ctx.estado.anuladas.length > anuladasAntes;
  const siguen = F.franjas.filter(
    (x) => !P.FINALES.has(x.e.estado) && (F.parar === 'local' || F.parar === 'clave' || !x.disparos || h.MOTIVOS_RAFAGA.has(x.e.motivo) || (liberado && x.e.motivo === 'limite')),
  );
  return [...clasicas, ...siguen.map((x) => x.s)];
}

/** ¿Hay que volver a entrar en el Aulario por una volea reciente? (reservas de más sin anular, o respuestas que no
 *  llegaron y aún pueden entrar tarde: se mira la lista una vez pasado un rato) */
export function voleaPorRevisar(estado, ahoraMs) {
  return Object.values(estado.solicitudes || {}).some((e) => {
    const v = e?.volea;
    if (!v || !(Date.parse(v.en) + V.GUARDAR_VOLEA_MS > ahoraMs)) return false;
    return !!v.pendiente || (v.dudas?.length > 0 && !v.revisadaTarde && ahoraMs - Date.parse(v.en) >= V.REVISAR_TARDE_MS);
  });
}

function crear(ctx, T, h) {
  return {
    T,
    h,
    franjas: [],
    dias: new Map(), // fecha → { abierta, deducida, abiertaEn, cerrada, cerradaEn, buscando, cupo }
    tareas: [],
    enVuelo: 0,
    envios: [],
    cola: [],
    peticiones: 0,
    peticionesCerrada: 0,
    liberado: [],
    parar: null,
    cerrado: false,
    principal: Infinity,
    primero: Infinity, // el primer disparo de su hora (previo o principal): hasta 1 s antes, ritmo de «lejos de la hora»
    reloj: null,
    eventos: [],
    n: 0,
    cupoTotal: Infinity,
    Tl: T, // instante (reloj del bot) en que el Aulario marca T
    lo: null,
    hi: null,
    inicio: ctx.ahora().getTime(),
    resumen: {},
    sFallo: false, // la búsqueda de antes no contestó (tiempo agotado, error): el Aulario va atascado
    claves: 0, // respuestas «contraseña» en esta volea
    textoCerrado: '', // lo que dice la búsqueda de antes de la hora con el día aún cerrado (normalizado)
    textoPlazo: '', // el primer aviso de plazo de la volea, entero (estado.aulario.textoPlazo)
    textoPlazoRango: 0, // …cuánto vale: habla del plazo (avisoDePlazo) +2, es del día (no de una sola cabina) +1
    plazoFuentes: new Map(), // aviso de plazo (normalizado) → quién lo dijo: 'búsqueda' o los códigos de cabina
    vaciaCerrado: false, // …o si, cerrado, contesta sin cabinas y sin texto
    leyendoDudas: false,
    dudasLeidasEn: 0,
  };
}

// ---------------------------------------------------------------- preparar

function preparar(ctx, F, s, clasicas) {
  const { estado } = ctx;
  const e = estado.solicitudes[s.id];
  if (!e || P.FINALES.has(e.estado)) return;
  if (e.dudosa || e.revisar) return void clasicas.push(s); // una duda se resuelve como siempre (lista primero)
  if (ctx.listaOk) {
    const ya = P.reservaQueCubre(estado.reservas, s);
    if (ya) return void F.h.marcarReservada(ctx, e, ya, 'Ya tenías esta reserva en el Aulario');
    const cr = P.reservaQueSolapa(estado.reservas, s);
    if (cr) return void F.h.marcar(e, 'sin_hueco', 'solape', `Ya tienes otra reserva que se cruza: ${cr.aula || 'cabina'} ${cr.desde}–${cr.hasta}`);
  }
  const orden = P.candidatasVolea(estado.catalogo.aulas, s).slice(0, V.ORDEN_MAX);
  if (!orden.length) return void clasicas.push(s);
  if (!F.dias.has(s.fecha)) F.dias.set(s.fecha, { abierta: false, deducida: false, abiertaEn: null, cerrada: false, cerradaEn: null, buscando: false, cupo: Infinity });
  F.franjas.push({ s, e, orden, cab: new Map(), carril: [null, null], ganada: null, limite: null, contrasena: false, disparos: 0, disparosCerrada: 0, avisos: [], despertar: [] });
}

function cupos(ctx, F) {
  const { estado } = ctx;
  const R = estado.reglas || {};
  const res = estado.reservas || [];
  // Lo que está por confirmar puede ser una reserva que ya cuenta
  const enDuda = (p) => ctx.doc.solicitudes.filter((s) => p(s) && estado.solicitudes[s.id]?.estado === 'por_confirmar' && !P.reservaQueCubre(res, s)).length;
  const libre = (max, usadas) => (max > 0 ? Math.max(0, max - usadas) : Infinity);
  // Sin lista de reservas de esta pasada no se sabe cuánto cupo queda: una sola cabina por franja
  for (const [fecha, d] of F.dias) d.cupo = ctx.listaOk ? libre(R.maxReservasDia, res.filter((r) => r.fecha === fecha).length + enDuda((s) => s.fecha === fecha)) : 0;
  F.cupoTotal = ctx.listaOk ? libre(R.maxReservasTotal, res.length + enDuda(() => true)) : 0;
}

// ---------------------------------------------------------------- antes de la apertura

/** Instante (reloj del bot) en que el reloj del Aulario marca T, con la mejor estimación de su desfase. */
function horaLocal(T, est) {
  if (!est || est.motivo || !Number.isFinite(est.lo)) return T;
  // (muy imprecisa pero compatible con que vaya en hora: como si fuera en hora; ver momentoDisparo)
  const mid = P.desfaseEnHora(est) ? 0 : (est.lo + est.hi) / 2;
  // Con la hora sacada solo de la página pública (puede ser una caché u otra máquina), poco margen
  const atraso = est.soloGet ? V.SOLO_GET_MAX_MS : V.ATRASO_MAX_MS;
  const adelanto = est.soloGet ? V.SOLO_GET_MAX_MS : V.ADELANTO_MAX_MS;
  return T - Math.max(-atraso, Math.min(adelanto, mid));
}

/** La estimación del desfase con los mismos topes que horaLocal (para momentoDisparo): se corre entera si se pasa. */
function acotar(est) {
  if (!est || est.motivo || !Number.isFinite(est.lo)) return est;
  const mid = (est.lo + est.hi) / 2;
  const atraso = est.soloGet ? V.SOLO_GET_MAX_MS : V.ATRASO_MAX_MS;
  const adelanto = est.soloGet ? V.SOLO_GET_MAX_MS : V.ADELANTO_MAX_MS;
  const m = Math.max(-atraso, Math.min(adelanto, mid));
  return m === mid ? est : { ...est, lo: est.lo + (m - mid), hi: est.hi + (m - mid), acotada: true };
}

async function antes(ctx, F) {
  const ms = () => ctx.ahora().getTime();
  // La cuenta atrás va con la hora del Aulario: con su reloj adelantado o atrasado, todo se corre con él
  let T = horaLocal(F.T, P.estimarDesfase(ctx.muestras));
  cupos(ctx, F);
  const cli = ctx.cli;
  const calentar = (n, t) => (typeof cli.calentar === 'function' ? cli.calentar(n, t) : Promise.resolve());
  // (1) Sondas de hora (GET de la página pública de la app), cada una apuntando a un cambio de segundo del Aulario
  for (let i = 0; i < V.SONDAS; i++) {
    const e0 = P.estimarDesfase(ctx.muestras);
    T = horaLocal(F.T, e0);
    const cuando = P.siguienteSonda(ms(), e0, rttTipico(ctx));
    if (cuando > T - V.BUSQUEDA_ANTES_MS - V.SONDA_MS) break;
    await hasta(ctx, cuando);
    const t0 = ms();
    await calentar(1, V.SONDA_MS);
    evento(ctx, F, { q: 'H', t0, ms: ms() - t0, r: 'hora' });
  }
  T = horaLocal(F.T, P.estimarDesfase(ctx.muestras));
  F.Tl = T;
  // (2) Búsqueda informativa: qué dice el Aulario justo antes (si ya enseña cabinas, ya abrió: se dispara en cuanto se sepa)
  if (ms() <= T - V.BUSQUEDA_ANTES_MS + 500) {
    await hasta(ctx, T - V.BUSQUEDA_ANTES_MS);
    F.sPendiente = true;
    tarea(
      ctx,
      F,
      buscarEn(ctx, F, F.franjas[0].s.fecha, 'S', V.BUSQUEDA_ANTES_MS - 1_000).finally(() => (F.sPendiente = false)),
      false,
    );
  }
  // (3) Conexiones listas para los disparos del primer momento (aparte: si la búsqueda de antes ve el día ya abierto, no
  //     se espera a nada más, pero las conexiones se abren igual a su hora)
  if (ms() <= T - V.CALENTAR_ANTES_MS + 300) {
    const conex = F.franjas.reduce((n, x) => n + 1 + V.PREVIOS_MS.length + (x.orden.length > 1 ? 1 + V.PREVIOS_C1_MS.length : 0), 0);
    const Tc = T;
    tarea(ctx, F, hasta(ctx, Tc - V.CALENTAR_ANTES_MS).then(() => calentar(Math.min(V.CONEXIONES_MAX, conex), V.CALENTAR_ANTES_MS - 300)));
    await hastaSalvoAbierta(ctx, F, T - 600);
  }
  // (4) Cuándo disparar (las muestras de las conexiones también cuentan)
  const est = acotar(P.estimarDesfase(ctx.muestras));
  F.lo = est.motivo || !Number.isFinite(est.lo) ? null : est.lo;
  F.hi = est.motivo || !Number.isFinite(est.hi) ? null : est.hi;
  F.Tl = horaLocal(F.T, est);
  T = F.T; // (los disparos se calculan con la hora del Aulario: momentoDisparo)
  const ahora = ms();
  // «Aceptó una reserva antes de su hora» quita los previos (y el disparo de ya mismo de un día que ya enseña cabinas:
  // ninguna reserva llega antes de su hora)… durante un tiempo (luego se vuelve a mirar)
  const au = ctx.estado.aulario || {};
  F.aceptaAntes = au.aceptaAntes === true && Date.parse(au.visto || '') > ahora - V.ACEPTA_ANTES_CADUCA_MS;
  const op = { MARGEN_MS: V.MARGEN_MS, SIN_RELOJ_MS: V.SIN_RELOJ_MS, previos: !F.aceptaAntes, ADELANTO_MAX_MS: V.ADELANTO_MAX_MS };
  const m0 = P.momentoDisparo(T, est, { ...op, PREVIOS_MS: V.PREVIOS_MS });
  const m1 = P.momentoDisparo(T, est, { ...op, PREVIOS_MS: V.PREVIOS_C1_MS });
  // (con el día ya enseñando cabinas antes de su hora, el disparo de prueba ya salió: ver probarYa)
  F.principal = Math.max(m0.principal, ahora);
  // ¿Va atascado? (la búsqueda de antes sin contestar o que falló, o la última respuesta de verdad lenta o de hace rato)
  // (un 403/429 lo contesta un limitador, no la cola del PHP: su tiempo no dice si el Aulario va rápido; con uno así de
  //  último, vale la última respuesta de verdad de la pasada. Un 429, «demasiadas peticiones» justo antes de abrir, es atasco)
  const posts = (ctx.muestras || []).filter((m) => m.post);
  const frenoReciente = !!posts.at(-1)?.frenada && ahora - posts.at(-1).t1 <= V.MUESTRA_RECIENTE_MS;
  const ultima = [...posts].reverse().find((m) => !m.frenada);
  const reciente = !!ultima && ahora - ultima.t1 <= (frenoReciente ? 180_000 : V.MUESTRA_RECIENTE_MS);
  const rtt = reciente ? ultima.t1 - ultima.t0 : Infinity;
  const s429 = posts.some((m) => m.frenada === 429 && ahora - m.t1 <= V.MUESTRA_RECIENTE_MS);
  F.lento = !!F.sPendiente || F.sFallo || s429 || !(rtt <= V.LENTO_MS);
  // (atasco solo por un 429, con el Aulario contestando rápido: ahí la 2.ª cabina solo guarda sitio si el cupo la deja salir)
  F.soloPor429 = s429 && !F.sPendiente && !F.sFallo && rtt <= V.LENTO_MS;
  F.retrasoC1 = F.lento ? V.ENTRE_CARRILES_MS : Math.min(V.RETRASO_C1_MAX_MS, Math.max(V.RETRASO_C1_MIN_MS, 2 * rtt + 100));
  repartirPrevios(F, [m0.previos.filter((t) => t > ahora + 5 && t < F.principal), F.lento ? m1.previos.filter((t) => t > ahora + 5 && t < F.principal) : []]);
  F.primero = Math.min(F.principal, ...F.franjas.flatMap((x) => x.previos.flat()));
  // Antes de su hora ya enseña cabinas: puede que ya deje reservar (abre antes de lo que marca su reloj) o que la búsqueda
  // no mire el plazo y la reserva sí. Un disparo ya mismo a la mejor cabina libre; si no entra, lo de su hora sigue igual
  // (si ya se sabe que acepta reservas antes de su hora, nada de ya mismo: todo a su hora)
  if (F.yaAbierta && !F.aceptaAntes) for (const x of F.franjas) if (x.s.fecha === F.yaAbierta) x.previos[0] = [ahora + 5, ...x.previos[0]];
  const r = (x) => (Number.isFinite(x) ? Math.round(x) : null);
  if (!est.motivo && Number.isFinite(est.lo)) ctx.estado.aulario = { ...(ctx.estado.aulario || {}), desfase: { lo: Math.round(est.lo), hi: Math.round(est.hi), en: iso(ahora), ...(est.soloGet ? { soloGet: true } : {}) } };
  const p0 = F.franjas[0]?.previos || [[], []];
  F.reloj = { n: est.n || 0, lo: r(est.lo), hi: r(est.hi), motivo: est.motivo || null, soloGet: !!est.soloGet, principal: r(F.principal - T), previos: p0.map((l) => l.map((t) => r(t - T))), lento: F.lento, rtt: r(rtt), retrasoC1: r(F.retrasoC1) };
  ctx.log(
    `[volea] reloj del Aulario: ${est.motivo ? `sin dato fiable (${est.motivo})` : `desfase entre ${F.reloj.lo} y ${F.reloj.hi} ms (${est.n} muestras${est.soloGet ? ', solo de la página' : ''}${est.acotada ? ', acotado' : ''})`} → disparo T${fmt(F.reloj.principal)} s` +
      (p0.flat().length ? ` · previos ${F.reloj.previos.flat().map((x) => `T${fmt(x)}`).join(' ')}` : ' · sin previos') +
      ` · Aulario ${F.lento ? 'atascado' : 'rápido'} (${Number.isFinite(rtt) ? `${Math.round(rtt)} ms` : F.sFallo ? 'la búsqueda de antes no contestó' : 'sin respuesta reciente'}): 2.ª cabina a T${fmt(F.reloj.principal + F.reloj.retrasoC1)} s`,
  );
  for (const x of F.franjas) ctx.log(`[volea] franja ${x.s.id.slice(0, 6)} ${P.fechaCorta(x.s.fecha)} ${x.s.desde}–${x.s.hasta} · cabinas ${x.orden.slice(0, 6).join(', ')}${x.orden.length > 6 ? '…' : ''}`);
}

/** Previos por franja sin quitar sitio a los principales en el primer segundo (topes EN_VUELO_MAX y POR_1S): primero
 *  caben los principales de todas las franjas (y su 2.ª cabina si va atascado) y una búsqueda; con lo que sobre,
 *  previos por orden de franja, los más cercanos a la hora primero. */
function repartirPrevios(F, [l0, l1]) {
  // (con el atasco solo por un 429, la 2.ª cabina guarda sitio solo si el cupo la deja salir: si no, ese sitio es para previos)
  const dias = new Map();
  for (const x of F.franjas) dias.set(x.s.fecha, (dias.get(x.s.fecha) || 0) + 1);
  const quedan = new Map([...dias].map(([f, n]) => [f, Math.max(0, (F.dias.get(f)?.cupo ?? Infinity) - n)]));
  let total = Math.max(0, F.cupoTotal - F.franjas.length);
  for (const x of F.franjas) {
    x.dos = false;
    if (!(F.lento && x.orden.length > 1)) continue;
    if (F.soloPor429 && !(quedan.get(x.s.fecha) > 0 && total > 0)) continue;
    x.dos = true;
    quedan.set(x.s.fecha, quedan.get(x.s.fecha) - 1);
    total--;
  }
  // (y, si es solo por un 429, sin quitar previos a ninguna franja: el Aulario contesta rápido y los previos van antes que nadie;
  //  la 2.ª cabina guarda sitio solo con lo que sobre)
  let libres = Math.min(V.EN_VUELO_MAX, V.POR_1S) - 1 - F.franjas.reduce((n, x) => n + 1 + (x.dos && !F.soloPor429 ? 1 : 0), 0);
  const coger = (l) => {
    const k = Math.max(0, Math.min(l.length, libres));
    libres -= k;
    return l.slice(l.length - k);
  };
  for (const x of F.franjas) x.previos = [coger(l0), []];
  if (F.soloPor429) for (const x of F.franjas) if (x.dos) x.dos = libres-- > 0;
  if (F.lento) for (const x of F.franjas) if (x.dos) x.previos[1] = coger(l1);
}

function rttTipico(ctx) {
  const r = (ctx.muestras || []).map((m) => m.t1 - m.t0).filter((x) => x >= 0 && x < 5000).sort((a, b) => a - b);
  return r.length ? r[0] : 100;
}

// ---------------------------------------------------------------- disparos

async function fuego(ctx, F) {
  const ms = () => ctx.ahora().getTime();
  const lanes = [];
  for (const x of F.franjas) {
    lanes.push(carril(ctx, F, x, 0));
    if (x.orden.length > 1) lanes.push(carril(ctx, F, x, 1));
  }
  for (const fecha of F.dias.keys()) tarea(ctx, F, vigilar(ctx, F, fecha), false);
  const fin = F.Tl + V.FIN_MAX_MS;
  let acabado = false;
  const todo = (async () => {
    await Promise.all(lanes.map((p) => p.catch((err) => fallo(ctx, F, err))));
    F.sinCarriles = true; // (la lectura de dudas para: la lista del final ya lo mira; y las búsquedas ya no cuentan)
    // Lo que siga en vuelo (p. ej. un disparo previo colgado) puede ser una reserva: se espera su respuesta. Una búsqueda,
    // no (colgada, retendría hasta 45 s la lista del final y la anulación de las de más): lo que conteste ya no cambia nada
    for (let i = 0; i < F.tareas.length; i++) await F.tareas[i];
  })().finally(() => (acabado = true));
  while (!acabado && ms() < fin) await Promise.race([todo, ctx.dormir(Math.min(5_000, fin - ms()))]);
  if (!acabado) {
    F.parar ||= 'tiempo';
    ctx.log('[volea] tiempo máximo: lo que siga en vuelo se comprobará en la lista');
  }
}

function fallo(ctx, F, err) {
  ctx.estado.ultimaEjecucion.voleaError ||= texto(err?.message || err, 200);
  ctx.log(`[volea] fallo inesperado: ${err?.message || err}`);
  F.parar ||= 'local';
}

/** Algo que va aparte (un fallo suyo no tira la volea). El final de la volea lo espera, salvo una búsqueda (`esperar` = false). */
function tarea(ctx, F, p, esperar = true) {
  const t = Promise.resolve(p).catch((err) => fallo(ctx, F, err));
  if (esperar) F.tareas.push(t);
}

function cab(x, c) {
  let st = x.cab.get(c);
  if (!st) {
    st = { vuelo: new Set(), ok: false, duda: false, tomada: false, tomadaEn: 0, aunNo: 0, noDudoso: 0, muerta: false, aviso: '', noEnviadas: 0, respuestas: 0 };
    x.cab.set(c, st);
  }
  return st;
}

const posible = (st) => st.ok || st.duda || st.vuelo.size > 0;
const posibles = (x) => [...x.cab.values()].filter(posible).length;
const resuelta = (x) => !!(x.ganada || x.limite);
const cerradaDia = (d) => d.cerrada && !d.abierta;

/** ¿Puede esta franja abrir otra cabina «posible» sin dejar sin cupo a las demás de su día ni del total? */
function cabe(F, x) {
  const propia = posibles(x);
  if (!propia) return true;
  const necesita = (y) => y !== x && !resuelta(y) && !posibles(y) && !agotada(F, y);
  const mismas = F.franjas.filter((y) => y.s.fecha === x.s.fecha);
  const dia = F.dias.get(x.s.fecha);
  const okDia = P.cabeOtra({ propia, usadas: mismas.reduce((n, y) => n + posibles(y), 0), faltan: mismas.filter(necesita).length, cupo: dia.cupo });
  const okTotal = P.cabeOtra({ propia, usadas: F.franjas.reduce((n, y) => n + posibles(y), 0), faltan: F.franjas.filter(necesita).length, cupo: F.cupoTotal });
  return okDia && okTotal;
}

/** Ya no le queda ninguna cabina a la que disparar (con el día abierto). */
function agotada(F, x) {
  const d = F.dias.get(x.s.fecha);
  return (
    d.abierta &&
    x.orden.every((c) => {
      const st = x.cab.get(c);
      return st && (st.muerta || st.tomada) && !posible(st);
    })
  );
}

function limiteDisparos(F, x) {
  const d = F.dias.get(x.s.fecha);
  const normal = F.principal + V.VENTANA_MS;
  // Con el día visto «aún no» (aunque luego abra), la ventana larga: abre tarde y hay que estar ahí
  return cerradaDia(d) || d.cerradaEn ? Math.max(normal, F.Tl + V.CERRADA_MAX_MS) : normal;
}

function puede(ctx, F, x) {
  if (F.parar || F.cerrado || ctx.contrasenaMal || ctx.pausadaDurante || resuelta(x)) return false;
  if (ctx.ahora().getTime() >= limiteDisparos(F, x)) return false;
  const d = F.dias.get(x.s.fecha);
  if (cerradaDia(d)) return F.peticionesCerrada < V.CERRADA_TOPE;
  return x.disparos - x.disparosCerrada < V.POR_FRANJA && F.peticiones < V.POR_APERTURA;
}

/** Siguiente cabina para el carril j: la primera del orden que no esté cogida, ni sea la del otro carril. */
function tomar(x, j) {
  const otro = x.carril[1 - j];
  return (
    x.orden.find((c) => {
      if (c === otro) return false;
      const st = x.cab.get(c);
      return !st || (!st.ok && !st.muerta && !st.tomada && !st.vuelo.size && !st.duda);
    }) || null
  );
}

/** Espera a que cambie algo en la franja (una respuesta, una búsqueda) o a que pase `msMax`. */
function cambio(ctx, x, msMax) {
  let ok;
  const p = new Promise((r) => (ok = r));
  x.despertar.push(ok);
  return Promise.race([p, ctx.dormir(Math.max(1, msMax))]);
}

function avisar(x) {
  for (const f of x.despertar.splice(0)) f();
}

/** «no» de los primeros segundos sin saber aún si el día abrió: ¿ya se puede decidir? (entretanto esa cabina se vuelve a
 *  probar al ritmo de «aún no»: si abre un poco tarde, la primera elegida no se pierde) */
function decidirNoDudoso(ctx, F, x, st) {
  if (!st.noDudoso) return;
  const d = F.dias.get(x.s.fecha);
  const t = ctx.ahora().getTime();
  // (sin búsquedas ese día, por un 403/429 a ellas, no hay búsqueda que esperar)
  if (d.abierta || (st.noDudosoN >= V.NO_DUDOSO_MAX && (d.sinBuscar || t - st.noDudoso >= V.ESPERA_BUSQUEDA_MS))) {
    st.tomada = true;
    st.tomadaEn = t;
    st.noDudoso = 0;
    st.noDudosoN = 0;
  } else if (d.cerrada) {
    st.aunNo = t;
    st.noDudoso = 0;
    st.noDudosoN = 0;
  }
}

/** Con el día «aún no», vigila un solo carril por día: el 0 de su primera franja sin resolver (los demás esperan a que
 *  abra: entonces disparan todos). */
function centinela(F, x, j) {
  return j === 0 && F.franjas.find((y) => y.s.fecha === x.s.fecha && !resuelta(y)) === x;
}

/** ¿Hay para el carril j una cabina mejor que c (antes en el orden), libre y que no lleve el otro carril? (p. ej. una que
 *  se dio por cogida y la búsqueda dice que el día aún no abría, o que alguien anuló) */
function hayMejor(x, j, c) {
  const sig = tomar(x, j);
  return !!sig && sig !== c && x.orden.indexOf(sig) < x.orden.indexOf(c);
}

/** Lo que haría cambiar de idea a un carril que espera: así una pausa de redisparo no se corta por cualquier respuesta. */
function huella(F, x, j, c) {
  const st = cab(x, c);
  const d = F.dias.get(x.s.fecha);
  return [st.ok, st.vuelo.size > 0, st.muerta, st.tomada, st.duda, d.abierta, d.cerrada, resuelta(x), F.parar, tomar(x, j)].map(String).join('|');
}

async function carril(ctx, F, x, j) {
  const ms = () => ctx.ahora().getTime();
  let c = null;
  let i = 0; // índice del redisparo
  let primero = true;
  try {
    while (puede(ctx, F, x)) {
      const d = F.dias.get(x.s.fecha);
      if (cerradaDia(d) && !centinela(F, x, j)) {
        // Con el día «aún no», vigila un solo carril; los demás esperan a que abra (sin quedarse su cabina: al abrir, el
        // carril que vigilaba no debe saltarse una cabina mejor por estar «apartada» para uno que aún espera su pausa)
        if (c && !cab(x, c).vuelo.size) {
          x.carril[j] = c = null;
          i = 0;
        }
        await cambio(ctx, x, 2_000);
        continue;
      }
      if (!c) {
        if (primero && j === 1 && !F.lento) {
          // Aulario rápido: la 2.ª cabina espera a ver qué dice la 1.ª (y elige entonces, con lo que se sepa)
          const salida = F.principal + F.retrasoC1;
          while (ms() < salida && puede(ctx, F, x)) await cambio(ctx, x, salida - ms());
          if (!puede(ctx, F, x)) break;
          if (cerradaDia(F.dias.get(x.s.fecha))) continue; // entretanto resultó que aún no abría: a esperar
        }
        const sig = tomar(x, j);
        if (!sig) {
          // Nada libre para este carril: hasta que acabe su tiempo, a la espera de lo que cambie (una respuesta, una
          // cabina que se libera en una búsqueda, el día que resulta no estar abierto…)
          await cambio(ctx, x, 1_000);
          continue;
        }
        c = sig;
        x.carril[j] = c;
        i = 0;
        cab(x, c);
        if (primero) {
          primero = false;
          // Disparos previos (llegan justo antes de la hora del Aulario) y luego el principal
          // (cada previo sale a la cabina que lleve el carril a su hora: si el día ya abierto hizo cambiar de cabina, no a la
          //  cogida; a la nueva, solo si no tiene ya un disparo en vuelo)
          const c0 = c;
          for (const t of x.previos?.[j] || [])
            tarea(
              ctx,
              F,
              hasta(ctx, t).then(() => {
                const otra = x.carril[j] && x.carril[j] !== c0 && cab(x, c0).tomada ? x.carril[j] : null;
                if (!otra) return disparar(ctx, F, x, c0, t, 'P');
                return cab(x, otra).vuelo.size ? null : disparar(ctx, F, x, otra, t, 'P');
              }),
            );
          const salida = F.principal + (j ? F.retrasoC1 : 0);
          let miradoEn = 0;
          let cambiada = false;
          while (ms() < salida && puede(ctx, F, x)) {
            // Día que ya enseñaba cabinas antes de su hora (F.yaAbierta): tras un «no» al disparo de ya mismo, una búsqueda
            // aparte (sin parar este carril) dice si esa cabina la cogió otra persona; si es así, el día abrió de verdad: a
            // por la siguiente libre, ya. Si sigue libre, la reserva aún mira el plazo: lo de su hora, igual
            const st0 = cab(x, c);
            if (j === 0 && F.yaAbierta === x.s.fecha && !F.aceptaAntes && !st0.vuelo.size && !st0.ok) {
              if (st0.noEn > miradoEn && ms() < salida - 1_000) {
                miradoEn = st0.noEn;
                tarea(ctx, F, buscarEn(ctx, F, x.s.fecha, 'B', 2_000), false);
              }
              // (la mejor libre, también la que guarda el carril 1: ese aún no ha disparado, va a su hora)
              const libreAqui = (k) => {
                const s2 = x.cab.get(k);
                return !s2 || (!s2.ok && !s2.muerta && !s2.tomada && !s2.vuelo.size && !s2.duda);
              };
              const sig = st0.tomada ? x.orden.find((k) => k !== c && libreAqui(k)) || null : null;
              if (sig) {
                c = sig;
                x.carril[0] = c;
                cab(x, c);
                cambiada = true;
                tarea(ctx, F, disparar(ctx, F, x, c, ms(), 'P'));
                continue;
              }
            }
            await ctx.dormir(Math.min(100, salida - ms()));
          }
          if (!puede(ctx, F, x)) break;
          if (cab(x, c).ok) break;
          // (tras cambiar, si el disparo a la nueva sigue en vuelo, se espera su respuesta: otro a la misma solo podría dar
          //  «no» por la propia y marcarla cogida)
          if (cambiada && cab(x, c).vuelo.size) continue;
        }
        const k = await disparar(ctx, F, x, c, ms(), 'R');
        if (k === 'sin_cupo') {
          x.carril[j] = c = null;
          await cambio(ctx, x, 1_000);
        }
        continue;
      }
      const st = cab(x, c);
      decidirNoDudoso(ctx, F, x, st);
      if (st.ok) break;
      if (st.vuelo.size) {
        if (st.tomada && ms() - st.tomadaEn >= V.ESPERA_HERMANAS_MS) {
          x.carril[j] = c = null; // lo que sigue en vuelo cuenta como posible; se pasa a otra cabina
          continue;
        }
        await cambio(ctx, x, st.tomada ? V.ESPERA_HERMANAS_MS - (ms() - st.tomadaEn) : 5_000);
        continue;
      }
      if (st.muerta || st.tomada || hayMejor(x, j, c)) {
        x.carril[j] = c = null;
        continue;
      }
      let pausa;
      if (st.noEnviadas && !st.respuestas) {
        if (st.noEnviadas > V.NO_ENVIADA_MAX) {
          st.muerta = true;
          x.avisos.push('No se pudo conectar con el Aulario');
          continue;
        }
        pausa = V.NO_ENVIADA_MS;
      } else if (st.duda && !st.aunNo) pausa = V.REDISPARO_DUDA[Math.min(i, V.REDISPARO_DUDA.length - 1)];
      else if (cerradaDia(d)) pausa = ritmoCerrada(ms() - (d.cerradaEn || ms()));
      else pausa = V.REDISPARO_AUN_NO[Math.min(i, V.REDISPARO_AUN_NO.length - 1)];
      i++;
      if (ms() + pausa >= limiteDisparos(F, x)) break;
      // La pausa entera (no la corta cualquier respuesta de otra cabina o búsqueda): solo lo que cambie esta cabina, el
      // día o la cabina que le toca a este carril
      const finPausa = ms() + pausa;
      const antesPausa = huella(F, x, j, c);
      do await cambio(ctx, x, finPausa - ms());
      while (ms() < finPausa && puede(ctx, F, x) && huella(F, x, j, c) === antesPausa);
      if (!puede(ctx, F, x)) break;
      const st2 = cab(x, c);
      decidirNoDudoso(ctx, F, x, st2);
      if (st2.ok || st2.vuelo.size || st2.muerta || st2.tomada || hayMejor(x, j, c)) continue; // entretanto cambió algo
      if (cerradaDia(F.dias.get(x.s.fecha)) && !centinela(F, x, j)) continue;
      const k = await disparar(ctx, F, x, c, ms(), 'R');
      if (k === 'sin_cupo') {
        x.carril[j] = c = null;
        await cambio(ctx, x, 1_000);
      }
    }
  } finally {
    x.carril[j] = null;
  }
}

/** Turno para enviar: ≤ EN_VUELO_MAX a la vez, ≤ POR_1S por segundo (POR_1S_ANTES lejos de la hora) y ≤ POR_10S cada 10 s (en orden de llegada).
 *  Devuelve el instante del envío, o null si ya no se puede. */
async function turno(ctx, F, cerrada = false, accion = '', seguir = null) {
  // Con el cliente callado por un 403/429 (para esta petición), se espera fuera de la cola: no tapa a las demás (un freno
  // de las búsquedas no frena las reservas) y, al acabar, sale con el ritmo de siempre en vez de todas a la vez
  for (let k = 0; k < 200; k++) {
    if (F.parar || F.cerrado || (seguir && !seguir())) return null;
    const espera = (ctx.cli?.frenadoHasta?.(accion) ?? 0) - ctx.ahora().getTime();
    if (espera <= 0) break;
    await ctx.dormir(Math.min(500, espera));
  }
  const yo = {};
  F.cola.push(yo);
  try {
    for (;;) {
      if (F.parar || F.cerrado) return null;
      if (cerrada ? F.peticionesCerrada >= V.CERRADA_TOPE : F.peticiones >= V.POR_APERTURA) return null;
      const t = ctx.ahora().getTime();
      F.envios = F.envios.filter((v) => v > t - 10_000);
      const en1 = F.envios.filter((v) => v > t - 1000);
      // Lejos de la hora (la búsqueda de antes, o el día que ya enseña cabinas: hasta 1 s antes del primer disparo de su
      // hora), como mucho 3 por segundo entre todos los carriles: un limitador por página (tipo mod_evasive) salta con
      // búsqueda, reserva, búsqueda y reserva en el mismo segundo
      const por1s = t < F.primero - 1_000 ? V.POR_1S_ANTES : V.POR_1S;
      if (F.cola[0] === yo && F.enVuelo < V.EN_VUELO_MAX && en1.length < por1s && F.envios.length < V.POR_10S) {
        F.enVuelo++;
        F.envios.push(t);
        if (cerrada) F.peticionesCerrada++;
        else F.peticiones++;
        return t;
      }
      if (F.cola[0] !== yo || F.enVuelo >= V.EN_VUELO_MAX) {
        // a esperar a que acabe alguna petición (o a que pase un rato)
        let ok;
        const p = new Promise((r) => (ok = r));
        F.liberado.push(ok);
        await Promise.race([p, ctx.dormir(500)]);
      } else {
        await ctx.dormir(Math.max(1, Math.min(en1.length >= por1s ? en1[en1.length - por1s] + 1000 - t : Infinity, F.envios.length >= V.POR_10S ? F.envios[0] + 10_000 - t : Infinity)));
      }
    }
  } finally {
    const k = F.cola.indexOf(yo);
    if (k >= 0) F.cola.splice(k, 1);
    liberar(F);
  }
}

function liberar(F) {
  for (const f of F.liberado.splice(0)) f();
}

function soltarTurno(F, t, cerrada) {
  F.enVuelo--;
  const k = F.envios.lastIndexOf(t);
  if (k >= 0) F.envios.splice(k, 1);
  if (cerrada) F.peticionesCerrada--;
  else F.peticiones--;
  liberar(F);
}

async function disparar(ctx, F, x, c, cuando, q) {
  await hasta(ctx, cuando);
  if (!puede(ctx, F, x) || cab(x, c).ok) return null;
  const d = F.dias.get(x.s.fecha);
  const cerrada = cerradaDia(d);
  const tEnvio = await turno(ctx, F, cerrada, 'reservarDisponibilidad');
  if (tEnvio == null) return null;
  const st = cab(x, c);
  // Comprobación final (sin esperas por medio): que siga haciendo falta y que quepa en el cupo
  if (!puede(ctx, F, x) || st.ok || (!posible(st) && !cabe(F, x))) {
    soltarTurno(F, tEnvio, cerrada);
    return st.ok ? null : 'sin_cupo';
  }
  const e = x.e;
  const t0 = ctx.ahora().getTime();
  const meta = {};
  const token = { t0 };
  st.vuelo.add(token);
  ctx.dormir(V.VUELO_LARGO_MS).then(() => st.vuelo.has(token) && leerDudas(ctx, F), () => {});
  x.disparos++;
  if (cerrada) x.disparosCerrada++;
  // Aparte de ctx.intentos: la volea tiene sus topes y la ráfaga de después, los suyos de siempre
  ctx.intentosVolea = (ctx.intentosVolea || 0) + 1;
  e.intentos = (e.intentos || 0) + 1;
  e.ultimoIntento = iso(t0);
  const v = (e.volea ||= nuevaVolea(ctx, F, x));
  if (!v.tocadas.includes(c)) v.tocadas.push(c);
  let k;
  let res = null;
  try {
    res = await ctx.cli.reservar({ fecha: x.s.fecha, desde: x.s.desde, hasta: x.s.hasta, codigoAula: c, contrasena: ctx.contrasena, detalle: ctx.perfil.detalle, esperaMs: V.ESPERA_RESERVA_MS, sinTope: true, meta });
    k = P.clasificarReserva(res);
  } catch (err) {
    k = clasificarFallo(err);
    meta.error = texto(err?.message || err, 120);
  } finally {
    st.vuelo.delete(token);
    F.enVuelo--;
    liberar(F);
  }
  if (!F.cerrado) k = aplicar(ctx, F, x, c, k, { ...meta, t0: meta.t0 ?? t0 }, res, q) || k;
  evento(ctx, F, { q, s: x.s.id, c, t0, ms: (meta.t1 ?? ctx.ahora().getTime()) - t0, http: meta.status || 0, fecha: meta.fecha, r: k, a: res?.aviso || meta.error || '' });
  avisar(x);
  // Esta contestó: si otra de antes sigue sin contestar hace rato, se mira la lista
  if (!F.leyendoDudas && F.franjas.some((y) => conDuda(ctx, y, ctx.ahora().getTime()))) leerDudas(ctx, F);
  return k;
}

function nuevaVolea(ctx, F, x) {
  return { en: iso(F.T), base: (ctx.estado.reservas || []).map((r) => r.id), ok: [], okPor: {}, dudas: [], tocadas: [], orden: x.orden.slice(0, V.ORDEN_MAX) };
}

function clasificarFallo(err) {
  if (!(err instanceof ErrorAulario)) return 'local';
  if (err.noEnviada) return 'no_enviada';
  if (err.status === 403 || err.status === 429) return 'frenada';
  if (err.status >= 400 && err.status < 500) return 'http4xx';
  return 'dudosa'; // tiempo agotado, 5xx, respuesta rara: pudo entrar
}

/** Aplica una respuesta a un disparo. Devuelve cómo se leyó al final (para el registro). */
function aplicar(ctx, F, x, c, k, meta, res, q) {
  const st = cab(x, c);
  const d = F.dias.get(x.s.fecha);
  const t = ctx.ahora().getTime();
  const D = Date.parse(meta.fecha || '');
  const conFecha = Number.isFinite(D);
  const antesDeHora = conFecha && D < F.T; // el Aulario la atendió antes de que su reloj marcase la hora
  const despues = despuesDeHora(F, meta.t0, D); // …o seguro después
  const abiertaSegura = d.abierta && !d.deducida;
  const v = x.e.volea;
  if (k !== 'no_enviada' && k !== 'local') st.respuestas++;
  // Lo mismo que dijo la búsqueda de antes de la hora con el día aún cerrado es «aún no» (no se conocen los textos)
  // (también una respuesta sin PasswordOK con ese texto: no es una reserva hecha, y si no, bloquearía la cabina ~1 s)
  const comoCerrado = !abiertaSegura && F.textoCerrado && res?.aviso && P.normalizar(res.aviso) === F.textoCerrado;
  if (comoCerrado && (['no', 'limite', 'cabina'].includes(k) || (k === 'dudosa' && res.motivo === 'respuesta' && !/registrad|confirmad/.test(F.textoCerrado)))) k = 'aun_no';
  if (k === 'aun_no' || P.avisoDePlazo(res?.aviso)) apuntarPlazo(ctx, F, res?.aviso, c);
  // «Esa cabina no se puede» solo vale con el día abierto: antes, puede ser su forma de decir «aún no»
  if (k === 'cabina' && (antesDeHora || !d.abierta)) k = 'no';
  // «Máximo de reservas» antes de la hora, o sin saber aún si el día abrió, tampoco: se vuelve a probar (tres seguidos ya
  // pasada la hora, o uno con el día abierto, sí son el máximo)
  if (k === 'limite' && !abiertaSegura) {
    x.limitesDudosos = despues ? (x.limitesDudosos || 0) + 1 : 0;
    if (x.limitesDudosos < 3) k = 'limite_dudoso';
  }
  // «Contraseña» al reservar con el login recién hecho es rarísimo: antes de la hora puede ser cómo dice «aún no»; ya
  // pasada, que decida el camino de siempre (busca antes de reservar). La volea nunca da la cuenta por mala
  if (k === 'contrasena' && !despues) k = 'clave_antes';
  if (['ok', 'no', 'aun_no', 'cabina', 'limite'].includes(k)) x.definitivas = (x.definitivas || 0) + 1;
  switch (k) {
    case 'ok':
      st.ok = true;
      st.noDudoso = 0;
      x.ganada ||= c;
      v.aceptadas = (v.aceptadas || 0) + 1;
      if (!v.ok.includes(c)) v.ok.push(c);
      (v.okPor ||= {})[c] = (v.okPor[c] || 0) + 1;
      abrir(ctx, F, x.s.fecha);
      // Aceptada seguro antes de su hora: la respuesta volvió antes de que su reloj marcase T (con el desfase más alto), o
      // su Date es de antes de T y fue rápida (sin cola: llegada y respuesta casi a la vez, se ponga Date al llegar o al
      // salir). Con cola, un Date de antes de T no lo prueba (puede ser la hora de llegada), ni el texto del plazo en el
      // «sí»: el 09-12 uno llegó unos 0,15 s antes de T, tardó 383 ms y trajo «El tiempo máximo de anticipación…» (el
      // aviso pudo salir al llegar y la reserva entrar ya pasada T). Es el riesgo aceptado de los previos (≤ 0,25 s + |θ|)
      const rapida = Number.isFinite(meta.t1) && Number.isFinite(meta.t0) && meta.t1 - meta.t0 < 300;
      if ((Number.isFinite(F.hi) && Number.isFinite(meta.t1) && meta.t1 + F.hi < F.T) || (antesDeHora && rapida)) {
        ctx.estado.aulario = { ...(ctx.estado.aulario || {}), aceptaAntes: true, visto: iso(t) };
        ctx.log('[volea] ¡ojo! el Aulario aceptó una reserva antes de su hora: las próximas aperturas, sin disparos previos');
      }
      break;
    case 'dudosa':
      st.duda = true;
      st.dudaEn = t;
      if (!v.dudas.includes(c)) v.dudas.push(c);
      x.dudosas = (x.dudosas || 0) + 1;
      leerDudas(ctx, F);
      break;
    case 'aun_no':
      st.aunNo = t;
      st.tomada = false;
      st.noDudoso = 0;
      st.noDudosoN = 0;
      x.e.vistaCerrada = iso(t);
      d.reservaConTexto = true; // las reservas de este día contestan «aún no» con texto: un «no» a secas ya es otra cosa
      // Un «aún no» con texto atendido seguro después de su hora vale como el de una búsqueda: el día abre tarde
      if (despues && (!d.abierta || d.deducida)) cerrarDia(ctx, F, x.s.fecha);
      break;
    case 'limite_dudoso':
    case 'clave_antes':
      // Como un «aún no» sin texto: la misma cabina otra vez a su ritmo (sin dar el día por cerrado)
      st.aunNo = t;
      st.noDudoso = 0;
      st.noDudosoN = 0;
      if (k === 'clave_antes') F.claves++;
      break;
    case 'no':
      st.noEn = t;
      if (res?.aviso) st.aviso = texto(res.aviso, 200);
      if (antesDeHora) {
        st.aunNo = t; // atendida antes de su hora: aún no abría
        x.e.vistaCerrada = iso(t);
      } else if (d.abierta && !d.deducida) {
        st.tomada = true;
        st.tomadaEn = t;
      } else if (cerradaDia(d)) {
        st.aunNo = t;
        // Con el día «cerrado» y las reservas diciendo «aún no» con texto, un «no» distinto huele a que abrió y esa
        // cabina ya está cogida: que la búsqueda lo mire ya, sin esperar a su ritmo de 6–12 s
        // (si las búsquedas están frenadas por un 403/429, o no contestan (colgadas, como el 09-12), nadie lo va a mirar:
        //  esa cabina se da por cogida y el centinela pasa a la siguiente; si el día de verdad no ha abierto, esa contestará
        //  «aún no» con su texto. Si no, el centinela se queda en una cabina ya cogida hasta que conteste una búsqueda)
        if (d.reservaConTexto && (d.sinBuscar || busquedasMudas(d, t))) {
          st.tomada = true;
          st.tomadaEn = t;
          // (y si la última búsqueda falló, no solo va lenta, el día se da por abierto, deducido: disparan todos los
          //  carriles a la vez, no solo el centinela de una en una; si aún no abría, la siguiente «aún no» con su texto lo
          //  vuelve a cerrar)
          //  (una vez: si luego una «aún no» con texto lo vuelve a cerrar, otro «no» a secas ya no lo reabre hasta que
          //  conteste una búsqueda; si no, va y viene, cada vez con todos los carriles, y gasta el cupo de la franja)
          if (!d.sinBuscar && d.busquedaFallida && !d.reabiertaPorNo) {
            d.reabiertaPorNo = true;
            d.cerrada = false;
            abrir(ctx, F, x.s.fecha, true);
          }
        }
        if (d.reservaConTexto) d.despertar?.();
      } else if (conFecha && D - F.T >= V.DUDOSO_MS) {
        // Atendida bastante después de su hora (Aulario atascado): el día abrió y esa cabina ya estaba cogida
        st.tomada = true;
        st.tomadaEn = t;
        abrir(ctx, F, x.s.fecha, true);
      } else if (d.abierta) {
        st.tomada = true;
        st.tomadaEn = t;
      } else {
        // ¿cogida o aún no abría? Lo dice la búsqueda; entretanto, esa cabina otra vez
        st.noDudoso ||= t;
        st.noDudosoN = (st.noDudosoN || 0) + 1;
        decidirNoDudoso(ctx, F, x, st);
      }
      break;
    case 'cabina':
      st.muerta = true;
      st.aviso = texto(res?.aviso, 200);
      x.avisos.push(st.aviso);
      break;
    case 'limite':
      x.limite = texto(res?.aviso || 'Has llegado al máximo de reservas', 300);
      break;
    case 'contrasena':
      F.claves++;
      if (!F.parar) ctx.log('[volea] el Aulario contestó «contraseña» al reservar (el login acababa de entrar): sigue el camino de siempre, que busca antes');
      F.parar ||= 'clave';
      break;
    case 'frenada':
      F.parar ||= 'frenada';
      break;
    case 'http4xx':
      F.parar ||= 'http';
      break;
    case 'no_enviada':
      st.noEnviadas++;
      break;
    case 'local':
      ctx.estado.ultimaEjecucion.voleaError ||= texto(meta.error || 'fallo local al reservar', 200);
      F.parar ||= 'local';
      break;
    default:
      break;
  }
  return k;
}

// ---------------------------------------------------------------- respuestas dudosas: ¿entró?

/** Con alguna respuesta dudosa (5xx, sin respuesta) se lee la lista de reservas, como pronto DUDA_LISTA_MS después de la
 *  última: si la trae, la franja ya está; si no, esa cabina deja de contar para el cupo (la otra cabina puede ir). Si
 *  entrase más tarde, la limpieza del final la ve y, como no sabe si la hizo el bot, avisa en vez de anularla. */
function leerDudas(ctx, F) {
  if (F.leyendoDudas || F.cerrado || F.parar) return;
  F.leyendoDudas = true;
  tarea(
    ctx,
    F,
    lecturasDudas(ctx, F).finally(() => (F.leyendoDudas = false)),
  );
}

const respondioDespues = (ctx, t0) => (ctx.muestras || []).some((m) => m.post && m.t0 > t0);
// Una reserva sin contestar hace rato cuando otra petición enviada después ya contestó: pudo entrar y quedarse colgada
// (con el Aulario lento para todo, no: ahí leer la lista solo sería más cola)
const colgada = (ctx, st, t) => [...st.vuelo].some((k) => t - k.t0 >= V.VUELO_LARGO_MS && respondioDespues(ctx, k.t0));
const conDuda = (ctx, x, t) => !x.ganada && [...x.cab.values()].some((st) => (st.duda && !st.vuelo.size) || colgada(ctx, st, t));

async function lecturasDudas(ctx, F) {
  const ms = () => ctx.ahora().getTime();
  for (let vuelta = 0; vuelta < 12; vuelta++) {
    const franjas = F.franjas.filter((x) => conDuda(ctx, x, ms()));
    if (!franjas.length || F.cerrado || F.parar || F.sinCarriles) return;
    const dudas = franjas.flatMap((x) => [...x.cab.values()].filter((st) => st.duda && !st.vuelo.size).map((st) => st.dudaEn || 0));
    // Respuestas dudosas: como pronto DUDA_LISTA_MS después de la última; solo reservas colgadas: sin prisa
    await hasta(ctx, dudas.length ? Math.max(...dudas) + V.DUDA_LISTA_MS : F.dudasLeidasEn + V.VUELO_LISTA_CADA_MS);
    if (F.cerrado || F.parar || F.sinCarriles || !F.franjas.some((x) => conDuda(ctx, x, ms()))) return;
    const tEnvio = await turno(ctx, F, false);
    if (tEnvio == null) return;
    const t0 = ms();
    F.dudasLeidasEn = t0;
    let ok = false;
    try {
      ok = await F.h.refrescarSeguro(ctx, { intentos: 1, timeoutMs: V.DUDA_LISTA_TIMEOUT_MS });
    } finally {
      F.enVuelo--;
      liberar(F);
    }
    evento(ctx, F, { q: 'L', t0, ms: ms() - t0, r: ok ? 'lista' : 'error' });
    if (!ok) {
      await ctx.dormir(V.DUDA_LISTA_REINTENTO_MS);
      continue;
    }
    if (F.cerrado) return;
    for (const x of F.franjas) {
      if (x.ganada) continue;
      const r = P.reservaQueCubre(ctx.estado.reservas, x.s);
      if (r) {
        // Entró (una dudosa, o una hecha a mano a la vez): la franja ya está
        x.ganada = codigoReserva(ctx, r, x.e.volea) || [...x.cab.entries()].find(([, st]) => st.duda)?.[0] || '';
        x.porLista = r;
      } else for (const st of x.cab.values()) if (st.duda && !st.vuelo.size && (st.dudaEn || 0) < t0) descartarDuda(st);
      avisar(x);
    }
  }
}

function descartarDuda(st) {
  st.duda = false;
  st.dudaDescartada = true;
}

/** El Aulario dejó ver o reservar ese día: ya está abierto. `deducida`: por un «no» atendido bastante después de su hora. */
function abrir(ctx, F, fecha, deducida = false) {
  const d = F.dias.get(fecha);
  if (!d) return;
  if (d.abierta && (deducida || !d.deducida)) return;
  if (deducida && d.cerrada) return; // la búsqueda dice «aún no»: un «no» sin más no lo contradice
  d.abierta = true;
  d.deducida = deducida;
  d.cerrada = false;
  d.abiertaEn ||= ctx.ahora().getTime();
  for (const x of F.franjas) {
    if (x.s.fecha !== fecha) continue;
    for (const st of x.cab.values()) decidirNoDudoso(ctx, F, x, st);
    avisar(x);
  }
}

// ---------------------------------------------------------------- búsquedas (¿abrió?, ¿qué está cogido?)

async function vigilar(ctx, F, fecha) {
  const ms = () => ctx.ahora().getTime();
  await hasta(ctx, F.principal + 50);
  const pendientes = () => F.franjas.filter((x) => x.s.fecha === fecha && puede(ctx, F, x));
  let rapidas = 0;
  // (tras un 403/429 a una búsqueda no se deja de mirar: la siguiente espera el freno de las búsquedas, que crece 3/12/20 s
  //  o lo que pida Retry-After; las reservas no esperan por él. Si contesta, vuelve a contar)
  while (!F.parar && !F.cerrado && !F.sinCarriles && pendientes().length) {
    const t0 = ms();
    await buscarEn(ctx, F, fecha, 'B', V.BUSQUEDA_MS);
    const d = F.dias.get(fecha);
    // Ya abierto, un «no» desde que salió esta búsqueda dice que lo libre cambió (otros reservando): sin otra búsqueda, las
    // cabinas de después irían a ciegas una a una; se vuelve a mirar enseguida, unas pocas veces
    const abierta = d.abierta && !d.deducida;
    const rapida = abierta && rapidas < V.BUSCAR_RAPIDAS && pendientes().some((x) => [...x.cab.values()].some((st) => st.noEn >= t0));
    if (rapida) rapidas++;
    const pausa = cerradaDia(d) ? ritmoBusquedaCerrada(ms() - (d.cerradaEn || ms())) : abierta ? (rapida ? V.BUSCAR_TRAS_NO_MS : V.BUSCAR_ABIERTA_MS) : V.BUSCAR_ABRIR_MS;
    const x = pendientes()[0];
    if (!x || ms() + pausa >= limiteDisparos(F, x)) break;
    await Promise.race([ctx.dormir(pausa), new Promise((r) => (d.despertar = r))]);
    d.despertar = null;
  }
}

async function buscarEn(ctx, F, fecha, q, timeoutMs) {
  const d = F.dias.get(fecha);
  const x0 = F.franjas.find((x) => x.s.fecha === fecha);
  if (!d || !x0 || d.buscando || F.sinCarriles) return;
  d.buscando = true;
  try {
    // (si mientras espera su freno ese día ya no tiene nada pendiente, no sale: la volea no se queda esperándola; ni si
    //  entretanto acabaron los carriles)
    const cerrada = cerradaDia(d);
    const tEnvio = await turno(ctx, F, cerrada, 'buscarDisponibilidad', () => F.franjas.some((x) => x.s.fecha === fecha && puede(ctx, F, x)));
    if (tEnvio == null) return;
    if (F.sinCarriles) return void soltarTurno(F, tEnvio, cerrada);
    const t0 = ctx.ahora().getTime();
    const meta = {};
    let r;
    let aviso = '';
    d.buscandoDesde = t0; // (desde cuándo espera la búsqueda que va en vuelo: ver busquedasMudas)
    d.buscandoHasta = t0 + timeoutMs; // …y hasta cuándo puede seguir esperando (ver cerrar)
    try {
      const res = await ctx.cli.buscar(fecha, x0.s.desde, x0.s.hasta, {}, { intentos: 1, timeoutMs, meta });
      aviso = res.aviso || '';
      // Con los carriles ya acabados (el final de la volea no espera a las búsquedas), lo que conteste ya no cambia nada:
      // ni lo resuelto ni lo que viene después (la lista del final, las anulaciones, el camino de siempre). Solo se apunta
      if (F.sinCarriles || F.cerrado) r = 'tarde';
      else {
        const aulas = P.agruparAulas(res.aulas);
        for (const [k, v] of aulas) ctx.vistas.set(k, v);
        d.sinBuscar = false; // vuelve a contestar
        d.busquedaFallida = false;
        d.reabiertaPorNo = false;
        const D = Date.parse(meta.fecha || '');
        const despues = despuesDeHora(F, t0, D);
        if (res.aviso || !aulas.size) {
          // Antes de su hora, lo que diga con el día cerrado se aprende: luego, lo mismo es «aún no» (no se conocen los textos)
          if (q === 'S' && !despues) {
            if (res.aviso) F.textoCerrado = P.normalizar(res.aviso);
            else F.vaciaCerrado = true;
          }
          const igual = !!res.aviso && !!F.textoCerrado && P.normalizar(res.aviso) === F.textoCerrado;
          const plazo = P.clasificarAviso(res.aviso) === 'fuera_de_plazo' || P.avisoDePlazo(res.aviso) || igual || (!res.aviso && F.vaciaCerrado);
          r = plazo ? 'aun_no' : res.aviso ? 'aviso' : 'vacia';
          if (plazo) apuntarPlazo(ctx, F, res.aviso);
          if (plazo) for (const x of F.franjas) if (x.s.fecha === fecha) x.e.vistaCerrada = iso(ctx.ahora().getTime());
          if (plazo && despues && (!d.abierta || d.deducida)) cerrarDia(ctx, F, fecha);
        } else {
          r = 'abierta';
          const antesDeSuHora = q === 'S' && !despues && F.principal === Infinity && !F.yaAbierta;
          if (antesDeSuHora) F.yaAbierta = fecha; // antes de su hora ya enseña cabinas (ese día)
          abrir(ctx, F, fecha);
          for (const x of F.franjas) if (x.s.fecha === fecha) podar(ctx, x, aulas);
        }
      }
    } catch (err) {
      r = 'error';
      aviso = texto(err?.message || err, 80);
      const st = err?.status || 0;
      // Un 403/429 a una búsqueda: mientras no vuelva a contestar, ese día no se espera por las búsquedas para decidir
      // (decidirNoDudoso); la siguiente espera su freno (solo el de las búsquedas). Las reservas siguen a lo suyo
      if (st === 403 || st === 429) d.sinBuscar = true;
      d.busquedaFallida = true; // (tiempo agotado, 5xx, sin conexión: ver busquedasMudas)
      // La de antes de la hora no contestó (tiempo agotado, sin conexión, 5xx o lenta): el Aulario va atascado.
      // Un 4xx rápido no dice nada de atasco
      const lenta = (meta.t1 ?? ctx.ahora().getTime()) - t0 >= V.LENTO_MS;
      if (q === 'S' && (!(st >= 400 && st < 500) || lenta)) F.sFallo = true;
    } finally {
      d.buscandoDesde = 0;
      d.buscandoHasta = 0;
      F.enVuelo--;
      liberar(F);
    }
    evento(ctx, F, { q, s: x0.s.id, c: '', t0, ms: (meta.t1 ?? ctx.ahora().getTime()) - t0, http: meta.status || 0, fecha: meta.fecha, r, a: aviso });
  } finally {
    d.buscando = false;
    for (const x of F.franjas) if (x.s.fecha === fecha) avisar(x);
  }
}

/** ¿El Aulario atendió seguro esta petición después de su hora? Enviada cuando su reloj ya pasaba de T (con la cota
 *  baja del desfase), o con la cabecera Date bastante después de T (Date es la hora del final, no la de la comprobación). */
function despuesDeHora(F, t0, D) {
  if (F.lo != null && Number.isFinite(t0) && t0 + F.lo >= F.T) return true;
  return Number.isFinite(D) && D >= F.T + V.TARDIA_MS;
}

/** ¿Las búsquedas de ese día no contestan? (la última falló, o la que va en vuelo lleva ya ESPERA_BUSQUEDA_MS sin nada) */
const busquedasMudas = (d, t) => !!d.busquedaFallida || (!!d.buscandoDesde && t - d.buscandoDesde >= V.ESPERA_BUSQUEDA_MS);

/** El Aulario dice «aún no» ya pasada su hora: los «no» sin más de ese día no eran «ocupada». */
function cerrarDia(ctx, F, fecha) {
  const d = F.dias.get(fecha);
  if (cerradaDia(d)) return;
  d.cerrada = true;
  d.abierta = false;
  d.deducida = false;
  d.cerradaEn = ctx.ahora().getTime();
  for (const x of F.franjas) {
    if (x.s.fecha !== fecha) continue;
    for (const st of x.cab.values()) {
      if (st.noDudoso) {
        st.noDudoso = 0;
        st.aunNo = d.cerradaEn;
      }
      if (st.tomada && !st.aviso) st.tomada = false;
    }
  }
  ctx.log(`[volea] el Aulario aún no deja reservar el ${P.fechaCorta(fecha)}: se sigue vigilando`);
}

/** Con lo que enseña una búsqueda: cabinas ocupadas en el horario → cogidas; las libres que encajen, al orden. */
function podar(ctx, x, aulas) {
  if (resuelta(x)) return;
  for (const [c, a] of aulas) {
    if (!x.orden.includes(c)) continue;
    const st = cab(x, c);
    if (st.ok) continue;
    if (!P.estaLibre(a, x.s.desde, x.s.hasta)) {
      st.noDudoso = 0;
      if (!st.tomada) {
        st.tomada = true;
        st.tomadaEn = ctx.ahora().getTime();
      }
    } else if (st.tomada && !st.vuelo.size && !st.duda) st.tomada = false; // se liberó (p. ej. alguien anuló)
  }
  for (const a of P.elegirCandidatas(aulas, x.s)) if (!x.orden.includes(a.codigo) && x.orden.length < V.ORDEN_MAX) x.orden.push(a.codigo);
}

// ---------------------------------------------------------------- después: lista, reservas de más, estado

async function cerrar(ctx, F) {
  const { h } = F;
  const finFuego = ctx.ahora().getTime();
  // Lo que se quedó en vuelo también puede ser una reserva del bot. Las reservas de más se buscan en una lista leída
  // después de esto (v.hasta)
  for (const x of F.franjas) {
    const v = x.e.volea;
    if (!v) continue;
    v.hasta = iso(finFuego);
    for (const [c, st] of x.cab) if (st.vuelo.size && !v.dudas.includes(c)) v.dudas.push(c);
  }
  if (!ctx.contrasenaMal && F.franjas.some((x) => x.disparos)) {
    // Una búsqueda que la volea ya no esperó y sigue en vuelo dice que el Aulario va atascado: la primera lectura espera
    // también lo que le queda a ella (cortarla antes solo le haría perder su sitio en la cola: esperando a la búsqueda, la
    // lista habría salido al acabar esta y esperado sus 60 s; así contesta como mucho cuando entonces)
    const colgada = Math.max(0, ...[...F.dias.values()].map((d) => (d.buscandoHasta || 0) - finFuego));
    for (let i = 0; i < V.LIMPIAR_INTENTOS; i++) {
      const t0 = ctx.ahora().getTime();
      const ok = await h.refrescarSeguro(ctx, { intentos: 1, timeoutMs: V.LECTURA_MS + (i ? 0 : colgada) });
      evento(ctx, F, { q: 'L', t0, ms: ctx.ahora().getTime() - t0, r: ok ? 'lista' : 'error' });
      if (ok) break;
      if (i < V.LIMPIAR_INTENTOS - 1) await ctx.dormir(V.LIMPIAR_PAUSA_MS);
    }
  }
  const listaFresca = ctx.listaOk && ctx.listaEn >= finFuego;
  if (listaFresca) {
    // Lo dudoso ya contestado que esta lista (leída después) no trae, no entró: el camino de siempre puede ir a por otra
    // cabina. Si entrase más tarde, la limpieza la ve (y, como no sabe si es del bot, avisa en vez de anularla)
    for (const x of F.franjas) if (!P.reservaQueCubre(ctx.estado.reservas, x.s)) for (const st of x.cab.values()) if (st.duda && !st.vuelo.size) descartarDuda(st);
  }
  if (listaFresca && !ctx.contrasenaMal) await limpiarDuplicadas(ctx, h);
  else {
    // Sin lista no se sabe si quedaron reservas de más: se mira en la siguiente pasada (voleaPorRevisar)
    for (const x of F.franjas) {
      const v = x.e.volea;
      if (v && (v.aceptadas || 0) + v.dudas.length >= 2) v.pendiente = true;
    }
  }
  for (const x of F.franjas) cerrarFranja(ctx, F, x, listaFresca && ctx.listaOk);
  guardar(ctx, F);
}

function cerrarFranja(ctx, F, x, listaFresca) {
  const { e, s } = x;
  const { h } = F;
  const nombre = (c) => ctx.estado.catalogo.aulas.find((a) => String(a.codigo) === String(c))?.nombre || c;
  const d = F.dias.get(s.fecha);
  if (d.abierta && !d.deducida) e.vistaAbierta ||= iso(d.abiertaEn || ctx.ahora().getTime());
  if (!x.disparos && !e.volea?.tocadas?.length) delete e.volea;
  // Con la lista de después de la volea, o con la de durante que ya la traía (aunque la del final no se pudiese leer). La
  // que lleva la solicitud es la mejor de las que pudo hacer el bot, no una que hiciera ella a la vez en otra cabina
  const hecha = (listaFresca || x.porLista) && reservaDeLaFranja(ctx, e, s);
  const dudas = [...x.cab.entries()].filter(([, st]) => st.duda || st.vuelo.size).map(([c]) => c);
  const seguir = 'sigo por el camino de siempre';
  if (hecha) {
    if (e.estado !== 'reservada' || String(e.reservaId) !== String(hecha.id)) h.marcarReservada(ctx, e, hecha, e.estado === 'reservada' ? e.mensaje || '' : '');
  } else if (!x.disparos) {
    /* sin disparos (p. ej. la volea se cortó antes): el camino de siempre */
  } else if (F.parar === 'local' && !x.ganada && !dudas.length) {
    /* fallo del propio bot: sin conclusiones; sigue el camino de siempre */
  } else if (x.ganada) {
    const r = x.porLista;
    h.marcarDudosa(ctx, e, { codigo: x.ganada, nombre: r?.aula || nombre(x.ganada) }, 'aceptada', 'El Aulario aceptó la reserva, pero aún no sale en tu lista; se comprobará');
  } else if (dudas.length) h.marcarDudosa(ctx, e, { codigo: dudas[0], nombre: nombre(dudas[0]) }, 'sin_respuesta', 'El Aulario no respondió con claridad; se comprobará si la reserva entró');
  else if (F.parar === 'clave') h.marcar(e, 'error', 'respuesta', `El Aulario contestó algo raro al reservar; ${seguir}`);
  else if (x.limite) h.marcar(e, 'sin_hueco', 'limite', x.limite);
  else if (F.parar === 'frenada' || F.parar === 'http') h.marcar(e, 'error', 'http', `El Aulario empezó a rechazar peticiones; ${seguir}`);
  else if (cerradaDia(d) || (!d.abierta && [...x.cab.values()].some((st) => st.aunNo))) {
    h.marcar(e, 'esperando', 'fuera_de_plazo', 'El Aulario aún no dejaba reservar ese día');
    e.vistaCerrada ||= iso(ctx.ahora().getTime());
  } else if ([...x.cab.values()].every((st) => st.noEnviadas && !st.respuestas)) h.marcar(e, 'error', 'red', 'No se pudo conectar con el Aulario');
  else if (x.dudosas && !x.definitivas) h.marcar(e, 'error', 'http', `El Aulario no contestaba bien al abrirse; ${seguir}`);
  else if ([...x.cab.values()].every((st) => st.muerta && st.respuestas)) {
    const aviso = x.avisos[x.avisos.length - 1] || 'El Aulario no deja reservar esas cabinas a esa hora';
    h.marcar(e, 'sin_hueco', P.clasificarAviso(aviso) === 'horario' ? 'horario' : 'bloqueado', aviso);
  } else h.marcar(e, 'sin_hueco', 'ocupadas', 'Al abrirse ya estaban cogidas; lo sigo intentando por si alguien anula');
  F.resumen[s.id] = { fecha: s.fecha, desde: s.desde, hasta: s.hasta, orden: x.orden.slice(0, 8), disparos: x.disparos, resultado: `${e.estado}/${e.motivo || ''}${x.ganada ? ` ${x.ganada}` : ''}` };
}

/** Código de cabina de una reserva de la lista (el campo Aula; si no casa con el catálogo, por el nombre). */
export function codigoReserva(ctx, r, v = null) {
  const aulas = ctx.estado.catalogo?.aulas || [];
  const c = r.codigo != null && r.codigo !== '' ? String(r.codigo) : '';
  const tocadas = new Set([...(v?.ok || []), ...(v?.dudas || []), ...(v?.tocadas || [])].map(String));
  if (c && (tocadas.has(c) || aulas.some((a) => String(a.codigo) === c))) return c;
  return String(aulas.find((a) => a.nombre && a.nombre === r.aula)?.codigo ?? c);
}

const porId = (a, b) => {
  const x = Number(a.id);
  const y = Number(b.id);
  return Number.isFinite(x) && Number.isFinite(y) ? x - y : String(a.id).localeCompare(String(b.id));
};

const yLista = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} y ${l[l.length - 1]}` : l[0] || '');
const nombres = (l) => yLista(l.map((r) => r.aula || 'otra cabina'));

/** Reservas de las horas exactas de `s` que no estaban antes de la volea, sin repetidas (una fila doble en la lista no
 *  son dos reservas: anular «la de más» sería anular la única). */
function exactasDe(ctx, s, v) {
  const base = new Set((v?.base || []).map(String));
  const vistas = new Set();
  return (ctx.estado.reservas || []).filter((r) => {
    if (!r || r.fecha !== s.fecha || P.normHora(r.desde) !== s.desde || P.normHora(r.hasta) !== s.hasta) return false;
    const k = String(r.id);
    if (base.has(k) || vistas.has(k)) return false;
    vistas.add(k);
    return true;
  });
}

/** Las del bot seguro (se apuntan una vez, con la primera lista de después de la volea): en cabinas con un «sí» del
 *  Aulario, como mucho tantas como «sí» tuvo cada una (las más antiguas: una carrera en la que entrasen ella y el bot en
 *  la misma cabina no anula las dos). */
function idsDelBot(ctx, v, exactas) {
  const quedan = new Map((v.ok || []).map((c) => [String(c), Math.max(1, Number(v.okPor?.[c]) || 1)]));
  const ids = [];
  for (const r of [...exactas].sort(porId)) {
    const c = codigoReserva(ctx, r, v);
    if (!(quedan.get(c) > 0)) continue;
    quedan.set(c, quedan.get(c) - 1);
    ids.push(String(r.id));
  }
  return ids;
}

/** Reparto de las reservas de la franja: las del bot seguro (`delBot`: v.ids y v.extra), las que pudo hacer sin
 *  enterarse o ella a la vez (`dudosas`: en una cabina a la que el bot disparó sin un «sí» apuntado) y las hechas a mano
 *  (`aMano`: en otra cabina). `mejor`: la primera según el orden de las que pudo hacer el bot (nunca una hecha a mano). */
function repartir(ctx, v, exactas) {
  const codigoDe = (r) => codigoReserva(ctx, r, v);
  const seguras = new Set([...(v.ids || []), ...(v.extra || [])].map(String));
  const tocadas = new Set([...(v.ok || []), ...(v.dudas || [])].map(String));
  const orden = (v.orden || []).map(String);
  const esSegura = (r) => !!r && seguras.has(String(r.id));
  const rango = (r) => {
    const k = orden.indexOf(codigoDe(r));
    return k < 0 ? 999 : k;
  };
  const delBot = exactas.filter(esSegura);
  const dudosas = exactas.filter((r) => !esSegura(r) && tocadas.has(codigoDe(r)));
  const aMano = exactas.filter((r) => !esSegura(r) && !tocadas.has(codigoDe(r)));
  const mejor = [...delBot, ...dudosas].sort((a, b) => rango(a) - rango(b) || porId(a, b))[0] || null;
  return { mejor, delBot, dudosas, aMano, esSegura };
}

/** La que se queda: la mejor de las que pudo hacer el bot; pero entre dos que pudo hacer sin saberlo, la que ya lleva
 *  la solicitud (cambiar no deja anular nada y contradice lo ya avisado). */
function aGuardar(e, { mejor, delBot, dudosas, esSegura }) {
  const lleva = e.estado === 'reservada' ? [...delBot, ...dudosas].find((r) => String(r.id) === String(e.reservaId)) : null;
  return lleva && mejor !== lleva && !esSegura(mejor) && !esSegura(lleva) ? lleva : mejor;
}

/** La reserva que lleva la solicitud tras la volea: la que se queda de las que pudo hacer el bot (aGuardar); si no hay,
 *  la que cubra sus horas (p. ej. una que hizo ella). */
function reservaDeLaFranja(ctx, e, s) {
  const v = e.volea;
  return (v && aGuardar(e, repartir(ctx, v, exactasDe(ctx, s, v)))) || P.reservaQueCubre(ctx.estado.reservas, s);
}

/** Tras un «sí» del camino de siempre: la reserva recién hecha (esa cabina y esas horas; tras una volea, no de antes). */
export function reservaDeCabina(ctx, s, codigo, v = null) {
  return exactasDe(ctx, s, v).find((r) => codigoReserva(ctx, r, v) === String(codigo)) || null;
}

/** Reservas de más de una franja (misma fecha y horas exactas, que no estaban antes de la volea: `base`). Solo se anulan
 *  las que el bot sabe seguro que hizo: las que salieron en la primera lista de poco después en una cabina con un «sí»
 *  del Aulario (`ids`, se apuntan una vez y tantas como «sí»: una que salga luego en esa cabina pudo hacerla ella) y las
 *  de la ráfaga de después con su «sí» (`extra`). Se queda la mejor según el orden de las que pudo hacer el bot (también
 *  una dudosa: suele ser suya, entró sin contestar) y anula las suyas seguro que sobran. Las que pudo hacer ella (cabina
 *  con respuesta dudosa) o hechas a mano, nunca: avisa una vez de cada una para que anule ella la que le sobre.
 *  Sirve también en pasadas posteriores (reservas que entran tarde). */
export async function limpiarDuplicadas(ctx, h) {
  if (!ctx.listaOk || ctx.contrasenaMal) return;
  const { estado } = ctx;
  for (const s of ctx.doc.solicitudes) {
    const e = estado.solicitudes[s.id];
    const v = e?.volea;
    if (!v) continue;
    if (!(Date.parse(v.en) + V.GUARDAR_VOLEA_MS > ctx.ahora().getTime()) || (P.FINALES.has(e.estado) && e.estado !== 'reservada')) {
      delete e.volea;
      continue;
    }
    // Solo con una lista leída después de la volea (una de antes no trae lo que reservó)
    if (!(ctx.listaEn >= Date.parse(v.hasta || v.en))) continue;
    // Una lista leída bastante después de la volea ya trae lo que pudiera entrar tarde
    if (ctx.listaEn - Date.parse(v.en) >= V.REVISAR_TARDE_MS) v.revisadaTarde = true;
    const exactas = exactasDe(ctx, s, v);
    if (!Array.isArray(v.ids)) v.ids = idsDelBot(ctx, v, exactas);
    const franja = `${P.fechaCorta(s.fecha)} ${s.desde}–${s.hasta}`;
    // Una de más que no se pudo anular (o sin confirmarlo: un 504 puede llegar con la anulación hecha) y ya no sale en la
    // lista: fuera de la cuenta, y si se le avisó, se le dice
    if (v.fallidas?.length) {
      const idas = v.fallidas.filter((f) => !exactas.some((r) => String(r.id) === f.id));
      if (idas.length && v.avisoFallo) ctx.mensajes.push(`Ya no está la reserva de más para ${franja} (${nombres(idas)}).`);
      v.fallidas = v.fallidas.filter((f) => !idas.includes(f));
    }
    if (exactas.length <= 1) {
      v.pendiente = false;
      continue;
    }
    const rep = repartir(ctx, v, exactas);
    const { delBot, dudosas, aMano, esSegura } = rep;
    const guardar = aGuardar(e, rep);
    // La solicitud apunta a la que se queda (también sin nada que anular: p. ej. llevaba una que hizo ella a la vez) y
    // ANTES de anular (anularUna da por anulada la solicitud de la reserva que quita)
    if (guardar && (e.estado !== 'reservada' || String(e.reservaId) !== String(guardar.id))) h.marcarReservada(ctx, e, guardar, e.estado === 'reservada' ? e.mensaje || '' : '');
    // Las que no son seguro del bot no se tocan: un aviso de cada una (nunca de la que lleva la solicitud)
    const avisadas = new Set((v.avisadas || []).map(String));
    const nuevas = [...aMano, ...dudosas].filter((r) => r !== guardar && String(r.id) !== String(e.reservaId) && !avisadas.has(String(r.id)));
    if (nuevas.length) {
      v.avisadas = [...avisadas, ...nuevas.map((r) => String(r.id))];
      const una = nuevas.length === 1;
      const sobre = una ? 'la que te sobre' : 'las que te sobren';
      ctx.mensajes.push(
        nuevas.some((r) => dudosas.includes(r))
          ? `Para ${franja} tienes también ${nombres(nuevas)}: puede que ${una ? 'la' : 'alguna la'} hiciera yo sin enterarme, pero no ${una ? 'la toco por si es tuya' : 'las toco por si son tuyas'}; anula ${sobre}.`
          : `Para ${franja} tienes también ${nombres(nuevas)}: no ${una ? 'la' : 'las'} toco; anula ${sobre}.`,
      );
    }
    const cancelar = guardar ? delBot.filter((r) => r !== guardar && String(r.id) !== String(guardar.id) && String(r.id) !== String(e.reservaId)) : [];
    if (!cancelar.length) {
      v.pendiente = false;
      continue;
    }
    const hechas = [];
    const fallidas = [];
    for (const r of cancelar) {
      if (ctx.contrasenaMal) return;
      const antes = estado.anuladas.length;
      try {
        await h.anularUna(ctx, r.id, { intentos: 1, timeoutMs: V.LECTURA_MS });
      } catch (err) {
        ctx.log(`[volea] no se pudo anular la reserva de más ${r.id}: ${err?.message || err}`);
      }
      if (estado.anuladas.length > antes) {
        estado.anuladas[estado.anuladas.length - 1].motivo = 'duplicada';
        hechas.push(r);
      } else fallidas.push(r);
    }
    if (hechas.length) {
      const quitadas = yLista(hechas.map((r) => (r.aula && r.aula === guardar.aula ? `${r.aula} (repetida)` : r.aula || 'cabina')));
      const quedo = guardar.aula || 'la mejor';
      // «Conseguí» solo si todo es del bot seguro; si se queda una dudosa (pudo hacerla ella), sin contar
      ctx.mensajes.push(
        esSegura(guardar)
          ? `Conseguí ${hechas.length + 1} cabinas para ${franja}: me quedo con ${quedo} y he anulado ${quitadas}.`
          : `Para ${franja} me quedo con ${quedo} y he anulado ${quitadas}, que ${hechas.length === 1 ? 'era mía' : 'eran mías'} de más.`,
      );
    }
    v.pendiente = fallidas.length > 0;
    // El aviso de las que no se pudieron anular, al final de la pasada (avisarFallosDeLimpieza): puede anularlas una
    // limpieza posterior de la misma pasada
    v.fallidas = fallidas.map((r) => ({ id: String(r.id), aula: r.aula || '' }));
  }
}

/** Al final de la pasada, una vez: las reservas de más que no se pudieron anular (o sin confirmarlo) y siguen en la lista. */
export function avisarFallosDeLimpieza(ctx) {
  for (const s of ctx.doc.solicitudes) {
    const v = ctx.estado.solicitudes[s.id]?.volea;
    if (!v?.fallidas?.length || v.avisoFallo) continue;
    const siguen = v.fallidas.filter((f) => (ctx.estado.reservas || []).some((r) => String(r.id) === f.id));
    if (!siguen.length) continue;
    v.avisoFallo = true;
    const una = siguen.length === 1;
    ctx.mensajes.push(
      `Tienes ${una ? 'una reserva' : 'reservas'} de más para ${P.fechaCorta(s.fecha)} ${s.desde}–${s.hasta} (${nombres(siguen)}): pedí anular${una ? 'la' : 'las'}, pero el Aulario no me lo confirmó; lo miro otra vez en la siguiente pasada.`,
    );
  }
}

// ---------------------------------------------------------------- después: cómo se llenan las cabinas

/** Tras la volea, solo mirando: cuántas cabinas del catálogo quedan libres en las horas de cada franja a T+60, T+120 y
 *  T+180 s (hora del Aulario). Va en segundo plano: nada de lo que hace la pasada después espera por ello, y ella lo
 *  espera solo justo antes de guardar el estado (esperarLlenado). Un momento sale solo con la pasada ya acabada y todas
 *  las franjas de esa apertura resueltas o sin hueco; si no, «sin medir» (la ráfaga de después y su prórroga ya apuntan
 *  lo que ven sus búsquedas: anotarLlenado). Una búsqueda por franja (como mucho 3), un intento y 20 s como mucho; con el
 *  Aulario frenando (403/429), ninguna. No cuenta para ningún tope ni toca solicitudes, reservas, la lista de cabinas ni
 *  avisos: solo estado.aperturas[…].llenado y el registro. */
function llenado(ctx, F, lista) {
  if (!F.ap || !V.LLENADO_S.length) return; // (sin momentos, nada: tampoco lo de la prórroga)
  try {
    const franjas = [];
    for (const s of [...lista].sort((a, b) => (a.fecha + a.desde).localeCompare(b.fecha + b.desde))) {
      const k = `${s.fecha} ${s.desde} ${s.hasta}`;
      if (franjas.length < V.LLENADO_FRANJAS && !franjas.some((f) => f.k === k)) franjas.push({ k, s, franja: `${s.desde}–${s.hasta}` });
    }
    const L = { Tl: F.Tl, ids: lista.map((s) => s.id), franjas, ap: F.ap, fin: false, cerrado: false, frenada: false, huecos: new Set() };
    // (lo que tenía guardado la app al empezar la pasada: si cambia, deja de medir; ver mirarApp)
    Object.assign(L, { huella: ctx.huellaInicio || null, mirarEn: 0, mirando: null, cortado: false });
    L.acabada = new Promise((r) => (L.acabar = r));
    L.hecho = momentos(ctx, L).catch((err) => falloLlenado(ctx, err));
    (ctx.llenados ||= []).push(L);
  } catch (err) {
    falloLlenado(ctx, err); // (solo mira: un fallo suyo no estorba a nada)
  }
}

const falloLlenado = (ctx, err) => ctx.log(`[volea] llenado: fallo inesperado: ${err?.message || err}`);

async function momentos(ctx, L) {
  const ms = () => ctx.ahora().getTime();
  // Con la pasada ya acabada, solo si hay algo que medir (ya no cambiará nada). Con la contraseña mala o la pausa, nada
  // (y sin esperar al momento siguiente para saberlo: no alarga la pasada); tampoco si ya no se va a guardar, ni si la
  // app guardó algo (la pasada que eso lanza espera a que acabe esta: ver mirarApp)
  const parar = () => L.cancelado || L.cortado || ctx.contrasenaMal || ctx.pausadaDurante || (L.fin && !apto(ctx, L));
  for (const m of V.LLENADO_S) {
    const t = L.Tl + m * 1000;
    if (ms() > t) continue; // (pasó mientras duraba la volea)
    // (a ratos de 1 s como mucho: lo que quede de una espera cuando acaba la pasada no alarga el proceso; y mientras
    //  la pasada sigue, también se despierta en cuanto acaba)
    const dormir = () => ctx.dormir(Math.min(1_000, t - ms()));
    while (ms() < t && !parar()) {
      if (L.fin) mirarApp(ctx, L);
      await (L.fin ? dormir() : Promise.race([dormir(), L.acabada]));
    }
    if (parar()) return;
    await momento(ctx, L, m);
  }
}

/** Con la pasada ya acabada, el llenado la alarga hasta T+180 s; y en GitHub, lo que lanza la app al guardar algo (otro
 *  día, una anulación, «Comprobar ahora», la pausa…) espera a que acabe (van una detrás de otra). Si la app guardó algo
 *  desde que empezó la pasada, no se mide más: así su pasada entra enseguida. También si esta ya lo trajo al releer antes
 *  de la volea: la que lanzó ese cambio espera igual. Se mira cada LLENADO_APP_MS, aparte (ningún momento espera por
 *  ello): en GitHub, antes se trae lo que haya (git pull, como releerDatos). Sin poder mirarlo, se sigue midiendo. */
function mirarApp(ctx, L) {
  if (!ctx.datosCambiados || L.mirando || L.cortado || ctx.ahora().getTime() < L.mirarEn) return;
  L.mirando = Promise.resolve()
    .then(() => ctx.datosCambiados(L.huella))
    .then((cambio) => {
      if (!cambio || L.cortado) return;
      L.cortado = true;
      ctx.log(`[volea] llenado: la app guardó algo (T+${Math.round((ctx.ahora().getTime() - L.Tl) / 1000)} s); no se mide más, para que su pasada no espere a esta`);
    })
    .catch(() => {}) // (sin red o sin git: se sigue midiendo)
    .finally(() => {
      L.mirarEn = ctx.ahora().getTime() + V.LLENADO_APP_MS;
      L.mirando = null;
    });
}

/** Un momento: una búsqueda por franja, escalonadas y acabadas todas como tarde LLENADO_ESPERA_MS después. */
async function momento(ctx, L, m) {
  if (!apto(ctx, L)) return void ctx.log(`[volea] llenado T+${m} s: sin medir (alguna franja aún se intenta o no está resuelta)`);
  // Solo con la pasada ya acabada: lo que sigue haciendo en el Aulario (otros días, la anulación que libera cupo y su
  // reintento, la limpieza de reservas de más, el catálogo) pasa por los mismos limitadores (por IP) y la misma cola, y a
  // la vez estas búsquedas le podrían hacer perder una reserva o una anulación
  if (!L.fin) return void ctx.log(`[volea] llenado T+${m} s: sin medir (la pasada sigue con otra cosa)`);
  if ((L.ap.llenado?.length || 0) >= V.LLENADO_MAX) return;
  const t0 = L.Tl + m * 1000;
  const puntos = await Promise.all(
    L.franjas.map(async (f, i) => {
      await hasta(ctx, t0 + i * V.LLENADO_ENTRE_MS);
      // (ese minuto ya apuntado, p. ej. por una búsqueda de la prórroga: no se pide nada; ni si ya no se va a guardar)
      if (L.cancelado || L.huecos.has(hueco(f, m))) return { f, p: null };
      return { f, p: { t: m, franja: f.franja, ...(await medir(ctx, L, f, t0 + V.LLENADO_ESPERA_MS)) } };
    }),
  );
  // (en el registro, solo lo que queda apuntado)
  let dicho = false;
  const partes = [];
  for (const { f, p } of puntos) {
    if (!p || !apuntarLlenado(L, f, p)) continue;
    partes.push(`${p.franja}: ${p.r || `${p.libres} ${dicho ? '' : 'libres '}de ${p.de}`}`);
    dicho ||= !p.r;
  }
  if (partes.length) ctx.log(`[volea] llenado T+${m} s · ${partes.join(' · ')}`);
}

/** Una búsqueda de solo lectura (sin ctx.vistas: tampoco cambia la lista de cabinas). Tras un 403/429, ninguna más. */
async function medir(ctx, L, f, fin) {
  if (L.frenada || (ctx.cli.frenadoHasta?.('buscarDisponibilidad') ?? 0) > ctx.ahora().getTime()) return { r: 'frenada' };
  try {
    // (en ms enteros: la hora de la volea lleva ,5 si el desfase estimado del Aulario sale a medio milisegundo, y
    //  AbortSignal.timeout, el temporizador de verdad, solo admite enteros: la búsqueda ni saldría)
    const espera = Math.max(1_000, Math.floor(fin - ctx.ahora().getTime()));
    const res = await ctx.cli.buscar(f.s.fecha, f.s.desde, f.s.hasta, {}, { intentos: 1, timeoutMs: espera });
    return contarLibres(ctx, L, res, f.s) || { r: 'error' };
  } catch (err) {
    if (err?.status === 403 || err?.status === 429) {
      L.frenada = true;
      return { r: 'frenada' };
    }
    return { r: err instanceof ErrorAulario && err.motivo === 'red' && !err.status && !err.noEnviada ? 'sin respuesta' : 'error' };
  }
}

/** Cabinas del catálogo que da la búsqueda (`de`) y las que da libres en toda la franja (`libres`: las del bot ya salen
 *  ocupadas; es lo que queda para los demás). null si no da ninguna (p. ej. un aviso). El catálogo, el de la primera
 *  cuenta (L.cat) para toda la serie: si la pasada lo actualiza a medias, «de» no cambia sin cambiar el Aulario. */
function contarLibres(ctx, L, res, s) {
  if (!L.cat?.size) L.cat = new Set((ctx.estado.catalogo?.aulas || []).map((a) => String(a.codigo)));
  const dar = [...P.agruparAulas(res?.aulas).values()].filter((a) => L.cat.has(a.codigo));
  return dar.length ? { libres: dar.filter((a) => P.estaLibre(a, s.desde, s.hasta)).length, de: dar.length } : null;
}

/** ¿Se puede medir? Ninguna franja de la apertura se está intentando (ctx.intentando) y todas están resueltas o sin hueco. */
function apto(ctx, L) {
  return L.ids.every((id) => {
    const e = ctx.estado.solicitudes[id];
    return ctx.descartadas?.has(id) || (!ctx.intentando?.has(id) && (P.FINALES.has(e?.estado) || e?.estado === 'sin_hueco'));
  });
}

const hueco = (f, t) => `${f.k}@${Math.floor(t / 60)}`;

/** Como mucho un punto por franja y minuto desde T (en el primero, ninguno) y LLENADO_MAX en total. */
function apuntarLlenado(L, f, p) {
  const h = hueco(f, p.t);
  if (L.cerrado || p.t < 60 || L.huecos.has(h) || (L.ap.llenado?.length || 0) >= V.LLENADO_MAX) return false;
  L.huecos.add(h);
  (L.ap.llenado ||= []).push(p);
  return true;
}

/** Una búsqueda del camino de siempre tras la volea (la ráfaga de después, la prórroga) apunta también cuántas había
 *  libres, sin peticiones de más (`t`: cuando contestó). */
export function anotarLlenado(ctx, s, res) {
  try {
    for (const L of ctx.llenados || []) {
      const f = L.franjas.find((x) => x.k === `${s.fecha} ${s.desde} ${s.hasta}`);
      const c = f && contarLibres(ctx, L, res, s);
      const p = c && { t: Math.round((ctx.ahora().getTime() - L.Tl) / 1000), franja: f.franja, ...c, origen: 'prórroga' };
      if (p && apuntarLlenado(L, f, p)) ctx.log(`[volea] llenado T+${p.t} s (prórroga) · ${p.franja}: ${p.libres} libres de ${p.de}`);
    }
  } catch (err) {
    falloLlenado(ctx, err); // (nunca estorba al intento que lo llama)
  }
}

/** La pasada ya no hace nada más en el Aulario (justo antes de guardar el estado): desde aquí los momentos que falten
 *  pueden salir, sin esperar al aviso. */
export function acabarLlenado(ctx) {
  for (const L of ctx.llenados || []) {
    if (L.fin) continue;
    L.fin = true;
    L.acabar();
  }
}

/** El estado no se pudo guardar: lo que se midiese no lo guardaría nadie. Ninguna búsqueda más (como mucho acaba la que
 *  ya iba) y nada que alargue el proceso. */
export function cancelarLlenado(ctx) {
  for (const L of ctx.llenados || []) {
    L.cancelado = true;
    L.cerrado = true;
    if (!L.fin) {
      L.fin = true;
      L.acabar();
    }
  }
}

/** Después del aviso: lo que quede del llenado. Si la pasada acaba antes, la alarga hasta T+180 s y sus búsquedas (como
 *  tarde T+200 s); los momentos que pasaron con ella viva ya no salen. Luego, nada más. ¿Había algo que esperar? */
export async function esperarLlenado(ctx) {
  const todos = ctx.llenados || [];
  acabarLlenado(ctx);
  await Promise.all(todos.map((L) => L.hecho));
  await Promise.all(todos.map((L) => L.mirando)); // (si aún mira lo de la app: un git pull, como mucho 15 s)
  for (const L of todos) L.cerrado = true;
  return todos.length > 0;
}

// ---------------------------------------------------------------- registro

function fmt(msRel) {
  const s = msRel / 1000;
  return `${s >= 0 ? '+' : ''}${s.toFixed(3)}`;
}

function evento(ctx, F, { q, s = '', c = '', t0, ms = 0, http = 0, fecha = null, r, a = '' }) {
  const n = ++F.n;
  const D = Date.parse(fecha || '');
  const ev = { n, t: Math.round(t0 - F.T), q, s: String(s).slice(0, 6), c: String(c), ms: Math.round(ms), http, srv: Number.isFinite(D) ? Math.round((D - F.T) / 1000) : null, r, a: texto(a, 120) };
  const linea = `#${n} T${fmt(ev.t)} ${q} ${ev.s} ${ev.c} → ${r}${http ? ` http ${http}` : ''}${ev.srv != null ? ` · hora Aulario T${ev.srv >= 0 ? '+' : ''}${ev.srv} s` : ''} (${(ev.ms / 1000).toFixed(3)} s)${ev.a ? ` «${ev.a}»` : ''}`;
  // En estado.json, una línea por petición (q: H hora, S búsqueda de antes, P disparo previo, R disparo, B búsqueda, L lista)
  if (F.eventos.length < V.EVENTOS_MAX) F.eventos.push(linea.replace(/\s+/g, ' '));
  ctx.log(`[volea] ${linea}`);
}

/** El primer aviso de plazo («aún no») de la volea, entero (el registro lo corta): queda en estado.aulario.textoPlazo con
 *  su fecha (el texto exacto del Aulario, para reconocerlo la próxima vez). Uno que solo cuenta como plazo por ser lo que
 *  dijo la búsqueda con el día cerrado (F.textoCerrado) lo sustituye el primero que de verdad hable del plazo (p. ej. el
 *  de una reserva). `cabina`: la de la reserva que lo dijo (sin ella, la búsqueda). El de una sola cabina puede ser una
 *  norma suya («esta cabina, con 2 días de antelación»), no el del día: queda con `delDia: false` (el camino de siempre
 *  no se fía de él) hasta que lo diga otra cabina o la búsqueda, o sea lo que dijo la búsqueda con el día cerrado */
function apuntarPlazo(ctx, F, aviso, cabina = null) {
  if (!aviso) return;
  const n = P.normalizar(aviso);
  const quien = F.plazoFuentes.get(n) || new Set();
  F.plazoFuentes.set(n, quien.add(cabina == null ? 'búsqueda' : String(cabina)));
  const delDia = quien.has('búsqueda') || quien.size >= 2 || n === F.textoCerrado;
  const rango = (P.avisoDePlazo(aviso) ? 2 : 0) + (delDia ? 1 : 0);
  if (F.textoPlazo && rango <= F.textoPlazoRango) return;
  F.textoPlazo = texto(aviso, 300);
  F.textoPlazoRango = rango;
  ctx.estado.aulario = { ...(ctx.estado.aulario || {}), textoPlazo: { texto: F.textoPlazo, visto: iso(ctx.ahora().getTime()), ...(delDia ? {} : { delDia: false }) } };
}

function guardar(ctx, F) {
  const { estado } = ctx;
  // (una copia de los eventos: lo que conteste más tarde, p. ej. una búsqueda que la volea ya no esperó, no la cambia)
  const ap = { objetivo: iso(F.T), reloj: F.reloj, franjas: F.resumen, eventos: [...F.eventos], peticiones: F.peticiones + F.peticionesCerrada, parada: F.parar, fin: iso(ctx.ahora().getTime()) };
  F.ap = ap; // (ahí apunta luego el llenado)
  estado.aperturas = [...(Array.isArray(estado.aperturas) ? estado.aperturas : []), ap].slice(-V.APERTURAS_MAX);
  const r = Object.values(F.resumen)
    .map((x) => `${P.fechaCorta(x.fecha)} ${x.desde} ${x.resultado}`)
    .join(' · ');
  ctx.log(`[volea] fin T${fmt(ctx.ahora().getTime() - F.T)} s · ${F.peticiones + F.peticionesCerrada} peticiones${F.parar ? ` · parada: ${F.parar}` : ''} · ${r}`);
}
