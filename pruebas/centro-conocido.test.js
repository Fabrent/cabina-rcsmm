// La lista de centros rota (selcentro.php sin filtro). Desde el 12-12-2026 el Aulario real responde
// {"error":{"text":SQLSTATE[HY000] [1049] Unknown database 'codexpro_9'}} (200, no es JSON) y el bot no entraba (desde
// el 11-12 por la noche, primero sin respuesta y con un 503, hasta el 16-12, ninguna pasada pudo reservar). Ahora, si la
// lista contesta algo que no sirve, el bot pide solo la ficha del centro conocido (CENTROS_CONOCIDOS: el RCSMM es
// IDCentro 20, ladb 20), como la app oficial al arrancar con su cookie, y, si el Aulario la confirma, entra con sus datos
// conocidos (sin confirmarla no manda la contraseña). Si la lista contesta bien, manda la lista; con un error HTTP, un
// 403/429 o sin respuesta, lo de siempre.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario, CENTROS_CONOCIDOS, centroConocido, ErrorAulario } from '../bot/aulario.js';
import { ejecutar } from '../bot/main.js';
import { aularioFalso } from './aulario-falso.js';
import { redVirtual } from './red-virtual.js';
import { relojVirtual } from './reloj-virtual.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});

const TEXTO_REAL = `{"error":{"text":SQLSTATE[HY000] [1049] Unknown database 'codexpro_9'}}`;
const NOMBRE = 'Real Conservatorio Superior de Música de Madrid';
const RCSMM = { nombre: NOMBRE, codexPro: true, tipocentro: 'CMU', centro: 'X50', id: '20' };
const FICHA_REAL = JSON.stringify({ Centros: [{ IDCentro: 20, ladb: 20, Centro: NOMBRE }] }); // lo que dio el real el 16-12
const fichaCon = (fila) => respuesta(200, JSON.stringify({ Centros: [fila] }));
const respuesta = (status, texto) => ({ ok: status >= 200 && status < 300, status, headers: new Headers({ 'content-type': 'text/html; charset=UTF-8' }), text: async () => texto });
const cortada = () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
};

/** Cliente con un fetch de mentira. `lista`: lo que contesta selcentro.php sin filtro; `ficha`: con filtro (cada uno,
 *  una respuesta o una función que la da o lanza). Login: solo con CMU/X50/20. */
function cliente({ lista = respuesta(200, TEXTO_REAL), ficha = respuesta(200, FICHA_REAL), preferido = '' } = {}) {
  const pedidas = [];
  const fetchImpl = async (url, op) => {
    const fichero = String(url).split('/').pop();
    const cuerpo = JSON.parse(op.body);
    pedidas.push({ fichero, cuerpo });
    if (fichero === 'selcentro.php') {
      const r = cuerpo.id === undefined ? lista : ficha;
      return typeof r === 'function' ? r(cuerpo) : r;
    }
    if (fichero === 'login.php') {
      if (cuerpo.id !== '20' || cuerpo.tipocentro !== 'CMU' || cuerpo.centro !== 'X50') return respuesta(200, '{"error":"centro"}');
      return respuesta(200, '{"Clave":4242,"Pass":"xyz","ROL":"STUDENT"}');
    }
    return respuesta(404, '');
  };
  const cli = new Aulario({ base: 'http://aulario.prueba/app/model/', fetchImpl, dormir: async () => {}, centroPreferido: preferido });
  const de = (filtro) => pedidas.filter((p) => p.fichero === 'selcentro.php' && filtro(p.cuerpo)).length;
  return { cli, pedidas, listas: () => de((c) => c.id === undefined), fichas: () => de((c) => c.id !== undefined), logins: () => pedidas.filter((p) => p.fichero === 'login.php').length };
}

