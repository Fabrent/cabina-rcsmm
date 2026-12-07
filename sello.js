// Cifrado «sealed box» de libsodium, el que exige GitHub para guardar secretos.
// La contraseña se cifra aquí, en el móvil, con la clave pública del repositorio:
// solo GitHub Actions puede descifrarla. Se carga solo cuando hace falta (≈430 KB).

let cargando = null;

function sodio() {
  cargando ||= import('./terceros/libsodium-wrappers.js')
    .then(async (m) => {
      const s = m.default;
      await s.ready;
      return s;
    })
    .catch((err) => {
      cargando = null; // si falló (p. ej. sin conexión), el siguiente intento vuelve a cargarlo
      throw err;
    });
  return cargando;
}

export async function sellar(clavePublicaB64, texto) {
  const s = await sodio();
  const clave = s.from_base64(clavePublicaB64, s.base64_variants.ORIGINAL);
  const cifrado = s.crypto_box_seal(s.from_string(texto), clave);
  return s.to_base64(cifrado, s.base64_variants.ORIGINAL);
}
