// Cliente del Aulario de CÓDEX (https://www.informaticacentros.com/appaulario/).
// Reproduce las mismas llamadas JSON que hace la app oficial (js/*.js de su web):
//   selcentro.php  → lista de centros
//   login.php      → Clave + Pass de la persona
//   addpre.php     → normas, búsqueda de disponibilidad y reserva
//   gestionpre.php → reservas futuras y anulación
//   IdiomasTextos.php → etiquetas de la interfaz

import { limpiarTexto, normalizar, normHora } from '../lib/plan.js';

export const BASE_AULARIO = 'https://www.informaticacentros.com/appaulario/app/model/';
const IDIOMA = '01'; // castellano
const UA = 'Mozilla/5.0 (compatible; CabinaRCSMM/1.0; reservas personales)';
// Fallos al conectar (DNS, conexión rechazada o que no llegó a abrirse): la petición no salió.
// ECONNRESET, UND_ERR_SOCKET o un tiempo agotado no entran: ahí la petición pudo llegar.
const FALLOS_AL_CONECTAR = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
// Si el Aulario frena (403/429), el cliente se calla un rato antes de la siguiente petición: con un bloqueo que se alarga
// con cada petición (tipo mod_evasive), reintentar cada pocos segundos no saldría nunca. Si tras esperar sigue frenando,
// la espera crece; con Retry-After se espera lo que pida (hasta un minuto).
const FRENO_MS = [3_000, 12_000, 20_000];
const FRENO_SEGUIDOS_MS = 60_000;
const FRENO_MAX_MS = 60_000;

/** Retry-After (segundos o fecha HTTP) → ms; 0 si no hay o no se entiende */
export function retryAfterMs(v, ahora) {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const d = Date.parse(s);
  return Number.isFinite(d) ? Math.max(0, d - ahora) : 0;
}

const ROLES_CODEX = {
  STUDENT: 'ALUM',
  TEACHER: 'PROF',
  ADMINISTRATOR: 'ADMIN',
  CENTRE_MANAGER: 'ADMIN',
  SCHEDULE: 'ADMIN',
  STUDY_PLAN_MANAGER: 'ADMIN',
};

export class ErrorAulario extends Error {
  constructor(motivo, mensaje) {
    super(mensaje);
    this.name = 'ErrorAulario';
    this.motivo = motivo; // 'red' | 'http' | 'formato' | 'centro' | 'credenciales' | 'rol' | 'sesion'
  }
}

// Centros cuyo IDCentro y ladb ya se conocen (de selcentro.php filtrado por el centro, como lo pide la app oficial al
// arrancar con su cookie; comprobado el 16-12-2026). Desde el 12-12-2026 selcentro.php sin filtro responde
// {"error":{"text":SQLSTATE[HY000] [1049] Unknown database 'codexpro_9'}} (la base de datos de otro centro), que no es
// JSON; la app oficial sigue entrando porque guarda el centro en una cookie y no vuelve a pedir la lista. Si la lista
// contesta algo que no sirve, el bot pide solo la ficha del centro conocido (como la app oficial) y, si el Aulario la
// confirma, entra con sus datos conocidos; sin esa confirmación no manda la contraseña. Si la lista contesta bien, manda la lista.
export const CENTROS_CONOCIDOS = Object.freeze([Object.freeze({ Centro: 'Real Conservatorio Superior de Música de Madrid', IDCentro: 20, ladb: 20 })]);

/** ¿Es el RCSMM? (el criterio de siempre al buscarlo en la lista sin centro preferido) */
const esRcsmm = (nombre) => {
  const n = normalizar(nombre);
  return n.includes('real conservatorio superior de musica') || /\brcsmm\b/.test(n);
};

/** El centro conocido que vale para `preferido` (vacío: el RCSMM); null si no hay ninguno. */
export function centroConocido(preferido = '') {
  const pref = normalizar(preferido);
  if (!pref) return CENTROS_CONOCIDOS[0] ?? null;
  return CENTROS_CONOCIDOS.find((c) => normalizar(c.Centro) === pref || String(c.IDCentro) === String(preferido).trim()) ?? null;
}