describe('la lista de centros contesta algo que no sirve: se confirma la ficha del RCSMM y se entra con ella', () => {
  test('el RCSMM conocido es IDCentro 20 / ladb 20 (CÓDEX Pro) y vale sin centro preferido, con su nombre exacto o con su IDCentro', () => {
    assert.deepEqual(CENTROS_CONOCIDOS.map((c) => [c.Centro, c.IDCentro, c.ladb]), [[NOMBRE, 20, 20]]);
    assert.equal(centroConocido('')?.ladb, 20);
    assert.equal(centroConocido('  real conservatorio superior de musica de madrid ')?.ladb, 20);
    assert.equal(centroConocido(' 20 ')?.ladb, 20);
    assert.equal(centroConocido('Conservatorio Profesional de Música de Getafe'), null);
    assert.equal(centroConocido('Real Conservatorio'), null);
    assert.equal(centroConocido('Real Conservatorio Superior de Música'), null);
  });

  test('el texto real (desde el 12-12; 200, no es JSON): pide la ficha como la app oficial ({id:"20", tipocentro:"CMU", centro:"X50"}) y entra en el 20', async () => {
    const { cli, pedidas, listas, fichas } = cliente();
    const c = await cli.buscarCentro();
    assert.deepEqual({ ...c, conocido: undefined }, { ...RCSMM, conocido: undefined });
    assert.equal(c.conocido, 'Respuesta no válida de selcentro.php');
    assert.equal(listas(), 1);
    assert.equal(fichas(), 1);
    assert.deepEqual(pedidas.find((p) => p.cuerpo.id !== undefined).cuerpo, { id: '20', tipocentro: 'CMU', centro: 'X50' });
    const s = await cli.login('lucia', 'buena');
    assert.equal(s.alldata, 'CMU_X50_20_ALUM_4242_xyz');
  });

  test('login() sin buscar antes el centro también confirma la ficha y entra en el 20', async () => {
    const { cli, fichas } = cliente();
    const s = await cli.login('lucia', 'buena');
    assert.equal(s.alldata, 'CMU_X50_20_ALUM_4242_xyz');
    assert.equal(fichas(), 1);
  });

  for (const nombre of ['REAL CONSERVATORIO SUPERIOR DE MÚSICA DE MADRID', 'Real Conservatorio Superior de Música de Madrid (RCSMM)', 'RCSMM', 'Real Conservatorio Superior de Música, Madrid']) {
    test(`la ficha con el nombre retocado («${nombre}»): sigue siendo el RCSMM y entra en el 20`, async () => {
      const { cli } = cliente({ ficha: fichaCon({ IDCentro: 20, ladb: 20, Centro: nombre }) });
      const c = await cli.buscarCentro();
      assert.deepEqual([c.tipocentro, c.centro, c.id, c.nombre], ['CMU', 'X50', '20', nombre]);
    });
  }

  for (const [nombre, fila] of [
    ['sin IDCentro', { ladb: 20, Centro: NOMBRE }],
    ['con un IDCentro con letras', { IDCentro: 'RCSMM', ladb: 20, Centro: NOMBRE }],
    ['con otro IDCentro', { IDCentro: 21, ladb: 20, Centro: NOMBRE }],
  ]) {
    test(`la ficha ${nombre}: entra con los datos que pidió (CMU / X50 / 20), como la app oficial con su cookie, no con los de la ficha`, async () => {
      const { cli, pedidas } = cliente({ ficha: fichaCon(fila) });
      const s = await cli.login('lucia', 'buena');
      const l = pedidas.find((x) => x.fichero === 'login.php').cuerpo;
      assert.deepEqual([l.tipocentro, l.centro, l.id], ['CMU', 'X50', '20']);
      assert.equal(s.alldata, 'CMU_X50_20_ALUM_4242_xyz');
    });
  }

  test('el error de la ficha dice que falla la lista (un 500 de la ficha no se lee como uno de la lista) y guarda motivo, status y noEnviada', async () => {
    const a = cliente({ ficha: respuesta(500, '') });
    await assert.rejects(
      a.cli.buscarCentro(undefined, { intentos: 1 }),
      (e) => e instanceof ErrorAulario && e.motivo === 'red' && e.status === 500 && e.message === 'El Aulario respondió HTTP 500 (selcentro.php) al pedir la ficha del centro 20 (la lista de centros falla: Respuesta no válida de selcentro.php)',
    );
    const dns = () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
    };
    const b = cliente({ ficha: dns });
    await assert.rejects(
      b.cli.buscarCentro(undefined, { intentos: 1 }),
      (e) => e instanceof ErrorAulario && e.motivo === 'red' && e.status === undefined && e.noEnviada === true && /^Sin respuesta del Aulario \(selcentro\.php\): TypeError al pedir la ficha del centro 20 \(la lista de centros falla: /.test(e.message),
    );
    const c = cliente({ ficha: respuesta(429, '') });
    await assert.rejects(c.cli.buscarCentro(undefined, { intentos: 1 }), (e) => e instanceof ErrorAulario && e.motivo === 'http' && e.status === 429 && / al pedir la ficha del centro 20 /.test(e.message));
  });

  test('con la lista ya vista rota, el intento siguiente pide la ficha con sus mismos intentos (op)', async () => {
    let mal = 2;
    const { cli, listas, fichas } = cliente({ ficha: () => (mal-- > 0 ? respuesta(502, '') : respuesta(200, FICHA_REAL)) });
    await assert.rejects(cli.buscarCentro(undefined, { intentos: 1 }), (e) => e.status === 502);
    await assert.rejects(cli.buscarCentro(undefined, { intentos: 1 }), (e) => e.status === 502);
    assert.equal(fichas(), 2);
    assert.equal((await cli.buscarCentro(undefined, { intentos: 1 })).id, '20');
    assert.equal(listas(), 1);
  });

  test('en una pasada normal, la ficha se reintenta como siempre (3 intentos) tras un 5xx o sin respuesta', async () => {
    let mal = 2;
    const { cli, fichas } = cliente({ ficha: () => (mal-- > 0 ? (mal ? respuesta(502, '') : cortada()) : respuesta(200, FICHA_REAL)) });
    assert.equal((await cli.buscarCentro()).id, '20');
    assert.equal(fichas(), 3);
  });

  test('con `op` como función (la volea), cada petición, la lista y luego la ficha, toma el suyo al salir', async () => {
    const ops = [{ intentos: 1 }, { intentos: 3 }];
    let llamadas = 0;
    let mal = 2;
    const { cli, fichas } = cliente({ ficha: () => (mal-- > 0 ? respuesta(502, '') : respuesta(200, FICHA_REAL)) });
    const c = await cli.buscarCentro(undefined, () => ops[Math.min(llamadas++, 1)]);
    assert.equal(c.id, '20');
    assert.equal(llamadas, 2);
    assert.equal(fichas(), 3);
  });

  test('login() también acepta `op` como función (se calcula al salir el login)', async () => {
    const { cli, pedidas } = cliente();
    await cli.buscarCentro();
    let mal = 1;
    const fetch0 = cli.fetch;
    cli.fetch = async (url, op) => (String(url).endsWith('login.php') && mal-- > 0 ? respuesta(502, '') : fetch0(url, op));
    await assert.rejects(cli.login('lucia', 'buena', () => ({ intentos: 1 })), (e) => e.status === 502);
    assert.equal((await cli.login('lucia', 'buena', () => ({ intentos: 1 }))).alldata, 'CMU_X50_20_ALUM_4242_xyz');
    assert.equal(pedidas.filter((x) => x.fichero === 'login.php').length, 1);
  });

  test('tras un error HTTP o sin respuesta de la lista, el intento siguiente vuelve a pedir la lista entera (no la ficha)', async () => {
    const listaBien = respuesta(200, JSON.stringify({ Centros: [{ IDCentro: 20, ladb: 20, Centro: NOMBRE }] }));
    for (const mala of [respuesta(502, ''), respuesta(404, ''), respuesta(403, ''), cortada]) {
      let n = 0;
      const { cli, listas, fichas } = cliente({ lista: () => (n++ ? listaBien : typeof mala === 'function' ? mala() : mala) });
      await assert.rejects(cli.buscarCentro(undefined, { intentos: 1 }));
      const c = await cli.buscarCentro(undefined, { intentos: 1 });
      assert.equal('conocido' in c, false);
      assert.equal(listas(), 2);
      assert.equal(fichas(), 0);
    }
  });

  test('una lista que contesta tarde (rota) cuando otra petición ya sacó el centro no pide otra ficha', async () => {
    let soltar;
    const lenta = new Promise((ok) => {
      soltar = () => ok(respuesta(200, TEXTO_REAL));
    });
    let n = 0;
    const { cli, fichas } = cliente({ lista: () => (n++ ? respuesta(200, TEXTO_REAL) : lenta) });
    const p1 = cli.buscarCentro(); // la 1.ª lista se queda colgada
    await new Promise((r) => setImmediate(r));
    const c2 = await cli.buscarCentro(); // el relevo: lista rota → ficha → entra
    assert.equal(c2.id, '20');
    assert.equal(fichas(), 1);
    soltar();
    assert.equal(await p1, cli.centro);
    assert.equal(fichas(), 1);
  });

  for (const [nombre, r, msg] of [
    ['el mismo error ya en JSON (sin «Centros»)', respuesta(200, JSON.stringify({ error: { text: "SQLSTATE[HY000] [1049] Unknown database 'codexpro_9'" } })), 'El Aulario no devolvió la lista de centros'],
    ['una lista vacía', respuesta(200, '{"Centros":[]}'), 'El Aulario no devolvió la lista de centros'],
    ['una respuesta vacía', respuesta(200, ''), 'El Aulario no devolvió la lista de centros'],
    ['una página de error HTML con 200', respuesta(200, '<html>Too many connections</html>'), 'Respuesta no válida de selcentro.php'],
  ]) {
    test(`la lista con ${nombre}: confirma la ficha y entra en el 20`, async () => {
      const { cli, listas, fichas } = cliente({ lista: r });
      const c = await cli.buscarCentro();
      assert.equal(c.id, '20');
      assert.equal(c.conocido, msg);
      assert.equal(listas(), 1);
      assert.equal(fichas(), 1);
    });
  }

  test('un error HTTP de la lista (500, 502, 404, 301) no es una lista rota: lo de siempre (reintentos de un 5xx incluidos), sin pedir la ficha', async () => {
    const a = cliente({ lista: respuesta(500, '<html>Internal Server Error</html>') });
    await assert.rejects(a.cli.buscarCentro(), (e) => e instanceof ErrorAulario && e.motivo === 'red' && e.status === 500);
    assert.equal(a.listas(), 3);
    assert.equal(a.fichas(), 0);
    const b = cliente({ lista: respuesta(502, '<html>Bad gateway</html>') });
    await assert.rejects(b.cli.buscarCentro(undefined, { intentos: 1, timeoutMs: 60_000 }), (e) => e.status === 502);
    assert.equal(b.listas() + b.fichas(), 1);
    for (const status of [404, 301]) {
      const c = cliente({ lista: respuesta(status, '') });
      await assert.rejects(c.cli.buscarCentro(), (e) => e instanceof ErrorAulario && e.motivo === 'http' && e.status === status);
      assert.equal(c.fichas(), 0);
      assert.equal(c.cli.centro, null);
    }
  });

  for (const status of [403, 429]) {
    test(`un ${status} de la lista (un limitador): falla como siempre, sin pedir la ficha`, async () => {
      const { cli, listas, fichas } = cliente({ lista: respuesta(status, '') });
      await assert.rejects(cli.buscarCentro(), (e) => e instanceof ErrorAulario && e.status === status && e.motivo === 'http');
      assert.equal(cli.centro, null);
      assert.equal(listas(), 1);
      assert.equal(fichas(), 0);
    });
  }

  test('la lista sin respuesta (conexión cortada, tiempo agotado): reintenta como siempre y falla con «red», sin pedir la ficha', async () => {
    const a = cliente({ lista: cortada });
    await assert.rejects(a.cli.buscarCentro(), (e) => e instanceof ErrorAulario && e.motivo === 'red' && !e.status);
    assert.equal(a.listas(), 3);
    assert.equal(a.fichas(), 0);
    const tiempo = () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const b = cliente({ lista: tiempo });
    await assert.rejects(b.cli.buscarCentro(), (e) => e instanceof ErrorAulario && e.motivo === 'red' && /TimeoutError/.test(e.message));
    assert.equal(b.cli.centro, null);
  });

  describe('sin la ficha confirmada no entra (ni manda la contraseña)', () => {
    for (const [nombre, ficha] of [
      ['la ficha de otro centro', respuesta(200, JSON.stringify({ Centros: [{ IDCentro: 20, ladb: 20, Centro: 'Conservatorio Profesional de Música de Getafe' }] }))],
      ['la ficha con otra base de datos (ladb 21)', respuesta(200, JSON.stringify({ Centros: [{ IDCentro: 21, ladb: 21, Centro: NOMBRE }] }))],
      ['dos fichas', respuesta(200, JSON.stringify({ Centros: [{ IDCentro: 20, ladb: 20, Centro: NOMBRE }, { IDCentro: 20, ladb: 20, Centro: NOMBRE }] }))],
      ['ninguna ficha', respuesta(200, '{"Centros":[]}')],
      ['el error en JSON', respuesta(200, '{"error":{"text":"SQLSTATE"}}')],
      ['una respuesta vacía', respuesta(200, '')],
      ['el mismo texto que no es JSON', respuesta(200, TEXTO_REAL)],
      ['un 404', respuesta(404, '')],
      ['otro Real Conservatorio Superior de Música (el de Granada)', fichaCon({ IDCentro: 20, ladb: 20, Centro: 'Real Conservatorio Superior de Música Victoria Eugenia' })],
      ['otro conservatorio superior (el de Castilla y León)', fichaCon({ IDCentro: 20, ladb: 20, Centro: 'Conservatorio Superior de Música de Castilla y León' })],
      ['otro conservatorio de Madrid', fichaCon({ IDCentro: 20, ladb: 20, Centro: 'Conservatorio Profesional de Música Amaniel de Madrid' })],
      ['otro centro superior de música', fichaCon({ IDCentro: 20, ladb: 20, Centro: 'Centro Superior Música Creativa' })],
      ['la ficha del 20 con otra base de datos (ladb 21)', fichaCon({ IDCentro: 20, ladb: 21, Centro: NOMBRE })],
      ['la ficha sin ladb', fichaCon({ IDCentro: 20, Centro: NOMBRE })],
      ['la ficha con ladb vacío', fichaCon({ IDCentro: 20, ladb: null, Centro: NOMBRE })],
      ['la ficha sin nombre', fichaCon({ IDCentro: 20, ladb: 20 })],
    ]) {
      test(`${nombre}: falla con el error de la lista`, async () => {
        const { cli, logins } = cliente({ ficha });
        await assert.rejects(cli.login('lucia', 'buena'), (e) => e instanceof ErrorAulario && e.motivo === 'formato' && e.message === 'Respuesta no válida de selcentro.php');
        assert.equal(cli.centro, null);
        assert.equal(logins(), 0);
      });
    }

    test('la ficha con un 5xx o sin respuesta: ese error («red», que la volea reintenta), no el de la lista', async () => {
      const a = cliente({ ficha: respuesta(502, '<html>Bad gateway</html>') });
      await assert.rejects(a.cli.buscarCentro(undefined, { intentos: 1, timeoutMs: 60_000 }), (e) => e instanceof ErrorAulario && e.motivo === 'red' && e.status === 502);
      assert.equal(a.cli.centro, null);
      const b = cliente({ ficha: cortada });
      await assert.rejects(b.cli.login('lucia', 'buena'), (e) => e instanceof ErrorAulario && e.motivo === 'red' && !e.status);
      assert.equal(b.logins(), 0);
    });

    test('la ficha con un 403/429: ese error (el freno de siempre)', async () => {
      for (const status of [403, 429]) {
        const { cli, logins } = cliente({ ficha: respuesta(status, '') });
        await assert.rejects(cli.login('lucia', 'buena'), (e) => e instanceof ErrorAulario && e.status === status);
        assert.equal(logins(), 0);
        assert.ok(cli.frenadoHasta() > Date.now() - 1_000, 'el freno queda puesto');
      }
    });
  });

  test('con la lista ya vista rota en esta pasada, el siguiente intento pide solo la ficha (no la lista entera)', async () => {
    let fichasMal = 1;
    const { cli, listas, fichas } = cliente({ ficha: () => (fichasMal-- > 0 ? respuesta(502, '') : respuesta(200, FICHA_REAL)) });
    await assert.rejects(cli.buscarCentro(undefined, { intentos: 1 }), (e) => e.status === 502);
    assert.equal((await cli.buscarCentro(undefined, { intentos: 1 })).id, '20');
    assert.equal(listas(), 1);
    assert.equal(fichas(), 2);
  });

  test('dos búsquedas a la vez (el relevo de la volea): si una saca el centro de la lista entera, la ficha que llega después no lo pisa', async () => {
    let soltarFicha;
    const fichaLenta = new Promise((ok) => {
      soltarFicha = () => ok(respuesta(200, FICHA_REAL));
    });
    let llamadasLista = 0;
    const listaBien = JSON.stringify({ Centros: [{ IDCentro: 20, ladb: 20, Centro: NOMBRE }] });
    const { cli } = cliente({ lista: () => (llamadasLista++ ? respuesta(200, listaBien) : respuesta(200, TEXTO_REAL)), ficha: () => fichaLenta });
    const p1 = cli.buscarCentro(); // lista rota → espera la ficha
    await new Promise((r) => setImmediate(r));
    const p2 = cli.buscarCentro(); // (con la lista ya vista rota, iría a la ficha; para la prueba, se olvida)
    void p2.catch(() => {});
    cli.listaRotaVista = null;
    const p3 = cli.buscarCentro(); // lista entera bien
    const c3 = await p3;
    assert.equal('conocido' in c3, false);
    soltarFicha();
    await p1;
    await p2;
    assert.equal('conocido' in cli.centro, false, 'manda la lista');
    assert.deepEqual(cli.centro, RCSMM);
  });

  test('con otro centro en AULARIO_CENTRO no hay centro conocido: falla como antes y no pide ficha', async () => {
    const { cli, fichas } = cliente({ preferido: 'Conservatorio Profesional de Música de Getafe' });
    await assert.rejects(cli.buscarCentro(), (e) => e instanceof ErrorAulario && e.motivo === 'formato' && e.message === 'Respuesta no válida de selcentro.php');
    assert.equal(cli.centro, null);
    assert.equal(fichas(), 0);
  });

  test('con el RCSMM en AULARIO_CENTRO (nombre exacto o 20) sí confirma la ficha y entra', async () => {
    for (const preferido of [NOMBRE, '20']) {
      const { cli } = cliente({ preferido });
      assert.equal((await cli.buscarCentro()).id, '20', preferido);
    }
  });
});

