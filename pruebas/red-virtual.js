// Red y servidor virtuales para las pruebas de la volea (sin sockets): cada petición tarda `ida` ms en llegar, espera
// en la cola del Aulario hasta que un trabajador queda libre (de `trabajadores`, en orden de llegada), tarda `proceso`
// ms y se resuelve al final en el Aulario falso (`falso.procesar`) con su hora; la respuesta tarda `vuelta` ms. La
// cabecera Date es la hora del Aulario al responder (`desfase` = su reloj − el local). Si el cliente se rinde, el
// Aulario la procesa igual (como el de verdad). `rivales`: reservas de otras personas que llegan a la misma cola a su
// hora (del Aulario). `ruido`: peticiones de otras personas que ocupan trabajadores ({ desde, hasta, cada, proceso }).

// `comprueba`: en qué momento del proceso mira el Aulario si se puede ('inicio', lo normal en un PHP: valida y luego
// guarda; o 'fin'). `dateAl`: la hora de la cabecera Date, al acabar ('fin') o al empezar a atenderla ('inicio').
// `getPorCola`: la página pública también pasa por la cola del PHP (si no, la sirve el servidor web aparte).
export function redVirtual(reloj, falso, { ida = 40, vuelta = 40, trabajadores = 4, proceso = () => 150, desfase = 0, rivales = [], ruido = null, traza = [], comprueba = 'inicio', dateAl = 'fin', getPorCola = false } = {}) {
  let libres = trabajadores;
  const cola = [];
  const ms = () => reloj.ahora().getTime();

  const atender = () => {
    while (libres > 0 && cola.length) {
      libres--;
      const p = cola.shift();
      const empieza = ms();
      const dur = Math.max(0, p.proceso ?? proceso(p.datos, empieza + desfase, p.fichero));
      let salida;
      const resolver = () => {
        try {
          salida = falso.procesar(p.fichero, p.datos);
        } catch {
          salida = { __http: 500 };
        }
      };
      if (comprueba === 'inicio') resolver();
      reloj.programar(dur, () => {
        if (comprueba !== 'inicio') resolver();
        const fin = ms();
        traza.push({ q: p.datos.accion || p.fichero, aula: p.datos.Codigo_Aula || p.datos.aula || '', envio: p.envio, llega: p.llega, empieza, fin, srv: fin + desfase });
        libres++;
        atender();
        if (p.entregar) reloj.programar(vuelta, () => p.entregar(salida, dateAl === 'inicio' ? empieza : fin));
      });
    }
  };
  const encolar = (p) => {
    cola.push({ ...p, llega: ms() });
    atender();
  };

  const fetch = (url, op = {}) =>
    new Promise((ok, ko) => {
      const envio = ms();
      let hecho = false;
      const signal = op.signal;
      if (signal?.aborted) return ko(signal.reason);
      signal?.addEventListener(
        'abort',
        () => {
          if (hecho) return;
          hecho = true;
          ko(signal.reason);
        },
        { once: true },
      );
      const fecha = (finMs) => new Date(Math.floor((finMs + desfase) / 1000) * 1000).toUTCString();
      if ((op.method || 'GET') === 'GET' && getPorCola) {
        const entregarGet = (salida, finMs) => {
          if (hecho) return;
          hecho = true;
          ok({ ok: true, status: 200, headers: new Headers({ date: fecha(finMs) }), text: async () => '<html></html>' });
        };
        reloj.programar(ida, () => encolar({ fichero: '__get', datos: {}, envio, entregar: entregarGet }));
        return;
      }
      if ((op.method || 'GET') === 'GET') {
        // La página pública de la app: la sirve el servidor web, sin pasar por la cola de PHP
        reloj.programar(ida + 5, () => {
          const fin = ms();
          reloj.programar(vuelta, () => {
            if (hecho) return;
            hecho = true;
            ok({ ok: true, status: 200, headers: new Headers({ date: fecha(fin) }), text: async () => '<html></html>' });
          });
        });
        return;
      }
      const fichero = new URL(url).pathname.split('/').pop();
      const datos = op.body ? JSON.parse(op.body) : {};
      const entregar = (salida, finMs) => {
        if (hecho || salida?.__colgar) return;
        hecho = true;
        const status = salida?.__http || 200;
        const cuerpo = salida?.__http ? '<html>Bad gateway</html>' : salida?.__texto != null ? salida.__texto : `\uFEFF${JSON.stringify(salida)}`;
        ok({ ok: status >= 200 && status < 300, status, headers: new Headers({ date: fecha(finMs) }), text: async () => cuerpo });
      };
      reloj.programar(ida, () => encolar({ fichero, datos, envio, entregar }));
    });

  // Otras personas
  for (const r of rivales) {
    reloj.programar(r.t - desfase - ms(), () => encolar({ fichero: '__ajena', datos: { aula: r.aula, fecha: r.fecha, desde: r.desde, hasta: r.hasta, propia: !!r.propia }, envio: ms(), proceso: r.proceso }));
  }
  if (ruido) {
    for (let t = ruido.desde; t < ruido.hasta; t += ruido.cada) reloj.programar(t - desfase - ms(), () => encolar({ fichero: '__nada', datos: {}, envio: ms(), proceso: ruido.proceso }));
  }

  return { fetch, traza, cola: () => cola.length };
}