/** Lo que el cliente usa para entrar, a partir de una fila de selcentro.php (igual que SelCentroController.js:
 *  IDCentro numérico → centro CÓDEX Pro, "CMU"/"X50"). */
function datosDeCentro(c) {
  // eslint-disable-next-line no-restricted-globals
  const codexPro = !isNaN(c.IDCentro);
  return codexPro
    ? { nombre: String(c.Centro), codexPro, tipocentro: 'CMU', centro: 'X50', id: String(c.ladb) }
    : { nombre: String(c.Centro), codexPro, tipocentro: String(c.IDCentro).slice(0, 3), centro: String(c.IDCentro).slice(3), id: String(c.ladb) };
}

/** La lista de centros contestó, pero no sirve: un texto que no es JSON o sin centros. Un error HTTP, un 403/429 o sin
 *  respuesta no cuentan (el Aulario va mal o frena): eso lo resuelven los reintentos y frenos de siempre. */
const listaRota = (e) => e instanceof ErrorAulario && (e.motivo === 'formato' || e.motivo === 'centro');

/** `op` de una petición (intentos, espera): si es una función, se calcula justo cuando sale cada una (en la ventana de la
 *  volea, la espera depende de la hora a la que sale: la ficha sale después de la lista). */
const opAhora = (op) => (typeof op === 'function' ? op() : op);

/** ¿La ficha es la del centro conocido? Su nombre (sin mayúsculas ni tildes) o, si CÓDEX lo retoca, que siga diciendo
 *  que es el RCSMM: «RCSMM», o «Real Conservatorio Superior de Música» y «Madrid» (otro, p. ej. el de Granada, no vale). */
function fichaEs(f, conocido) {
  const n = normalizar(f?.Centro);
  if (n && n === normalizar(conocido.Centro)) return true;
  return esRcsmm(conocido.Centro) && (/\brcsmm\b/.test(n) || (n.includes('real conservatorio superior de musica') && /\bmadrid\b/.test(n)));
}

/** '2026-12-10' → '10/12/2026' (formato del selector de fecha oficial) */
export function aFechaAulario(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** '10-12-2026', '10/12/2026' o '2026-12-10' (con o sin hora detrás) → '2026-12-10' */
export function deFechaAulario(s) {
  const t = String(s ?? '').trim();
  const p2 = (x) => x.padStart(2, '0');
  const r = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[ T]|$)/.exec(t);
  if (r) return `${r[3]}-${p2(r[2])}-${p2(r[1])}`;
  const i = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]|$)/.exec(t);
  return i ? `${i[1]}-${p2(i[2])}-${p2(i[3])}` : null;
}

function parsearJSON(texto, fichero) {
  const t = String(texto ?? '').replace(/^\uFEFF/, '').trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    // PHP a veces antepone avisos al JSON
    const i = t.indexOf('{');
    const j = t.lastIndexOf('}');
    if (i >= 0 && j > i) {
      try {
        return JSON.parse(t.slice(i, j + 1));
      } catch {
        /* sigue */
      }
    }
  }
  throw new ErrorAulario('formato', `Respuesta no válida de ${fichero}`);
}

