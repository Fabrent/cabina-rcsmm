// Planificador compartido por la app (navegador) y el bot (Node).
// Solo JavaScript estándar + Intl: sin DOM, sin APIs de Node, sin dependencias.

export const ZONA = 'Europe/Madrid';
export const MINUTO_CRON = 52; // el bot programado arranca a las HH:52 (UTC)
export const ESPERA_MAX_MIN = 65; // como mucho espera esto antes de una apertura
export const HORAS_REINTENTO = ['08:52', '14:52', '20:52']; // pasadas de repesca (hora de Madrid)
export const PASO_MIN = 15;
// En el RCSMM el plazo de un día se abre a las 22:00 (hora de Madrid) de la víspera del día que marcan las normas:
// con 7 días de antelación, el martes 15 se abre el lunes 7 a las 22:00 (lo cuenta quien lo usa).
// Por si acaso, si a esa hora aún no deja, el bot prueba también a las 00:00.
export const HORA_APERTURA_VISPERA = '22:00';
export const HORA_MIN = '08:00'; // límites del selector de la app oficial
export const HORA_MAX = '23:45';
export const DIAS_MAX_ADELANTO = 90;
export const ALTERNATIVAS = ['parecida', 'cualquiera', 'no'];

// Estados de una solicitud. Los finales ya no se intentan más.
export const FINALES = new Set(['reservada', 'anulada', 'caducada', 'invalida', 'no_permitido']);

const RE_FECHA = /^\d{4}-\d{2}-\d{2}$/;
const RE_HORA = /^([01]\d|2[0-4]):([0-5]\d)$/;
const dos = (n) => String(n).padStart(2, '0');

// ---------------------------------------------------------------- fechas y horas (Madrid)

const fmtMadrid = new Intl.DateTimeFormat('en-GB', {
  timeZone: ZONA,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function partesMadrid(instante) {
  const p = {};
  for (const { type, value } of fmtMadrid.formatToParts(instante)) p[type] = value;
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour % 24, mi: +p.minute, ss: +p.second };
}

export function fechaMadrid(instante) {
  const p = partesMadrid(instante);
  return `${p.y}-${dos(p.m)}-${dos(p.d)}`;
}

export function horaMadrid(instante) {
  const p = partesMadrid(instante);
  return `${dos(p.hh)}:${dos(p.mi)}`;
}

function desfaseMin(instante) {
  const p = partesMadrid(instante);
  const comoUTC = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mi, p.ss);
  return Math.round((comoUTC - Math.floor(instante.getTime() / 1000) * 1000) / 60000);
}

/** Instante (Date) que corresponde a una fecha y hora de reloj de Madrid. */
export function instanteMadrid(fecha, hora = '00:00') {
  if (!esFecha(fecha) || !esHora(hora)) throw new Error(`Fecha u hora no válida: ${fecha} ${hora}`);
  const [y, m, d] = fecha.split('-').map(Number);
  const [hh, mi] = hora.split(':').map(Number);
  const base = Date.UTC(y, m - 1, d, hh, mi);
  let t = base - desfaseMin(new Date(base)) * 60000;
  t = base - desfaseMin(new Date(t)) * 60000; // segunda pasada por si cruza un cambio de hora
  return new Date(t);
}