describe('la lista de centros contesta bien: manda la lista (como antes) y no se pide ficha', () => {
  test('con el RCSMM en la lista: sus datos, sin «conocido» (la forma de siempre)', async () => {
    const lista = { Centros: [{ IDCentro: 4, ladb: 4, Centro: 'Centro Superior Música Creativa' }, { IDCentro: 20, ladb: 20, Centro: NOMBRE }] };
    const { cli, fichas } = cliente({ lista: respuesta(200, `\uFEFF${JSON.stringify(lista)}`) });
    assert.deepEqual(await cli.buscarCentro(), RCSMM);
    assert.equal('conocido' in cli.centro, false);
    assert.equal(fichas(), 0);
  });

  test('si la lista trae al RCSMM con otros números, valen los de la lista (no los conocidos)', async () => {
    const lista = { Centros: [{ IDCentro: '28027', ladb: '5', Centro: NOMBRE }] };
    const { cli } = cliente({ lista: respuesta(200, JSON.stringify(lista)) });
    const c = await cli.buscarCentro();
    assert.equal(c.id, '5');
    assert.equal(c.conocido, undefined);
  });

  test('una lista que contesta pero sin el RCSMM no se suple: «No encuentro el RCSMM» como antes', async () => {
    const lista = { Centros: [{ IDCentro: '28111', ladb: '9', Centro: 'Conservatorio Profesional de Música de Getafe' }] };
    const { cli, fichas } = cliente({ lista: respuesta(200, JSON.stringify(lista)) });
    await assert.rejects(cli.buscarCentro(), (e) => e instanceof ErrorAulario && e.motivo === 'centro' && /No encuentro el RCSMM/.test(e.message));
    assert.equal(cli.centro, null);
    assert.equal(fichas(), 0);
  });

  test('un centro CÓDEX clásico (IDCentro con letras) sigue igual: tipocentro y centro salen del IDCentro', async () => {
    const lista = { Centros: [{ IDCentro: 'MAD0123', ladb: 7, Centro: NOMBRE }] };
    const { cli } = cliente({ lista: respuesta(200, JSON.stringify(lista)) });
    assert.deepEqual(await cli.buscarCentro(), { nombre: NOMBRE, codexPro: false, tipocentro: 'MAD', centro: '0123', id: '7' });
  });
});