export class Aulario {
  /** `temporizador(ms)` → { signal, cancelar } (las pruebas lo cambian por uno de tiempo virtual); `ahoraMs` para medir;
   *  `observar(m)` recibe cada respuesta { fichero, accion, t0, t1, status, fecha } (la cabecera Date sirve para saber
   *  la hora del Aulario). */
  constructor({
    base = BASE_AULARIO,
    fetchImpl = globalThis.fetch,
    dormir = (ms) => new Promise((r) => setTimeout(r, ms)),
    centroPreferido = '',
    esperaReservaMs = 90000,
    temporizador = (ms) => ({ signal: AbortSignal.timeout(ms), cancelar() {} }),
    ahoraMs = () => Date.now(),
  } = {}) {
    this.base = base;
    this.esperaReservaMs = esperaReservaMs; // reservar: mejor esperar de más que repetir una reserva que sí entró
    this.fetch = fetchImpl;
    this.dormir = dormir;
    this.centroPreferido = centroPreferido;
    this.temporizador = temporizador;
    this.ahoraMs = ahoraMs;
    this.observar = null;
    this.centro = null;
    this.listaRotaVista = null; // el error de la lista de centros, si en esta pasada ya contestó algo que no sirve
    this.sesion = null;
    this.peticiones = 0;
    this.frenoHasta = 0; // hasta cuándo callarse tras un 403/429
    this.frenos = 0; // frenos seguidos (tras esperar, otro freno: más espera)
    this.frenoDesde = -Infinity;
    // Un 403/429 a una búsqueda solo calla las búsquedas (son informativas; puede ser un límite solo de buscar):
    // las reservas no esperan por él. Si el límite es de todo, la primera reserva rechazada calla todo.
    this.frenoBusqueda = { hasta: 0, frenos: 0, desde: -Infinity };
  }

  /** Hasta cuándo (ms) espera una petición con esa `accion` por un 403/429 anterior. */
  frenadoHasta(accion = '') {
    return Math.max(this.frenoHasta, accion === 'buscarDisponibilidad' ? this.frenoBusqueda.hasta : 0);
  }

