// Avisos opcionales al móvil con ntfy (https://ntfy.sh): app gratuita, sin cuenta.
// El "tema" funciona como contraseña: quien lo conozca puede leer los avisos.

import { RE_TEMA_NTFY } from '../lib/plan.js';

export { RE_TEMA_NTFY };

export async function avisar(tema, mensajes, { fetchImpl = globalThis.fetch } = {}) {
  if (!tema || !RE_TEMA_NTFY.test(tema) || !mensajes?.length) return false;
  try {
    const r = await fetchImpl(`https://ntfy.sh/${tema}`, {
      method: 'POST',
      body: mensajes.join('\n'),
      headers: { Title: 'Cabina RCSMM', Tags: 'musical_note' },
      signal: AbortSignal.timeout(10000),
    });
    return r.ok;
  } catch {
    return false; // un aviso que no llega no debe romper la reserva
  }
}