// —— Pasadas enteras contra el Aulario falso ——

function reloj(isoInicio) {
  let t = Date.parse(isoInicio);
  return {
    ahora: () => new Date(t),
    dormir: async (ms) => {
      t += ms;
    },
  };
}

async function pasadaPush({ listaCentros = 'bien', centroFiltrado = 'bien', ladb, datos: dirDatos = null, aul: aulPrevio = null } = {}) {
  const r = reloj('2026-12-09T10:00:00Z');
  const aul = aulPrevio || (await aularioFalso({ ahora: r.ahora, ...(ladb == null ? {} : { ladb }) }));
  if (!aulPrevio) limpiar.push(aul.cerrar);
  Object.assign(aul.st, { listaCentros, centroFiltrado });
  let datos = dirDatos;
  if (!datos) {
    const dir = await mkdtemp(path.join(tmpdir(), 'cabina-centro-'));
    limpiar.push(() => rm(dir, { recursive: true, force: true }));
    datos = path.join(dir, 'datos');
    await mkdir(datos);
    await writeFile(path.join(datos, 'perfil.json'), JSON.stringify({ avisos: { ntfy: 'cabina-prueba123' } })); // (con avisos: se ven)
    const sol = { id: 'aaa111', fecha: '2026-12-12', desde: '16:00', hasta: '18:00', cabinas: [{ codigo: '101' }], alternativa: 'no' };
    await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes: [sol], anular: [] }));
  }
  const logs = [];
  const avisos = [];
  const est = await ejecutar({
    datos,
    evento: 'push',
    usuario: 'lucia',
    contrasena: 'buena',
    ahora: r.ahora,
    dormir: r.dormir,
    cliente: new Aulario({ base: aul.base, dormir: r.dormir }),
    notificar: async (tema, m) => avisos.push(...m),
    log: (...a) => logs.push(a.join(' ')),
  });
  const guardado = JSON.parse(await readFile(path.join(datos, 'estado.json'), 'utf8'));
  return { est, guardado, aul, logs, avisos, datos };
}

