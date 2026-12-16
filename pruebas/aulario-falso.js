// Aulario de mentira para las pruebas: imita las respuestas JSON del de CÓDEX
// (mismos campos que leen sus js/*.js). Escucha solo en 127.0.0.1 y en un puerto libre.
import { createServer } from 'node:http';
import * as P from '../lib/plan.js';

export const AULAS = [
  { codigo: '101', nombre: 'Cabina 1', servicios: 'Piano vertical' },
  { codigo: '102', nombre: 'Cabina 2', servicios: 'Piano vertical' },
  { codigo: '103', nombre: 'Cabina 3', servicios: 'Piano de cola' },
  { codigo: '201', nombre: 'Aula 20', servicios: 'Piano vertical, Atril' },
];

const aIso = (s) => {
  const r = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  return r ? `${r[3]}-${r[2]}-${r[1]}` : null;
};
const aGuiones = (iso) => iso.split('-').reverse().join('-');

export async function aularioFalso({
  ahora,
  diasVista = 7,
  diasVistaReal = diasVista,
  diasVistaNL = 0, // normas aparte para días no lectivos (el falso abre todos los días según diasVistaReal)
  horasVista = 0,
  adelantoMin = 0, // el plazo se abre estos minutos antes de las 00:00 (RCSMM: 120, a las 22:00 de la víspera)
  avisoNoAbierto = 'Todavía no se puede reservar con tanta antelación',
  usuario = 'lucia',
  contrasena = 'buena',
  reservas = [],
  sinServidor = false, // sin HTTP: solo `procesar` (la red virtual de las pruebas de la volea lo llama en tiempo virtual)
  maxNumero = 2, // máximo de reservas por día que dicen sus normas (MaximoNumeroReservaAlumnos)
  ladb = 20, // la base de datos del RCSMM en este Aulario (como en el real: CENTROS_CONOCIDOS de bot/aulario.js)
} = {}) {
  const SESION = `CMU_X50_${ladb}_ALUM_4242_xyz`;
  const st = {
    llamadas: {},
    busquedas: [], // { fecha, cuando }
    reservas: reservas.map((r) => ({ propia: true, ...r })),
    robar: new Set(), // aulas que «otra persona» coge justo antes
    siguienteId: 9000,
    // Fallos a la carta
    // Por cada reserva, en orden: 'commit-502' | 'commit-colgar' | 'commit-raro' | 'ok-sin-lista'
    // | 'commit-tardio' (responde 502 y la guarda justo después de la siguiente lectura de la lista)
    // | 'tardio-aun-no' (igual, pero responde sin sigue_disponible y con un texto que parece «aún no se puede»)
    fallosReserva: [],
    avisoReserva: '', // texto que acompaña a un «no» al reservar (p. ej. el máximo de reservas)
    formatoFecha: 'guiones', // fechas en la lista de reservas: 'guiones' (dd-mm-aaaa, como el real), 'iso' o 'raro'
    tardia: null,
    listaRotaEn: new Set(), // números de llamada (1, 2…) a la lista de reservas que responden sin «Usuarios»
    llamadasLista: 0,
    avisoBusqueda: '', // aviso que acompaña a la búsqueda aunque haya cabinas
    anularRoto: false, // borrarDisponibilidad responde HTTP 500
    listaCaida: false, // la lista de reservas responde HTTP 500
    ajenasProgramadas: [], // { cuando (ISO), aula, fecha, desde, hasta }: otra persona la reserva a esa hora si sigue libre
    caidoHasta: null, // ISO: hasta entonces la búsqueda responde HTTP 502 (Aulario saturado al abrir)
    maxReservas: 0, // con tantas reservas tuyas, reservar dice «máximo de reservas» (0 = sin máximo)
    // Para la volea (todo apagado por defecto):
    antesDeAbrir: 'no', // reservar un día aún no abierto: 'no' (sin más), 'aviso' (con el texto de avisoNoAbierto) o 'acepta'
    textoOcupada: '', // texto que acompaña a un «no» por cabina ocupada
    maxDia: 0, // con tantas reservas tuyas ese día, «máximo de reservas por día» (0 = sin máximo)
    duplicarProximas: 0, // las siguientes N reservas de una cabina que ya es tuya a esa hora entran otra vez (carrera)
    restringidas: new Map(), // código de cabina → texto: esa cabina no se puede reservar
    registro: [], // { cuando, accion, aula, r }: lo que el Aulario atendió, con su hora
    retrasoAperturaMs: 0, // el plazo se abre esto después de su hora (con su reloj en hora)
    contrasenaReserva: null, // si no es null, la contraseña que acepta al reservar (otra que la del login)
    // La lista de centros (selcentro.php sin filtro): 'bien' | 'sql' (el texto del real desde el 12-12-2026, que no es
    // JSON) | 'error-json' (el mismo error, ya en JSON) | 'vacia' | 'sin-rcsmm' | 'http500' | 'http404' | 'http403' | 'colgar'
    listaCentros: 'bien',
    // La ficha de un centro (selcentro.php filtrado con {id, tipocentro, centro}): 'bien' o uno de los modos de arriba
    // (u 'otro': la ficha de otro centro)
    centroFiltrado: 'bien',
    filtradas: 0, // cuántas veces se pidió la ficha de un centro
  };
  const contar = (k) => (st.llamadas[k] = (st.llamadas[k] || 0) + 1);
  const abierto = (iso, desde = '00:00') =>
    horasVista > 0
      ? P.instanteMadrid(iso, desde).getTime() - horasVista * 3600e3 <= ahora().getTime()
      : iso <= P.sumarDias(P.fechaMadrid(new Date(ahora().getTime() - (st.retrasoAperturaMs || 0) + adelantoMin * 60000)), diasVistaReal);
  const libre = (codigo, fecha, desde, hasta) =>
    !st.reservas.some((r) => r.aula === codigo && r.fecha === fecha && P.aMin(r.desde) < P.aMin(hasta) && P.aMin(r.hasta) > P.aMin(desde));

  const ajenasALaHora = () => {
    const t = ahora().getTime();
    for (const a of st.ajenasProgramadas.filter((x) => Date.parse(x.cuando) <= t)) {
      st.ajenasProgramadas.splice(st.ajenasProgramadas.indexOf(a), 1);
      if (libre(a.aula, a.fecha, a.desde, a.hasta)) st.reservas.push({ propia: false, id: String(st.siguienteId++), aula: a.aula, fecha: a.fecha, desde: a.desde, hasta: a.hasta });
    }
  };

  const apuntar = (accion, aula, r) => st.registro.push({ cuando: ahora().toISOString(), accion, aula, r });
  const responder = (d) => {
    ajenasALaHora();
    if (d.fichero === '__ajena') {
      // Otra persona (u otro bot) reserva esa cabina si ya se puede y está libre
      // (`propia`: la hace ella a mano desde la app oficial)
      const ok = abierto(d.fecha, d.desde) && libre(d.aula, d.fecha, d.desde, d.hasta);
      if (ok) st.reservas.push({ propia: !!d.propia, id: String(st.siguienteId++), aula: d.aula, fecha: d.fecha, desde: d.desde, hasta: d.hasta });
      apuntar(d.propia ? 'a_mano' : 'ajena', d.aula, ok ? 'ok' : 'no');
      return { ok };
    }
    if (d.fichero === 'selcentro.php') {
      const getafe = { Centro: 'Conservatorio Profesional de Música de Getafe', IDCentro: '28111', ladb: '9' };
      const rcsmm = { Centro: 'Real Conservatorio Superior de Música de Madrid', IDCentro: ladb, ladb }; // (números, como el real)
      const SQL = `{"error":{"text":SQLSTATE[HY000] [1049] Unknown database 'codexpro_9'}}`;
      const modos = {
        sql: { __texto: SQL },
        'error-json': { error: { text: "SQLSTATE[HY000] [1049] Unknown database 'codexpro_9'" } },
        vacia: { Centros: [] },
        'sin-rcsmm': { Centros: [getafe] },
        otro: { Centros: [getafe] },
        http500: { __http: 500 },
        http404: { __http: 404 },
        http403: { __http: 403 },
        colgar: { __colgar: true },
      };
      if (d.id !== undefined) {
        // Filtrada (como la app oficial al arrancar con su cookie): solo la ficha de ese centro. Como el real (16-12-2026):
        // la del RCSMM, el error de la base de datos para el 9 y HTTP 500 para un id que no existe
        st.filtradas++;
        if (modos[st.centroFiltrado]) return modos[st.centroFiltrado];
        if (String(d.id) === String(ladb) && d.tipocentro === 'CMU' && d.centro === 'X50') return { Centros: [rcsmm] };
        return String(d.id) === '9' ? { __texto: SQL } : { __http: 500 };
      }
      return modos[st.listaCentros] || { Centros: [getafe, rcsmm] };
    }
    if (d.fichero === 'login.php') {
      if (d.id !== String(ladb) || d.tipocentro !== 'CMU' || d.centro !== 'X50') return { error: 'centro' };
      if (d.usuario !== usuario || d.contrasena !== contrasena) return { Clave: '' };
      return { Clave: 4242, Pass: 'xyz', ROL: 'STUDENT' };
    }
    if (d.fichero === 'IdiomasTextos.php') return { Texto51: 'minutos', Texto52: 'Antelación', Texto53: 'días' };
    if (d.alldata !== SESION) return {};
    if (d.fichero === 'addpre.php' && !d.accion) {
      return {
        Aulas_ConfigGeneral: [
          {
            DiasVistaReservaAlumnos: horasVista > 0 ? 0 : diasVista,
            HorasVistaReservaAlumnos: horasVista,
            MaximoTiempoReservaAlumnos: 240,
            MaximoNumeroReservaAlumnos: maxNumero,
            BloqueadoReservaAlumnos: 0,
            BloqueadoHoyReservaAlumnos: 0,
            ConfiguracionIndepentienteNoLectivos: diasVistaNL ? 1 : 0,
            DiasVistaReservaAlumnosNL: diasVistaNL,
            TextoAPPAlumnos: '<p>Normas: usa la cabina &amp; cuídala</p>',
          },
        ],
        Usuarios: [{ NombreCompleto: 'GARCÍA LÓPEZ, LUCÍA' }],
        Aulas_Servicios: [{ Codigo_AulaServicios: 'P', Descripcion: 'Piano' }],
      };
    }
    if (d.fichero === 'addpre.php' && d.accion === 'buscarDisponibilidad') {
      const fecha = aIso(d.datetimepicker1);
      if (st.caidoHasta && ahora().getTime() < Date.parse(st.caidoHasta)) return { __http: 502 };
      st.busquedas.push({ fecha, cuando: ahora().toISOString() });
      if (!fecha || !abierto(fecha, d.datetimepicker2)) return { Aulas_Disponibles: [], avisoEstado: avisoNoAbierto };
      const filas = [];
      for (const a of AULAS) {
        const base = { Aula: a.codigo, AulaDes: a.nombre, Servicios: a.servicios, AulaInfo: '' };
        const ocupadas = st.reservas.filter((r) => r.aula === a.codigo && r.fecha === fecha);
        if (!ocupadas.length) filas.push(base);
        for (const r of ocupadas) filas.push({ ...base, Hora_Inicio: `${r.desde}:00`, Hora_Fin: `${r.hasta}:00` });
      }
      return { Aulas_Disponibles: filas, ...(st.avisoBusqueda ? { avisoEstado: st.avisoBusqueda } : {}) };
    }
    if (d.fichero === 'addpre.php' && d.accion === 'reservarDisponibilidad') {
      if (d.contrasena !== (st.contrasenaReserva ?? contrasena)) return { PasswordOK: { Clave: 0 } };
      const fecha = aIso(d.datetimepicker1);
      const [desde, hasta] = [d.datetimepicker2, d.datetimepicker3];
      if (st.fallosReserva[0] === 'rechazo-502') {
        // Un proxy saturado la rechaza sin pasarla al Aulario
        st.fallosReserva.shift();
        apuntar('reservar', d.Codigo_Aula, 'rechazo-502');
        return { __http: 502 };
      }
      if (st.robar.delete(d.Codigo_Aula)) st.reservas.push({ propia: false, id: String(st.siguienteId++), aula: d.Codigo_Aula, fecha, desde, hasta });
      const no = (r, texto = '') => {
        apuntar('reservar', d.Codigo_Aula, r);
        return { PasswordOK: { Clave: 4242 }, sigue_disponible: false, ...(texto ? { avisoEstado: texto } : {}) };
      };
      if (st.avisoReserva) return no('aviso', st.avisoReserva);
      if (st.maxReservas && st.reservas.filter((r) => r.propia).length >= st.maxReservas) return no('limite', 'Ha superado el número máximo de reservas');
      if (st.restringidas.has(d.Codigo_Aula)) return no('restringida', st.restringidas.get(d.Codigo_Aula));
      if (!abierto(fecha, desde) && st.antesDeAbrir !== 'acepta') return no('aun_no', st.antesDeAbrir === 'aviso' ? avisoNoAbierto : '');
      if (st.maxDia && st.reservas.filter((r) => r.propia && r.fecha === fecha).length >= st.maxDia) return no('limite', 'Ha superado el número máximo de reservas por día');
      const mia = st.reservas.find((r) => r.propia && r.aula === d.Codigo_Aula && r.fecha === fecha && r.desde === desde && r.hasta === hasta);
      const carrera = mia && st.duplicarProximas > 0;
      if (carrera) st.duplicarProximas--;
      if (!carrera && !libre(d.Codigo_Aula, fecha, desde, hasta)) return no('ocupada', st.textoOcupada);
      apuntar('reservar', d.Codigo_Aula, carrera ? 'ok-duplicada' : 'ok');
      const fallo = st.fallosReserva.shift();
      if (fallo === 'ok-sin-lista') return { PasswordOK: { Clave: 4242 }, sigue_disponible: true }; // dice que sí pero no la guarda
      if (fallo === 'commit-tardio' || fallo === 'tardio-aun-no') {
        st.tardia = { propia: true, id: String(st.siguienteId++), aula: d.Codigo_Aula, fecha, desde, hasta, detalle: d.reservar_ReservaDetalle };
        return fallo === 'commit-tardio' ? { __http: 502 } : { PasswordOK: { Clave: 4242 }, avisoEstado: 'Reserva registrada. Aún no está confirmada por conserjería' };
      }
      st.reservas.push({ propia: true, id: String(st.siguienteId++), aula: d.Codigo_Aula, fecha, desde, hasta, detalle: d.reservar_ReservaDetalle });
      if (fallo === 'commit-502') return { __http: 502 }; // la guarda, pero el proxy responde con error
      if (fallo === 'commit-colgar') return { __colgar: true }; // la guarda y no responde nunca
      if (fallo === 'commit-raro') return {}; // la guarda y responde algo sin sentido
      return { PasswordOK: { Clave: 4242 }, sigue_disponible: true };
    }
    if (d.fichero === 'gestionpre.php' && !d.accion) {
      const salida = listaReservas();
      if (st.tardia) st.reservas.push(st.tardia); // la reserva «tardía» entra justo después de esta lectura
      st.tardia = null;
      return salida;
    }
    if (d.fichero === 'gestionpre.php' && d.accion === 'borrarDisponibilidad') {
      if (st.anularRoto) return { __http: 500 };
      if (d.contrasena !== contrasena) return { PasswordOK: { Clave: 0 } };
      st.reservas = st.reservas.filter((r) => !(r.propia && r.id === String(d.AR_ID)));
      return { PasswordOK: { Clave: 4242 } };
    }
    return {};
  };

  const listaReservas = () => {
    if (st.listaCaida) return { __http: 500 };
    if (st.listaRotaEn.has(++st.llamadasLista)) return { ReservasManualesFuturas: [{}] }; // sin «Usuarios»: respuesta no fiable
    const mias = st.reservas.filter((r) => r.propia);
    const usuarios = [{ NombreCompleto: 'GARCÍA LÓPEZ, LUCÍA' }];
    if (!mias.length) return { Usuarios: usuarios, ReservasManualesFuturas: [{}] };
    return {
      Usuarios: usuarios,
      ReservasManualesFuturas: mias.map((r) => ({
        ID_Aulas_Reservas: Number(r.id),
        Aula: r.aula,
        Descripcion: AULAS.find((a) => a.codigo === r.aula)?.nombre || r.aula,
        Fecha: st.formatoFecha === 'iso' ? r.fecha : st.formatoFecha === 'raro' ? `${+r.fecha.slice(8)} dic ${r.fecha.slice(0, 4)}` : aGuiones(r.fecha),
        Hora_Inicio: `${r.desde}:00`,
        Hora_Fin: `${r.hasta}:00`,
        ReservaDetalle: r.detalle || 'Estudio',
      })),
    };
  };

  const procesar = (fichero, datos) => {
    contar(datos.accion ? `${fichero}:${datos.accion}` : fichero);
    return responder({ ...datos, fichero });
  };
  if (sinServidor) return { st, procesar, base: 'http://aulario.virtual/appaulario/app/model/', cerrar: async () => {} };

  const servidor = createServer(async (req, res) => {
    let cuerpo = '';
    for await (const trozo of req) cuerpo += trozo;
    const fichero = new URL(req.url, 'http://127.0.0.1').pathname.replace(/^\//, '');
    let datos = {};
    try {
      datos = cuerpo ? JSON.parse(cuerpo) : {};
    } catch {
      res.writeHead(400).end();
      return;
    }
    contar(datos.accion ? `${fichero}:${datos.accion}` : fichero);
    const salida = responder({ ...datos, fichero });
    if (salida?.__colgar) return; // no contesta: el cliente tiene que rendirse por tiempo
    if (salida?.__http) {
      res.writeHead(salida.__http, { 'Content-Type': 'text/html' }).end('<html>Bad gateway</html>');
      return;
    }
    if (salida?.__texto != null) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8' }).end(salida.__texto); // un texto tal cual (no JSON)
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8' }); // como el PHP real
    res.end(`\uFEFF${JSON.stringify(salida)}`);
  });
  await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
  const { port } = servidor.address();
  const cerrar = () =>
    new Promise((ok) => {
      servidor.close(ok);
      servidor.closeAllConnections();
    });
  return { st, base: `http://127.0.0.1:${port}/`, cerrar, procesar };
}
