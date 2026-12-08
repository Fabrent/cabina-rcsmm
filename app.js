// Cabina RCSMM — app del móvil. Sin dependencias ni servidor propio:
// guarda los días pedidos en el repositorio privado («espacio») de cada persona en GitHub
// y un bot de GitHub Actions hace las reservas en el Aulario de CÓDEX.
// Todo lo que viene de fuera se pinta con textContent (nunca innerHTML).

import { ErrorGitHub, Espacio, RE_OWNER, RE_REPO, RE_TOKEN } from './github.js';
import * as P from './lib/plan.js';

const VERSION = '1.0.0';
const ALMACEN = 'cabina-rcsmm:v1';
const RUTAS = {
  perfil: 'datos/perfil.json',
  solicitudes: 'datos/solicitudes.json',
  estado: 'datos/estado.json',
  bot: '.github/workflows/reservar.yml',
};
const SONDEO_MS = 6000;
const SONDEO_MAX_MS = 4 * 60000;
const APERTURA_EN_CURSO_MS = 5 * 60000; // tras una apertura, lo que tarda la pasada que la atiende en guardar su estado
const HORARIO_CENTRO = 'Horario del centro (web del RCSMM): lunes a viernes 9:00–21:30 · sábados y domingos 10:00–20:00.';
const MAX_CABINAS = 3;

if (window.top !== window.self) {
  // No se deja meter en un marco de otra web
  document.body.textContent = '';
  throw new Error('Cabina RCSMM no funciona dentro de un marco');
}

// ---------------------------------------------------------------- estado

const st = {
  espacios: [],
  actual: null,
  cx: null,
  perfil: null,
  doc: null,
  estado: null,
  secretos: null,
  horasBot: null,
  ejec: null,
  cargando: false,
  error: '',
  vista: 'reservar',
  subvista: null, // 'conectar' | 'credenciales'
  hoja: false, // selector de persona
  sel: null,
  mes: null,
  trabajos: 0, // guardados en curso (contador: pueden anidarse)
  conectando: false,
  verAnteriores: false,
  sondeo: null,
  sondeoCuenta: false, // el sondeo en marcha es el de «Guardar y comprobar» (solo ese tiene la pantalla de la cuenta)
  formConectar: null,
  formCred: null,
  esperandoCred: null,
  falloCredAvisado: null, // la comprobación de «Guardar y comprobar» cuyo fallo ya se dijo (se sigue esperando su respuesta)
  ejecVistas: null, // { marca, ids }: las ejecuciones de GitHub que ya había al pedir esa comprobación (no son suyas)
  secretosSinPedir: null, // perfil.comprobar al guardar unos secretos de la cuenta sin llegar a pedir su comprobación
  secretosFecha: null, // la fecha de GitHub (updated_at) de los dos secretos de la cuenta, de la última vez que se leyeron
  saltarCred: false,
  faltaPermisoVariables: false,
  sincronizando: null, // la sincronización de HORAS_BOT en marcha (van una detrás de otra)
  instalar: null,
};

const ahora = () => new Date();
const ocupado = () => st.trabajos > 0;
const dos = (n) => String(n).padStart(2, '0');
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const espacioActual = () => st.espacios.find((e) => e.id === st.actual) || null;
const validoEspacio = (e) => !!e && RE_OWNER.test(e.owner) && RE_REPO.test(e.repo) && RE_TOKEN.test(e.token);

function nuevaSeleccion() {
  return { dias: new Set(), desde: '16:00', hasta: '18:00', cabinas: [], alternativa: 'parecida', filtro: '', horasAplicadas: false, cabinasAplicadas: false };
}
st.sel = nuevaSeleccion();

function cargarAlmacen() {
  try {
    const d = JSON.parse(localStorage.getItem(ALMACEN) || '{}');
    st.espacios = (Array.isArray(d.espacios) ? d.espacios : [])
      .filter(validoEspacio)
      .map((e) => ({ id: `${e.owner}/${e.repo}`.toLowerCase(), owner: e.owner, repo: e.repo, token: e.token, nombre: String(e.nombre || '').slice(0, 40), prefs: e.prefs || null }));
    st.actual = st.espacios.some((e) => e.id === d.actual) ? d.actual : st.espacios[0]?.id || null;
  } catch {
    st.espacios = [];
    st.actual = null;
  }
}

function guardarAlmacen() {
  localStorage.setItem(ALMACEN, JSON.stringify({ espacios: st.espacios, actual: st.actual }));
}

// ---------------------------------------------------------------- enlace de acceso

function crearEnlace(e) {
  const json = JSON.stringify({ v: 1, o: e.owner, r: e.repo, t: e.token, n: nombreEspacio(e) });
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${location.origin}${location.pathname}#acceso=${b64}`;
}

function leerEnlace(texto) {
  const t = String(texto || '').trim();
  const m = /[#&]acceso=([A-Za-z0-9_-]+)/.exec(t) || /^([A-Za-z0-9_-]{60,})$/.exec(t);
  if (!m) return null;
  try {
    const bin = atob(m[1].replace(/-/g, '+').replace(/_/g, '/'));
    const d = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    if (!d || d.v !== 1) return null;
    const e = { owner: String(d.o || ''), repo: String(d.r || ''), token: String(d.t || ''), nombre: String(d.n || '').slice(0, 40) };
    return validoEspacio(e) ? e : null;
  } catch {
    return null;
  }
}

function urlGuia() {
  const host = location.hostname;
  if (host.endsWith('.github.io')) {
    const owner = host.slice(0, -'.github.io'.length);
    const repo = location.pathname.split('/').filter(Boolean)[0] || `${owner}.github.io`;
    if (RE_OWNER.test(owner) && RE_REPO.test(repo)) return `https://github.com/${owner}/${repo}#readme`;
  }
  return 'README.md';
}

// ---------------------------------------------------------------- DOM seguro

const SVG = 'http://www.w3.org/2000/svg';

function h(etiqueta, props = {}, ...hijos) {
  const el = document.createElement(etiqueta);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'open') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of hijos.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const ICONOS = {
  check: 'M5 12.5l4.2 4.2L19 7',
  reloj: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  alerta: 'M12 8v5m0 3.5v.01M10.3 3.9L2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  diana: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zm0-5a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0-3.5a.5.5 0 1 0 0-1 .5.5 0 0 0 0 1z',
  candado: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z',
  mas: 'M12 5v14M5 12h14',
  lista: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  ajustes: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7.3 7.3 0 0 0-2-1.2L14.5 3h-4l-.4 2.6a7.3 7.3 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7.3 7.3 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7.3 7.3 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2z',
  pausa: 'M9 6v12M15 6v12',
  nada: 'M6 6l12 12M18 6L6 18',
};

function icono(nombre, tam = 16) {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', String(tam));
  s.setAttribute('height', String(tam));
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '2');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', ICONOS[nombre] || ICONOS.nada);
  s.append(p);
  return s;
}

function boton(texto, accion, { primario = false, secundario = false, peligro = false, mini = false, ocupado = false, deshabilitado = false, etiqueta = null, foco = null } = {}) {
  const clases = ['btn', primario && 'primario', secundario && 'secundario', peligro && 'peligro', mini && 'mini'].filter(Boolean).join(' ');
  return h(
    'button',
    {
      type: 'button',
      class: clases,
      disabled: ocupado || deshabilitado,
      'aria-busy': ocupado ? 'true' : null,
      'aria-label': etiqueta,
      'data-foco': foco || `b:${etiqueta || texto}`,
      onclick: async (ev) => {
        ev.preventDefault();
        await accion();
      },
    },
    ocupado ? h('span', { class: 'giro', 'aria-hidden': 'true' }) : null,
    texto,
  );
}

function campo(etiqueta, control) {
  return h('label', { class: 'campo' }, h('span', {}, etiqueta), control);
}

function entrada(obj, clave, props = {}) {
  return h('input', { type: 'text', ...props, value: obj[clave] ?? '', oninput: (ev) => (obj[clave] = ev.target.value) });
}

function seccion(titulo, ...hijos) {
  return h('section', { class: 'tarjeta' }, titulo ? h('h2', {}, titulo) : null, ...hijos);
}

function enlaceExterno(texto, url) {
  return h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, texto);
}

let temporizadorToast = null;
let nToast = 0; // cuántos avisos van (para saber si el que se ve sigue siendo uno concreto)
function toast(texto, tipo = 'ok', ms = tipo === 'ok' ? 2800 : 5000) {
  const el = document.getElementById('toast');
  clearTimeout(temporizadorToast);
  nToast++;
  el.textContent = texto;
  el.className = `visible ${tipo}`;
  temporizadorToast = setTimeout(() => (el.className = ''), ms);
}

function quitarToast() {
  clearTimeout(temporizadorToast);
  document.getElementById('toast').className = '';
}

// ---------------------------------------------------------------- pintado

// Un desplegable con el foco solo frena el repintado justo después de tocarlo (su lista puede estar abierta);
// después de elegir sigue con el foco y, si no, ningún refresco automático llegaría a pintarse
let toqueSelect = 0;
document.addEventListener('pointerdown', (ev) => ev.target instanceof Element && ev.target.closest('select') && (toqueSelect = Date.now()), true);
document.addEventListener('keydown', (ev) => ev.target instanceof Element && ev.target.matches('select') && (toqueSelect = Date.now()), true);

function inputEnFoco() {
  const a = document.activeElement;
  if (!a || !document.getElementById('app').contains(a)) return false;
  if (a.matches('select')) return Date.now() - toqueSelect < 20000;
  return a.matches('input:not([type=radio]):not([type=checkbox]), textarea');
}

/** Vuelve a pintar la app. Conserva el scroll y el foco (por data-foco), para no perder el sitio
 *  con el lector de pantalla. `soloSiCambia`: para los refrescos automáticos, no toca nada si todo sigue igual. */
let repintePendiente = null;
let focoPendiente = null; // control que tenía el foco y se repintó deshabilitado (p. ej. mientras guarda)

function pintar(forzar = false, { soloSiCambia = false } = {}) {
  if (!forzar && inputEnFoco()) {
    // No pisar lo que se está escribiendo o eligiendo; se vuelve a probar en un momento
    repintePendiente ||= setTimeout(() => {
      repintePendiente = null;
      pintar(false, { soloSiCambia: true });
    }, 1500);
    return;
  }
  const raiz = document.getElementById('app');
  const activo = document.activeElement;
  let foco = activo && activo !== raiz && raiz.contains(activo) ? activo.getAttribute('data-foco') : null;
  if (!foco && (!activo || activo === document.body)) foco = focoPendiente;
  const scrolls = {};
  raiz.querySelectorAll('[data-scroll]').forEach((el) => (scrolls[el.dataset.scroll] = el.scrollTop));
  const y = window.scrollY;
  const nuevo = raiz.cloneNode(false);
  nuevo.append(...[vista()].flat(Infinity).filter(Boolean));
  if (soloSiCambia && nuevo.isEqualNode(raiz)) return;
  raiz.replaceChildren(...nuevo.childNodes);
  raiz.querySelectorAll('[data-scroll]').forEach((el) => {
    if (scrolls[el.dataset.scroll] != null) el.scrollTop = scrolls[el.dataset.scroll];
  });
  window.scrollTo(0, y);
  focoPendiente = null;
  if (foco) {
    const el = [...raiz.querySelectorAll('[data-foco]')].find((x) => x.getAttribute('data-foco') === foco);
    if (el?.disabled) focoPendiente = foco; // se le devuelve en cuanto vuelva a estar activo
    else el?.focus({ preventScroll: true });
  }
}

function vista() {
  if (st.conectando) return h('main', { class: 'cargando' }, h('span', { class: 'giro' }), 'Comprobando el enlace…');
  if (!st.espacios.length || st.subvista === 'conectar') return vistaConectar();
  if (st.cargando && !st.perfil) return [cabecera(), h('main', { class: 'cargando' }, h('span', { class: 'giro' }), 'Cargando tu espacio…')];
  if (!st.perfil) return [cabecera(), hojaPersonas(), vistaError()];
  if (st.subvista === 'credenciales' || necesitaCredenciales()) return [cabecera(), hojaPersonas(), vistaCredenciales()];
  const cuerpo = st.vista === 'dias' ? vistaDias() : st.vista === 'ajustes' ? vistaAjustes() : vistaReservar();
  return [cabecera(), hojaPersonas(), barraBot(), h('main', {}, cuerpo), pestanas()];
}

function nombreEspacio(e) {
  if (e && e.id === st.actual && st.perfil?.nombre) return st.perfil.nombre;
  return e?.nombre || e?.repo || '';
}

function cabecera() {
  const e = espacioActual();
  return h(
    'header',
    { class: 'barra' },
    h('div', { class: 'marca' }, h('img', { src: 'iconos/icono.svg', alt: '', width: 30, height: 30 }), h('span', {}, 'Cabina RCSMM')),
    e
      ? h(
          'button',
          {
            type: 'button',
            class: 'persona',
            'data-foco': 'persona',
            disabled: ocupado(),
            'aria-expanded': st.hoja ? 'true' : 'false',
            onclick: () => {
              st.hoja = !st.hoja;
              pintar(true);
            },
          },
          nombreEspacio(e) || 'Mi espacio',
          ' ▾',
        )
      : null,
  );
}

function hojaPersonas() {
  if (!st.hoja) return null;
  return h(
    'main',
    {},
    seccion(
      'Espacios en este móvil',
      h(
        'ul',
        { class: 'espacios' },
        ...st.espacios.map((e) =>
          h(
            'li',
            {},
            h('span', {}, e.id === st.actual ? h('strong', {}, `${nombreEspacio(e) || e.repo} (ahora)`) : nombreEspacio(e) || e.repo),
            e.id === st.actual
              ? null
              : boton(
                  'Usar',
                  async () => {
                    st.hoja = false;
                    await abrir(e.id);
                  },
                  { mini: true, deshabilitado: ocupado(), etiqueta: `Usar ${nombreEspacio(e) || e.repo}` },
                ),
          ),
        ),
      ),
      boton(
        'Añadir otra persona',
        () => {
          st.hoja = false;
          st.subvista = 'conectar';
          st.formConectar = null;
          pintar(true);
        },
        { secundario: true },
      ),
    ),
  );
}

