// Reloj virtual para las pruebas de la volea: muchas cosas a la vez (carriles, búsquedas, peticiones en vuelo) en
// tiempo simulado. `dormir` y `temporizador` programan en tiempo virtual; `conducir(promesa)` hace avanzar el tiempo:
// deja correr todo lo que esté listo y salta al siguiente temporizador. Con E/S real en curso (ficheros), espera de
// verdad antes de saltar. Si nada avanza, o el tiempo virtual pasa de `maxMs`, falla (una prueba nunca se cuelga).

export function relojVirtual(iso, { maxMs = 4 * 3600e3 } = {}) {
  let t = Date.parse(iso);
  const t0 = t;
  let seq = 0;
  const timers = [];
  const programar = (ms, fn) => {
    const x = { at: t + Math.max(0, Number(ms) || 0), seq: seq++, fn };
    timers.push(x);
    return () => {
      const i = timers.indexOf(x);
      if (i >= 0) timers.splice(i, 1);
    };
  };
  const dormir = (ms) => new Promise((r) => programar(ms, r));
  const ahora = () => new Date(t);
  const temporizador = (ms) => {
    const c = new AbortController();
    const cancelar = programar(ms, () => c.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
    return { signal: c.signal, cancelar };
  };
  const turno = () => new Promise((r) => setImmediate(r));
  const ioReal = () => process.getActiveResourcesInfo().some((x) => /^(FSReq|CloseReq|FileHandle)/.test(x));

  async function conducir(promesa) {
    let fin = false;
    let valor;
    let error;
    let fallo = false;
    promesa.then(
      (v) => {
        fin = true;
        valor = v;
      },
      (e) => {
        fin = true;
        fallo = true;
        error = e;
      },
    );
    let quietas = 0;
    while (!fin) {
      await turno();
      await turno();
      if (fin) break;
      if (ioReal()) {
        await new Promise((r) => setTimeout(r, 1));
        continue;
      }
      if (!timers.length) {
        if (++quietas > 2000) throw new Error('reloj virtual: nada pendiente y la promesa no acaba');
        await new Promise((r) => setTimeout(r, 1));
        continue;
      }
      quietas = 0;
      timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const x = timers.shift();
      if (x.at > t) t = x.at;
      if (t - t0 > maxMs) throw new Error(`reloj virtual: más de ${maxMs / 60000} min simulados`);
      x.fn();
    }
    if (fallo) throw error;
    return valor;
  }

  return { ahora, dormir, programar, temporizador, conducir, pendientes: () => timers.length, avanzar: (ms) => (t += ms) };
}
