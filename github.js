// Acceso de la app al «espacio» (repositorio privado) de una persona en GitHub.
// Usa un token de acceso fino (fine-grained) limitado a ese único repositorio.

const API = 'https://api.github.com';

export const RE_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const RE_REPO = /^[A-Za-z0-9._-]{1,100}$/;
// Solo tokens «fine-grained» (github_pat_…): se pueden limitar a un único repositorio.
// Los clásicos (ghp_…) abren todos los repositorios de la cuenta y no se aceptan.
export const RE_TOKEN = /^github_pat_[A-Za-z0-9_]{20,255}$/;

export class ErrorGitHub extends Error {
  constructor(status, mensaje, { limite = false } = {}) {
    super(mensaje);
    this.name = 'ErrorGitHub';
    this.status = status;
    this.limite = limite; // 403/429 por el límite de peticiones (no es que falte un permiso)
  }
}

function mensajeError(status, datos) {
  const detalle = typeof datos?.message === 'string' ? datos.message : '';
  if (status === 401) return 'El acceso ya no vale (token caducado o revocado). Pide un enlace nuevo.';
  if (status === 403 && /rate limit/i.test(detalle)) return 'GitHub pide esperar un poco (límite de peticiones).';
  if (status === 403) return 'Al acceso le falta algún permiso. Revisa los permisos del token en la guía.';
  if (status === 404) return 'No encuentro ese repositorio o el token no tiene acceso a él.';
  if (status === 409) return 'Otro cambio se cruzó con este. Inténtalo otra vez.';
  if (status === 422) return 'GitHub no aceptó los datos.';
  if (status >= 500) return 'GitHub no responde ahora mismo.';
  return `Error de GitHub (${status}).`;
}

export function textoAb64(texto) {
  const bytes = new TextEncoder().encode(texto);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function b64aTexto(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

const rutaUrl = (ruta) => ruta.split('/').map(encodeURIComponent).join('/');
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

export class Espacio {
  constructor({ owner, repo, token }) {
    if (!RE_OWNER.test(owner) || !RE_REPO.test(repo) || !RE_TOKEN.test(token)) throw new ErrorGitHub(0, 'Datos de acceso con formato no válido.');
    this.owner = owner;
    this.repo = repo;
    this.token = token;
    this.rama = null;
  }

  get base() {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
  }

  async pedir(metodo, ruta, cuerpo = null, { permitir404 = false } = {}) {
    let r;
    try {
      r = await fetch(API + ruta, {
        method: metodo,
        cache: 'no-store',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(cuerpo ? { 'Content-Type': 'application/json' } : {}),
        },
        body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      });
    } catch {
      throw new ErrorGitHub(0, 'Sin conexión con GitHub. Revisa internet y vuelve a intentarlo.');
    }
    if (r.status === 404 && permitir404) return null;
    if (r.status === 204) return {};
    let datos = null;
    try {
      datos = await r.json();
    } catch {
      datos = null;
    }
    if (!r.ok) throw new ErrorGitHub(r.status, mensajeError(r.status, datos), { limite: r.status === 429 || (r.status === 403 && /rate limit/i.test(datos?.message || '')) });
    return datos ?? {};
  }

  async info() {
    const d = await this.pedir('GET', this.base);
    this.rama = typeof d.default_branch === 'string' ? d.default_branch : null;
    return d;
  }

  #ref() {
    return this.rama ? `?ref=${encodeURIComponent(this.rama)}` : '';
  }

  async existe(ruta) {
    return !!(await this.pedir('GET', `${this.base}/contents/${rutaUrl(ruta)}${this.#ref()}`, null, { permitir404: true }));
  }

  /** Lee un JSON del repositorio → { datos, sha } (datos null si no existe o está roto). */
  async leer(ruta) {
    const d = await this.pedir('GET', `${this.base}/contents/${rutaUrl(ruta)}${this.#ref()}`, null, { permitir404: true });
    if (!d) return { datos: null, sha: null };
    if (Array.isArray(d) || d.type !== 'file') throw new ErrorGitHub(422, `${ruta} no es un archivo.`);
    let datos = null;
    try {
      datos = JSON.parse(b64aTexto(d.content || ''));
    } catch {
      datos = null;
    }
    return { datos, sha: d.sha };
  }

  /** Lee-modifica-escribe con reintento si otro cambio se cruza. `mutar` recibe una copia y devuelve el nuevo contenido. */
  async escribir(ruta, mutar, mensaje) {
    let ultimo = null;
    for (let intento = 0; intento < 4; intento++) {
      const { datos, sha } = await this.leer(ruta);
      const nuevo = mutar(datos == null ? null : structuredClone(datos));
      if (nuevo === undefined) return datos;
      const cuerpo = { message: mensaje, content: textoAb64(`${JSON.stringify(nuevo, null, 2)}\n`) };
      if (sha) cuerpo.sha = sha;
      if (this.rama) cuerpo.branch = this.rama;
      try {
        await this.pedir('PUT', `${this.base}/contents/${rutaUrl(ruta)}`, cuerpo);
        return nuevo;
      } catch (e) {
        ultimo = e;
        if (e.status !== 409 && e.status !== 422) throw e;
        await dormir(500 * (intento + 1));
      }
    }
    throw ultimo;
  }

  async clavePublica() {
    return this.pedir('GET', `${this.base}/actions/secrets/public-key`);
  }

  async secretos() {
    return (await this.secretosConFecha()).map((s) => s.name);
  }

  /** Los secretos con la fecha en que se guardaron por última vez → [{ name, updated_at }] (nunca su valor). */
  async secretosConFecha() {
    const d = await this.pedir('GET', `${this.base}/actions/secrets?per_page=100`);
    return (d.secrets || []).map((s) => ({ name: s.name, updated_at: s.updated_at }));
  }

  /** Guarda un secreto de Actions. `sellar(clavePublicaB64, texto)` cifra en el propio navegador. */
  async guardarSecreto(nombre, valor, sellar) {
    const { key, key_id: keyId } = await this.clavePublica();
    const cifrado = await sellar(key, valor);
    await this.pedir('PUT', `${this.base}/actions/secrets/${encodeURIComponent(nombre)}`, { encrypted_value: cifrado, key_id: keyId });
  }

  async leerVariable(nombre) {
    const d = await this.pedir('GET', `${this.base}/actions/variables/${encodeURIComponent(nombre)}`, null, { permitir404: true });
    return d ? String(d.value ?? '') : null;
  }

  async ponerVariable(nombre, valor) {
    try {
      await this.pedir('PATCH', `${this.base}/actions/variables/${encodeURIComponent(nombre)}`, { name: nombre, value: valor });
    } catch (e) {
      if (e.status !== 404) throw e;
      await this.pedir('POST', `${this.base}/actions/variables`, { name: nombre, value: valor });
    }
  }

  /** Últimas ejecuciones del bot (null si el token no tiene permiso de Actions). */
  async ejecuciones() {
    try {
      const d = await this.pedir('GET', `${this.base}/actions/runs?per_page=5`);
      return Array.isArray(d.workflow_runs) ? d.workflow_runs : [];
    } catch (e) {
      if (e.status === 403 || e.status === 404) return null;
      throw e;
    }
  }
}