function pestanas() {
  const pestana = (id, texto, ico) =>
    h(
      'button',
      {
        type: 'button',
        class: st.vista === id ? 'activa' : '',
        'data-foco': `p:${id}`,
        'aria-current': st.vista === id ? 'page' : null,
        onclick: () => {
          st.vista = id;
          st.hoja = false;
          pintar(true);
          window.scrollTo(0, 0);
        },
      },
      icono(ico, 22),
      h('span', {}, texto),
    );
  return h('nav', { class: 'pestanas', 'aria-label': 'Secciones' }, pestana('reservar', 'Reservar', 'mas'), pestana('dias', 'Mis días', 'lista'), pestana('ajustes', 'Ajustes', 'ajustes'));
}

function enCurso() {
  return !!st.ejec?.some((r) => r.status === 'in_progress' || r.status === 'queued' || r.status === 'waiting' || r.status === 'pending');
}

function pendientes() {
  const ests = st.estado?.solicitudes || {};
  return (st.doc?.solicitudes || []).filter((s) => P.estaPendiente(s, ests[s.id], ahora()));
}

function barraBot() {
  const est = st.estado || {};
  const t = ahora();
  const cred = est.credenciales?.estado;
  let clase = 'ok';
  let texto;
  if (st.perfil?.pausado) {
    clase = 'pausa';
    texto = 'Reservas automáticas en pausa (Ajustes para reanudar)';
  } else if (cuentaRechazada()) {
    clase = 'mal';
    texto = 'El Aulario rechaza tu usuario o contraseña. Cámbialos en Ajustes.';
  } else if (cred !== 'ok' && comprobandoCuenta()) {
    clase = 'trabajando';
    texto = `Comprobando tu cuenta… (${DESPUES_DE_APERTURA})`;
  } else if (cred !== 'ok' && comprobacionDeCuenta() === 'fallida') {
    clase = 'aviso';
    texto = 'No se pudo comprobar tu cuenta. El bot lo reintentará en su próxima pasada.';
  } else if (st.faltaPermisoVariables && pendientes().length) {
    clase = 'mal';
    texto = 'Al token le falta un permiso y el bot puede saltarse aperturas. Míralo en Ajustes.';
  } else if (enCurso() || st.sondeo) {
    clase = 'trabajando';
    texto = 'El bot está trabajando…';
  } else {
    const u = est.ultimaEjecucion;
    texto = u?.fin ? `Última comprobación ${P.haceCuanto(new Date(u.fin), t)}` : 'El bot aún no ha hecho ninguna comprobación';
    if (u?.resultado === 'error') {
      clase = 'aviso';
      texto += ` · ${u.error || 'con un error'}`;
    } else if (u?.aviso) {
      clase = 'aviso';
      texto += ` · ${u.aviso}`;
    }
    const prox = P.proximaPasada(st.horasBot, t, st.perfil?.despertador);
    if (prox && pendientes().length) texto += ` · próxima: ${P.cuandoBonito(prox, t)}`;
  }
  return h('div', { class: `bot ${clase}` }, h('span', { class: 'punto', 'aria-hidden': 'true' }), h('span', {}, texto));
}

// ---------------------------------------------------------------- conectar

function esInstalada() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
const esIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function consejoInstalar() {
  if (esInstalada()) return null;
  if (st.instalar) {
    return seccion(
      'Instálala como app',
      h('p', { class: 'suave' }, 'Así la tienes en la pantalla de inicio, como cualquier otra app.'),
      boton('Instalar', async () => {
        const ev = st.instalar;
        st.instalar = null;
        await ev.prompt();
        pintar(true);
      }),
    );
  }
  if (esIOS()) {
    const e = espacioActual();
    return seccion(
      'Tenla como app en el iPhone',
      h('p', {}, 'En Safari: botón Compartir → «Añadir a pantalla de inicio».'),
      h('p', { class: 'suave' }, 'Instalada, el iPhone no borra tu acceso aunque pases días sin abrirla (Safari sí puede hacerlo).'),
      h('p', { class: 'suave' }, 'La app instalada no ve los datos de Safari: la primera vez que la abras desde el icono, pega otra vez tu enlace de acceso.'),
      e
        ? boton(
            'Copiar mi enlace de acceso',
            async () => {
              await copiar(crearEnlace(e));
            },
            { secundario: true },
          )
        : null,
    );
  }
  return null;
}