export function esFecha(s) {
  if (typeof s !== 'string' || !RE_FECHA.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export function esHora(s) {
  if (typeof s !== 'string') return false;
  const r = RE_HORA.exec(s);
  return !!r && (r[1] !== '24' || r[2] === '00');
}

export const aMin = (hora) => {
  const [h, m] = hora.split(':').map(Number);
  return h * 60 + m;
};
export const deMin = (min) => `${dos(Math.floor(min / 60))}:${dos(min % 60)}`;

export function sumarDias(fecha, n) {
  const [y, m, d] = fecha.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** 0 = domingo … 6 = sábado */
export function diaSemana(fecha) {
  const [y, m, d] = fecha.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function opcionesHora(desde = HORA_MIN, hasta = HORA_MAX) {
  const out = [];
  for (let t = aMin(desde); t <= aMin(hasta); t += PASO_MIN) out.push(deMin(t));
  return out;
}

/** Horas tal como llegan del Aulario ('16:00', '16:00:00', '9:15') → minutos, o null. */
export function horaAulario(v) {
  if (v == null) return null;
  const r = /^(\d{1,2}):(\d{2})/.exec(String(v).trim());
  if (!r) return null;
  const h = +r[1];
  const m = +r[2];
  if (h > 24 || m > 59) return null;
  return h * 60 + m;
}

export function normHora(v) {
  const m = horaAulario(v);
  return m == null ? null : deMin(m);
}

export const inicioDe = (s) => instanteMadrid(s.fecha, s.desde);
export const finDe = (s) => instanteMadrid(s.fecha, s.hasta);

// ---------------------------------------------------------------- textos

/** Texto plano legible a partir de lo que manda el Aulario (que a veces trae HTML).
 *  Ojo: no es una defensa XSS; la app siempre pinta con textContent. */
export function limpiarTexto(v, max = 300) {
  if (v == null) return '';
  let s = String(v)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d{1,7});/g, (x, n) => (+n > 0 && +n <= 0x10ffff ? String.fromCodePoint(+n) : ''))
    .replace(/&([a-z]+);/gi, (x, n) => ENTIDADES[n.toLowerCase()] ?? x)
    .replace(/&amp;/gi, '&');
  s = s.replace(/[ \t\r\f\v]+/g, ' ').replace(/ *\n[\n ]*/g, '\n').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const ENTIDADES = {
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú',
  ntilde: 'ñ', Ntilde: 'Ñ', uuml: 'ü', iexcl: '¡', iquest: '¿', ordf: 'ª', ordm: 'º', euro: '€',
};

export const normalizar = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

export const compararNombre = (a, b) =>
  String(a.nombre).localeCompare(String(b.nombre), 'es', { numeric: true, sensitivity: 'base' });

/** Clasifica un aviso del Aulario. Son heurísticas: no se conocen todos los textos del servidor. El de «aún no» del RCSMM
 *  (visto en la apertura del 09-12) es «El tiempo máximo de anticipación para las reservas es de 7…»: plazo, no máximo. */
export function clasificarAviso(texto) {
  const n = normalizar(texto);
  if (!n) return '';
  if (/contrasen|password/.test(n)) return 'contrasena';
  if (/antelaci|dias vista|horas vista|con mas de|todavia no|aun no|no (esta|estan) (abiert|disponib)|plazo/.test(n) || anticipacionDePlazo(n)) return 'fuera_de_plazo';
  if (/maximo|limite|ya tiene|supera|excede/.test(n)) return 'limite';
  if (/bloquead|no se permite|no permitid|desactivad|no puede reservar/.test(n)) return 'bloqueado';
  if (/horario|cerrad/.test(n)) return 'horario';
  return 'aviso';
}

/** ¿El texto habla del máximo de reservas? (más estricto que clasificarAviso: «ya tiene» también sale con cabinas ocupadas;
 *  y uno de plazo nunca, aunque diga «máximo» o «supera»: «El tiempo máximo de anticipación…» es «aún no») */
export const avisoDeLimite = (texto) => !avisoDePlazo(texto) && /maximo|limite|supera|excede/.test(normalizar(texto));

// ---------------------------------------------------------------- volea (disparos directos en la apertura)

/** ¿El texto dice que aún no se puede reservar ese día? Más estricto que clasificarAviso: «no está disponible» suele
 *  ser una cabina ya cogida, no el plazo. */
export const avisoDePlazo = (texto) => {
  const n = normalizar(texto);
  return /antelaci|dias vista|horas vista|con mas de|todavia no|aun no se puede|aun no esta abiert|plazo/.test(n) || anticipacionDePlazo(n);
};

/** «Anticipación» (normalizado) es plazo, como «El tiempo máximo de anticipación…» (el del 09-12), salvo que sea un mínimo
 *  («al menos 2 horas de anticipación»: demasiado tarde, nunca «aún no») o un máximo de reservas que la nombra («… reservas
 *  con anticipación»): esos siguen como antes */
function anticipacionDePlazo(n) {
  if (/maxim[oa] (de )?anticipaci|anticipacion maxima/.test(n)) return true;
  return /anticipaci/.test(n) && !/minim|al menos|menos de|reservas con anticipaci/.test(n);
}

/** Respuesta de una reserva directa (sin búsqueda antes) →
 *  ok | contrasena | dudosa (no se sabe si entró) | limite | aun_no (el plazo aún no se abre) | cabina (esa cabina u
 *  hora no se puede: probar otra) | no (no entró, sin más: ocupada… o aún no abierta si el Aulario no lo dice) */
export function clasificarReserva(res) {
  if (res?.ok) return 'ok';
  if (res?.motivo === 'contrasena') return 'contrasena';
  if (res?.motivo === 'respuesta') return 'dudosa';
  const a = res?.aviso || '';
  if (!a) return 'no';
  // El plazo antes que el máximo (como clasificarAviso): «La fecha supera los días de antelación» es «aún no»
  if (avisoDePlazo(a)) return 'aun_no';
  if (avisoDeLimite(a)) return 'limite';
  if (/no puede reservar|no permitid|no se permite|horario|cerrad|bloquead|desactivad/.test(normalizar(a))) return 'cabina';
  return 'no';
}

/** Hora del Aulario por sus cabeceras Date: desfase θ = reloj del Aulario − reloj local, acotado en [lo, hi].
 *  El Aulario leyó su reloj en algún momento entre el envío (t0) y la llegada (t1) de cada respuesta, y Date es ese
 *  reloj truncado al segundo: D ≤ p + θ < D + 1000 con p ∈ [t0, t1] → θ ∈ [D − t1, D + 1000 − t0).
 *  Se cruzan las muestras de la más reciente hacia atrás mientras casen (varias máquinas con relojes distintos
 *  dejarían de casar). Las lentas solo ensanchan y se ignoran.
 *  Manda el reloj de las respuestas del PHP (`post`: el que decide la apertura): las de la página pública (GET, que
 *  puede servir una caché o otra máquina) y los 403/429 (`frenada`: los puede dar un limitador delante, con otro reloj)
 *  solo afinan si casan con ellas. Sin ninguna del PHP, `soloGet`. */
export function estimarDesfase(muestras, { RTT_MAX_MS = 10_000, ABSURDO_MS = 15 * 60_000 } = {}) {
  const post = [];
  const get = [];
  for (const m of muestras || []) {
    const D = Date.parse(m?.fecha || '');
    if (!Number.isFinite(D) || !Number.isFinite(m.t0) || !(m.t1 >= m.t0) || m.t1 - m.t0 > RTT_MAX_MS) continue;
    // (un 403/429 puede venir de un limitador delante, con otro reloj: como las de la página pública, solo afina si casa)
    (m.post && !m.frenada ? post : get).push([D - m.t1, D + 1000 - m.t0]);
  }
  if (!post.length && !get.length) return { n: 0, motivo: 'sin_muestras' };
  let lo = -Infinity;
  let hi = Infinity;
  let n = 0;
  // La cadena principal: de la más reciente hacia atrás mientras casen
  const base = post.length ? post : get;
  for (let i = base.length - 1; i >= 0; i--) {
    const l = Math.max(lo, base[i][0]);
    const h = Math.min(hi, base[i][1]);
    if (l > h) break;
    lo = l;
    hi = h;
    n++;
  }
  // Las de la página pública afinan solo si casan con las del PHP (una que no case se ignora)
  if (post.length) {
    for (let i = get.length - 1; i >= 0; i--) {
      const l = Math.max(lo, get[i][0]);
      const h = Math.min(hi, get[i][1]);
      if (l > h) continue;
      lo = l;
      hi = h;
      n++;
    }
  }
  const r = { n, lo, hi, ...(post.length ? {} : { soloGet: true }) };
  if (Math.abs(lo) > ABSURDO_MS || Math.abs(hi) > ABSURDO_MS) return { ...r, motivo: 'absurdo' };
  return r;
}

/** ¿La hora del Aulario es muy imprecisa (más de `ANCHO_MS` de margen, p. ej. por respuestas lentas) pero compatible con
 *  que vaya en hora? Entonces se cuenta como si fuera en hora, como el bot (que va con la hora oficial). */
export function desfaseEnHora(est, ANCHO_MS = 500) {
  return !!est && !est.motivo && Number.isFinite(est.lo) && !(est.hi - est.lo <= ANCHO_MS) && est.lo <= 0 && est.hi >= 0;
}

/** Instantes (reloj local) de los disparos de una apertura a la hora T (la de Madrid; el Aulario abre cuando SU reloj
 *  la marca). `principal`: llega cuando el reloj del Aulario ya marca al menos T + MARGEN, con el peor desfase posible.
 *  `previos`: llegan como mucho PREVIOS_MS antes de su T (si el Aulario va atascado cogen sitio en la cola; si no,
 *  los rechaza). Sin hora fiable del Aulario, o si ya aceptó alguna vez una reserva antes de hora: sin previos. */
export function momentoDisparo(T, est, { MARGEN_MS = 60, SIN_RELOJ_MS = 400, PREVIOS_MS = [250, 100], previos = true, ADELANTO_MAX_MS = 3000, ANCHO_MS = 500 } = {}) {
  if (!est || est.motivo || !Number.isFinite(est.lo)) return { principal: T + SIN_RELOJ_MS, previos: [], fiable: false };
  // llegada (hora del Aulario) = envío + ida + θ ≥ envío + lo (la ida nunca es negativa)
  const principal = Math.max(T - ADELANTO_MAX_MS, T + MARGEN_MS - est.lo);
  if (!previos) return { principal, previos: [], fiable: true };
  // Hora del Aulario muy imprecisa (respuestas lentas) pero compatible con que vaya en hora, como el bot: los previos
  // apuntan a esa hora, no a la peor (y uno más, el principal si fuera en hora). Si va en hora llegan a su tiempo y
  // cogen sitio en la cola; si va atrasado contesta «aún no» y queda el principal de siempre.
  const enHora = desfaseEnHora(est, ANCHO_MS);
  const base = enHora ? T + MARGEN_MS : principal;
  const lista = [...PREVIOS_MS.map((a) => base - MARGEN_MS - a), ...(enHora ? [base] : [])].filter((x) => x < principal);
  return { principal, previos: lista, fiable: true, ...(enHora ? { enHora: true } : {}) };
}

/** Siguiente envío de una sonda de hora: que el Aulario la atienda justo en el cambio de segundo que más parte el
 *  intervalo [lo, hi] (cada respuesta dice de qué lado cayó). `rtt`: ida y vuelta típica. */
export function siguienteSonda(ahora, est, rtt = 100, minimoMs = 300) {
  if (!est || est.motivo || !Number.isFinite(est.lo)) return ahora + minimoMs;
  const mid = (est.lo + est.hi) / 2;
  // frontera de segundo del Aulario (en su reloj) a la que apuntar: la primera que llegue a tiempo
  const frontera = Math.ceil((ahora + minimoMs + rtt / 2 + mid) / 1000) * 1000;
  return frontera - mid - rtt / 2;
}

/** ¿Cabe una reserva «posible» más (otra cabina a la vez) para una franja sin dejar sin cupo a las demás del mismo día?
 *  `propia`: posibles que ya tiene esa franja; `usadas`: posibles de todas las franjas de ese día (incluida esta);
 *  `faltan`: franjas de ese día, sin contar esta, que aún necesitan su reserva y no tienen ninguna posible;
 *  `cupo`: reservas que aún admite ese día (Infinity si no hay máximo). La primera de cada franja siempre cabe. */
export function cabeOtra({ propia, usadas, faltan, cupo }) {
  if (!propia) return true;
  return usadas + faltan + 1 <= cupo;
}

/** Cabinas a las que disparar sin buscar antes, en orden de preferencia: las elegidas y, según la alternativa, las
 *  parecidas o cualquiera del catálogo (como si todas estuvieran libres). */
export function candidatasVolea(catalogo, s) {
  const m = new Map();
  for (const a of catalogo || []) {
    if (!a || a.codigo == null || a.codigo === '') continue;
    m.set(String(a.codigo), { codigo: String(a.codigo), nombre: a.nombre || String(a.codigo), servicios: a.servicios || '', info: a.info || '', ocupado: [] });
  }
  for (const c of s.cabinas || []) {
    const k = String(c.codigo ?? '');
    if (k && !m.has(k)) m.set(k, { codigo: k, nombre: c.nombre || k, servicios: c.servicios || '', info: '', ocupado: [] });
  }
  return elegirCandidatas(m, s).map((a) => a.codigo);
}

// ---------------------------------------------------------------- reglas del conservatorio

/** Reglas numéricas a partir de Aulas_ConfigGeneral (sufijo Alumnos o Profesores según el rol). */
export function normalizarReglas(cfg = {}, rol = 'ALUM') {
  const suf = rol === 'PROF' ? 'Profesores' : 'Alumnos';
  const n = (k) => {
    const v = Number(cfg?.[k]);
    return Number.isFinite(v) ? v : 0;
  };
  return {
    rol,
    bloqueado: n(`BloqueadoReserva${suf}`) !== 0,
    bloqueadoHoy: n(`BloqueadoHoyReserva${suf}`) !== 0,
    maxReservasDia: n(`MaximoNumeroReserva${suf}`),
    maxReservasTotal: n(`MaximoNumeroReserva${suf}Total`),
    maxTiempo: n(`MaximoTiempoReserva${suf}`),
    minTiempo: n(`MinimoTiempoReserva${suf}`),
    diasVista: n(`DiasVistaReserva${suf}`),
    horasVista: n(`HorasVistaReserva${suf}`),
    noLectivosAparte: rol !== 'PROF' && n('ConfiguracionIndepentienteNoLectivos') > 0,
    diasVistaNL: n(`DiasVistaReserva${suf}NL`),
    maxReservasDiaNL: n(`MaximoNumeroReserva${suf}NL`),
    maxReservasTotalNL: n(`MaximoNumeroReserva${suf}TotalNL`),
    maxTiempoNL: n(`MaximoTiempoReserva${suf}NL`),
  };
}

/** Frases de normas como las muestra la app oficial (con sus etiquetas si las tenemos). */
export function textosReglas(r, et = {}) {
  const t = (k, defecto) => limpiarTexto(et[k], 80) || defecto;
  const uTiempo = t('Texto51', 'min');
  const reservas = (n) => (n > 1 ? t('Texto47', 'reservas') : t('Texto48', 'reserva'));
  const nl = (v) => (r.noLectivosAparte ? ` (${t('Texto103', 'Días lectivos')}) / ${v} (${t('Texto104', 'días no lectivos')}).` : '.');
  const out = [];
  if (r.bloqueado) out.push(t('Texto45', 'Reservas cerradas para tu perfil'));
  const cuantas = (n) => (n > 0 ? `${n} ${reservas(n)}` : 'sin límite');
  const conUnidad = (n, u) => (n > 0 ? `${n} ${u}` : 'sin límite');
  if (r.maxReservasDia > 0 || (r.noLectivosAparte && r.maxReservasDiaNL > 0)) out.push(`${t('Texto46', 'Máximo de reservas por día')}: ${cuantas(r.maxReservasDia)}${nl(cuantas(r.maxReservasDiaNL))}`);
  if (r.maxReservasTotal > 0 || (r.noLectivosAparte && r.maxReservasTotalNL > 0)) out.push(`${t('Texto49', 'Máximo de reservas en total')}: ${cuantas(r.maxReservasTotal)}${nl(cuantas(r.maxReservasTotalNL))}`);
  if (r.maxTiempo > 0 || (r.noLectivosAparte && r.maxTiempoNL > 0)) out.push(`${t('Texto50', 'Tiempo máximo por reserva')}: ${conUnidad(r.maxTiempo, uTiempo)}${nl(conUnidad(r.maxTiempoNL, uTiempo))}`);
  if (r.minTiempo > 0) out.push(`${t('Texto98', 'Tiempo mínimo por reserva')}: ${r.minTiempo} ${uTiempo}.`);
  if (r.diasVista > 0) out.push(`${t('Texto52', 'Antelación')}: ${r.diasVista} ${t('Texto53', 'días')}${nl(conUnidad(r.diasVistaNL, t('Texto53', 'días')))}`);
  else if (r.horasVista > 0) out.push(`${t('Texto52', 'Antelación')}: ${r.horasVista} ${t('Texto54', 'horas')}.`);
  out.push(`${t('Texto55', 'Reservar para hoy')}: ${r.bloqueadoHoy ? t('Texto57', 'no') : t('Texto56', 'sí')}.`);
  return out;
}

/** Minutos que vale una unidad de "tiempo de reserva" según la etiqueta (min u horas). */
export const minutosPorUnidad = (etiqueta) => (/hora/i.test(String(etiqueta || '')) ? 60 : 1);

// ---------------------------------------------------------------- solicitudes

export function nuevoId() {
  const b = new Uint8Array(6);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Duración máxima de una reserva en minutos (0 = sin límite conocido).
 *  Con normas aparte para días no lectivos se usa la mayor: no sabemos qué días son lectivos. */
export function tiempoMaximo(reglas) {
  if (!reglas) return 0;
  const f = reglas.minutosPorUnidad || 1;
  const lectivos = reglas.maxTiempo > 0 ? reglas.maxTiempo : 0;
  if (!reglas.noLectivosAparte) return lectivos * f;
  const noLectivos = reglas.maxTiempoNL > 0 ? reglas.maxTiempoNL : 0;
  return lectivos && noLectivos ? Math.max(lectivos, noLectivos) * f : 0;
}

const MARGEN_HOY_MS = 5 * 60000; // para hoy, al menos 5 minutos de margen: el bot tarda en arrancar

/** Errores de una solicitud (lista vacía = válida). Con `ahora`, también rechaza horas de hoy ya pasadas. */
export function validarSolicitud(s, { reglas = null, hoy = null, ahora = null } = {}) {
  const e = [];
  if (!s || typeof s !== 'object') return ['Solicitud vacía'];
  if (typeof s.id !== 'string' || !/^[a-z0-9]{6,32}$/i.test(s.id)) e.push('Identificador no válido');
  if (!esFecha(s.fecha)) e.push('Fecha no válida');
  else if (hoy && s.fecha < hoy) e.push('Ese día ya ha pasado');
  else if (hoy && s.fecha > sumarDias(hoy, DIAS_MAX_ADELANTO)) e.push(`Como mucho ${DIAS_MAX_ADELANTO} días por delante`);
  else if (hoy && s.fecha === hoy && reglas?.bloqueadoHoy) e.push('El conservatorio no deja reservar para el mismo día');
  if (!esHora(s.desde) || !esHora(s.hasta)) e.push('Hora no válida');
  else {
    const a = aMin(s.desde);
    const b = aMin(s.hasta);
    if (a % PASO_MIN || b % PASO_MIN) e.push('Las horas van de 15 en 15 minutos');
    if (a < aMin(HORA_MIN) || b > aMin(HORA_MAX)) e.push(`El horario va de ${HORA_MIN} a ${HORA_MAX}`);
    if (b <= a) e.push('La hora de fin tiene que ser posterior a la de inicio');
    else if (reglas) {
      const f = reglas.minutosPorUnidad || 1;
      const u = reglas.unidadTiempo || 'min';
      const max = tiempoMaximo(reglas);
      if (max > 0 && b - a > max) e.push(`El conservatorio permite como mucho ${max / f} ${u} por reserva`);
      if (reglas.minTiempo > 0 && b - a < reglas.minTiempo * f) e.push(`El conservatorio pide al menos ${reglas.minTiempo} ${u} por reserva`);
    }
    if (ahora && esFecha(s.fecha) && instanteMadrid(s.fecha, s.desde).getTime() <= ahora.getTime() + MARGEN_HOY_MS) {
      e.push('Esa hora ya ha pasado o está a punto de empezar');
    }
  }
  const cab = s.cabinas;
  if (!Array.isArray(cab) || cab.length > 5 || cab.some((c) => !c || typeof c.codigo !== 'string' || !c.codigo || c.codigo.length > 64)) {
    e.push('Cabinas no válidas');
  }
  if (!ALTERNATIVAS.includes(s.alternativa)) e.push('Opción de alternativa no válida');
  else if (Array.isArray(cab) && !cab.length && s.alternativa !== 'cualquiera') e.push('Elige al menos una cabina o marca «cualquier cabina libre»');
  return e;
}

export function estaPendiente(s, est, ahora) {
  if (est && FINALES.has(est.estado)) return false;
  if (!esFecha(s?.fecha) || !esHora(s?.desde)) return false;
  return inicioDe(s) > ahora;
}

/** Momentos posibles de apertura de una solicitud, de antes a después (`lista`), y la última tanda (`tanda`):
 *  las horas que se siguen probando día a día si el Aulario aún dice que no.
 *  Con antelación en días: a las 22:00 de la víspera y a las 00:00 (ver HORA_APERTURA_VISPERA).
 *  Con normas aparte para días no lectivos, lo mismo para cada antelación (no sabemos qué días son lectivos). */
export function aperturasDe(s, reglas, ajuste) {
  if (ajuste && ajuste.modo === 'manual' && Number.isInteger(ajuste.dias) && ajuste.dias >= 0 && ajuste.dias <= 60 && esHora(ajuste.hora)) {
    const t = instanteMadrid(sumarDias(s.fecha, -ajuste.dias), ajuste.hora);
    return { lista: [t], tanda: [t], origen: 'manual' };
  }
  if (!reglas) return { lista: [], tanda: [], origen: 'desconocida' };
  if (reglas.diasVista > 0) {
    const dias = [reglas.diasVista];
    if (reglas.noLectivosAparte && reglas.diasVistaNL > 0 && reglas.diasVistaNL !== reglas.diasVista) dias.push(reglas.diasVistaNL);
    dias.sort((a, b) => b - a); // más días de antelación = antes
    const tandas = dias.map((n) => [instanteMadrid(sumarDias(s.fecha, -n - 1), HORA_APERTURA_VISPERA), instanteMadrid(sumarDias(s.fecha, -n), '00:00')]);
    return { lista: tandas.flat(), tanda: tandas[tandas.length - 1], origen: 'dias' };
  }
  if (reglas.horasVista > 0) {
    const t = new Date(inicioDe(s).getTime() - reglas.horasVista * 3600e3);
    return { lista: [t], tanda: [t], origen: 'horas' };
  }
  return { lista: [], tanda: [], origen: 'sin_limite' };
}

/** Primera apertura posible de una solicitud según las reglas (o el ajuste manual). */
export function aperturaDe(s, reglas, ajuste) {
  const { lista, origen } = aperturasDe(s, reglas, ajuste);
  return { cuando: lista[0] || null, origen };
}

/** Última apertura posible que ya ha pasado (o null). */
export function ultimaApertura(s, reglas, ajuste, ahora) {
  const pasadas = aperturasDe(s, reglas, ajuste).lista.filter((t) => t <= ahora);
  return pasadas.length ? pasadas[pasadas.length - 1] : null;
}

/** La misma hora de Madrid, k días después (respeta el cambio de hora). */
function masDias(t, k) {
  return instanteMadrid(sumarDias(fechaMadrid(t), k), horaMadrid(t));
}

/** Próximo momento en el que merece la pena intentarlo (null = ya, en cada pasada). */
export function proximoObjetivo(s, est, reglas, ajuste, ahora) {
  const { lista, origen } = aperturasDe(s, reglas, ajuste);
  if (!lista.length) return { cuando: null, origen };
  if (ahora < lista[0]) return { cuando: lista[0], origen };
  // Ya pasó la primera apertura posible. Si el Aulario seguía diciendo "fuera de plazo":
  // la siguiente apertura posible y, después, las horas de la última tanda día a día (p. ej. si cuenta los días de otra manera).
  if (est?.motivo === 'fuera_de_plazo') {
    const inicio = inicioDe(s);
    const siguiente = lista.find((t) => t > ahora);
    if (siguiente) return siguiente < inicio ? { cuando: siguiente, origen } : { cuando: null, origen };
    const tanda = aperturasDe(s, reglas, ajuste).tanda;
    for (let k = 1; k <= 70; k++) {
      const futuras = tanda.map((t) => masDias(t, k)).filter((t) => t > ahora);
      if (!futuras.length) continue;
      const t = futuras.reduce((a, b) => (b < a ? b : a));
      return t < inicio ? { cuando: t, origen: `${origen}+` } : { cuando: null, origen };
    }
  }
  return { cuando: null, origen };
}

/** Hora UTC (0-23) de la pasada HH:52 que arranca antes de un objetivo. */
export function horaCronUTC(objetivo) {
  const t = new Date(objetivo.getTime() - 3 * 60000);
  let h = t.getUTCHours();
  if (t.getUTCMinutes() < MINUTO_CRON) h = (h + 23) % 24;
  return h;
}

export const cronDeHora = (h) => `${MINUTO_CRON} ${h} * * *`;
export const HORAS_NINGUNA = '|ninguna|';
export const HORAS_TODAS = '|todas|'; // el bot trabaja en todas las pasadas (cada hora)

const SECRETOS_CUENTA = ['AULARIO_USUARIO', 'AULARIO_CONTRASENA'];
const MAX_CADENA = 20;

/** Fecha (reloj de GitHub) de los secretos de la cuenta que hay ahora: la más reciente de las dos (`secretos`: GET
 *  /actions/secrets, con su `updated_at`), o null si falta alguna. */
export function fechaSecretosCuenta(secretos) {
  const lista = Array.isArray(secretos) ? secretos : [];
  let max = -Infinity;
  for (const n of SECRETOS_CUENTA) {
    const u = Date.parse(lista.find((x) => x?.name === n)?.updated_at);
    if (Number.isNaN(u)) return null;
    max = Math.max(max, u);
  }
  return new Date(max).toISOString();
}

/** Una cadena de peticiones (la más antigua primero) sin repetidas, con la primera y las últimas si es muy larga. */
function recortarCadena(lista) {
  const c = [...new Set(lista)];
  return c.length > MAX_CADENA ? [c[0], ...c.slice(-(MAX_CADENA - 1))] : c;
}

/** Las peticiones con los mismos secretos que un «Comprobar ahora» sin secretos nuevos (`solo`): la que sustituyó y, si
 *  esa tampoco los traía, las de antes hasta la que sí («Guardar y comprobar»). */
const cadenaDe = (solo) => (solo ? [...(Array.isArray(solo.cadena) ? solo.cadena : []), solo.antes].filter((m) => typeof m === 'string' && m) : []);

/** ¿`peticion` tiene los mismos secretos que el «Comprobar ahora» `solo`? (está en su cadena) */
export const mismosSecretos = (solo, peticion) => typeof peticion === 'string' && !!peticion && cadenaDe(solo).includes(peticion);

/** «Comprobar ahora» (sin secretos nuevos) sobre una petición que el Aulario ya rechazó (la que sustituyó u otra de su
 *  cadena, con los mismos secretos): su respuesta es ese mismo rechazo (volver a entrar con la misma contraseña podría
 *  bloquear la cuenta). Pasa si se pulsó mientras la pasada que la rechazó ya estaba entrando, con la app sin haber leído
 *  aún ese rechazo, o tras otro «Comprobar ahora» cuya ejecución falló en GitHub. */
export const comprobacionYaRechazada = (perfil, estado) => {
  const solo = perfil?.soloComprobar;
  const c = estado?.credenciales;
  return !!perfil?.comprobar && solo?.marca === perfil.comprobar && c?.estado === 'error' && mismosSecretos(solo, c.peticion);
};

/** ¿La app pidió comprobar la cuenta y el bot aún no lo ha hecho? (lo mismo deciden la app y el bot) */
export const comprobacionPendiente = (perfil, estado) =>
  !!perfil?.comprobar && perfil.comprobar !== estado?.credenciales?.peticion && !comprobacionYaRechazada(perfil, estado);

/** Lo que escribe «Guardar y comprobar» en el perfil: su marca y la fecha que GitHub dio a los secretos recién guardados
 *  (`secretos`: GET /actions/secrets justo después; si no se puede leer, la app no pide la comprobación). */
export const cambiosGuardarCuenta = (marca, secretos) => ({ comprobar: marca, soloComprobar: null, secretosEn: fechaSecretosCuenta(secretos) });

/** Lo que escribe «Comprobar ahora» en el perfil (`perfil`: el que hay en el repositorio; `secretos`: GET /actions/secrets,
 *  recién leído). Si los secretos de la cuenta siguen siendo los de la petición a la que sustituye (`secretosEn`: fechas
 *  de GitHub contra fechas de GitHub, nunca la hora del móvil), `soloComprobar` lo dice, con la cadena de peticiones que
 *  tienen esos mismos secretos: una pasada que ya esperaba con ellos la contesta (el bot: cuentaDeLaEjecucion) y, si
 *  alguna ya se rechazó, la respuesta es ese rechazo (comprobacionYaRechazada). Si cambiaron después (p. ej. «Guardar y
 *  comprobar» guardó los secretos y no llegó a escribir el perfil, o se cambiaron en GitHub), falta alguno o no se sabe
 *  (sin `secretosEn`), null: la contesta la pasada que lanza este cambio, que ya tiene los de ahora. En los dos casos,
 *  `secretosEn` pasa a ser la fecha de los de ahora (los de esta petición). */
export function cambiosComprobarAhora(perfil, marca, secretos) {
  const antes = typeof perfil?.comprobar === 'string' && !Number.isNaN(Date.parse(perfil.comprobar)) ? perfil.comprobar : '';
  const ahora = fechaSecretosCuenta(secretos);
  const guardados = typeof perfil?.secretosEn === 'string' ? Date.parse(perfil.secretosEn) : NaN;
  const mismos = !!antes && !!ahora && !Number.isNaN(guardados) && Date.parse(ahora) <= guardados;
  if (!mismos) return { comprobar: marca, soloComprobar: null, secretosEn: ahora };
  const previo = perfil.soloComprobar;
  const cadena = recortarCadena([...(previo?.marca === antes ? cadenaDe(previo) : []), antes]);
  return { comprobar: marca, soloComprobar: { marca, antes, cadena }, secretosEn: ahora };
}

/** `soloComprobar` del perfil, normalizado (la cadena acaba siempre en `antes`). */
function normalizarSoloComprobar(s) {
  if (typeof s?.marca !== 'string' || !s.marca || typeof s.antes !== 'string' || !s.antes) return null;
  const cadena = (Array.isArray(s.cadena) ? s.cadena : []).filter((m) => typeof m === 'string' && m && m !== s.antes);
  return { marca: s.marca, antes: s.antes, cadena: recortarCadena([...cadena, s.antes]) };
}

/** Valor de la variable HORAS_BOT: qué pasadas programadas deben ejecutarse de verdad.
 *  El bot no puede cambiarla y la app puede tardar días en volver a abrirse: tiene que valer hasta entonces. */
/** Lo que dura lo que el bot guarda de una volea (para revisar reservas de más que entren tarde) */
export const GUARDAR_VOLEA_MS = 12 * 3600e3;

/** ¿Dejó una volea reciente algo por revisar (reservas de más sin anular, o respuestas que aún pueden entrar tarde)? */
function voleaPendiente(estado, ahora) {
  const t = ahora.getTime();
  return Object.values(estado?.solicitudes || {}).some((e) => {
    const v = e?.volea;
    return !!v && Date.parse(v.en) + GUARDAR_VOLEA_MS > t && (!!v.pendiente || (v.dudas?.length > 0 && !v.revisadaTarde));
  });
}

export function calcularHorasBot({ solicitudes = [], anular = [], estado = {}, perfil = {}, ahora = new Date() }) {
  // Una comprobación de cuenta sin contestar (p. ej. la pasada que la pedía falló por la red) se reintenta en las
  // repescas aunque no haya nada más que hacer. Con la contraseña rechazada, solo eso: nada hasta que se cambie
  const pideCuenta = comprobacionPendiente(perfil, estado);
  if (estado?.credenciales?.estado === 'error' && !pideCuenta) return HORAS_NINGUNA;
  const ests = estado?.solicitudes || {};
  const hechas = new Set((estado?.anuladas || []).map((a) => String(a.id)));
  const anularPend = anular.some((a) => !hechas.has(String(a.id)));
  const hoy = fechaMadrid(ahora);
  const horas = new Set();
  const repescas = () => {
    for (const r of HORAS_REINTENTO) horas.add(instanteMadrid(hoy, r).getUTCHours());
  };
  const valor = () => `|${[...horas].sort((a, b) => a - b).map(cronDeHora).join('|')}|`;
  if (perfil?.pausado) {
    // En pausa no reserva, pero una anulación que falló (o la comprobación de cuenta) se sigue reintentando, y las
    // reservas de más de una volea se siguen mirando (el bot anula las que sobren aunque esté en pausa)
    if (!anularPend && !pideCuenta && !voleaPendiente(estado, ahora)) return HORAS_NINGUNA;
    repescas();
    return valor();
  }
  const pend = solicitudes.filter((s) => estaPendiente(s, ests[s.id], ahora));
  // Reservas ya conseguidas: unas pasadas al día miran si siguen ahí (p. ej. si se anuló desde la app oficial)
  const reservadas = solicitudes.some((s) => ests[s.id]?.estado === 'reservada' && esFecha(s.fecha) && s.fecha >= hoy);
  if (!pend.length && !anularPend && !reservadas && !pideCuenta) return HORAS_NINGUNA;
  // Sin las normas del conservatorio aún no se sabe cuándo abre: mejor todas las pasadas
  if (pend.length && !estado?.reglas && perfil?.apertura?.modo !== 'manual') return HORAS_TODAS;
  repescas();
  for (const s of pend) {
    const e = ests[s.id];
    const { cuando } = proximoObjetivo(s, e, estado?.reglas || null, perfil?.apertura, ahora);
    if (cuando && cuando > ahora) horas.add(horaCronUTC(cuando));
    // También las demás aperturas posibles
    const { lista, tanda } = aperturasDe(s, estado?.reglas || null, perfil?.apertura);
    for (const t of lista) if (t > ahora) horas.add(horaCronUTC(t));
    // Mientras el Aulario no haya enseñado ese día (aún decía «fuera de plazo», no se ha probado o falló la red),
    // el bot sigue cada día a esas horas (22:00 y 00:00, cada una con su pasada; día a día por los cambios de hora)
    if (lista.length && (e?.motivo === 'fuera_de_plazo' || !e?.vistaAbierta)) {
      const inicio = inicioDe(s);
      for (const t0 of tanda) {
        for (let k = 1; k <= 70; k++) {
          const t = masDias(t0, k);
          if (t >= inicio) break;
          if (t > ahora) horas.add(horaCronUTC(t));
        }
      }
    }
  }
  return valor();
}

/** Hora (Date) de la pasada HH:52 UTC que se encarga de un objetivo (la de horaCronUTC). */
export function pasadaDe(objetivo) {
  const t = new Date(objetivo.getTime() - 3 * 60000);
  if (t.getUTCMinutes() < MINUTO_CRON) t.setUTCHours(t.getUTCHours() - 1);
  t.setUTCMinutes(MINUTO_CRON, 0, 0);
  return t;
}

/** Horas (de Madrid, 'HH:MM') del despertador externo que lanza el bot cada día (perfil.despertador; README, paso 5). */
export function normalizarDespertador(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x) => typeof x === 'string' && esHora(x) && !x.startsWith('24')))].sort().slice(0, 4);
}