describe('pasada entera con la lista de centros rota', () => {
  test('con el texto real (desde el 12-12): confirma la ficha, entra con el 20, reserva y lo dice en el registro (antes: «Respuesta no válida de selcentro.php» y nada)', async () => {
    const { est, guardado, aul, logs } = await pasadaPush({ listaCentros: 'sql' });
    assert.equal(est.ultimaEjecucion.resultado, 'ok', `${JSON.stringify(est.ultimaEjecucion)}\n${logs.join('\n')}`);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.credenciales.estado, 'ok');
    assert.deepEqual(est.centro, { nombre: NOMBRE });
    assert.equal(aul.st.llamadas['selcentro.php'], 2);
    assert.equal(aul.st.filtradas, 1);
    assert.equal(aul.st.llamadas['login.php'], 1);
    assert.ok(logs.some((l) => l.includes('La lista de centros del Aulario falla (Respuesta no válida de selcentro.php)')), logs.join('\n'));
    assert.deepEqual(guardado, JSON.parse(JSON.stringify(est)));
  });

  for (const listaCentros of ['error-json', 'vacia']) {
    test(`con la lista «${listaCentros}»: confirma la ficha, entra con el 20 y reserva`, async () => {
      const { est, logs } = await pasadaPush({ listaCentros });
      assert.equal(est.ultimaEjecucion.resultado, 'ok', `${JSON.stringify(est.ultimaEjecucion)}\n${logs.join('\n')}`);
      assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    });
  }

  for (const [listaCentros, error] of [
    ['http500', /HTTP 500 \(selcentro\.php\)/],
    ['http404', /HTTP 404 \(selcentro\.php\)/],
    ['http403', /HTTP 403 \(selcentro\.php\)/],
  ]) {
    test(`con la lista «${listaCentros}»: como antes, la pasada no entra, no pide ficha y no toca la contraseña`, async () => {
      const { est, aul } = await pasadaPush({ listaCentros });
      assert.equal(est.ultimaEjecucion.resultado, 'error');
      assert.match(est.ultimaEjecucion.error, error);
      assert.equal(aul.st.llamadas['login.php'] ?? 0, 0);
      assert.equal(aul.st.filtradas, 0);
      assert.notEqual(est.credenciales?.estado, 'error');
    });
  }

  test('el Aulario entero devuelve basura (lista y ficha vacías): no manda la contraseña, no la da por mala y la siguiente pasada, ya bien, reserva', async () => {
    for (const modo of ['vacia', 'error-json', 'sql']) {
      const a = await pasadaPush({ listaCentros: modo, centroFiltrado: modo });
      assert.equal(a.est.ultimaEjecucion.resultado, 'error', modo);
      assert.equal(a.aul.st.llamadas['login.php'] ?? 0, 0, modo);
      assert.notEqual(a.est.credenciales?.estado, 'error', modo);
      assert.equal(a.avisos.some((m) => /contraseña/.test(m)), false, `${modo}: ${a.avisos.join(' | ')}`);
      const b = await pasadaPush({ listaCentros: 'bien', datos: a.datos, aul: a.aul });
      assert.equal(b.est.solicitudes.aaa111.estado, 'reservada', modo);
    }
  });

  test('si el RCSMM ya no fuera el 20 (el falso lo tiene en el 7) y la lista falla: la ficha del 20 no existe (500), no entra ni toca la contraseña; con la lista bien, reserva con el 7', async () => {
    const a = await pasadaPush({ listaCentros: 'sql', ladb: 7 });
    assert.equal(a.est.ultimaEjecucion.resultado, 'error');
    assert.match(a.est.ultimaEjecucion.error, /^El Aulario respondió HTTP 500 \(selcentro\.php\) al pedir la ficha del centro 20 \(la lista de centros falla: Respuesta no válida de selcentro\.php\)$/);
    assert.equal(a.aul.st.llamadas['login.php'] ?? 0, 0);
    assert.notEqual(a.est.credenciales?.estado, 'error');
    const b = await pasadaPush({ listaCentros: 'bien', datos: a.datos, aul: a.aul });
    assert.equal(b.est.solicitudes.aaa111.estado, 'reservada');
  });

  test('con la lista bien, nada cambia: entra con lo que dice la lista, sin ficha ni aviso', async () => {
    const { est, aul, logs } = await pasadaPush({ listaCentros: 'bien', ladb: 7 });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada');
    assert.equal(aul.st.llamadas['selcentro.php'], 1);
    assert.equal(aul.st.filtradas, 0);
    assert.equal(logs.some((l) => l.includes('La lista de centros')), false);
  });
});

