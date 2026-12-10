// volea: el centinela con la búsqueda caída (502) y un día que abre tarde, cuando una cabina ya cogida contesta «no» sin
// texto también con el día cerrado. Ese «no», con la última búsqueda fallida, da el día por abierto una vez; si la
// siguiente reserva vuelve a decir «aún no» con su texto, no se reabre por otro «no» a secas hasta que conteste una
// búsqueda: sin eso iba y venía (con todos los carriles cada vez) y gastaba el cupo de la franja antes de que abriese.
// Mismo banco que pruebas/volea-r6.test.js (tiempo, red y Aulario virtuales, sin sockets).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { Aulario } from '../bot/aulario.js';
import { ejecutar } from '../bot/main.js';
import { aularioFalso } from './aulario-falso.js';
import { redVirtual } from './red-virtual.js';
import { relojVirtual } from './reloj-virtual.js';

const limpiar = [];
afterEach(async () => {
  while (limpiar.length) await limpiar.pop()();
});
const T = Date.parse('2026-12-09T21:00:00Z'); // 22:00 en Madrid: abre el 17-12
const FECHA = '2026-12-17';
const CATALOGO = [
  { codigo: '101', nombre: 'Cabina 1', servicios: 'Piano vertical' },
  { codigo: '102', nombre: 'Cabina 2', servicios: 'Piano vertical' },
  { codigo: '103', nombre: 'Cabina 3', servicios: 'Piano de cola' },
  { codigo: '201', nombre: 'Aula 20', servicios: 'Piano vertical, Atril' },
];
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 240, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'minutos', bloqueado: false, bloqueadoHoy: false, maxReservasDia: 3 };
const PREVIO = { credenciales: { estado: 'ok' }, reglas: REGLAS, reservasActualizado: '2026-12-09T20:00:00Z', catalogo: { actualizado: '2026-12-09T20:00:00Z', aulas: CATALOGO } };
const sol = (o = {}) => ({ id: 'aaa111', fecha: FECHA, desde: '18:00', hasta: '20:00', cabinas: [{ codigo: '101' }, { codigo: '102' }], alternativa: 'cualquiera', ...o });
const CAIDA = 10 * 60_000; // la búsqueda da 502 hasta T+10 min
const RETRASO = 60_000; // el día abre a T+60 s

async function correr(textoAunNo) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cabina-centinela-caida-'));
  limpiar.push(() => rm(dir, { recursive: true, force: true }));
  const datos = path.join(dir, 'datos');
  await mkdir(datos);
  await writeFile(path.join(datos, 'perfil.json'), JSON.stringify({ avisos: { ntfy: 'cabina-prueba123' } }));
  await writeFile(path.join(datos, 'solicitudes.json'), JSON.stringify({ solicitudes: [sol(), sol({ id: 'bbb222', desde: '10:00', hasta: '12:00' })], anular: [] }));
  await writeFile(path.join(datos, 'estado.json'), JSON.stringify(PREVIO));
  const rv = relojVirtual(new Date(T - 117_000).toISOString(), { maxMs: 30 * 3600e3 });
  const aul = await aularioFalso({ ahora: () => rv.ahora(), adelantoMin: 120, sinServidor: true, maxNumero: 3, avisoNoAbierto: textoAunNo });
  Object.assign(aul.st, { maxDia: 3, antesDeAbrir: 'aviso', retrasoAperturaMs: RETRASO, caidoHasta: new Date(T + CAIDA).toISOString() });
  // La 101 ya está cogida a las dos horas por quien puede reservar antes: su «no» es sin texto, también con el día cerrado
  for (const [desde, hasta] of [['18:00', '20:00'], ['10:00', '12:00']]) aul.st.reservas.push({ propia: false, id: String(aul.st.siguienteId++), aula: '101', fecha: FECHA, desde, hasta });
  const orig = aul.procesar;
  aul.procesar = (fichero, d) => {
    if (d.accion === 'reservarDisponibilidad' && d.Codigo_Aula === '101') {
      aul.st.registro.push({ cuando: rv.ahora().toISOString(), accion: 'reservar', aula: '101', r: 'no-sin-texto' });
      return { PasswordOK: { Clave: 4242 }, sigue_disponible: false };
    }
    return orig(fichero, d);
  };
  const net = redVirtual(rv, aul, {});
  const logs = [];
  const est = await rv.conducir(
    ejecutar({
      datos,
      evento: 'workflow_dispatch',
      usuario: 'lucia',
      contrasena: 'buena',
      ahora: rv.ahora,
      dormir: rv.dormir,
      cliente: new Aulario({ base: aul.base, fetchImpl: net.fetch, dormir: rv.dormir, temporizador: rv.temporizador, ahoraMs: () => rv.ahora().getTime() }),
      notificar: async () => {},
      log: (...a) => logs.push(`${((rv.ahora().getTime() - T) / 1000).toFixed(3)} ${a.join(' ')}`),
      volea: true,
    }),
  );
  return { est, aul, logs };
}

describe('volea: centinela con la búsqueda caída y una cabina ya cogida que dice «no» sin texto', () => {
  for (const texto of ['Todavía no se puede reservar con tanta antelación', 'El tiempo máximo de anticipación para las reservas es de 7 días']) {
    test(`V1 «${texto.slice(0, 32)}…», el día abre 60 s tarde: las dos franjas entran al abrir, sin ir y venir antes ni gastar su cupo`, async () => {
      const { est, aul, logs } = await correr(texto);
      const res = aul.st.registro.filter((x) => x.accion === 'reservar');
      const antes = res.filter((x) => Date.parse(x.cuando) < T + RETRASO);
      const ok = res.filter((x) => x.r === 'ok');
      const cierres = logs.filter((l) => /aún no deja reservar/.test(l)).length;
      const info = `reservas antes de abrir: ${antes.length} · cierres del día: ${cierres} · ok: ${ok.map((x) => `${x.aula}@T+${Date.parse(x.cuando) - T}`).join(' ')}\n${logs.filter((l) => /volea\]/.test(l)).slice(0, 80).join('\n')}`;
      assert.equal(est.solicitudes.aaa111.estado, 'reservada', info);
      assert.equal(est.solicitudes.bbb222.estado, 'reservada', info);
      assert.ok(ok.length >= 2 && ok.every((x) => Date.parse(x.cuando) - T < RETRASO + 5_000), info);
      // (antes: 88 reservas antes de abrir, en ráfagas de 4, yendo y viniendo 22 veces; la franja entraba en la prórroga)
      assert.ok(antes.length <= 60, info);
      assert.ok(cierres <= 3, info);
    });
  }
});