/** Próxima pasada (Date) o null. Con despertador, la siguiente de sus horas: es la única que se cumple seguro (el
 *  cron de GitHub puede llegar tarde o no llegar). Sin él, la siguiente pasada programada según HORAS_BOT. */
export function proximaPasada(horasBot, ahora = new Date(), despertador = []) {
  // HORAS_NINGUNA: en pausa o con la contraseña rechazada (o sin nada que hacer) ninguna pasada hace nada, tampoco la
  // del despertador
  if (horasBot === HORAS_NINGUNA) return null;
  const horasDespertador = normalizarDespertador(despertador);
  if (horasDespertador.length) {
    const hoy = fechaMadrid(ahora);
    let mejor = null;
    for (const hhmm of horasDespertador) {
      let t = instanteMadrid(hoy, hhmm);
      if (t <= ahora) t = instanteMadrid(sumarDias(hoy, 1), hhmm);
      if (!mejor || t < mejor) mejor = t;
    }
    return mejor;
  }
  const todas = horasBot === '' || horasBot === HORAS_TODAS;
  const horas = todas ? Array.from({ length: 24 }, (_, i) => i) : [...String(horasBot || '').matchAll(/\|\d+ (\d+) \* \* \*(?=\|)/g)].map((m) => +m[1]);
  if (!horas.length) return null;
  let mejor = null;
  for (const h of horas) {
    const t = new Date(Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth(), ahora.getUTCDate(), h, MINUTO_CRON));
    if (t <= ahora) t.setUTCDate(t.getUTCDate() + 1);
    if (!mejor || t < mejor) mejor = t;
  }
  return mejor;
}