function vistaConectar() {
  const f = (st.formConectar ||= { enlace: '', owner: '', repo: '', token: '', nombre: '', avanzado: false });
  return h(
    'main',
    { class: 'conectar' },
    h(
      'div',
      { class: 'hero' },
      h('img', { src: 'iconos/icono.svg', alt: '', width: 76, height: 76 }),
      h('h1', {}, 'Cabina RCSMM'),
      h('p', {}, 'Elige días, hora y cabina. Un bot la reserva en el Aulario en cuanto se abre el plazo, aunque tengas el móvil apagado.'),
    ),
    seccion(
      'Entra con tu enlace de acceso',
      h(
        'p',
        { class: 'suave' },
        esIOS() && esInstalada() ? 'Pégalo aquí: en el iPhone los enlaces se abren en Safari, no en la app instalada.' : 'Te lo pasa quien ha montado la app. Ábrelo en este móvil o pégalo aquí.',
      ),
      campo('Enlace de acceso', entrada(f, 'enlace', { type: 'url', inputmode: 'url', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'https://…#acceso=…' })),
      boton(
        'Entrar',
        async () => {
          const e = leerEnlace(f.enlace);
          if (!e) return toast('Ese enlace no parece válido. Cópialo entero.', 'mal', 6000);
          await conectar(e);
        },
        { primario: true, ocupado: ocupado() },
      ),
    ),
    h(
      'details',
      { class: 'tarjeta', open: f.avanzado, ontoggle: (ev) => (f.avanzado = ev.target.open) },
      h('summary', {}, 'Lo monto yo (configuración inicial)'),
      h('p', { class: 'suave' }, 'Necesitas el repositorio privado de la persona y un token con acceso solo a él. Está todo en la ', enlaceExterno('guía', urlGuia()), '.'),
      campo('Tu usuario de GitHub', entrada(f, 'owner', { autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' })),
      campo('Repositorio privado de la persona', entrada(f, 'repo', { autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'cabina-datos-nombre' })),
      campo('Token (empieza por github_pat_)', entrada(f, 'token', { type: 'password', autocomplete: 'off' })),
      campo('Nombre de la persona', entrada(f, 'nombre', { maxlength: 40, placeholder: 'p. ej. Lucía' })),
      boton(
        'Conectar',
        async () => {
          await conectar({ owner: f.owner.trim(), repo: f.repo.trim(), token: f.token.trim(), nombre: f.nombre.trim() });
        },
        { ocupado: ocupado() },
      ),
    ),
    st.espacios.length
      ? boton(
          'Volver',
          () => {
            st.subvista = null;
            pintar(true);
          },
          { secundario: true },
        )
      : null,
    consejoInstalar(),
    h('p', { class: 'firma' }, 'Developed by superbaby'),
  );
}

async function conectar(e, { desdeEnlace = false } = {}) {
  if (/^gh[pousr]_/.test(String(e?.token || '').trim())) {
    toast('Es un token clásico: abre todos tus repositorios. Crea uno «fine-grained» con «Only select repositories» (guía, paso 3).', 'mal', 10000);
    return false;
  }
  if (!validoEspacio(e)) {
    toast('Faltan datos o tienen un formato raro (usuario, repositorio y token).', 'mal', 6000);
    return false;
  }
  st.trabajos++;
  st.conectando = desdeEnlace;
  pintar(true);
  let conectado = null;
  let aviso = null; // el aviso de esta conexión (abrir() no lo quita, pero sí cualquier otro que llegue después)
  try {
    const cx = new Espacio(e);
    const info = await cx.info();
    if (info.private !== true) throw new Error('Ese repositorio es público. Por privacidad, el espacio de cada persona tiene que ser privado.');
    const problemas = [];
    if (!(await cx.existe(RUTAS.bot))) problemas.push('falta el archivo del bot (.github/workflows/reservar.yml)');
    try {
      await cx.clavePublica();
    } catch (err) {
      if (err.status === 403) problemas.push('al token le falta el permiso «Secrets: Read and write»');
      else throw err;
    }
    try {
      await cx.leerVariable('HORAS_BOT'); // null si aún no existe; 403 si falta el permiso
    } catch (err) {
      if (err.status === 403) problemas.push('al token le falta el permiso «Variables: Read and write» (sin él, el bot puede saltarse aperturas)');
      else throw err;
    }
    const id = `${e.owner}/${e.repo}`.toLowerCase();
    const previo = st.espacios.find((x) => x.id === id);
    const nuevo = { id, owner: e.owner, repo: e.repo, token: e.token, nombre: e.nombre || previo?.nombre || '', prefs: previo?.prefs || null };
    st.espacios = [...st.espacios.filter((x) => x.id !== id), nuevo];
    guardarAlmacen(); // st.actual lo cambia abrir(), a la vez que todo lo demás

    st.subvista = null;
    st.formConectar = null;
    navigator.storage?.persist?.().catch(() => {});
    if (problemas.length) toast(`Espacio conectado, pero ${problemas.join(' y ')}. Mira la guía.`, 'aviso', 10000);
    else toast('Espacio conectado');
    aviso = nToast;
    conectado = id;
  } catch (err) {
    toast(err.message || 'No se pudo conectar', 'mal', 9000);
    aviso = nToast;
  } finally {
    st.trabajos--;
    st.conectando = false;
  }
  if (conectado) {
    await esperarLibre(); // si quedaba un guardado del espacio anterior, que acabe antes de cambiar
    await abrir(conectado, { conservarAviso: aviso }); // el aviso de arriba (p. ej. «…falta el archivo del bot») se ve
    return true;
  }
  // No se pudo: de vuelta a lo que hubiera (otro espacio ya guardado, o la pantalla de entrada)
  if (desdeEnlace && st.actual && !st.cx) await abrir(st.actual, { conservarAviso: aviso }); // diciendo por qué
  else pintar(true);
  return false;
}

// ---------------------------------------------------------------- carga de datos

async function esperarLibre(ms = 30000) {
  const fin = Date.now() + ms;
  while (ocupado() && Date.now() < fin) await new Promise((r) => setTimeout(r, 200));
}

/** `conservarAviso`: lo abre conectar(), cuyo aviso (el número de toast) es sobre este cambio: si es el que se ve, se
 *  deja. Cualquier otro (p. ej. un «¡Listo!» de la persona de antes que llegó mientras tanto), fuera. */
async function abrir(id, { conservarAviso = null } = {}) {
  if (ocupado()) return; // a mitad de un guardado no se cambia de espacio
  pararSondeo();
  const e = st.espacios.find((x) => x.id === id);
  if (!e) return;
  if (conservarAviso == null || conservarAviso !== nToast) quitarToast(); // (p. ej. el «¡Listo!» de la cuenta de la otra persona)
  st.actual = id;
  guardarAlmacen();
  st.cx = new Espacio(e);
  Object.assign(st, { perfil: null, doc: null, estado: null, secretos: null, horasBot: null, ejec: null, error: '', cargando: true, formCred: null, esperandoCred: null, falloCredAvisado: null, ejecVistas: null, secretosSinPedir: null, secretosFecha: null, sondeoCuenta: false, subvista: null, mes: null, saltarCred: false, faltaPermisoVariables: false, formApertura: null, formDetalle: null, verAnteriores: false });
  st.sel = nuevaSeleccion();
  pintar(true);
  const cx = st.cx;
  try {
    await cx.info();
    await recargar(cx);
  } catch (err) {
    if (cx === st.cx) st.error = err.message || 'No se pudo cargar el espacio';
  } finally {
    if (cx === st.cx) st.cargando = false;
    pintar(true);
  }
}

async function recargar(cx = st.cx) {
  // Las ejecuciones, antes que el estado: así nunca se ve una pasada ya acabada con el estado de antes de que lo guardara
  const ejec = await cx.ejecuciones().catch(() => null);
  if (cx !== st.cx) return;
  const [p, s, e] = await Promise.all([cx.leer(RUTAS.perfil), cx.leer(RUTAS.solicitudes), cx.leer(RUTAS.estado)]);
  if (cx !== st.cx) return;
  st.perfilBruto = p.datos && typeof p.datos === 'object' ? p.datos : {};
  st.perfil = P.normalizarPerfil(st.perfilBruto);
  st.doc = P.normalizarDoc(s.datos);
  st.estado = e.datos && typeof e.datos === 'object' ? e.datos : {};
  if (st.secretos === null) {
    const secretos = await cx.secretosConFecha().catch(() => null);
    if (cx !== st.cx) return;
    anotarSecretos(secretos);
  }
  st.ejec = ejec;
  resolverEsperaCuenta(st.estado); // p. ej. al volver a la app, la respuesta del bot a «Guardar y comprobar»
  aplicarPreferencias();
  await sincronizarHoras(cx, { releer: false }); // perfil y días se acaban de leer
}

function vistaError() {
  return h(
    'main',
    {},
    seccion(
      'No puedo abrir este espacio',
      h('p', { class: 'alerta mal' }, st.error || 'Error desconocido'),
      boton('Reintentar', () => abrir(st.actual), { primario: true }),
      boton(
        'Usar otro enlace',
        () => {
          st.subvista = 'conectar';
          pintar(true);
        },
        { secundario: true },
      ),
    ),
  );
}

/** Publica en la variable HORAS_BOT en qué pasadas debe trabajar el bot (ahorra minutos). Compara con la variable
 *  de verdad y calcula con lo último del repositorio: otro móvil pudo cambiar los días, el perfil o la variable.
 *  Una sincronización detrás de otra (así gana siempre la que se calculó con lo más nuevo). */
function sincronizarHoras(cx = st.cx, opciones = {}) {
  const esta = (st.sincronizando || Promise.resolve()).then(() => sincronizarHorasYa(cx, opciones)).catch(() => {});
  st.sincronizando = esta;
  esta.then(() => {
    if (st.sincronizando === esta) st.sincronizando = null;
  });
  return esta;
}

async function sincronizarHorasYa(cx, { releer = true } = {}) {
  if (!cx || cx !== st.cx || !st.doc || !st.estado) return;
  const [variable, perfil, doc] = await Promise.all([
    cx.leerVariable('HORAS_BOT').then(
      (v) => ({ valor: v ?? '' }), // '' = aún no existe (el bot pasa cada hora)
      (err) => ({ err }),
    ),
    releer ? cx.leer(RUTAS.perfil).then((r) => r.datos, () => null) : null,
    releer ? cx.leer(RUTAS.solicitudes).then((r) => r.datos, () => null) : null,
  ]);
  if (cx !== st.cx) return;
  if (variable.err) {
    // Sin permiso de lectura no se sabe a qué horas pasa el bot (null: no se enseña la próxima pasada)
    if (variable.err.status === 403 && !variable.err.limite) {
      st.faltaPermisoVariables = true;
      st.horasBot = null;
    }
    return;
  }
  st.horasBot = variable.valor;
  const d = doc && typeof doc === 'object' ? P.normalizarDoc(doc) : st.doc;
  const p = perfil && typeof perfil === 'object' ? P.normalizarPerfil(perfil) : st.perfil;
  const valor = P.calcularHorasBot({ solicitudes: d.solicitudes, anular: d.anular, estado: st.estado, perfil: p, ahora: ahora() });
  if (valor === variable.valor) {
    st.faltaPermisoVariables = false; // el bot ya tiene las horas buenas
    return;
  }
  try {
    await cx.ponerVariable('HORAS_BOT', valor);
    if (cx !== st.cx) return;
    st.horasBot = valor;
    st.faltaPermisoVariables = false;
  } catch (err) {
    // Sin permiso de escritura, st.horasBot sigue siendo lo que se leyó (lo que de verdad usará el bot)
    if (cx === st.cx && err.status === 403 && !err.limite) st.faltaPermisoVariables = true;
  }
}

function pararSondeo() {
  clearTimeout(st.sondeo);
  st.sondeo = null;
  st.sondeoCuenta = false;
}

/** Tras un cambio, mira cada pocos segundos si el bot ya ha respondido. `cuenta`: es el de «Guardar y comprobar». */
function sondear({ hasta = null, alTerminar = null, cuenta = false } = {}) {
  pararSondeo();
  st.sondeoCuenta = cuenta;
  const cx = st.cx;
  const inicio = Date.now();
  const antes = st.estado?.actualizado || null;
  const tick = async () => {
    if (cx !== st.cx) return;
    try {
      // Las ejecuciones, antes que el estado (como en recargar)
      const ejec = await cx.ejecuciones().catch(() => st.ejec);
      if (cx !== st.cx) return;
      const { datos } = await cx.leer(RUTAS.estado);
      if (cx !== st.cx) return;
      if (datos && typeof datos === 'object') {
        st.estado = datos;
        resolverEsperaCuenta(datos);
        aplicarPreferencias(); // p. ej. la lista de cabinas o las normas acaban de llegar
      }
      st.ejec = ejec;
      resolverEsperaCuenta(st.estado); // p. ej. la ejecución de GitHub falló antes de llegar a comprobarla
    } catch {
      /* se reintenta en el siguiente ciclo */
    }
    const listo = hasta ? hasta(st.estado) : !!st.estado?.actualizado && st.estado.actualizado !== antes && !enCurso();
    if (listo || Date.now() - inicio > SONDEO_MAX_MS) {
      st.sondeo = null;
      st.sondeoCuenta = false;
      await sincronizarHoras(cx).catch(() => {});
      if (cx !== st.cx) return;
      alTerminar?.(st.estado, listo);
      pintar();
      return;
    }
    pintar(false, { soloSiCambia: true });
    st.sondeo = setTimeout(tick, SONDEO_MS);
  };
  st.sondeo = setTimeout(tick, SONDEO_MS);
}

async function guardarPerfil(cambios, mensaje) {
  const cx = st.cx;
  if (!cx) return false;
  st.trabajos++;
  pintar(true);
  try {
    const nuevo = await cx.escribir(RUTAS.perfil, (p) => ({ ...(p || {}), version: 1, ...(typeof cambios === 'function' ? cambios(p || {}) : cambios) }), mensaje);
    if (cx !== st.cx) return false;
    st.perfilBruto = nuevo;
    st.perfil = P.normalizarPerfil(nuevo);
    await sincronizarHoras(cx);
    return cx === st.cx;
  } catch (err) {
    if (cx === st.cx) toast(err.message || 'No se pudo guardar', 'mal', 7000);
    return false;
  } finally {
    st.trabajos--;
    pintar(true);
  }
}

async function guardarDoc(mutar, mensaje) {
  const cx = st.cx;
  if (!cx) return false;
  st.trabajos++;
  pintar(true);
  try {
    const hechas = new Set((st.estado?.anuladas || []).map((a) => String(a.id)));
    const nuevo = await cx.escribir(
      RUTAS.solicitudes,
      (d) => {
        const o = mutar(P.normalizarDoc(d));
        return { version: 1, solicitudes: o.solicitudes, anular: o.anular.filter((a) => !hechas.has(a.id)) };
      },
      mensaje,
    );
    if (cx !== st.cx) return false;
    st.doc = P.normalizarDoc(nuevo);
    await sincronizarHoras(cx);
    if (cx !== st.cx) return false;
    sondear();
    return true;
  } catch (err) {
    if (cx === st.cx) toast(err.message || 'No se pudo guardar', 'mal', 7000);
    return false;
  } finally {
    st.trabajos--;
    pintar(true);
  }
}

async function comprobarAhora() {
  if (ocupado() || st.sondeo) return;
  if (cuentaRechazada()) return toast('El Aulario rechazó tu contraseña: cámbiala primero (Ajustes → Cambiar usuario o contraseña).', 'mal', 7000);
  if (comprobandoCuenta()) return toast('Ya hay una comprobación pedida: el bot la hará en cuanto pueda.', 'aviso', 6000);
  // (con una que falló, p. ej. sin red, sí se puede volver a pedir)
  const cx = st.cx;
  // Sin secretos nuevos: se dice (con las peticiones que tienen esos mismos secretos) para que una pasada que ya esperaba
  // la conteste y, si alguna ya se rechazó, no se vuelva a entrar con esa contraseña. Lo dicen las fechas de GitHub de
  // los secretos (P.cambiosComprobarAhora): sin poder leerlas no se pide
  st.trabajos++;
  pintar(true);
  let secretos;
  try {
    [secretos] = await Promise.all([cx.secretosConFecha(), refrescarEjecuciones(cx)]);
  } catch (err) {
    if (cx === st.cx) toast(err instanceof ErrorGitHub ? err.message : 'No se pudo leer tu repositorio de datos. Inténtalo otra vez.', 'mal', 7000);
    return;
  } finally {
    st.trabajos--;
    pintar(true);
  }
  if (cx !== st.cx) return;
  anotarSecretos(secretos);
  const marca = new Date().toISOString();
  anotarEjecucionesVistas(marca);
  const ok = await guardarPerfil((p) => P.cambiosComprobarAhora(p, marca, secretos), 'App: comprobar ahora');
  if (!ok) return;
  toast(`Pedido. Suele tardar uno o dos minutos (${DESPUES_DE_APERTURA}).`, 'ok', 6000);
  // Su respuesta ya se sabe si los mismos secretos ya se rechazaron (otra petición de su cadena): ese rechazo
  const yaRechazada = (est) => st.perfil?.comprobar === marca && P.comprobacionYaRechazada(st.perfil, est);
  sondear({
    // La pasada que la hace acabó, ya se sabe la respuesta, o la ejecución de GitHub falló antes de llegar a ella
    hasta: (est) => (est?.ultimaEjecucion?.peticion === marca && !!est?.ultimaEjecucion?.fin) || yaRechazada(est) || ejecucionFallidaTras(marca),
    alTerminar: (est, listo) => {
      const c = est?.credenciales;
      if (!listo) toast('El bot aún no ha terminado. Vuelve a mirar en un rato.', 'aviso', 7000);
      else if (est?.ultimaEjecucion?.peticion !== marca && yaRechazada(est)) toast(c.mensaje || 'El Aulario no aceptó la cuenta', 'mal', 8000);
      else if (est?.ultimaEjecucion?.peticion !== marca) toast(`No se pudo comprobar tu cuenta: ${FALLO_GITHUB}. El bot lo reintentará en su próxima pasada.`, 'mal', 9000);
      else if (est?.ultimaEjecucion?.resultado === 'error') toast(est.ultimaEjecucion.error || 'El bot tuvo un problema', 'mal', 8000);
      else if (c?.estado === 'error' || c?.estado === 'falta') toast(c.mensaje || 'El Aulario no aceptó la cuenta', 'mal', 8000);
      else toast('Comprobado', 'ok');
    },
  });
  pintar(true);
}

// ---------------------------------------------------------------- cuenta del Aulario

function tieneCredencialesGuardadas() {
  return Array.isArray(st.secretos) && st.secretos.includes('AULARIO_USUARIO') && st.secretos.includes('AULARIO_CONTRASENA');
}

/** La lista de secretos recién leída de GitHub ([{ name, updated_at }]; null = no se pudo: como si no hubiera). */
function anotarSecretos(lista) {
  st.secretos = Array.isArray(lista) ? lista.map((x) => x.name) : [];
  st.secretosFecha = Array.isArray(lista) ? P.fechaSecretosCuenta(lista) : null;
}

/** Los secretos de la cuenta se guardaron sin llegar a pedir su comprobación y aún no se ha pedido otra: lo que diga el
 *  estado de la cuenta es de los de antes. En este móvil, «Guardar y comprobar» lo sabe aunque GitHub no responda justo
 *  después; si no (tras recargar, en otro móvil, o cambiados a mano en GitHub), lo dicen las fechas de GitHub: los de
 *  ahora, posteriores a los de la última comprobación pedida (perfil.secretosEn; sin ella, no se sabe). */
const cuentaSinPedir = () => {
  const m = st.secretosSinPedir;
  if (m != null && (st.perfil?.comprobar || '') === m && (st.estado?.credenciales?.peticion || '') <= m) return true;
  const pedidos = Date.parse(st.perfil?.secretosEn ?? '');
  const ahora = Date.parse(st.secretosFecha ?? '');
  return tieneCredencialesGuardadas() && !Number.isNaN(pedidos) && !Number.isNaN(ahora) && ahora > pedidos;
};
const SIN_PEDIR = 'Tu usuario y contraseña nuevos se guardaron, pero falta pedir que el bot los compruebe';

function necesitaCredenciales() {
  if (st.saltarCred) return false;
  const c = st.estado?.credenciales?.estado;
  if (c === 'ok') return false;
  // Con una cuenta nueva ya guardada y sin contestar, no se vuelve a pedir: se espera a lo que diga el bot
  // (en esta pantalla solo mientras se mira si ya contestó, justo después de guardarla). Si la pasada que la comprobaba
  // no pudo (p. ej. sin red), tampoco: la reintenta el bot y se dice en la app
  if (c === 'error' || c === 'falta') {
    const cuenta = comprobacionDeCuenta();
    if (cuenta === 'comprobando') return !!st.esperandoCred && st.sondeoCuenta;
    return cuenta !== 'fallida';
  }
  // (en el alta, con los secretos ya guardados y sin pedir: el aviso dice que se vuelvan a guardar aquí)
  return cuentaSinPedir() || !tieneCredencialesGuardadas();
}

function vistaCredenciales() {
  const cred = st.estado?.credenciales;
  const f = (st.formCred ||= { nombre: st.perfil?.nombre || espacioActual()?.nombre || '', usuario: '', contrasena: '', ver: false });
  const cuenta = comprobacionDeCuenta();
  const esperando = cuenta === 'comprobando';
  const fallida = cuenta === 'fallida'; // la cuenta guardada aún no se ha podido comprobar (no es que la rechazara)
  const mirando = !!st.esperandoCred && st.sondeoCuenta; // justo después de guardar: se mira cada pocos segundos
  return h(
    'main',
    {},
    seccion(
      null,
      h('h1', {}, 'Tu cuenta del Aulario'),
      cred?.estado === 'error' && !esperando && !fallida ? h('p', { class: 'alerta mal' }, cred.mensaje || 'El Aulario no aceptó tu usuario o contraseña.') : null,
      cred?.estado === 'falta' && !esperando && !fallida ? h('p', { class: 'alerta' }, 'El bot no encuentra tu usuario y contraseña. Vuelve a guardarlos.') : null,
      fallida ? h('p', { class: 'alerta' }, textoCuentaFallida({ pista: false })) : null,
      esperando ? h('p', { class: 'alerta' }, `Comprobando con el Aulario… Suele tardar uno o dos minutos (${DESPUES_DE_APERTURA}). Puedes salir de la app.`) : null,
      cuentaSinPedir() ? h('p', { class: 'alerta' }, `${SIN_PEDIR}: escribe otra vez la contraseña y pulsa «Guardar y comprobar».`) : null,
      h('p', {}, 'Usa el mismo usuario y contraseña con los que entras en el Aulario de CÓDEX (donde se reservan las cabinas).'),
      campo('Tu nombre (solo para la app)', entrada(f, 'nombre', { autocomplete: 'given-name', maxlength: 40 })),
      campo('Usuario del Aulario', entrada(f, 'usuario', { autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false' })),
      campo(
        'Contraseña',
        h(
          'div',
          { class: 'pass' },
          entrada(f, 'contrasena', { type: f.ver ? 'text' : 'password', autocomplete: 'current-password' }),
          h(
            'button',
            {
              type: 'button',
              class: 'mini',
              'aria-pressed': f.ver ? 'true' : 'false',
              onclick: () => {
                f.ver = !f.ver;
                pintar(true);
              },
            },
            f.ver ? 'Ocultar' : 'Ver',
          ),
        ),
      ),
      h(
        'p',
        { class: 'nota' },
        icono('candado'),
        h(
          'span',
          {},
          'Se cifran en este móvil y se guardan como «secreto» de GitHub: nadie puede leerlos desde la web ni con el enlace de acceso; solo los usa el bot al reservar. Quien administra la app y este espacio podría, en teoría, cambiar el bot para leerlos. Si quieres que nadie más pueda, monta tu propia copia (',
          enlaceExterno('guía', urlGuia()),
          ', «Independencia total»).',
        ),
      ),
      // Con el formulario que se pintó: si mientras se escribe llega el «¡Listo!» de la anterior (borra st.formCred y el
      // repintado espera a que el campo suelte el foco), se guarda lo que se escribió aquí
      boton(mirando ? 'Comprobando…' : 'Guardar y comprobar', () => guardarCredenciales(f), { primario: true, ocupado: ocupado() || mirando }),
      st.estado?.credenciales?.estado === 'ok' || tieneCredencialesGuardadas()
        ? boton(
            'Ahora no',
            () => {
              st.subvista = null;
              st.formCred = null;
              st.saltarCred = true;
              pintar(true);
            },
            { secundario: true },
          )
        : null,
    ),
    esperando
      ? null
      : seccion(
          '¿Lo rellena otra persona?',
          h('p', { class: 'suave' }, 'Si este espacio es de otra persona, pásale su enlace de acceso: que lo abra en su móvil y escriba allí su propio usuario y contraseña.'),
          h('p', { class: 'suave' }, 'El enlace lleva el token: compártelo solo por privado, y solo si el token se creó con «Only select repositories» (únicamente este espacio).'),
          espacioActual() ? boton('Compartir su enlace de acceso', () => compartirEnlace(espacioActual()), { secundario: true }) : null,
        ),
  );
}

async function guardarCredenciales(f = st.formCred) {
  if (!f) return;
  const usuario = f.usuario.trim();
  const contrasena = f.contrasena;
  if (!usuario || !contrasena) return toast('Escribe tu usuario y tu contraseña', 'mal');
  if (usuario.length > 200 || contrasena.length > 200) return toast('Eso es demasiado largo', 'mal');
  const cx = st.cx;
  const id = st.actual;
  st.trabajos++;
  pintar(true);
  try {
    const { sellar } = await import('./sello.js');
    await cx.guardarSecreto('AULARIO_USUARIO', usuario, sellar);
    await cx.guardarSecreto('AULARIO_CONTRASENA', contrasena, sellar);
    f.contrasena = '';
    if (cx !== st.cx) return;
    st.secretos = Array.from(new Set([...(st.secretos || []), 'AULARIO_USUARIO', 'AULARIO_CONTRASENA']));
    // La fecha que GitHub les acaba de dar (su reloj, no el del móvil): con ella «Comprobar ahora» sabrá si siguen siendo
    // estos (P.cambiosComprobarAhora). Sin ella no se pide la comprobación: hay que volver a guardarlos
    let fechas = null;
    try {
      [fechas] = await Promise.all([cx.secretosConFecha(), refrescarEjecuciones(cx)]);
    } catch (err) {
      fechas = err;
    }
    if (cx !== st.cx) return;
    // Guardados y sin pedir: hasta que se pida, la app no da la cuenta por comprobada (cuentaSinPedir) y, en el alta,
    // sigue en esta pantalla, como dice el aviso
    const sinPedir = st.perfil?.comprobar || '';
    if (!Array.isArray(fechas) || !P.fechaSecretosCuenta(fechas)) {
      st.secretosSinPedir = sinPedir;
      const porque = fechas instanceof ErrorGitHub ? `${fechas.message} ` : '';
      toast(`${porque}Tu usuario y contraseña se guardaron, pero falta pedir que el bot los compruebe: escribe otra vez la contraseña y pulsa «Guardar y comprobar».`, 'mal', 12000);
      return;
    }
    anotarSecretos(fechas);
    const marca = new Date().toISOString();
    anotarEjecucionesVistas(marca);
    const nombre = f.nombre.trim().slice(0, 40);
    const ok = await guardarPerfil({ nombre, ...P.cambiosGuardarCuenta(marca, fechas) }, 'App: cuenta del Aulario actualizada');
    if (!ok && cx === st.cx) st.secretosSinPedir = sinPedir; // (no se escribió el perfil: lo mismo)
    if (!ok || cx !== st.cx) return;
    const e = st.espacios.find((x) => x.id === id);
    if (e && nombre) {
      e.nombre = nombre;
      guardarAlmacen();
    }
    st.esperandoCred = marca;
    toast('Guardado. Comprobando con el Aulario…');
    sondear({
      cuenta: true,
      // Contestada (esta u otra posterior), o la pasada que la hacía acabó sin poder, o falló en GitHub antes de
      // llegar a hacerla (las dos últimas las dice resolverEsperaCuenta)
      hasta: (est) => (est?.credenciales?.peticion || '') >= marca || (est?.ultimaEjecucion?.peticion === marca && !!est.ultimaEjecucion.fin) || ejecucionFallidaTras(marca),
      alTerminar: (est, listo) => {
        // La respuesta puede llegar más tarde (la recoge la app al volver o con el bot): se sigue esperando
        if (!listo) toast(`El bot aún no ha respondido (${DESPUES_DE_APERTURA}). No hace falta repetirlo.`, 'aviso', 9000);
      },
    });
  } catch (err) {
    if (cx === st.cx) toast(err instanceof ErrorGitHub ? err.message : 'No se pudo cargar el cifrado. Revisa la conexión e inténtalo otra vez.', 'mal', 8000);
  } finally {
    st.trabajos--;
    pintar(true);
  }
}

/** Respuesta del bot a «Guardar y comprobar». Llega en cualquier sondeo (p. ej. si mientras tanto se programó un día). */
function resolverEsperaCuenta(est) {
  const m = st.esperandoCred;
  if (!m) return;
  const c = est?.credenciales;
  const u = est?.ultimaEjecucion;
  if (c?.peticion !== m) {
    // Ya no es la que cuenta: se contestó o se pidió otra después (p. ej. desde otro móvil). Lo dice el perfil
    if ((c?.peticion || '') > m || (st.perfil?.comprobar || '') > m) st.esperandoCred = null;
    // La pasada que la hacía acabó sin poder (p. ej. sin red) o falló en GitHub: se dice (una vez); la reintenta el bot
    // en su próxima pasada y se sigue esperando su respuesta (el «¡Listo!» y salir de esta pantalla, o el rechazo)
    else if (st.falloCredAvisado !== m && ((u?.peticion === m && u.fin) || ejecucionFallidaTras(m))) {
      st.falloCredAvisado = m;
      const porque = u?.peticion === m && u.fin ? u.error : FALLO_GITHUB;
      toast(`No se pudo comprobar tu cuenta${porque ? `: ${porque}` : ''}. El bot lo reintentará en su próxima pasada.`, 'mal', 9000);
    }
    return;
  }
  st.esperandoCred = null;
  if (c.estado === 'ok') {
    if (st.subvista === 'credenciales') st.subvista = null;
    st.formCred = null;
    st.saltarCred = false;
    toast(`¡Listo${c.nombre ? `, ${c.nombre}` : ''}! Ya puedes programar tus días.`, 'ok', 6000);
  } else {
    toast(c.mensaje || 'El Aulario no aceptó la cuenta', 'mal', 8000);
  }
}

function irACredenciales() {
  st.subvista = 'credenciales';
  st.formCred = null;
  pintar(true);
  window.scrollTo(0, 0);
}

const DESPUES_DE_APERTURA = 'si el bot está esperando una apertura, después de ella';

/** La última comprobación de cuenta pedida (desde este móvil o la del perfil) que el bot aún no ha contestado.
 *  Un «Comprobar ahora» sin secretos nuevos cuyos secretos ya se rechazaron (P.comprobacionYaRechazada) tiene esa
 *  respuesta: el bot la contesta así, sin entrar, y HORAS_BOT no la repesca, aunque su ejecución aún no la haya
 *  copiado o fallara en GitHub. */
function cuentaPedida() {
  const a = st.esperandoCred || '';
  const b = st.perfil?.comprobar || '';
  const pedida = a > b ? a : b;
  if (!pedida || (st.estado?.credenciales?.peticion || '') >= pedida) return null;
  if (pedida === b && P.comprobacionYaRechazada(st.perfil, st.estado)) return null;
  return pedida;
}

/** ¿Qué pasa con la comprobación de cuenta pedida?
 *  - 'comprobando': el bot aún no la ha hecho. Puede tardar: si una pasada estaba esperando una apertura, la hace la
 *    siguiente.
 *  - 'fallida': la pasada que la hacía acabó sin poder (p. ej. sin red), o pasaron 2 h sin respuesta ni ejecuciones
 *    en marcha. El bot la reintenta en su próxima pasada, y se puede volver a pedir.
 *  - null: contestada, o ninguna pedida. */
function comprobacionDeCuenta() {
  const pedida = cuentaPedida();
  if (!pedida) return null;
  // La pasada que la hacía ya acabó sin poder: se dice aunque haya otra en marcha (esa la reintentará)
  const u = st.estado?.ultimaEjecucion;
  if (u?.peticion === pedida && u.fin) return 'fallida';
  if (enCurso()) return 'comprobando';
  if (ejecucionFallidaTras(pedida)) return 'fallida';
  return ahora() - Date.parse(pedida) > 2 * 3600e3 ? 'fallida' : 'comprobando';
}

const FALLO_GITHUB = 'falló la ejecución en GitHub; mira «Actions» en tu repositorio';

/** La última ejecución de GitHub lanzada después de pedir la comprobación (sin contar las saltadas ni las canceladas,
 *  que sustituye otra) acabó mal sin llegar a escribir su estado: p. ej. no arrancó, o falló al descargar el bot.
 *  Las fechas de la ejecución son de GitHub y la petición, del móvil: con un minuto de margen por si el móvil va
 *  adelantado. Una de antes no cuenta (p. ej. la que acababa de fallar al pulsar otra vez «Comprobar ahora», mientras
 *  GitHub aún no enseña la nueva): las que ya había al pedirla desde este móvil (anotarEjecucionesVistas) y, sin esa
 *  lista (otro móvil, o tras recargar), las que ya habían acabado unos segundos antes de pedirla. */
function ejecucionFallidaTras(pedida) {
  if (enCurso()) return false;
  const t = Date.parse(pedida);
  const vistas = st.ejecVistas?.marca === pedida ? st.ejecVistas.ids : null;
  const r = (st.ejec || [])
    .filter((x) => Date.parse(x.created_at) >= t - 60e3 && !vistas?.has(x.id) && x.conclusion !== 'skipped' && x.conclusion !== 'cancelled')
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  return r?.status === 'completed' && ['failure', 'startup_failure', 'timed_out'].includes(r.conclusion) && (!!vistas || Date.parse(r.updated_at) >= t - 10e3);
}
const comprobandoCuenta = () => comprobacionDeCuenta() === 'comprobando';

/** Antes de pedir una comprobación de cuenta: la lista de ejecuciones, al día (si no se puede leer, la que había). */
async function refrescarEjecuciones(cx) {
  const ejec = await cx.ejecuciones().catch(() => undefined);
  if (cx === st.cx && ejec !== undefined) st.ejec = ejec;
}

/** Al pedir una comprobación de cuenta: las ejecuciones que ya se conocen no son la que lanza esa petición. */
function anotarEjecucionesVistas(marca) {
  st.ejecVistas = { marca, ids: new Set((st.ejec || []).map((x) => x.id)) };
}

function textoCuentaFallida({ pista = true } = {}) {
  const u = st.estado?.ultimaEjecucion;
  const pedida = cuentaPedida();
  const motivo = u?.peticion === pedida && u?.fin ? u.error : ejecucionFallidaTras(pedida) ? FALLO_GITHUB : '';
  const porque = motivo ? ` (${motivo})` : '';
  return `No se pudo comprobar tu cuenta${porque}. El bot lo reintentará en su próxima pasada${pista ? '; también puedes pedirlo con «Comprobar ahora»' : ''}.`;
}

/** Con la contraseña rechazada (y ninguna nueva por comprobar), «Comprobar ahora» volvería a probar la misma
 *  (podría bloquear la cuenta). */
const cuentaRechazada = () => st.estado?.credenciales?.estado === 'error' && !comprobacionDeCuenta();

function avisoCuenta() {
  const cred = st.estado?.credenciales;
  const c = cred?.estado;
  if ((c === 'ok' && !cuentaSinPedir()) || !tieneCredencialesGuardadas()) return null;
  const cuenta = comprobacionDeCuenta();
  if (cuenta === 'comprobando') {
    return h('section', { class: 'tarjeta' }, h('p', { class: 'alerta' }, `Comprobando tu cuenta con el Aulario… (${DESPUES_DE_APERTURA})`));
  }
  if (cuenta === 'fallida') {
    return h(
      'section',
      { class: 'tarjeta' },
      h('p', { class: 'alerta' }, textoCuentaFallida()),
      st.sondeo ? null : boton('Comprobar ahora', comprobarAhora, { secundario: true, deshabilitado: ocupado() }),
    );
  }
  if (c === 'error') {
    return h(
      'section',
      { class: 'tarjeta' },
      h(
        'p',
        { class: 'alerta mal' },
        cuentaSinPedir()
          ? `${SIN_PEDIR}: escribe otra vez la contraseña y pulsa «Guardar y comprobar».`
          : `${cred.mensaje || 'El Aulario no acepta tu usuario o contraseña.'} El bot no lo vuelve a intentar hasta que los cambies.`,
      ),
      boton('Cambiar usuario o contraseña', irACredenciales, { secundario: true }),
    );
  }
  return h(
    'section',
    { class: 'tarjeta' },
    h('p', { class: 'alerta' }, cuentaSinPedir() ? `${SIN_PEDIR}.` : st.esperandoCred || st.sondeo ? 'Comprobando tu cuenta con el Aulario…' : 'Tu cuenta aún no se ha comprobado con el Aulario.'),
    st.sondeo ? null : boton('Comprobar ahora', comprobarAhora, { secundario: true, deshabilitado: ocupado() }),
  );
}

// ---------------------------------------------------------------- reservar

function prefsEspacio() {
  return espacioActual()?.prefs || null;
}

/** Lo último que se eligió en este móvil: la hora una vez; las cabinas en cuanto llegue la lista. */
function aplicarPreferencias() {
  const p = prefsEspacio();
  const s = st.sel;
  if (!s.horasAplicadas) {
    const opciones = P.opcionesHora();
    s.desde = p && opciones.includes(p.desde) ? p.desde : '16:00';
    s.hasta = p && opciones.includes(p.hasta) && p.hasta > s.desde ? p.hasta : '18:00';
    if (p && P.ALTERNATIVAS.includes(p.alternativa)) s.alternativa = p.alternativa;
    s.horasAplicadas = true;
  }
  const aulas = new Map((st.estado?.catalogo?.aulas || []).map((a) => [a.codigo, a]));
  if (!s.cabinasAplicadas && aulas.size) {
    if (p && Array.isArray(p.cabinas) && !s.cabinas.length) s.cabinas = p.cabinas.filter((c) => aulas.has(c.codigo)).slice(0, MAX_CABINAS).map((c) => ({ ...aulas.get(c.codigo) }));
    s.cabinasAplicadas = true;
  }
  ajustarFin(st.estado?.reglas); // por si las normas (duración máxima) acaban de llegar
}

function guardarPrefs() {
  const e = espacioActual();
  if (!e) return;
  e.prefs = { desde: st.sel.desde, hasta: st.sel.hasta, alternativa: st.sel.alternativa, cabinas: st.sel.cabinas.map(({ codigo, nombre }) => ({ codigo, nombre })) };
  guardarAlmacen();
}

function maxMinutos(reglas) {
  return P.tiempoMaximo(reglas) || null;
}

function textoMaximo(reglas) {
  const u = reglas.unidadTiempo || 'min';
  const nl = reglas.noLectivosAparte && reglas.maxTiempoNL > 0 && reglas.maxTiempoNL !== reglas.maxTiempo ? ` (${reglas.maxTiempoNL} ${u} los días no lectivos)` : '';
  return `${reglas.maxTiempo} ${u}${nl}`;
}

function ajustarFin(reglas) {
  const s = st.sel;
  if (!P.esHora(s.desde) || !P.esHora(s.hasta)) return;
  const a = P.aMin(s.desde);
  let b = P.aMin(s.hasta);
  const max = maxMinutos(reglas);
  if (b <= a) b = a + 60;
  if (max && b - a > max) b = a + max;
  b = Math.min(b, P.aMin(P.HORA_MAX));
  if (b <= a) b = a + P.PASO_MIN;
  s.hasta = P.deMin(b);
}

function marcasDias() {
  const m = new Map();
  const ests = st.estado?.solicitudes || {};
  for (const s of st.doc?.solicitudes || []) {
    const e = ests[s.id];
    if (e?.estado === 'reservada') m.set(s.fecha, 'reservada');
    else if (P.estaPendiente(s, e, ahora()) && !m.has(s.fecha)) m.set(s.fecha, 'pedida');
  }
  for (const r of st.estado?.reservas || []) if (r.fecha) m.set(r.fecha, 'reservada');
  return m;
}

function calendario() {
  const hoy = P.fechaMadrid(ahora());
  if (!st.mes) {
    const [y, m] = hoy.split('-').map(Number);
    st.mes = { y, m };
  }
  const { y, m } = st.mes;
  const clave = `${y}-${dos(m)}`;
  const desfase = (P.diaSemana(`${clave}-01`) + 6) % 7;
  const diasMes = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const limite = P.sumarDias(hoy, P.DIAS_MAX_ADELANTO);
  const marcas = marcasDias();
  const celdas = [];
  for (let i = 0; i < desfase; i++) celdas.push(h('span', { 'aria-hidden': 'true' }));
  for (let d = 1; d <= diasMes; d++) {
    const f = `${clave}-${dos(d)}`;
    const fuera = f < hoy || f > limite || (f === hoy && !!st.estado?.reglas?.bloqueadoHoy);
    const elegido = st.sel.dias.has(f);
    const marca = marcas.get(f);
    celdas.push(
      h(
        'button',
        {
          type: 'button',
          class: ['dia', elegido && 'elegido', f === hoy && 'hoy', marca && `m-${marca}`].filter(Boolean).join(' '),
          'data-foco': `d:${f}`,
          disabled: fuera,
          'aria-pressed': elegido ? 'true' : 'false',
          'aria-label': `${P.nombreDia(f)} ${d}${marca === 'reservada' ? ', ya tienes reserva' : marca === 'pedida' ? ', ya pedido' : ''}`,
          onclick: () => {
            if (elegido) st.sel.dias.delete(f);
            else st.sel.dias.add(f);
            pintar(true);
          },
        },
        String(d),
      ),
    );
  }
  const mover = (n) => {
    let mm = st.mes.m + n;
    let yy = st.mes.y;
    if (mm < 1) {
      mm = 12;
      yy--;
    }
    if (mm > 12) {
      mm = 1;
      yy++;
    }
    st.mes = { y: yy, m: mm };
    pintar(true);
  };
  return h(
    'div',
    { class: 'calendario' },
    h(
      'div',
      { class: 'mes' },
      h('button', { type: 'button', class: 'mini', 'data-foco': 'mes:-1', disabled: clave <= hoy.slice(0, 7), 'aria-label': 'Mes anterior', onclick: () => mover(-1) }, '‹'),
      h('strong', { 'aria-live': 'polite' }, `${cap(P.nombreMes(m))} ${y}`),
      h('button', { type: 'button', class: 'mini', 'data-foco': 'mes:+1', disabled: clave >= limite.slice(0, 7), 'aria-label': 'Mes siguiente', onclick: () => mover(1) }, '›'),
    ),
    h('div', { class: 'semana', 'aria-hidden': 'true' }, ...['L', 'M', 'X', 'J', 'V', 'S', 'D'].map((x) => h('span', {}, x))),
    h('div', { class: 'rejilla' }, ...celdas),
    h('div', { class: 'leyenda' }, h('span', { class: 'l-pedida' }, 'pedido'), h('span', { class: 'l-reservada' }, 'reservado')),
  );
}

function selectorHorario(reglas) {
  const s = st.sel;
  const todas = P.opcionesHora();
  const desdeOps = todas.slice(0, -1);
  const max = maxMinutos(reglas);
  const hastaOps = todas.filter((t) => t > s.desde && (!max || P.aMin(t) - P.aMin(s.desde) <= max));
  const sel = (valor, ops, alCambiar, etiqueta) =>
    h('select', { 'aria-label': etiqueta, 'data-foco': `sel:${etiqueta}`, onchange: (ev) => alCambiar(ev.target.value) }, ...ops.map((t) => h('option', { value: t, selected: t === valor ? 'selected' : null }, t)));
  const dur = P.aMin(s.hasta) - P.aMin(s.desde);
  return [
    h(
      'div',
      { class: 'dos' },
      campo(
        'Desde',
        sel(
          s.desde,
          desdeOps,
          (v) => {
            s.desde = v;
            ajustarFin(reglas);
            pintar(true);
          },
          'Hora de inicio',
        ),
      ),
      campo(
        'Hasta',
        sel(
          s.hasta,
          hastaOps,
          (v) => {
            s.hasta = v;
            pintar(true);
          },
          'Hora de fin',
        ),
      ),
    ),
    h('p', { class: 'suave' }, `Duración: ${dur >= 60 ? `${Math.floor(dur / 60)} h${dur % 60 ? ` ${dur % 60} min` : ''}` : `${dur} min`}${max ? ` · máximo del conservatorio: ${textoMaximo(reglas)}` : ''}.`),
    st.sel.dias.has(P.fechaMadrid(ahora())) ? h('p', { class: 'suave' }, `Para hoy, solo horas que empiecen después de las ${P.horaMadrid(new Date(ahora().getTime() + 5 * 60000))}.`) : null,
    h('p', { class: 'suave' }, HORARIO_CENTRO),
  ];
}

function filasCabinas(aulas) {
  const q = P.normalizar(st.sel.filtro);
  const filtradas = aulas.filter((a) => !q || P.normalizar(`${a.nombre} ${a.servicios}`).includes(q));
  if (!filtradas.length) return [h('p', { class: 'vacio-lista' }, 'Ninguna cabina coincide con la búsqueda.')];
  return filtradas.slice(0, 300).map((a) => {
    const i = st.sel.cabinas.findIndex((c) => c.codigo === a.codigo);
    return h(
      'button',
      { type: 'button', class: `cabina${i >= 0 ? ' elegida' : ''}`, 'data-foco': `c:${a.codigo}`, 'aria-pressed': i >= 0 ? 'true' : 'false', onclick: () => alternarCabina(a) },
      h('span', { class: 'nombre' }, a.nombre),
      i >= 0 ? h('span', { class: 'orden' }, `${i + 1}.ª`) : null,
      a.servicios ? h('span', { class: 'serv' }, a.servicios) : null,
    );
  });
}

function alternarCabina(a) {
  const s = st.sel;
  const i = s.cabinas.findIndex((c) => c.codigo === a.codigo);
  if (i >= 0) s.cabinas.splice(i, 1);
  else if (s.cabinas.length >= MAX_CABINAS) return toast(`Como mucho ${MAX_CABINAS} cabinas, en orden de preferencia`, 'aviso');
  else s.cabinas.push({ codigo: a.codigo, nombre: a.nombre, servicios: a.servicios });
  pintar(true);
}

function selectorCabinas() {
  const aulas = st.estado?.catalogo?.aulas || [];
  const s = st.sel;
  const elegidas = s.cabinas.length
    ? h(
        'ol',
        { class: 'elegidas' },
        ...s.cabinas.map((c, i) =>
          h(
            'li',
            {},
            h('span', { class: 'orden' }, `${i + 1}.ª`),
            h('span', { class: 'nombre' }, c.nombre || c.codigo),
            h(
              'button',
              {
                type: 'button',
                class: 'mini',
                'aria-label': `Quitar ${c.nombre || c.codigo}`,
                onclick: () => {
                  s.cabinas.splice(i, 1);
                  pintar(true);
                },
              },
              '✕',
            ),
          ),
        ),
      )
    : null;
  if (!aulas.length) {
    return [
      elegidas,
      h('p', { class: 'alerta' }, 'Aún no tengo la lista de cabinas: se descarga al comprobar tu cuenta con el Aulario.'),
      boton('Comprobar ahora', comprobarAhora, { secundario: true, ocupado: !!st.sondeo, deshabilitado: ocupado() || cuentaRechazada() || comprobandoCuenta() }),
    ];
  }
  const lista = h('div', { class: 'lista-cabinas', 'data-scroll': 'cabinas', role: 'group', 'aria-label': 'Cabinas' }, ...filasCabinas(aulas));
  return [
    h('p', { class: 'suave' }, s.cabinas.length ? 'Tu orden de preferencia:' : `Toca hasta ${MAX_CABINAS} cabinas, en orden de preferencia.`),
    elegidas,
    h('input', {
      type: 'search',
      class: 'buscar',
      placeholder: `Buscar entre ${aulas.length} salas (nombre, piano…)`,
      'aria-label': 'Buscar cabina',
      value: s.filtro,
      oninput: (ev) => {
        s.filtro = ev.target.value;
        lista.replaceChildren(...filasCabinas(aulas));
      },
    }),
    lista,
  ];
}

function selectorAlternativa() {
  const s = st.sel;
  if (!s.cabinas.length) return h('p', { class: 'suave' }, 'Sin elegir cabina, el bot cogerá cualquiera que esté libre.');
  const ops = [
    ['parecida', 'Probar otra parecida', 'Del mismo tipo y con los mismos servicios que tu 1.ª'],
    ['cualquiera', 'Cualquier cabina libre', ''],
    ['no', 'Solo las que he elegido', 'Si están ocupadas, lo reintenta más tarde por si alguien anula'],
  ];
  return h(
    'fieldset',
    { class: 'opciones' },
    h('legend', {}, 'Si tus cabinas están ocupadas'),
    ...ops.map(([v, t, d]) =>
      h(
        'label',
        { class: 'opcion' },
        h('input', {
          type: 'radio',
          name: 'alternativa',
          'data-foco': `alt:${v}`,
          value: v,
          checked: s.alternativa === v,
          onchange: () => {
            s.alternativa = v;
            pintar(true);
          },
        }),
        h('span', {}, h('strong', {}, t), d ? h('small', {}, d) : null),
      ),
    ),
  );
}

function borradores() {
  const s = st.sel;
  const alternativa = s.cabinas.length ? s.alternativa : 'cualquiera';
  return [...s.dias].sort().map((fecha) => ({
    id: P.nuevoId(),
    fecha,
    desde: s.desde,
    hasta: s.hasta,
    cabinas: s.cabinas.map(({ codigo, nombre, servicios }) => ({ codigo, nombre, ...(servicios ? { servicios } : {}) })),
    alternativa,
    creada: new Date().toISOString(),
  }));
}

/** Lo elegido, separado en lo que se puede programar y lo que no (con el motivo). */
function revisarSeleccion() {
  const t = ahora();
  const hoy = P.fechaMadrid(t);
  const reglas = st.estado?.reglas || null;
  const ests = st.estado?.solicitudes || {};
  const nuevas = [];
  const omitidas = [];
  const cruza = (x, s) => x.fecha === s.fecha && P.aMin(x.desde) < P.aMin(s.hasta) && P.aMin(x.hasta) > P.aMin(s.desde);
  for (const s of borradores()) {
    const e = P.validarSolicitud(s, { reglas, hoy, ahora: t });
    if (e.length) {
      omitidas.push(`${P.fechaCorta(s.fecha)}: ${e[0]}`);
      continue;
    }
    // Una persona no puede estar en dos cabinas a la vez: ni pedidos que se crucen, ni con reservas que ya tenga
    const pedido = (st.doc?.solicitudes || []).find((x) => cruza(x, s) && (P.estaPendiente(x, ests[x.id], t) || ests[x.id]?.estado === 'reservada'));
    if (pedido) {
      omitidas.push(`${P.fechaCorta(s.fecha)}: ya lo tienes pedido de ${pedido.desde} a ${pedido.hasta}`);
      continue;
    }
    const r = P.reservaQueCubre(st.estado?.reservas, s) || P.reservaQueSolapa(st.estado?.reservas, s);
    if (r) {
      omitidas.push(`${P.fechaCorta(s.fecha)}: ya tienes reserva de ${r.desde} a ${r.hasta}`);
      continue;
    }
    nuevas.push(s);
  }
  return { nuevas, omitidas, avisos: avisosLimite(nuevas, reglas, hoy) };
}

/** Avisos (no impiden programar) si lo pedido pasa del máximo de reservas del conservatorio. */
function avisosLimite(nuevas, reglas, hoy) {
  if (!nuevas.length || !reglas) return [];
  const ests = st.estado?.solicitudes || {};
  const t = ahora();
  // Con normas aparte para días no lectivos no se sabe qué días lo son: se avisa solo si pasa del mayor de los dos
  // (y si uno de los dos no tiene límite, no se avisa)
  const tope = (a, b) => (!reglas.noLectivosAparte ? a : a > 0 && b > 0 ? Math.max(a, b) : 0);
  const porDia = tope(reglas.maxReservasDia, reglas.maxReservasDiaNL);
  const total = tope(reglas.maxReservasTotal, reglas.maxReservasTotalNL);
  const reservas = (st.estado?.reservas || []).filter((r) => r.fecha >= hoy);
  // Lo pedido que ya sale en la lista del Aulario (p. ej. por confirmar) ya está contado en `reservas`
  const pedidas = (st.doc?.solicitudes || []).filter((x) => P.estaPendiente(x, ests[x.id], t) && !P.reservaQueCubre(reservas, x));
  const todas = [...reservas, ...pedidas, ...nuevas];
  const out = [];
  if (porDia > 0) {
    const n = new Map();
    for (const x of todas) n.set(x.fecha, (n.get(x.fecha) || 0) + 1);
    const pasan = [...new Set(nuevas.map((x) => x.fecha))].filter((f) => n.get(f) > porDia);
    if (pasan.length) out.push(`El conservatorio deja ${porDia} reserva${porDia > 1 ? 's' : ''} por día: ${pasan.map(P.fechaCorta).join(', ')} no se podrá${pasan.length > 1 ? 'n' : ''} reservar entero${pasan.length > 1 ? 's' : ''}.`);
  }
  if (total > 0 && todas.length > total) {
    out.push(`El conservatorio deja tener ${total} reserva${total > 1 ? 's' : ''} a la vez: el bot conseguirá las que quepan y el resto solo si se libera hueco (al pasar o anular alguna).`);
  }
  return out;
}

async function programar() {
  const { nuevas, omitidas } = revisarSeleccion();
  if (!nuevas.length) return toast(omitidas[0] || 'Elige al menos un día', 'mal', 7000);
  guardarPrefs();
  const ok = await guardarDoc((o) => ({ ...o, solicitudes: [...o.solicitudes, ...nuevas] }), `App: ${nuevas.length} día(s) pedidos`);
  if (!ok) return;
  st.sel.dias.clear();
  st.vista = 'dias';
  toast(`${nuevas.length === 1 ? 'Día programado' : `${nuevas.length} días programados`}. El bot lo intentará en cuanto se abra la reserva.${omitidas.length ? ` (${omitidas.length} omitido${omitidas.length > 1 ? 's' : ''})` : ''}`, 'ok', 7000);
  pintar(true);
  window.scrollTo(0, 0);
}

function vistaReservar() {
  const reglas = st.estado?.reglas || null;
  const n = st.sel.dias.size;
  const { nuevas, omitidas, avisos } = n ? revisarSeleccion() : { nuevas: [], omitidas: [], avisos: [] };
  const k = nuevas.length;
  return [
    avisoCuenta(),
    seccion('1 · ¿Qué días?', calendario(), h('p', { class: 'suave' }, n ? `${n} día${n > 1 ? 's' : ''} elegido${n > 1 ? 's' : ''}.` : 'Toca los días en los que quieres cabina.')),
    seccion('2 · ¿A qué hora?', ...selectorHorario(reglas)),
    seccion('3 · ¿Qué cabina?', ...selectorCabinas(), selectorAlternativa()),
    h(
      'div',
      { class: 'accion-fija' },
      omitidas.length ? h('p', { class: 'alerta mal' }, omitidas[0], omitidas.length > 1 ? ` (y ${omitidas.length - 1} más)` : '') : null,
      ...avisos.map((a) => h('p', { class: 'alerta' }, a)),
      boton(n ? (k ? `Programar ${k} día${k > 1 ? 's' : ''}` : 'Revisa lo elegido') : 'Elige algún día', programar, { primario: true, ocupado: ocupado(), deshabilitado: !k, foco: 'programar' }),
    ),
    consejoInstalar(),
  ];
}

// ---------------------------------------------------------------- mis días

const ordenSol = (a, b) => (a.fecha + a.desde < b.fecha + b.desde ? -1 : 1);

function estadoDe(s) {
  return st.estado?.solicitudes?.[s.id] || { estado: 'pendiente' };
}

function textoCabinas(s) {
  if (!s.cabinas?.length) return 'cualquier cabina';
  const nombres = s.cabinas.map((c) => c.nombre || c.codigo).join(' › ');
  return s.alternativa === 'no' ? nombres : `${nombres} (o ${s.alternativa === 'cualquiera' ? 'cualquiera' : 'parecida'})`;
}

/** Comienzo (Date) de un tramo 'AAAA-MM-DD' + 'HH:MM' de Madrid, o null si no es válido. */
function inicioDeTramo(fecha, desde) {
  return P.esFecha(fecha) && P.esHora(desde) ? P.instanteMadrid(fecha, desde) : null;
}

/** Antes de una apertura `cuando`: el despertador ya tenía que haber arrancado la pasada que la atiende y no hay ninguna
 *  en marcha ni otra por llegar antes (90 s: lo que tarda en salir la suya). null si no es el caso. */
function sinArrancar(cuando, t) {
  const d = st.perfil?.despertador;
  if (!st.ejec || enCurso() || st.sondeo || !d?.length) return null;
  const desp = P.proximaPasada('', new Date(cuando.getTime() - 10 * 60e3), d);
  if (!(desp < cuando)) return null;
  const desde = new Date(t - 90e3);
  // El despertador suena aunque HORAS_BOT sea |ninguna| (solo filtra las programadas)
  if (P.proximaPasada('', desde, d) < cuando || P.proximaAntesDe(cuando, st.horasBot, desde)) return null;
  const extra = comprobandoCuenta()
    ? 'Ya hay una comprobación pedida que el bot aún no ha empezado: resérvalo en la app oficial del Aulario.'
    : 'Pulsa «Comprobar ahora» en Ajustes (lo arranca y espera a la apertura) o resérvalo en la app oficial del Aulario.';
  return { clase: 'mal', ico: 'alerta', texto: `Se abre ${P.cuandoBonito(cuando, t)} y el bot no ha arrancado`, extra };
}

function describir(s, e) {
  const t = ahora();
  // En pausa o con la contraseña rechazada el bot no reserva: ningún «nuevo intento». Tampoco uno que llegue con la
  // franja ya empezada
  const parado = !!st.perfil?.pausado || cuentaRechazada();
  const inicio = inicioDeTramo(s.fecha, s.desde);
  const proxPasada = parado ? null : P.proximaAntesDe(inicio, st.horasBot, t, st.perfil?.despertador);
  const repesca = proxPasada ? ` · nuevo intento ${P.cuandoBonito(proxPasada, t)}` : '';
  // …y antes de la apertura tampoco «estará atento»: el bot sale «pausado» o «credenciales_incorrectas» sin entrar
  const quieto = !parado ? null : st.perfil?.pausado ? { ico: 'pausa', txt: 'el bot está en pausa' } : { ico: 'alerta', txt: 'con la contraseña rechazada el bot no lo intentará' };
  switch (e.estado) {
    case 'reservada':
      return { clase: 'ok', ico: 'check', texto: 'Reservada' };
    case 'por_confirmar':
      if (P.reservaQueCubre(st.estado?.reservas || [], s)) return { clase: 'ok', ico: 'reloj', texto: 'Ya sale en tu lista de reservas: se confirmará en la próxima pasada' };
      return { clase: '', ico: 'reloj', texto: e.motivo === 'confirmar' ? 'El Aulario dijo que sí: comprobando que sale en tu lista' : 'Comprobando si la reserva entró', extra: e.mensaje };
    case 'esperando': {
      const cuando = e.proximo ? new Date(e.proximo) : null;
      const yaPaso = !!cuando && cuando <= t;
      if (e.motivo === 'fuera_de_plazo') return { clase: '', ico: 'reloj', texto: `El Aulario aún no deja reservarlo${cuando && !yaPaso && !parado ? ` · lo intento ${P.cuandoBonito(cuando, t)}` : repesca}`, extra: e.mensaje };
      // La apertura ya pasó y ninguna pasada la ha atendido (GitHub no garantiza arrancar el bot a su hora). Que no
      // diga «estará atento»
      if (yaPaso) {
        const cuandoTxt = P.cuandoBonito(cuando, t);
        const hace = t - cuando;
        // Como el bot: en pausa, o con la contraseña rechazada y nada nuevo que comprobar, ninguna pasada lo intenta
        if (st.perfil?.pausado) return { clase: '', ico: 'pausa', texto: `Se abrió ${cuandoTxt} con el bot en pausa`, extra: 'Reanúdalo en Ajustes o resérvalo en la app oficial del Aulario.' };
        if (cuentaRechazada()) return { clase: 'mal', ico: 'alerta', texto: `Se abrió ${cuandoTxt}, pero el Aulario rechaza tu contraseña`, extra: 'Cámbiala en Ajustes o resérvalo en la app oficial del Aulario.' };
        // Una pasada en marcha la está atendiendo. Sin poder leer las ejecuciones (token sin Actions), los primeros
        // minutos se le da tiempo a la que la atiende para guardar lo que ha hecho
        if (enCurso() || st.sondeo || (!st.ejec && hace < APERTURA_EN_CURSO_MS)) {
          return { clase: '', ico: 'reloj', texto: hace < 15 * 60000 ? 'Se acaba de abrir: el bot lo está intentando…' : 'El bot lo está intentando…' };
        }
        const otraVez = `Si lo necesitas, resérvalo en la app oficial del Aulario${repesca ? ': el bot lo seguirá intentando' : ''}.`;
        // La pasada que arrancó para la apertura (la del despertador espera desde las 21:53) llegó, pero acabó en error
        // Un error de una pasada posterior (p. ej. una push a las 22:12) no es de la apertura si las ejecuciones de GitHub
        // llegan hasta antes de ella y ninguna arrancó a esa hora; si no llegan tan atrás, no se sabe
        const u = st.estado?.ultimaEjecucion;
        const desdeAp = cuando.getTime() - 10 * 60000;
        const hastaAp = cuando.getTime() + 5 * 60000;
        const arranque = (r) => Date.parse(r.run_started_at || r.created_at);
        const noLlego =
          Date.parse(u?.inicio) > hastaAp &&
          !!st.ejec?.some((r) => arranque(r) < desdeAp) &&
          !st.ejec.some((r) => r.conclusion !== 'skipped' && r.conclusion !== 'cancelled' && arranque(r) >= desdeAp && arranque(r) <= hastaAp);
        if (u?.resultado === 'error' && Date.parse(u.inicio) >= desdeAp && !noLlego) {
          const error = String(u.error || '').trim().replace(/[.\s]+$/, '');
          return { clase: 'mal', ico: 'alerta', texto: `No se pudo intentar en la apertura (${cuandoTxt})${repesca}`, extra: `${error ? `${error}. ` : ''}${otraVez}` };
        }
        // Sin poder ver las ejecuciones (token sin «Actions», o no se pudieron leer) el estado puede ser el de antes de la
        // pasada que la atendió: no se sabe si llegó
        if (!st.ejec) return { clase: '', ico: 'reloj', texto: `Se abrió ${cuandoTxt}: la app no puede ver si el bot lo consiguió`, extra: 'Vuelve a abrir la app en un rato para ver el resultado.' };
        return { clase: 'mal', ico: 'alerta', texto: `El bot no llegó a la apertura (${cuandoTxt})${repesca}`, extra: otraVez };
      }
      // Aún no se ha abierto, pero el despertador ya tenía que haber arrancado la pasada que la atiende y no hay ninguna
      // en marcha ni otra por llegar antes (90 s: lo que tarda en salir la suya). En pausa o con la contraseña rechazada,
      // no: «Comprobar ahora» no lo arreglaría
      const sin = cuando && !parado ? sinArrancar(cuando, t) : null;
      if (sin) return sin;
      return { clase: '', ico: cuando ? quieto?.ico || 'diana' : 'diana', texto: cuando ? `Se abre ${P.cuandoBonito(cuando, t)} · ${quieto?.txt || 'el bot estará atento'}` : `Esperando a que se abra${repesca}` };
    }
    case 'sin_hueco':
      if (e.motivo === 'solape') return { clase: 'mal', ico: 'alerta', texto: 'Se cruza con otra reserva tuya', extra: e.mensaje };
      if (e.motivo === 'limite' || e.motivo === 'bloqueado' || e.motivo === 'aviso' || e.motivo === 'horario') return { clase: '', ico: 'alerta', texto: `El Aulario no lo deja reservar por ahora${repesca}`, extra: e.mensaje };
      return { clase: '', ico: 'reloj', texto: `Sin cabina libre por ahora${repesca}`, extra: e.mensaje };
    case 'error':
      return { clase: 'mal', ico: 'alerta', texto: e.motivo === 'contrasena' ? 'Contraseña rechazada' : 'No se pudo reservar', extra: e.mensaje };
    case 'bloqueado':
      return { clase: 'mal', ico: 'pausa', texto: 'Reservas cerradas por el conservatorio', extra: e.mensaje };
    case 'caducada':
      if (e.motivo === 'sin_confirmar') return { clase: 'apagada', ico: 'alerta', texto: 'No se pudo confirmar si entró', extra: e.mensaje };
      return { clase: 'apagada', ico: 'nada', texto: e.intentos ? 'No se consiguió' : 'La hora ya pasó', extra: e.intentos ? e.mensaje : '' };
    case 'anulada':
      return { clase: 'apagada', ico: 'nada', texto: 'Anulada', extra: e.mensaje };
    case 'invalida':
      return { clase: 'mal', ico: 'alerta', texto: 'Petición no válida', extra: e.mensaje };
    case 'no_permitido':
      return { clase: 'mal', ico: 'alerta', texto: 'No permitido', extra: e.mensaje };
    default: {
      const ap = P.aperturaDe(s, st.estado?.reglas || null, st.perfil?.apertura).cuando;
      if (ap && ap > t) return (!quieto && sinArrancar(ap, t)) || { clase: '', ico: quieto?.ico || 'diana', texto: `Se abre ${P.cuandoBonito(ap, t)} · ${quieto?.txt || 'el bot estará atento'}` };
      if (quieto) return { clase: '', ico: quieto.ico, texto: `Pendiente: ${quieto.txt}` };
      return { clase: '', ico: 'reloj', texto: st.sondeo || enCurso() ? 'El bot lo está mirando…' : 'Pendiente: el bot lo mirará en breve' };
    }
  }
}

/** Una anulación pedida: «Anulando…» los primeros minutos; si tarda más, cuándo lo vuelve a intentar el bot. */
function textoAnulando(id, inicio = null) {
  const t = ahora();
  const a = (st.doc?.anular || []).find((x) => x.id === String(id));
  const pedida = Date.parse(a?.pedida);
  // Una pasada que empezó después de pedirla ya la está haciendo; una de antes no la conoce
  const lanzada = st.ejec?.some((r) => r.status === 'in_progress' && Date.parse(r.run_started_at || r.created_at) >= pedida);
  // Con la contraseña rechazada (y ninguna nueva por comprobar) el bot no entra en el Aulario: tampoco anula
  if (cuentaRechazada()) return 'Anulación pendiente: con la contraseña rechazada el bot no puede hacerla (cámbiala en Ajustes o anúlala en la app oficial)';
  if (!(t - pedida > 5 * 60e3) || lanzada || st.sondeo) return 'Anulando… (el bot lo hace en un minuto)';
  if (enCurso()) return 'Anulación pedida: el bot la hará en cuanto pueda (como tarde, al acabar la pasada en curso)';
  // (en pausa sí anula) Un intento con la franja empezada no sirve
  const prox = P.proximaAntesDe(inicio, st.horasBot, t, st.perfil?.despertador);
  return `Anulación pendiente: no se pudo hacer aún${prox ? ` · nuevo intento ${P.cuandoBonito(prox, t)}` : ''}`;
}

function tarjetaSolicitud(s) {
  const e = estadoDe(s);
  const reservada = e.estado === 'reservada';
  const anulando = reservada && e.reservaId && (st.doc?.anular || []).some((a) => a.id === String(e.reservaId));
  const d = anulando ? { clase: 'ok', ico: 'reloj', texto: textoAnulando(e.reservaId, inicioDeTramo(s.fecha, e.reserva?.desde || s.desde)) } : describir(s, e);
  const [, mm, dd] = s.fecha.split('-').map(Number);
  const desde = reservada && e.reserva?.desde ? e.reserva.desde : s.desde;
  const hasta = reservada && e.reserva?.hasta ? e.reserva.hasta : s.hasta;
  const accion = anulando
    ? null
    : reservada && e.reservaId && s.fecha >= P.fechaMadrid(ahora())
      ? boton('Anular', () => anularReserva(e.reservaId, e.aula, s), { mini: true, peligro: true, deshabilitado: ocupado(), etiqueta: `Anular la reserva del ${P.fechaCorta(s.fecha)} ${desde}` })
      : boton(P.FINALES.has(e.estado) ? 'Borrar' : 'Quitar', () => quitarSolicitud(s, e), { mini: true, deshabilitado: ocupado(), etiqueta: `Quitar ${P.fechaCorta(s.fecha)} ${s.desde}` });
  return h(
    'article',
    { class: `sol ${d.clase}` },
    h('div', { class: 'fecha' }, h('span', { class: 'ds' }, P.fechaCorta(s.fecha).split(' ')[0]), h('span', { class: 'num' }, String(dd)), h('span', { class: 'mm' }, P.nombreMes(mm).slice(0, 3))),
    h(
      'div',
      { class: 'cuerpo' },
      h('div', { class: 'linea1' }, h('strong', {}, `${desde}–${hasta}`), ' · ', reservada ? e.aula || 'cabina' : textoCabinas(s)),
      h('div', { class: 'linea2' }, icono(d.ico, 14), h('span', {}, d.texto)),
      reservada && !anulando && s.fecha >= P.fechaMadrid(ahora())
        ? h('div', { class: 'linea3' }, enlaceExterno('Añadir a mi calendario', urlCalendario({ fecha: s.fecha, desde, hasta, aula: e.aula })))
        : d.extra
          ? h('div', { class: 'linea3' }, d.extra)
          : null,
    ),
    h('div', { class: 'acciones' }, accion),
  );
}

async function quitarSolicitud(s, e) {
  if (ocupado()) return;
  const reservada = e.estado === 'reservada';
  const pregunta = reservada
    ? `¿Quitar ${P.fechaCorta(s.fecha)} de la lista? La reserva en el conservatorio se mantiene (para liberarla usa «Anular»).`
    : `¿Dejar de intentar ${P.fechaCorta(s.fecha)} ${s.desde}–${s.hasta}?`;
  if (!window.confirm(pregunta)) return;
  await guardarDoc((o) => ({ ...o, solicitudes: o.solicitudes.filter((x) => x.id !== s.id) }), 'App: día quitado');
}

async function anularReserva(reservaId, aula, s = null) {
  if (ocupado()) return;
  if (!window.confirm(`¿Anular la reserva${aula ? ` de ${aula}` : ''}${s ? ` del ${P.fechaCorta(s.fecha)}` : ''}? Se libera la cabina en el conservatorio.`)) return;
  // El día se queda en la lista («Anulando…»); el bot lo marca como anulado cuando el Aulario lo confirma
  const id = String(reservaId);
  const ok = await guardarDoc((o) => ({ ...o, anular: [...o.anular.filter((a) => a.id !== id), { id, pedida: new Date().toISOString() }] }), 'App: anular reserva');
  if (!ok) return;
  if (cuentaRechazada()) toast('Anulación pedida, pero con la contraseña rechazada el bot no puede hacerla: cámbiala en Ajustes o anúlala en la app oficial.', 'aviso', 7000);
  else toast('Anulación pedida. El bot la hace en un minuto.');
}

function vistaDias() {
  const hoy = P.fechaMadrid(ahora());
  const sols = [...(st.doc?.solicitudes || [])].sort(ordenSol);
  const actuales = [];
  const pasadas = [];
  for (const s of sols) {
    const e = estadoDe(s);
    const vigente = s.fecha >= hoy && (!P.FINALES.has(e.estado) || e.estado === 'reservada');
    (vigente ? actuales : pasadas).push(s);
  }
  const anulando = new Set((st.doc?.anular || []).map((a) => a.id));
  // Las reservas que ya salen arriba (reservadas, o por confirmar y ya en la lista) no se repiten abajo
  const ligadas = new Set();
  for (const s of sols) {
    const e = estadoDe(s);
    if (e.estado === 'reservada' && e.reservaId) ligadas.add(String(e.reservaId));
    else if (!P.FINALES.has(e.estado) || e.estado === 'reservada') {
      const r = P.reservaQueCubre(st.estado?.reservas || [], s);
      if (r) ligadas.add(String(r.id));
    }
  }
  const otras = [...(st.estado?.reservas || [])].filter((r) => !ligadas.has(String(r.id))).sort((a, b) => (a.fecha + a.desde < b.fecha + b.desde ? -1 : 1));
  const comprobadas = st.estado?.reservasActualizado ? `Reservas del Aulario comprobadas ${P.haceCuanto(new Date(st.estado.reservasActualizado), ahora())}.` : '';
  return [
    h('div', { class: 'seccion-titulo' }, h('h2', {}, 'Próximos días')),
    actuales.length ? actuales.map(tarjetaSolicitud) : h('p', { class: 'tarjeta vacio-lista' }, 'No tienes días pedidos. Ve a «Reservar».'),
    comprobadas && !otras.length ? h('p', { class: 'suave' }, comprobadas) : null,
    otras.length ? h('div', { class: 'seccion-titulo' }, h('h2', {}, 'Otras reservas tuyas en el Aulario')) : null,
    otras.length ? h('p', { class: 'suave' }, `Hechas fuera de esta app. ${comprobadas}`) : null,
    otras.length
      ? otras.map((r) =>
          h(
            'article',
            { class: 'sol ok' },
            h(
              'div',
              { class: 'fecha' },
              h('span', { class: 'ds' }, P.fechaCorta(r.fecha).split(' ')[0]),
              h('span', { class: 'num' }, String(+r.fecha.slice(8))),
              h('span', { class: 'mm' }, P.nombreMes(+r.fecha.slice(5, 7)).slice(0, 3)),
            ),
            h(
              'div',
              { class: 'cuerpo' },
              h('div', { class: 'linea1' }, h('strong', {}, `${r.desde}–${r.hasta}`), ' · ', r.aula || 'cabina'),
              h('div', { class: 'linea2' }, anulando.has(r.id) ? textoAnulando(r.id, inicioDeTramo(r.fecha, r.desde)) : enlaceExterno('Añadir a mi calendario', urlCalendario(r))),
            ),
            h('div', { class: 'acciones' }, anulando.has(r.id) ? null : boton('Anular', () => anularReserva(r.id, r.aula), { mini: true, peligro: true, deshabilitado: ocupado(), etiqueta: `Anular ${r.aula} el ${P.fechaCorta(r.fecha)} ${r.desde}` })),
          ),
        )
      : null,
    pasadas.length
      ? h(
          'details',
          { class: 'tarjeta', open: st.verAnteriores, ontoggle: (ev) => (st.verAnteriores = ev.target.open) },
          h('summary', {}, `Anteriores y descartados (${pasadas.length})`),
          pasadas.slice(-30).reverse().map(tarjetaSolicitud),
          boton(
            'Limpiar anteriores',
            async () => {
              const ids = new Set(pasadas.map((s) => s.id));
              await guardarDoc((o) => ({ ...o, solicitudes: o.solicitudes.filter((x) => !ids.has(x.id)) }), 'App: limpiar anteriores');
            },
            { secundario: true, deshabilitado: ocupado() },
          ),
        )
      : null,
  ];
}

function urlCalendario(r) {
  const compacta = (f, hh) => `${f.replace(/-/g, '')}T${hh.replace(':', '')}00`;
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: `Cabina · ${r.aula || 'RCSMM'}`,
    dates: `${compacta(r.fecha, r.desde)}/${compacta(r.fecha, r.hasta)}`,
    ctz: P.ZONA,
    location: 'Real Conservatorio Superior de Música de Madrid',
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}

// ---------------------------------------------------------------- ajustes

async function compartirEnlace(e) {
  const url = crearEnlace(e);
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Cabina RCSMM', url });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return; // lo canceló
    }
  }
  await copiar(url);
}

async function copiar(texto) {
  try {
    await navigator.clipboard.writeText(texto);
    toast('Copiado');
  } catch {
    window.prompt('Copia el texto:', texto);
  }
}

function textoApertura() {
  const ap = st.perfil?.apertura;
  if (ap?.modo === 'manual') {
    return `Ajustado a mano: el bot lo prueba ${ap.dias} día${ap.dias === 1 ? '' : 's'} antes a las ${ap.hora} y, si aún no le deja, cada día a esa misma hora (solo a esa hora).`;
  }
  const r = st.estado?.reglas;
  if (!r) return 'Aún no lo sé: lo veré al comprobar tu cuenta con el Aulario.';
  if (r.diasVista > 0) {
    const nl = r.noLectivosAparte && r.diasVistaNL > 0 && r.diasVistaNL !== r.diasVista;
    const hv = P.HORA_APERTURA_VISPERA;
    if (nl) {
      return `El Aulario deja reservar con ${r.diasVista} días de antelación (${r.diasVistaNL} los días no lectivos). En el RCSMM el plazo se abre a las ${hv} de la víspera: el bot lo prueba entonces, en la fecha más temprana; si aún no le deja, a las 00:00 y en la otra fecha, y después cada día a esas horas.`;
    }
    const ej = P.sumarDias(P.fechaMadrid(ahora()), r.diasVista + 3);
    const ap = P.aperturaDe({ fecha: ej, desde: '16:00' }, r, null).cuando;
    const ejemplo = ap ? ` (p. ej. el ${P.fechaCorta(ej)} se abre el ${P.fechaCorta(P.fechaMadrid(ap))} a las ${P.horaMadrid(ap)})` : '';
    return `El Aulario deja reservar con ${r.diasVista} día${r.diasVista > 1 ? 's' : ''} de antelación. En el RCSMM el plazo se abre a las ${hv} de la víspera${ejemplo}. El bot lo prueba entonces; si aún no le deja, a las 00:00, y después cada día a esas horas.`;
  }
  if (r.horasVista > 0) return `El Aulario deja reservar con ${r.horasVista} horas de antelación. El bot lo prueba justo en ese momento.`;
  return 'El Aulario no marca antelación: el bot lo intenta en cada pasada.';
}

function ajustesApertura() {
  const ap = st.perfil.apertura;
  const manual = ap.modo === 'manual';
  if (manual && !st.formApertura) st.formApertura = { abierto: true, dias: String(ap.dias), hora: ap.hora };
  const f = st.formApertura; // null = cerrado; abierto sin guardar = aún sigue en automático
  const abierto = !!f?.abierto;
  return seccion(
    '¿Cuándo se abren las reservas?',
    h('p', {}, textoApertura()),
    h(
      'label',
      { class: 'interruptor' },
      h('span', {}, 'Ajustarlo a mano'),
      h('input', {
        type: 'checkbox',
        role: 'switch',
        'data-foco': 'sw:apertura',
        checked: abierto,
        disabled: ocupado(),
        onchange: async (ev) => {
          if (ev.target.checked) {
            // Aún no se guarda nada: se abre el formulario con lo que hace el bot solo (22:00 de la víspera)
            const n = st.estado?.reglas?.diasVista;
            st.formApertura = { abierto: true, dias: String(n > 0 ? n + 1 : 7), hora: P.HORA_APERTURA_VISPERA };
            pintar(true);
            return;
          }
          st.formApertura = null;
          if (!manual) return pintar(true);
          const cx = st.cx;
          const antes = st.perfil.apertura;
          st.perfil.apertura = { modo: 'auto' }; // se ve el cambio enseguida
          if (await guardarPerfil({ apertura: { modo: 'auto' } }, 'App: apertura automática')) toast('Vuelve a la hora automática');
          else if (cx === st.cx && st.perfil) {
            st.perfil.apertura = antes;
            st.formApertura = null;
            pintar(true);
          }
        },
      }),
    ),
    abierto
      ? [
          h(
            'div',
            { class: 'dos' },
            campo('Días antes', entrada(f, 'dias', { type: 'number', inputmode: 'numeric', min: 0, max: 60 })),
            campo('A las', h('select', { 'data-foco': 'apertura:hora', onchange: (ev) => (f.hora = ev.target.value) }, ...P.opcionesHora('00:00', '23:45').map((t) => h('option', { value: t, selected: t === f.hora ? 'selected' : null }, t)))),
          ),
          boton(
            'Guardar',
            async () => {
              const dias = Number.parseInt(f.dias, 10);
              if (!Number.isInteger(dias) || dias < 0 || dias > 60) return toast('Pon entre 0 y 60 días', 'mal');
              if (!P.esHora(f.hora)) return toast('Elige la hora', 'mal');
              if (await guardarPerfil({ apertura: { modo: 'manual', dias, hora: f.hora } }, 'App: apertura manual')) {
                st.formApertura = null; // se vuelve a rellenar con lo guardado
                toast('Guardado');
              }
            },
            { secundario: true, ocupado: ocupado() },
          ),
          h(
            'p',
            { class: 'suave' },
            manual ? '' : 'Aún no está guardado: sigue en automático hasta que pulses «Guardar». ',
            'Úsalo solo si sabes que el plazo se abre a otra hora: el bot se pondrá en guardia justo entonces, y solo a esa hora.',
          ),
        ]
      : null,
  );
}

function ajustesAvisos() {
  const tema = st.perfil.avisos.ntfy;
  if (!tema) {
    return seccion(
      'Avisos en el móvil',
      h('p', {}, 'Recibe una notificación cuando el bot reserve (o si algo falla). Usa la app gratuita ntfy, sin registrarte.'),
      h('p', { class: 'suave' }, '1) Instala «ntfy» desde la tienda de apps. 2) Pulsa «Activar» aquí. 3) En ntfy, suscríbete al tema que te saldrá.'),
      boton(
        'Activar avisos',
        async () => {
          const b = new Uint8Array(12);
          crypto.getRandomValues(b);
          const nuevo = `cabina-${Array.from(b, (x) => 'abcdefghijkmnpqrstuvwxyz23456789'[x % 32]).join('')}`;
          if (await guardarPerfil({ avisos: { ntfy: nuevo } }, 'App: avisos activados')) toast('Activado. Ahora suscríbete al tema en ntfy.');
        },
        { secundario: true, ocupado: ocupado() },
      ),
    );
  }
  return seccion(
    'Avisos en el móvil',
    h('p', {}, 'En la app ntfy, pulsa «+» y suscríbete a este tema:'),
    h('p', {}, h('code', {}, tema)),
    h('p', { class: 'suave' }, 'El tema funciona como una contraseña: no lo compartas.'),
    h(
      'div',
      { class: 'dos' },
      boton('Copiar tema', () => copiar(tema), { mini: true }),
      boton(
        'Probar aviso',
        async () => {
          try {
            const r = await fetch(`https://ntfy.sh/${encodeURIComponent(tema)}`, { method: 'POST', body: '🎵 Prueba de avisos de Cabina RCSMM' });
            toast(r.ok ? 'Enviado. ¿Te ha llegado?' : 'ntfy no aceptó el aviso', r.ok ? 'ok' : 'mal');
          } catch {
            toast('No se pudo enviar', 'mal');
          }
        },
        { mini: true },
      ),
    ),
    boton(
      'Desactivar avisos',
      async () => {
        if (await guardarPerfil({ avisos: { ntfy: '' } }, 'App: avisos desactivados')) toast('Avisos desactivados');
      },
      { secundario: true, ocupado: ocupado() },
    ),
  );
}

function vistaAjustes() {
  const p = st.perfil;
  const est = st.estado || {};
  const cred = est.credenciales || {};
  const e = espacioActual();
  const fd = (st.formDetalle ||= { detalle: p.detalle });
  const cuenta = comprobacionDeCuenta();
  // Secretos guardados sin pedir su comprobación: lo que diga el estado es de los de antes (con la contraseña rechazada,
  // «Comprobar ahora» no se puede pulsar: se vuelven a guardar con el formulario)
  const sinPedir = !cuenta && cuentaSinPedir();
  const textoCuenta =
    cuenta === 'comprobando'
      ? `Comprobando la cuenta nueva… (${DESPUES_DE_APERTURA})`
      : cuenta === 'fallida'
        ? textoCuentaFallida()
        : sinPedir
          ? `${SIN_PEDIR}: ${cuentaRechazada() ? 'vuelve a guardarlos en «Cambiar usuario o contraseña»' : 'pulsa «Comprobar ahora»'}.`
          : cred.estado === 'ok'
            ? `Comprobada ${cred.comprobado ? P.haceCuanto(new Date(cred.comprobado), ahora()) : ''}${cred.nombre ? ` · ${cred.nombre}` : ''}`
            : cred.estado === 'error'
              ? cred.mensaje || 'El Aulario no la acepta'
              : 'Sin comprobar todavía';
  return [
    seccion(
      'Ahora mismo',
      h(
        'label',
        { class: 'interruptor' },
        h('span', {}, 'Reservas automáticas'),
        h('input', {
          type: 'checkbox',
          role: 'switch',
          'data-foco': 'sw:pausa',
          checked: !p.pausado,
          disabled: ocupado(),
          onchange: async (ev) => {
            const cx = st.cx;
            const activo = ev.target.checked;
            const antes = st.perfil.pausado;
            st.perfil.pausado = !activo; // se ve el cambio enseguida
            if (await guardarPerfil({ pausado: !activo }, activo ? 'App: reanudar' : 'App: pausar')) toast(activo ? 'Reanudado' : 'En pausa: el bot no reservará');
            else if (cx === st.cx && st.perfil) {
              st.perfil.pausado = antes;
              pintar(true);
            }
          },
        }),
      ),
      boton('Comprobar ahora', comprobarAhora, { secundario: true, ocupado: !!st.sondeo, deshabilitado: ocupado() || cuentaRechazada() || comprobandoCuenta() }),
      h(
        'p',
        { class: 'suave' },
        cuentaRechazada()
          ? 'Con la contraseña rechazada no se comprueba nada: cámbiala abajo («Cambiar usuario o contraseña»).'
          : comprobandoCuenta()
            ? 'Ya hay una comprobación pedida: el bot la hará en cuanto pueda.'
            : 'Entra en el Aulario, actualiza tus reservas y la lista de cabinas, e intenta lo que esté pendiente.',
      ),
      st.faltaPermisoVariables ? h('p', { class: 'alerta mal' }, 'Al token le falta el permiso «Variables: Read and write»: la app no puede decirle al bot a qué horas trabajar, así que sigue con las últimas horas guardadas y puede saltarse aperturas. Edita el token y añade ese permiso.') : null,
    ),
    seccion(
      'Tu cuenta del Aulario',
      h('p', { class: cuentaRechazada() ? 'alerta mal' : cuenta === 'fallida' || sinPedir ? 'alerta' : 'suave' }, textoCuenta),
      boton('Cambiar usuario o contraseña', irACredenciales, { secundario: true }),
    ),
    ajustesApertura(),
    ajustesAvisos(),
    seccion(
      'Texto de la reserva',
      h('p', { class: 'suave' }, 'El Aulario pide una descripción al reservar.'),
      campo('Descripción', entrada(fd, 'detalle', { maxlength: 60 })),
      boton(
        'Guardar',
        async () => {
          const v = fd.detalle.trim();
          if (!v) return toast('Escribe algo (p. ej. «Estudio»)', 'mal');
          if (await guardarPerfil({ detalle: v.slice(0, 60) }, 'App: descripción')) toast('Guardado');
        },
        { secundario: true, ocupado: ocupado() },
      ),
    ),
    est.reglas?.textos?.length
      ? seccion(
          'Normas del conservatorio',
          h('ul', { class: 'normas' }, ...est.reglas.textos.map((t) => h('li', {}, t))),
          est.reglas.avisoCentro ? h('p', { class: 'nota' }, est.reglas.avisoCentro) : null,
        )
      : null,
    seccion(
      'Compartir y otros móviles',
      h('p', { class: 'suave' }, 'Con tu enlace de acceso puedes usar la app en otro móvil. Quien lo tenga puede ver y gestionar tus reservas (nunca tu contraseña). Si se te escapa, pide que revoquen el token y te den otro.'),
      e ? boton('Compartir mi enlace de acceso', () => compartirEnlace(e), { secundario: true }) : null,
      boton(
        'Quitar este espacio de este móvil',
        async () => {
          if (!window.confirm('¿Lo quitamos de este móvil? Tus reservas y el bot siguen funcionando.')) return;
          pararSondeo();
          st.espacios = st.espacios.filter((x) => x.id !== st.actual);
          st.actual = st.espacios[0]?.id || null;
          guardarAlmacen();
          if (st.actual) await abrir(st.actual);
          else {
            Object.assign(st, { cx: null, perfil: null, doc: null, estado: null });
            pintar(true);
          }
        },
        { secundario: true, peligro: true, deshabilitado: ocupado() },
      ),
    ),
    consejoInstalar(),
    seccion(
      'Ayuda',
      h('p', {}, enlaceExterno('Guía de uso y montaje', urlGuia())),
      h('p', { class: 'suave' }, `Versión ${VERSION}${est.centro?.nombre ? ` · ${est.centro.nombre}` : ''}`),
      h('p', { class: 'firma' }, 'Developed by superbaby'),
    ),
  ];
}

// ---------------------------------------------------------------- arranque

function registrarSW() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

async function arrancar() {
  registrarSW();
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    st.instalar = ev;
    pintar();
  });
  cargarAlmacen();
  const enlace = leerEnlace(location.hash);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search); // que el token no quede en el historial
  if (enlace) {
    await conectar(enlace, { desdeEnlace: true });
  } else if (st.actual) {
    await abrir(st.actual);
  } else {
    pintar(true);
  }
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || !st.cx || st.cargando || st.sondeo) return;
    try {
      await recargar(st.cx);
      pintar();
    } catch {
      /* sin conexión: se queda lo que había */
    }
  });
  // Con la app abierta: cada minuto mira si el bot ha empezado o terminado una pasada y, si es así, trae su resultado
  const firma = (ejec) => (ejec || []).slice(0, 3).map((r) => `${r.id}:${r.status}`).join(',');
  setInterval(async () => {
    if (document.visibilityState !== 'visible' || st.sondeo || st.cargando) return;
    const cx = st.cx;
    if (cx) {
      const antes = firma(st.ejec);
      const ejec = await cx.ejecuciones().catch(() => null);
      if (ejec && cx === st.cx && !st.sondeo) {
        // Todo de nuevo (días, perfil y estado): con lo de este móvil solo, podría quitarle al bot horas que
        // necesitan días puestos desde otro. Las ejecuciones nuevas solo se dan por vistas si se pudo releer todo
        // (recargar las pone al final): si no, el estado sería el de antes con la pasada ya acabada
        if (firma(ejec) === antes) st.ejec = ejec;
        else if (!ocupado()) await recargar(cx).catch(() => {});
      }
    }
    pintar(false, { soloSiCambia: true });
  }, 60000);
}

arrancar().catch((err) => {
  document.getElementById('app').replaceChildren(h('p', { class: 'arranque' }, `Error al arrancar: ${err?.message || err}`));
});

export const _pruebas = { leerEnlace, crearEnlace, ErrorGitHub };