  /** `meta` (opcional): se rellena con los tiempos, el estado HTTP y la cabecera Date del último intento. */
  async post(fichero, cuerpo, { intentos = 3, timeoutMs = 20000, meta = null } = {}) {
    let ultimo = null;
    let sinEnviar = true; // ningún intento llegó a salir
    const accion = cuerpo?.accion || '';
    for (let i = 0; i < intentos; i++) {
      // (mientras se espera puede llegar otro freno: se vuelve a mirar)
      for (let k = 0; k < 4; k++) {
        const espera = this.frenadoHasta(accion) - this.ahoraMs();
        if (espera <= 0) break;
        await this.dormir(espera);
      }
      const tmp = this.temporizador(timeoutMs);
      const m = { fichero, accion: cuerpo?.accion || '', t0: this.ahoraMs(), t1: null, status: 0, fecha: null };
      try {
        this.peticiones++;
        const r = await this.fetch(this.base + fichero, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json;charset=utf-8',
            Accept: 'application/json, text/plain, */*',
            'User-Agent': UA,
          },
          body: JSON.stringify(cuerpo),
          // Nunca reenviar el cuerpo (usuario, contraseña) a otra dirección: un 3xx se trata como error
          redirect: 'manual',
          signal: tmp.signal,
        });
        m.t1 = this.ahoraMs();
        m.status = r.status;
        m.fecha = r.headers?.get?.('date') || null;
        if (r.status === 403 || r.status === 429) this.#frenar(r, m.t0, accion === 'buscarDisponibilidad' ? this.frenoBusqueda : null);
        this.#observar(m);
        const texto = await r.text();
        if (!r.ok) {
          const err = new ErrorAulario(r.status >= 500 ? 'red' : 'http', `El Aulario respondió HTTP ${r.status} (${fichero})`);
          err.status = r.status;
          throw err;
        }
        return parsearJSON(texto, fichero);
      } catch (e) {
        ultimo = e;
        m.t1 ??= this.ahoraMs();
        if (e instanceof ErrorAulario || !FALLOS_AL_CONECTAR.has(e?.cause?.code ?? e?.code)) sinEnviar = false;
        const reintentable = !(e instanceof ErrorAulario) || e.motivo === 'red';
        if (!reintentable || i === intentos - 1) break;
        await this.dormir(1000 * (i + 1));
      } finally {
        tmp.cancelar();
        if (meta) Object.assign(meta, m);
      }
    }
    if (ultimo instanceof ErrorAulario) throw ultimo;
    const err = new ErrorAulario('red', `Sin respuesta del Aulario (${fichero}): ${ultimo?.name || 'error'}`);
    if (sinEnviar) err.noEnviada = true;
    throw err;
  }

  /** Un 403/429: silencio antes de la siguiente petición. Solo crece si la petición salió ya sabiendo del freno
   *  anterior (las que iban en camino cuando llegó no cuentan como «otro freno»). */
  #frenar(r, t0, solo = null) {
    const t = this.ahoraMs();
    // `solo`: el freno de las búsquedas (si no, el de todo el cliente)
    const f = solo || { hasta: this.frenoHasta, frenos: this.frenos, desde: this.frenoDesde };
    if (!f.frenos || t - f.desde >= FRENO_SEGUIDOS_MS) {
      f.frenos = 1;
      f.desde = t;
    } else if (t0 >= f.desde) {
      f.frenos++;
      f.desde = t;
    }
    const pide = retryAfterMs(r.headers?.get?.('retry-after'), t);
    const ms = Math.min(FRENO_MAX_MS, Math.max(FRENO_MS[Math.min(f.frenos, FRENO_MS.length) - 1], pide));
    f.hasta = Math.max(f.hasta, t + ms);
    if (!solo) Object.assign(this, { frenoHasta: f.hasta, frenos: f.frenos, frenoDesde: f.desde });
  }

  #observar(m) {
    try {
      this.observar?.({ ...m });
    } catch {
      /* quien observa no puede romper una petición */
    }
  }

  /** Abre `n` conexiones con el servidor del Aulario antes de una apertura (la página pública de la app, la misma que
   *  carga un navegador): así los disparos de la apertura no pierden tiempo en conectar. Nunca lanza. */
  async calentar(n = 1, timeoutMs = 2500) {
    if (this.frenoHasta > this.ahoraMs()) return; // frenando: ni calentar
    const url = new URL('../../', this.base).href; // …/appaulario/
    await Promise.all(
      Array.from({ length: Math.max(0, n) }, async () => {
        const tmp = this.temporizador(timeoutMs);
        const m = { fichero: '', accion: 'calentar', t0: this.ahoraMs(), t1: null, status: 0, fecha: null };
        try {
          this.peticiones++;
          const r = await this.fetch(url, { method: 'GET', headers: { 'User-Agent': UA }, redirect: 'manual', signal: tmp.signal });
          m.t1 = this.ahoraMs();
          m.status = r.status;
          m.fecha = r.headers?.get?.('date') || null;
          this.#observar(m);
          await r.text().catch(() => '');
        } catch {
          /* calentar es opcional */
        } finally {
          tmp.cancelar();
        }
      }),
    );
  }

  /** Localiza el RCSMM (o el centro indicado por nombre exacto o IDCentro). Si la lista de centros contesta algo que no
   *  sirve, lo confirma con su ficha sola (#confirmarConocido) y deja en `centro.conocido` por qué. `op`: como en post(),
   *  o una función que lo da (se calcula al salir cada petición: la lista y, si hace falta, la ficha). */
  async buscarCentro(preferido = this.centroPreferido, op = {}) {
    const conocido = centroConocido(preferido);
    // (si en esta pasada la lista ya contestó algo que no sirve, no se pide otra vez entera: solo la ficha)
    if (this.listaRotaVista && conocido) return this.#confirmarConocido(conocido, this.listaRotaVista, op);
    let lista;
    try {
      const d = await this.post('selcentro.php', {}, opAhora(op));
      lista = Array.isArray(d?.Centros) ? d.Centros : [];
      if (!lista.length) throw new ErrorAulario('centro', 'El Aulario no devolvió la lista de centros');
    } catch (e) {
      if (!conocido || !listaRota(e)) throw e;
      this.listaRotaVista = e;
      // (si mientras tanto otra petición ya lo sacó, p. ej. el relevo de la volea, no hace falta pedir la ficha)
      if (this.centro) return this.centro;
      return this.#confirmarConocido(conocido, e, op);
    }
    const pref = normalizar(preferido);
    let cands;
    if (pref) {
      cands = lista.filter((c) => normalizar(c.Centro) === pref || String(c.IDCentro).trim() === String(preferido).trim());
    } else {
      cands = lista.filter((c) => {
        const n = normalizar(c.Centro);
        return n.includes('real conservatorio superior de musica') || /\brcsmm\b/.test(n);
      });
      if (cands.length > 1) {
        const mad = cands.filter((c) => normalizar(c.Centro).includes('madrid'));
        if (mad.length) cands = mad;
      }
    }
    if (cands.length !== 1) {
      const parecidos = lista
        .map((c) => String(c.Centro ?? ''))
        .filter((n) => normalizar(n).includes('conservatorio') && normalizar(n).includes('madrid'))
        .slice(0, 6);
      throw new ErrorAulario(
        'centro',
        cands.length
          ? `Varios centros encajan (${cands.map((c) => c.Centro).join(' · ')}). Indica el nombre exacto en la variable AULARIO_CENTRO.`
          : `No encuentro el RCSMM en el Aulario.${parecidos.length ? ` Parecidos: ${parecidos.join(' · ')}.` : ''} Indica el nombre exacto en la variable AULARIO_CENTRO.`,
      );
    }
    this.centro = datosDeCentro(cands[0]);
    return this.centro;
  }

  /** Como la app oficial al arrancar con su cookie (su main.js): selcentro.php con {id, tipocentro, centro} devuelve
   *  solo la ficha de ese centro, que no depende de las bases de datos de los demás. Solo si el Aulario confirma que es
   *  el centro conocido se entra (y se manda la contraseña): así, con el Aulario caído, la pasada falla como antes y no
   *  toma su respuesta por una contraseña mala. Sin respuesta, un 5xx o un 403/429 al pedirla: ese error (reintentos y
   *  frenos de siempre); cualquier otra cosa: el de la lista (`errorLista`). */
  async #confirmarConocido(conocido, errorLista, op) {
    const pide = datosDeCentro(conocido);
    let d;
    try {
      d = await this.post('selcentro.php', { id: pide.id, tipocentro: pide.tipocentro, centro: pide.centro }, opAhora(op));
    } catch (e) {
      if (!(e instanceof ErrorAulario)) throw e;
      if (e.motivo !== 'red' && e.status !== 403 && e.status !== 429) throw errorLista;
      // (el mismo error para los reintentos y frenos de siempre, pero diciendo que falla la ficha porque falla la lista: si
      //  no, un 500 de la ficha se leería igual que un 500 de la lista)
      const err = new ErrorAulario(e.motivo, `${e.message} al pedir la ficha del centro ${pide.id} (la lista de centros falla: ${errorLista.message})`);
      if (e.status !== undefined) err.status = e.status;
      if (e.noEnviada) err.noEnviada = true;
      throw err;
    }
    const filas = Array.isArray(d?.Centros) ? d.Centros : [];
    const f = filas.length === 1 && filas[0] && typeof filas[0] === 'object' ? filas[0] : null;
    if (!f || String(f.ladb) !== String(conocido.ladb) || !fichaEs(f, conocido)) throw errorLista;
    // (si otra petición a la vez ya lo sacó de la lista entera, manda la lista)
    if (this.centro && !this.centro.conocido) return this.centro;
    // Se entra con los datos conocidos, los que se pidieron (como la app oficial con los de su cookie: de la ficha solo
    // usa el nombre); no con el IDCentro de la ficha, que no se ha comprobado
    this.centro = { ...datosDeCentro({ ...conocido, Centro: f.Centro }), conocido: errorLista.message };
    return this.centro;
  }

  /** `op` (opcional): intentos y espera por petición, como en post() (o una función que los da, como en buscarCentro). */
  async login(usuario, contrasena, op = {}) {
    if (!this.centro) await this.buscarCentro(undefined, op);
    const { id, tipocentro, centro, codexPro } = this.centro;
    const d = await this.post('login.php', { id, usuario, contrasena, tipocentro, centro }, opAhora(op));
    if (!d || d.Clave === undefined || d.Clave === null || d.Clave === '' || d.Clave === 0) {
      throw new ErrorAulario('credenciales', 'El Aulario no acepta ese usuario y contraseña');
    }
    const tipousuario = codexPro ? ROLES_CODEX[d.ROL] : d.ROL;
    if (!tipousuario) throw new ErrorAulario('rol', `Tipo de cuenta no reconocido (${limpiarTexto(d.ROL, 30) || 'vacío'})`);
    if (tipousuario === 'ADMIN') throw new ErrorAulario('rol', 'Es una cuenta de administración; usa una cuenta de alumno/a o profesor/a');
    const clave = `${d.Clave}`;
    const pass = `${d.Pass}`; // la app oficial concatena tal cual (incluso "undefined")
    this.sesion = {
      clave,
      pass,
      tipousuario,
      alldata: `${tipocentro}_${centro}_${id}_${tipousuario}_${clave}_${pass}`,
    };
    return this.sesion;
  }

  #alldata() {
    if (!this.sesion) throw new ErrorAulario('sesion', 'No hay sesión en el Aulario');
    return this.sesion.alldata;
  }

  async cargarConfig(op = undefined) {
    const d = await this.post('addpre.php', { alldata: this.#alldata(), idioma: IDIOMA }, op);
    if (!d || typeof d !== 'object') throw new ErrorAulario('sesion', 'El Aulario no devolvió tu configuración');
    const cfg = Array.isArray(d.Aulas_ConfigGeneral) ? d.Aulas_ConfigGeneral[0] : d.Aulas_ConfigGeneral;
    const usuario = Array.isArray(d.Usuarios) ? d.Usuarios[0] : null;
    if (!cfg || typeof cfg !== 'object') throw new ErrorAulario('sesion', 'El Aulario no devolvió las normas de reserva');
    const servicios = (Array.isArray(d.Aulas_Servicios) ? d.Aulas_Servicios : [])
      .map((s) => ({ codigo: String(s?.Codigo_AulaServicios ?? ''), nombre: limpiarTexto(s?.Descripcion, 80) }))
      .filter((s) => s.codigo && s.nombre);
    return { cfg, usuario: usuario || {}, servicios, aviso: limpiarTexto(d.avisoEstado, 600) };
  }

  async textos(op = undefined) {
    if (!this.centro) await this.buscarCentro();
    const { id, tipocentro, centro } = this.centro;
    const d = await this.post('IdiomasTextos.php', { id, idioma: IDIOMA, tipocentro, centro }, op);
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  }

  /** `op`: intentos y tiempo de espera (en la ráfaga de apertura, uno largo en vez de tres cortos). */
  async buscar(fecha, desde, hasta, formu = {}, op = undefined) {
    const d = await this.post(
      'addpre.php',
      {
        accion: 'buscarDisponibilidad',
        alldata: this.#alldata(),
        datetimepicker1: aFechaAulario(fecha),
        datetimepicker2: desde,
        datetimepicker3: hasta,
        formu,
        idioma: IDIOMA,
      },
      op,
    );
    return {
      aulas: Array.isArray(d?.Aulas_Disponibles) ? d.Aulas_Disponibles : [],
      aviso: limpiarTexto(d?.avisoEstado, 600),
    };
  }

  /** Una sola petición (sin reintentos: reservar no es idempotente). `sinTope`: espera `esperaMs` aunque pase del
   *  máximo normal (en la apertura, como un navegador: cortar no deshace nada en el servidor, solo pierde la respuesta).
   *  Toda respuesta trae `aviso` (el texto del Aulario, '' si no hay). */
  async reservar({ fecha, desde, hasta, codigoAula, contrasena, detalle = 'Estudio', observaciones = '', formu = {}, esperaMs = this.esperaReservaMs, sinTope = false, meta = null }) {
    const d = await this.post(
      'addpre.php',
      {
        accion: 'reservarDisponibilidad',
        alldata: this.#alldata(),
        datetimepicker1: aFechaAulario(fecha),
        datetimepicker2: desde,
        datetimepicker3: hasta,
        formu,
        reservar_ReservaDetalle: detalle,
        reservar_Observaciones: observaciones,
        contrasena,
        formuReservar: {},
        Codigo_Aula: codigoAula,
        idioma: IDIOMA,
      },
      { intentos: 1, timeoutMs: sinTope ? esperaMs : Math.min(esperaMs ?? this.esperaReservaMs, this.esperaReservaMs), meta },
    );
    const aviso = limpiarTexto(d?.avisoEstado, 600);
    if (!d || d.PasswordOK == null) return { ok: false, motivo: 'respuesta', mensaje: aviso || 'El Aulario no confirmó la reserva', aviso };
    if (`${d.PasswordOK.Clave}` !== this.sesion.clave) return { ok: false, motivo: 'contrasena', mensaje: 'El Aulario rechazó la contraseña', aviso };
    if (d.sigue_disponible == null) return { ok: false, motivo: 'respuesta', mensaje: aviso || 'El Aulario no confirmó la reserva', aviso };
    if (!d.sigue_disponible) return { ok: false, motivo: 'ocupada', mensaje: aviso || 'La cabina ya no estaba libre', aviso };
    return { ok: true, mensaje: aviso, aviso };
  }

  /** Reservas futuras. Lanza ErrorAulario('formato') si la respuesta no parece la de siempre:
   *  una lista vacía por un fallo no debe tomarse como «no tienes reservas». */
  async misReservas(op = undefined) {
    const d = await this.post('gestionpre.php', { alldata: this.#alldata() }, op);
    // La app oficial lee siempre Usuarios[0]; sin eso la respuesta no es fiable (sesión caducada, error…)
    if (!d || typeof d !== 'object' || !Array.isArray(d.Usuarios)) throw new ErrorAulario('formato', 'El Aulario no devolvió tu lista de reservas');
    const bruta = d.ReservasManualesFuturas;
    if (bruta != null && !Array.isArray(bruta)) throw new ErrorAulario('formato', 'El Aulario devolvió tu lista de reservas en un formato raro');
    const lista = bruta || [];
    // Sin reservas, el servidor devuelve null o una fila vacía sin "Aula" (gestionPreController.js)
    const filas = lista
      .filter((r) => r && typeof r === 'object' && r.Aula !== undefined && r.ID_Aulas_Reservas != null)
      .map((r) => ({
        id: String(r.ID_Aulas_Reservas),
        fecha: deFechaAulario(r.Fecha),
        desde: normHora(r.Hora_Inicio),
        hasta: normHora(r.Hora_Fin),
        aula: limpiarTexto(r.Descripcion, 120),
        codigo: r.Aula != null && r.Aula !== '' ? limpiarTexto(String(r.Aula), 40) : '',
        detalle: limpiarTexto(r.ReservaDetalle, 120),
      }));
    // Una reserva que no se entiende no puede tirarse sin más: el bot creería que no la tienes y podría repetirla
    if (filas.some((r) => !r.fecha || !r.desde || !r.hasta)) throw new ErrorAulario('formato', 'El Aulario devolvió tu lista de reservas con fechas u horas que no entiendo');
    return filas;
  }

  async anular(id, contrasena, op = {}) {
    const d = await this.post('gestionpre.php', { accion: 'borrarDisponibilidad', alldata: this.#alldata(), AR_ID: String(id), contrasena }, { ...op, intentos: 1 });
    if (!d || d.PasswordOK == null) return { ok: false, motivo: 'respuesta', mensaje: 'El Aulario no confirmó la anulación' };
    if (`${d.PasswordOK.Clave}` !== this.sesion.clave) return { ok: false, motivo: 'contrasena', mensaje: 'El Aulario rechazó la contraseña' };
    return { ok: true };
  }
}