/** La próxima pasada que aún llega antes de `inicio` (el comienzo de la franja): la de proximaPasada o, si esa llega
 *  tarde (p. ej. el despertador de las 21:53 para una franja de mañana a las 10:00), la siguiente de HORAS_BOT.
 *  null si ninguna llega a tiempo. Sin `inicio`, la próxima sin más. */
export function proximaAntesDe(inicio, horasBot, ahora = new Date(), despertador = []) {
  const prox = proximaPasada(horasBot, ahora, despertador);
  if (!prox || !inicio || prox < inicio) return prox;
  const programada = proximaPasada(horasBot, ahora);
  return programada && programada < inicio ? programada : null;
}

// ---------------------------------------------------------------- cabinas

/** Agrupa Aulas_Disponibles por aula. Cada fila con Hora_Inicio/Hora_Fin es un tramo ocupado. */
export function agruparAulas(lista = []) {
  const m = new Map();
  for (const x of Array.isArray(lista) ? lista : []) {
    if (!x || x.Aula == null || x.Aula === '') continue;
    const codigo = String(x.Aula);
    let a = m.get(codigo);
    if (!a) {
      a = { codigo, nombre: limpiarTexto(x.AulaDes, 120) || codigo, servicios: limpiarTexto(x.Servicios, 200), info: limpiarTexto(x.AulaInfo, 300), ocupado: [] };
      m.set(codigo, a);
    }
    const ini = horaAulario(x.Hora_Inicio);
    const fin = horaAulario(x.Hora_Fin);
    // Igual que la app oficial: un tramo cuenta si inicio <= t < fin.
    if (ini != null && fin != null && fin > ini) a.ocupado.push([ini, fin]);
  }
  return m;
}