// —— La apertura de las 22:00 (volea) con la lista rota, en tiempo y red virtuales (como pruebas/volea-r5b.test.js) ——

const FECHA = '2026-12-17';
const CATALOGO = [
  { codigo: '101', nombre: 'Cabina 1', servicios: 'Piano vertical' },
  { codigo: '102', nombre: 'Cabina 2', servicios: 'Piano vertical' },
  { codigo: '103', nombre: 'Cabina 3', servicios: 'Piano de cola' },
  { codigo: '201', nombre: 'Aula 20', servicios: 'Piano vertical, Atril' },
];
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false, maxReservasDia: 3 };
const PREVIO = { credenciales: { estado: 'ok' }, reglas: REGLAS, reservasActualizado: '2026-12-09T20:00:00Z', catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO } };
const solVolea = { id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera' };
const fichero = (url) => String(url).split('/').pop();
const esFicha = (op) => JSON.parse(op.body).id !== undefined;

async function pasadaVolea({ T, inicio, estado = PREVIO, listaCentros = 'sql', ladb, adelantoMin = 120, envolverFetch = null, red = {} }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-centro-volea-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify({}));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes: [solVolea], anular: [] }));
  await writeFile(path.join(datos, 'estado.json'), JSON.stringify(estado));
  const rv = relojVirtual(inicio, { maxMs: 6 * 3600e3 });
  const aul = await aularioFalso({ ahora: rv.ahora, sinServidor: true, maxNumero: 3, adelantoMin, ...(ladb == null ? {} : { ladb }) });
  aul.st.maxDia = 3;
  aul.st.listaCentros = listaCentros;
  const rival = (ms, aula) => ({ t: T + ms, aula, fecha: FECHA, desde: '18:00', hasta: '20:00' });
  const net = redVirtual(rv, aul, { trabajadores: 60, rivales: [rival(700, '101'), rival(900, '102'), rival(20_000, '103'), rival(40_000, '201')], ...red });
  const logs = [];
  const est = await rv.conducir(
    ejecutar({
      datos,
      evento: 'workflow_dispatch',
      usuario: 'lucia',
      contrasena: 'buena',
      ahora: rv.ahora,
      dormir: rv.dormir,
      cliente: new Aulario({ base: aul.base, fetchImpl: envolverFetch ? envolverFetch(net.fetch, rv) : net.fetch, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() }),
      notificar: async () => {},
      log: (...a) => logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
      volea: true,
    }),
  );
  return { est, logs, aul };
}

