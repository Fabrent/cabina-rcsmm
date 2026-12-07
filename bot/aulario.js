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
  constructor({ base = BASE_AULARIO, fetchImpl = globalThis.fetch, dormir = (ms) => new Promise((r) => setTimeout(r, ms)), centroPreferido = '', esperaReservaMs = 90000 } = {}) {
    this.base = base;
    this.esperaReservaMs = esperaReservaMs; // reservar: mejor esperar de más que repetir una reserva que sí entró
    this.fetch = fetchImpl;
    this.dormir = dormir;
    this.centroPreferido = centroPreferido;
    this.centro = null;
    this.sesion = null;
    this.peticiones = 0;
  }

  async post(fichero, cuerpo, { intentos = 3, timeoutMs = 20000 } = {}) {
    let ultimo = null;
    let sinEnviar = true; // ningún intento llegó a salir
    for (let i = 0; i < intentos; i++) {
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
          signal: AbortSignal.timeout(timeoutMs),
        });
        const texto = await r.text();
        if (!r.ok) throw new ErrorAulario(r.status >= 500 ? 'red' : 'http', `El Aulario respondió HTTP ${r.status} (${fichero})`);
        return parsearJSON(texto, fichero);
      } catch (e) {
        ultimo = e;
        if (e instanceof ErrorAulario || !FALLOS_AL_CONECTAR.has(e?.cause?.code ?? e?.code)) sinEnviar = false;
        const reintentable = !(e instanceof ErrorAulario) || e.motivo === 'red';
        if (!reintentable || i === intentos - 1) break;
        await this.dormir(1000 * (i + 1));
      }
    }
    if (ultimo instanceof ErrorAulario) throw ultimo;
    const err = new ErrorAulario('red', `Sin respuesta del Aulario (${fichero}): ${ultimo?.name || 'error'}`);
    if (sinEnviar) err.noEnviada = true;
    throw err;
  }

  /** Localiza el RCSMM (o el centro indicado por nombre exacto o IDCentro). */
  async buscarCentro(preferido = this.centroPreferido) {
    const d = await this.post('selcentro.php', {});
    const lista = Array.isArray(d?.Centros) ? d.Centros : [];
    if (!lista.length) throw new ErrorAulario('centro', 'El Aulario no devolvió la lista de centros');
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
    const c = cands[0];
    // Igual que SelCentroController.js: IDCentro numérico → centro CÓDEX Pro ("CMU"/"X50").
    // eslint-disable-next-line no-restricted-globals
    const codexPro = !isNaN(c.IDCentro);
    this.centro = codexPro
      ? { nombre: String(c.Centro), codexPro, tipocentro: 'CMU', centro: 'X50', id: String(c.ladb) }
      : { nombre: String(c.Centro), codexPro, tipocentro: String(c.IDCentro).slice(0, 3), centro: String(c.IDCentro).slice(3), id: String(c.ladb) };
    return this.centro;
  }

  async login(usuario, contrasena) {
    if (!this.centro) await this.buscarCentro();
    const { id, tipocentro, centro, codexPro } = this.centro;
    const d = await this.post('login.php', { id, usuario, contrasena, tipocentro, centro });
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

  async cargarConfig() {
    const d = await this.post('addpre.php', { alldata: this.#alldata(), idioma: IDIOMA });
    if (!d || typeof d !== 'object') throw new ErrorAulario('sesion', 'El Aulario no devolvió tu configuración');
    const cfg = Array.isArray(d.Aulas_ConfigGeneral) ? d.Aulas_ConfigGeneral[0] : d.Aulas_ConfigGeneral;
    const usuario = Array.isArray(d.Usuarios) ? d.Usuarios[0] : null;
    if (!cfg || typeof cfg !== 'object') throw new ErrorAulario('sesion', 'El Aulario no devolvió las normas de reserva');
    const servicios = (Array.isArray(d.Aulas_Servicios) ? d.Aulas_Servicios : [])
      .map((s) => ({ codigo: String(s?.Codigo_AulaServicios ?? ''), nombre: limpiarTexto(s?.Descripcion, 80) }))
      .filter((s) => s.codigo && s.nombre);
    return { cfg, usuario: usuario || {}, servicios, aviso: limpiarTexto(d.avisoEstado, 600) };
  }

  async textos() {
    if (!this.centro) await this.buscarCentro();
    const { id, tipocentro, centro } = this.centro;
    const d = await this.post('IdiomasTextos.php', { id, idioma: IDIOMA, tipocentro, centro });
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

  /** Una sola petición (sin reintentos: reservar no es idempotente). */
  async reservar({ fecha, desde, hasta, codigoAula, contrasena, detalle = 'Estudio', observaciones = '', formu = {}, esperaMs = this.esperaReservaMs }) {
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
      { intentos: 1, timeoutMs: Math.min(esperaMs ?? this.esperaReservaMs, this.esperaReservaMs) },
    );
    const aviso = limpiarTexto(d?.avisoEstado, 600);
    if (!d || d.PasswordOK == null) return { ok: false, motivo: 'respuesta', mensaje: aviso || 'El Aulario no confirmó la reserva' };
    if (`${d.PasswordOK.Clave}` !== this.sesion.clave) return { ok: false, motivo: 'contrasena', mensaje: 'El Aulario rechazó la contraseña' };
    if (d.sigue_disponible == null) return { ok: false, motivo: 'respuesta', mensaje: aviso || 'El Aulario no confirmó la reserva' };
    if (!d.sigue_disponible) return { ok: false, motivo: 'ocupada', mensaje: aviso || 'La cabina ya no estaba libre' };
    return { ok: true, mensaje: aviso };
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