export function estaLibre(aula, desde, hasta) {
  const a = aMin(desde);
  const b = aMin(hasta);
  return !aula.ocupado.some(([i, f]) => i < b && f > a);
}

const primeraPalabra = (s) => (normalizar(s).match(/[a-z]+/) || [''])[0];
const conjuntoServicios = (s) =>
  new Set(
    String(s || '')
      .split(/[,;\n·|/]+/)
      .map(normalizar)
      .filter(Boolean),
  );

/** Cabinas libres a probar, en orden: las elegidas y luego la alternativa. */
export function elegirCandidatas(aulas, s) {
  const libres = [...aulas.values()].filter((a) => estaLibre(a, s.desde, s.hasta));
  const porCodigo = new Map(libres.map((a) => [a.codigo, a]));
  const out = [];
  for (const c of s.cabinas || []) {
    const a = porCodigo.get(String(c.codigo));
    if (a && !out.includes(a)) out.push(a);
  }
  if (s.alternativa === 'no') return out;
  const resto = libres.filter((a) => !out.includes(a)).sort(compararNombre);
  if (s.alternativa === 'cualquiera' || !(s.cabinas || []).length) return out.concat(resto);
  // 'parecida': mismo tipo de sala (primera palabra) y al menos los servicios de la 1.ª elegida
  const ref = s.cabinas[0];
  const refAula = aulas.get(String(ref.codigo)) || { nombre: ref.nombre || '', servicios: ref.servicios || '' };
  const tipo = primeraPalabra(refAula.nombre);
  const serv = conjuntoServicios(refAula.servicios);
  return out.concat(
    resto.filter((a) => {
      if (tipo && primeraPalabra(a.nombre) !== tipo) return false;
      const sa = conjuntoServicios(a.servicios);
      return [...serv].every((x) => sa.has(x));
    }),
  );
}