describe('la apertura de las 22:00 con la lista de centros rota', () => {
  test('la pasada del despertador (21:53, espera dentro) con el texto real: confirma la ficha, entra con el 20 y coge la 1.ª a su hora', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    const { est, logs, aul } = await pasadaVolea({ T, inicio: new Date(T - 117_000).toISOString() });
    assert.equal(est.ultimaEjecucion.resultado, 'ok', `${JSON.stringify(est.ultimaEjecucion)}\n${logs.join('\n')}`);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', logs.join('\n'));
    assert.equal(aul.st.llamadas['selcentro.php'], 2, logs.join('\n'));
    assert.equal(aul.st.llamadas['login.php'], 1, logs.join('\n'));
  });

  test('la de las 23:53 para las 00:00 (entra a T−42 s) con la ficha en 502 hasta T−20 s: reintenta como siempre (sin volver a pedir la lista entera), entra y reserva la 1.ª', async () => {
    const T = Date.parse('2026-12-09T23:00:00Z');
    const estado = { ...PREVIO, solicitudes: { aaa111: { estado: 'pendiente', motivo: 'fuera_de_plazo', intentos: 1 } } };
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if (fichero(url) !== 'selcentro.php' || !esFicha(op) || rv.ahora().getTime() >= T - 20_000) return f(url, op);
      return new Promise((ok) => rv.programar(40, () => ok({ ok: false, status: 502, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString() }), text: async () => '<html>Bad gateway</html>' })));
    };
    const { est, logs, aul } = await pasadaVolea({ T, inicio: new Date(T - 42_000).toISOString(), estado, adelantoMin: 0, envolverFetch });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', logs.join('\n'));
    assert.equal(aul.st.llamadas['login.php'], 1, logs.join('\n'));
    assert.equal(aul.st.filtradas, 1, 'solo llega al Aulario la ficha buena (las de antes, el 502 del proxy)');
    assert.equal(aul.st.llamadas['selcentro.php'] - aul.st.filtradas, 1, 'la lista entera, una sola vez');
    assert.ok(logs.some((l) => /No se pudo entrar en el Aulario \(El Aulario respondió HTTP 502 \(selcentro\.php\) al pedir la ficha del centro 20 \(la lista de centros falla: Respuesta no válida de selcentro\.php\)\)/.test(l)), logs.join('\n'));
  });

  test('el relevo: la 1.ª lista no contesta hasta T−10 s y la del relevo da el texto real: con la ficha confirmada entra a tiempo y coge la 1.ª', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if (fichero(url) !== 'selcentro.php' || esFicha(op) || rv.ahora().getTime() >= T - 10_000) return f(url, op);
      return new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));
    };
    const { est, logs } = await pasadaVolea({ T, inicio: new Date(T - 117_000).toISOString(), envolverFetch });
    assert.equal(est.ultimaEjecucion.resultado, 'ok', `${JSON.stringify(est.ultimaEjecucion)}\n${logs.join('\n')}`);
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', logs.join('\n'));
  });

  test('con la lista bien y el RCSMM en otro número (7): la volea entra con la lista, sin ficha (los números conocidos no mandan)', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    const { est, logs, aul } = await pasadaVolea({ T, inicio: new Date(T - 117_000).toISOString(), listaCentros: 'bien', ladb: 7 });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', logs.join('\n'));
    assert.equal(aul.st.filtradas, 0);
  });

  test('con el RCSMM en otro número (7), un 502 de la lista hasta T−20 s no hace pasar a la ficha: reintenta la lista, entra con ella y coge la 1.ª', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if (fichero(url) !== 'selcentro.php' || esFicha(op) || rv.ahora().getTime() >= T - 20_000) return f(url, op);
      return new Promise((ok) => rv.programar(40, () => ok({ ok: false, status: 502, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString() }), text: async () => '<html>Bad gateway</html>' })));
    };
    const { est, logs, aul } = await pasadaVolea({ T, inicio: new Date(T - 117_000).toISOString(), listaCentros: 'bien', ladb: 7, envolverFetch });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', logs.join('\n'));
    assert.equal(aul.st.filtradas, 0);
  });

  // (la ficha sale después de la lista: su espera se calcula cuando sale, no cuando salió la lista)
  test('la de las 23:53 (T−42 s) con un Aulario de un solo trabajador que tarda 44 s por petición: la ficha que sale tras T espera lo largo (90 s), entra y reserva', async () => {
    const T = Date.parse('2026-12-09T23:00:00Z');
    const estado = { ...PREVIO, solicitudes: { aaa111: { estado: 'pendiente', motivo: 'fuera_de_plazo', intentos: 1 } } };
    const proceso = (d, srv, f) => ((f === 'selcentro.php' || f === 'login.php') && srv < T + 120_000 ? 44_000 : 150);
    const { est, logs } = await pasadaVolea({ T, inicio: new Date(T - 42_000).toISOString(), estado, adelantoMin: 0, red: { trabajadores: 1, rivales: [], proceso } });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
  });

  test('el relevo: la 1.ª lista (T−50 s) se cuelga, la del relevo (T−8 s) contesta rota en 7 s y su ficha tarda 65 s: esa ficha sale a T−1 s con la espera larga (90 s), entra y reserva', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    let primera = true;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if (fichero(url) !== 'selcentro.php' || esFicha(op) || !primera) return f(url, op);
      primera = false;
      return new Promise((_, ko) => op.signal?.addEventListener('abort', () => ko(op.signal.reason), { once: true }));
    };
    const proceso = (d, srv, f) => (f === 'selcentro.php' ? (d.id === undefined ? 7_000 : 65_000) : 150);
    const { est, logs } = await pasadaVolea({ T, inicio: new Date(T - 50_000).toISOString(), red: { rivales: [], proceso }, envolverFetch });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
    assert.equal(est.solicitudes.aaa111.aula, 'Cabina 1', logs.join('\n'));
  });

  test('GitHub arranca a T−5 s, la lista (rota) tarda 30 s y la ficha 70 s: la ficha espera lo de cuando sale (90 s), entra y reserva', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    const proceso = (d, srv, f) => (f === 'selcentro.php' ? (d.id === undefined ? 30_000 : 70_000) : 150);
    const { est, logs } = await pasadaVolea({ T, inicio: new Date(T - 5_000).toISOString(), red: { rivales: [], proceso } });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
  });

  test('GitHub arranca a T+20 s, la lista (rota) contesta a T+60 s y la ficha da un 502: ya fuera de la ventana, la ficha tiene sus 2 intentos, entra y reserva', async () => {
    const T = Date.parse('2026-12-09T21:00:00Z');
    const proceso = (d, srv, f) => (f === 'selcentro.php' && d.id === undefined ? 40_000 : 150);
    let primera = true;
    const envolverFetch = (f, rv) => (url, op = {}) => {
      if (fichero(url) !== 'selcentro.php' || !esFicha(op) || !primera) return f(url, op);
      primera = false;
      return new Promise((ok) => rv.programar(80, () => ok({ ok: false, status: 502, headers: new Headers({ date: new Date(rv.ahora().getTime()).toUTCString() }), text: async () => '<html>Bad gateway</html>' })));
    };
    const { est, logs } = await pasadaVolea({ T, inicio: new Date(T + 20_000).toISOString(), red: { rivales: [], proceso }, envolverFetch });
    assert.equal(est.solicitudes.aaa111.estado, 'reservada', logs.join('\n'));
  });
});