function buscarReserva(reservas, s, encaja) {
  const a = aMin(s.desde);
  const b = aMin(s.hasta);
  return (
    (reservas || []).find((r) => {
      if (!r || r.fecha !== s.fecha) return false;
      const i = horaAulario(r.desde);
      const f = horaAulario(r.hasta);
      return i != null && f != null && encaja(i, f, a, b);
    }) || null
  );
}

/** Reserva ya existente que cubre todo el horario de la solicitud (mismo día). */
export const reservaQueCubre = (reservas, s) => buscarReserva(reservas, s, (i, f, a, b) => i <= a && f >= b);

/** Reserva ya existente que se cruza con la solicitud sin cubrirla entera. */
export const reservaQueSolapa = (reservas, s) => buscarReserva(reservas, s, (i, f, a, b) => i < b && f > a && !(i <= a && f >= b));

// ---------------------------------------------------------------- formato (español)

const DIAS_CORTOS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const DIAS_LARGOS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

export const nombreMes = (m) => MESES[m - 1];
export const nombreDia = (fecha) => DIAS_LARGOS[diaSemana(fecha)];

/** '2026-12-10' → 'jue 10 dic' */
export function fechaCorta(fecha) {
  if (!esFecha(fecha)) return String(fecha ?? '');
  const [, m, d] = fecha.split('-').map(Number);
  return `${DIAS_CORTOS[diaSemana(fecha)]} ${d} ${MESES_CORTOS[m - 1]}`;
}

/** Instante → 'hoy 23:52', 'mañana 00:00', 'lun 14 dic 00:00' (hora de Madrid). */
export function cuandoBonito(t, ahora = new Date()) {
  if (!(t instanceof Date) || Number.isNaN(t.getTime())) return '';
  const f = fechaMadrid(t);
  const hoy = fechaMadrid(ahora);
  const dia = f === hoy ? 'hoy' : f === sumarDias(hoy, 1) ? 'mañana' : f === sumarDias(hoy, -1) ? 'ayer' : fechaCorta(f);
  return `${dia} ${horaMadrid(t)}`;
}

export function haceCuanto(t, ahora = new Date()) {
  const s = Math.round((ahora - t) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'hace un momento';
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  return cuandoBonito(t, ahora);
}

// ---------------------------------------------------------------- documentos compartidos app ↔ bot

export const RE_TEMA_NTFY = /^[A-Za-z0-9_-]{6,64}$/;

/** perfil.json (lo escribe la app). Campos desconocidos se ignoran. */
export function normalizarPerfil(p) {
  const o = p && typeof p === 'object' ? p : {};
  const apertura =
    o.apertura?.modo === 'manual' ? { modo: 'manual', dias: Number(o.apertura.dias), hora: String(o.apertura.hora ?? '') } : { modo: 'auto' };
  const tema = typeof o.avisos?.ntfy === 'string' && RE_TEMA_NTFY.test(o.avisos.ntfy) ? o.avisos.ntfy : '';
  return {
    nombre: typeof o.nombre === 'string' ? o.nombre.slice(0, 40) : '',
    pausado: o.pausado === true,
    comprobar: typeof o.comprobar === 'string' && !Number.isNaN(Date.parse(o.comprobar)) ? o.comprobar : '',
    // «Comprobar ahora» (sin secretos nuevos): su marca, la petición a la que sustituyó y la cadena con esos secretos
    soloComprobar: normalizarSoloComprobar(o.soloComprobar),
    // Fecha (de GitHub) de los secretos de la cuenta de la petición `comprobar`
    secretosEn: typeof o.secretosEn === 'string' && !Number.isNaN(Date.parse(o.secretosEn)) ? o.secretosEn : null,
    detalle: typeof o.detalle === 'string' && o.detalle.trim() ? limpiarTexto(o.detalle, 60) : 'Estudio',
    apertura,
    avisos: { ntfy: tema },
    despertador: normalizarDespertador(o.despertador),
    // Disparos directos en la apertura (bot/volea.js). `"volea": false` en perfil.json vuelve al modo de siempre
    volea: o.volea !== false,
  };
}

/** solicitudes.json (lo escribe la app): días pedidos y reservas a anular. */
export function normalizarDoc(d) {
  const o = d && typeof d === 'object' ? d : {};
  const solicitudes = Array.isArray(o.solicitudes) ? o.solicitudes.filter((s) => s && typeof s === 'object') : [];
  const anular = (Array.isArray(o.anular) ? o.anular : [])
    .filter((a) => a && /^[0-9A-Za-z_-]{1,40}$/.test(String(a.id ?? '')))
    .map((a) => ({ id: String(a.id), ...(typeof a.pedida === 'string' ? { pedida: a.pedida.slice(0, 40) } : {}) }));
  return { solicitudes, anular };
}
