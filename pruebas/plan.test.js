import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as P from '../lib/plan.js';

const iso = (d) => d.toISOString();
const sol = (o = {}) => ({ id: 'abc123', fecha: '2026-12-17', desde: '16:00', hasta: '18:00', cabinas: [{ codigo: '101' }], alternativa: 'parecida', ...o });
const REGLAS = { diasVista: 7, horasVista: 0, maxTiempo: 180, minTiempo: 0, minutosPorUnidad: 1, unidadTiempo: 'min' };

describe('horas de Madrid', () => {
  test('invierno (UTC+1) y verano (UTC+2)', () => {
    assert.equal(iso(P.instanteMadrid('2026-12-10', '00:00')), '2026-12-09T23:00:00.000Z');
    assert.equal(iso(P.instanteMadrid('2027-07-10', '00:00')), '2027-07-09T22:00:00.000Z');
  });
  test('cambio de hora de octubre (25-10-2026)', () => {
    assert.equal(iso(P.instanteMadrid('2026-10-24', '12:00')), '2026-10-24T10:00:00.000Z');
    assert.equal(iso(P.instanteMadrid('2026-10-25', '12:00')), '2026-10-25T11:00:00.000Z');
    assert.equal(iso(P.instanteMadrid('2026-10-25', '00:00')), '2026-10-24T22:00:00.000Z');
  });
  test('cambio de hora de marzo (28-03-2027)', () => {
    assert.equal(iso(P.instanteMadrid('2027-03-28', '01:00')), '2027-03-28T00:00:00.000Z');
    assert.equal(iso(P.instanteMadrid('2027-03-28', '03:00')), '2027-03-28T01:00:00.000Z');
    assert.equal(iso(P.instanteMadrid('2027-03-28', '12:00')), '2027-03-28T10:00:00.000Z');
  });
  test('fecha y hora de Madrid de un instante', () => {
    const t = new Date('2026-12-09T23:30:00Z');
    assert.equal(P.fechaMadrid(t), '2026-12-10');
    assert.equal(P.horaMadrid(t), '00:30');
  });
  test('utilidades', () => {
    assert.equal(P.sumarDias('2026-12-30', 3), '2027-01-02');
    assert.equal(P.diaSemana('2026-12-07'), 1); // lunes
    assert.equal(P.opcionesHora().length, 64);
    assert.equal(P.normHora('9:15:00'), '09:15');
    assert.equal(P.fechaCorta('2026-12-10'), 'jue 10 dic');
    assert.ok(P.esHora('24:00') && !P.esHora('24:15') && !P.esHora('7:00'));
  });
});

describe('apertura de la reserva', () => {
  test('días vista → 22:00 de la víspera de N días antes y, si no, a las 00:00', () => {
    // RCSMM: el lunes 07-12 a las 22:00 se abre el martes 15-12 (7 días)
    assert.equal(iso(P.aperturaDe(sol({ fecha: '2026-12-15' }), REGLAS).cuando), '2026-12-07T21:00:00.000Z');
    assert.deepEqual(P.aperturasDe(sol(), REGLAS).lista.map(iso), ['2026-12-09T21:00:00.000Z', '2026-12-09T23:00:00.000Z']);
    assert.equal(P.HORA_APERTURA_VISPERA, '22:00');
  });
  test('horas vista → N horas antes del inicio', () => {
    const { cuando } = P.aperturaDe(sol(), { ...REGLAS, diasVista: 0, horasVista: 48 });
    assert.equal(iso(cuando), '2026-12-15T15:00:00.000Z');
  });
  test('ajuste manual manda sobre las normas', () => {
    const { cuando, origen } = P.aperturaDe(sol(), REGLAS, { modo: 'manual', dias: 2, hora: '08:00' });
    assert.equal(origen, 'manual');
    assert.equal(iso(cuando), '2026-12-15T07:00:00.000Z');
  });
  test('si el Aulario seguía «fuera de plazo»: a las 00:00 y después cada día a las 22:00 y a las 00:00', () => {
    const fp = { motivo: 'fuera_de_plazo' };
    const a = (t) => iso(P.proximoObjetivo(sol(), fp, REGLAS, null, new Date(t)).cuando);
    assert.equal(a('2026-12-09T21:01:00Z'), '2026-12-09T23:00:00.000Z');
    assert.equal(a('2026-12-09T23:01:00Z'), '2026-12-10T21:00:00.000Z');
    assert.equal(a('2026-12-10T09:00:00Z'), '2026-12-10T21:00:00.000Z');
    assert.equal(a('2026-12-10T21:01:00Z'), '2026-12-10T23:00:00.000Z');
    assert.equal(P.proximoObjetivo(sol(), { motivo: 'ocupadas' }, REGLAS, null, new Date('2026-12-10T09:00:00Z')).cuando, null);
    // Nunca después de que empiece lo pedido
    assert.equal(P.proximoObjetivo(sol(), fp, REGLAS, null, new Date('2026-12-16T23:01:00Z')).cuando, null);
  });
  test('normas aparte para días no lectivos: dos aperturas posibles, de antes a después', () => {
    const r = { ...REGLAS, noLectivosAparte: true, diasVistaNL: 14 };
    const s = sol({ fecha: '2026-12-31' });
    assert.deepEqual(P.aperturasDe(s, r).lista.map(iso), ['2026-12-16T21:00:00.000Z', '2026-12-16T23:00:00.000Z', '2026-12-23T21:00:00.000Z', '2026-12-23T23:00:00.000Z']);
    const t0 = new Date('2026-12-10T10:00:00Z');
    assert.equal(iso(P.proximoObjetivo(s, {}, r, null, t0).cuando), '2026-12-16T21:00:00.000Z');
    // Tras «fuera de plazo», la siguiente apertura posible (no el día siguiente)
    const fp = { motivo: 'fuera_de_plazo' };
    const t1 = new Date('2026-12-16T21:01:00Z');
    assert.equal(iso(P.proximoObjetivo(s, fp, r, null, t1).cuando), '2026-12-16T23:00:00.000Z');
    const t1b = new Date('2026-12-16T23:01:00Z');
    assert.equal(iso(P.proximoObjetivo(s, fp, r, null, t1b).cuando), '2026-12-23T21:00:00.000Z');
    // Y si la última tampoco, al día siguiente a las mismas horas
    const t2 = new Date('2026-12-23T23:01:00Z');
    assert.equal(iso(P.proximoObjetivo(s, fp, r, null, t2).cuando), '2026-12-24T21:00:00.000Z');
    assert.equal(iso(P.ultimaApertura(s, r, null, t1)), '2026-12-16T21:00:00.000Z');
    assert.equal(iso(P.ultimaApertura(s, r, null, t1b)), '2026-12-16T23:00:00.000Z');
    assert.equal(P.ultimaApertura(s, r, null, t0), null);
    // Sin la opción activada, solo cuenta la normal (22:00 y 00:00)
    assert.equal(P.aperturasDe(s, { ...r, noLectivosAparte: false }).lista.length, 2);
  });
  test('pasada HH:52 que arranca antes del objetivo', () => {
    assert.equal(P.horaCronUTC(new Date('2026-12-09T23:00:00Z')), 22);
    assert.equal(P.horaCronUTC(new Date('2026-12-09T23:54:00Z')), 22);
    assert.equal(P.horaCronUTC(new Date('2026-12-09T23:56:00Z')), 23);
    assert.equal(P.horaCronUTC(new Date('2026-12-10T00:10:00Z')), 23);
  });
});

describe('HORAS_BOT', () => {
  const ahora = new Date('2026-12-08T12:00:00Z');
  test('pasadas de repesca + la de la apertura', () => {
    const v = P.calcularHorasBot({ solicitudes: [sol()], estado: { reglas: REGLAS }, perfil: {}, ahora });
    // 20:52 UTC = 21:52 en Madrid (apertura de las 22:00) y 22:52 UTC = 23:52 (por si abre a las 00:00)
    assert.equal(v, '|52 7 * * *|52 13 * * *|52 19 * * *|52 20 * * *|52 22 * * *|');
  });
  test('en verano las repescas caen una hora antes en UTC', () => {
    const verano = new Date('2027-06-01T12:00:00Z');
    const v = P.calcularHorasBot({ solicitudes: [sol({ fecha: '2027-06-20' })], estado: { reglas: REGLAS }, perfil: {}, ahora: verano });
    assert.equal(v, '|52 6 * * *|52 12 * * *|52 18 * * *|52 19 * * *|52 21 * * *|');
  });
  test('nada pendiente, pausa o contraseña mal → ninguna', () => {
    assert.equal(P.calcularHorasBot({ solicitudes: [], estado: {}, perfil: {}, ahora }), '|ninguna|');
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], estado: { reglas: REGLAS }, perfil: { pausado: true }, ahora }), '|ninguna|');
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], estado: { reglas: REGLAS, credenciales: { estado: 'error' } }, perfil: {}, ahora }), '|ninguna|');
    // Reservas ya conseguidas: repescas para ver si siguen ahí; las ya pasadas, nada
    const hecha = { solicitudes: { abc123: { estado: 'reservada' } }, reglas: REGLAS };
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], estado: hecha, perfil: {}, ahora }), '|52 7 * * *|52 13 * * *|52 19 * * *|');
    assert.equal(P.calcularHorasBot({ solicitudes: [sol({ fecha: '2026-12-01' })], estado: hecha, perfil: {}, ahora }), '|ninguna|');
  });
  test('tras «fuera de plazo», cada día las dos horas (22:00 y 00:00) tienen pasada aunque la app no se abra', () => {
    const est = { reglas: REGLAS, solicitudes: { abc123: { estado: 'esperando', motivo: 'fuera_de_plazo', ultimoIntento: '2026-12-09T23:01:00Z' } } };
    const v = P.calcularHorasBot({ solicitudes: [sol()], estado: est, perfil: {}, ahora: new Date('2026-12-09T23:30:00Z') });
    assert.ok(v.includes('|52 20 * * *|') && v.includes('|52 22 * * *|'), v);
    // Y con un cambio de hora por medio (calculado el 23-10 en verano, para reintentos ya en invierno)
    const sOct = sol({ fecha: '2026-10-29' });
    const estOct = { reglas: REGLAS, solicitudes: { abc123: { estado: 'esperando', motivo: 'fuera_de_plazo', ultimoIntento: '2026-10-21T22:01:00Z' } } };
    const vOct = P.calcularHorasBot({ solicitudes: [sOct], estado: estOct, perfil: {}, ahora: new Date('2026-10-23T10:00:00Z') });
    for (const h of [19, 20, 21, 22]) assert.ok(vOct.includes(`|52 ${h} * * *|`), `${h}: ${vOct}`);
  });
  test('si la apertura falló por la red (sin ver el día abierto), siguen las pasadas de las 22:00 y las 00:00', () => {
    const ahora = new Date('2026-12-09T23:30:00Z');
    const red = { reglas: REGLAS, solicitudes: { abc123: { estado: 'error', motivo: 'red', ultimoIntento: '2026-12-09T23:01:00Z' } } };
    const v = P.calcularHorasBot({ solicitudes: [sol()], estado: red, perfil: {}, ahora });
    assert.ok(v.includes('|52 20 * * *|') && v.includes('|52 22 * * *|'), v);
    // Ya vio el día abierto (y estaba ocupado): solo repescas
    const visto = { reglas: REGLAS, solicitudes: { abc123: { estado: 'sin_hueco', motivo: 'ocupadas', ultimoIntento: '2026-12-09T23:01:00Z', vistaAbierta: '2026-12-09T23:00:01Z' } } };
    const v2 = P.calcularHorasBot({ solicitudes: [sol()], estado: visto, perfil: {}, ahora });
    assert.ok(!v2.includes('|52 20 * * *|') && !v2.includes('|52 22 * * *|'), v2);
  });
  test('contraseña rechazada pero ya pedida la comprobación de la nueva: pasadas normales', () => {
    const est = { reglas: REGLAS, credenciales: { estado: 'error', peticion: '2026-12-08T10:00:00.000Z' } };
    const normal = P.calcularHorasBot({ solicitudes: [sol()], estado: { reglas: REGLAS }, perfil: {}, ahora });
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], estado: est, perfil: { comprobar: '2026-12-08T11:00:00.000Z' }, ahora }), normal);
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], estado: est, perfil: { comprobar: '2026-12-08T10:00:00.000Z' }, ahora }), '|ninguna|');
    assert.equal(P.comprobacionPendiente({ comprobar: 'b' }, { credenciales: { peticion: 'a' } }), true);
    assert.equal(P.comprobacionPendiente({ comprobar: '' }, { credenciales: { peticion: 'a' } }), false);
  });
  test('comprobación de cuenta sin contestar (p. ej. la pasada que la pedía falló por la red): repescas aunque no haya nada más', () => {
    const repescas = '|52 7 * * *|52 13 * * *|52 19 * * *|';
    const pedida = { comprobar: '2026-12-08T11:00:00.000Z' };
    const contestada = { reglas: REGLAS, credenciales: { estado: 'ok', peticion: '2026-12-08T11:00:00.000Z' } };
    assert.equal(P.calcularHorasBot({ solicitudes: [], estado: { reglas: REGLAS }, perfil: pedida, ahora }), repescas);
    assert.equal(P.calcularHorasBot({ solicitudes: [], estado: { reglas: REGLAS, credenciales: { estado: 'error', peticion: '2026-12-08T10:00:00.000Z' } }, perfil: pedida, ahora }), repescas);
    assert.equal(P.calcularHorasBot({ solicitudes: [], estado: { reglas: REGLAS }, perfil: { ...pedida, pausado: true }, ahora }), repescas);
    assert.equal(P.calcularHorasBot({ solicitudes: [], estado: contestada, perfil: pedida, ahora }), '|ninguna|');
    assert.equal(P.calcularHorasBot({ solicitudes: [], estado: contestada, perfil: { ...pedida, pausado: true }, ahora }), '|ninguna|');
  });
  test('en pausa con una anulación pendiente: repescas para reintentarla', () => {
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], anular: [{ id: '55' }], estado: { reglas: REGLAS }, perfil: { pausado: true }, ahora }), '|52 7 * * *|52 13 * * *|52 19 * * *|');
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], anular: [{ id: '55' }], estado: { reglas: REGLAS, anuladas: [{ id: '55' }] }, perfil: { pausado: true }, ahora }), '|ninguna|');
  });
  test('pasada que se encarga de cada objetivo', () => {
    assert.equal(iso(P.pasadaDe(new Date('2026-12-09T23:00:00Z'))), '2026-12-09T22:52:00.000Z');
    assert.equal(iso(P.pasadaDe(new Date('2026-12-09T21:30:00Z'))), '2026-12-09T20:52:00.000Z');
    assert.equal(iso(P.pasadaDe(new Date('2026-12-09T21:56:00Z'))), '2026-12-09T21:52:00.000Z');
  });
  test('sin normas todavía → todas las pasadas', () => {
    assert.equal(P.calcularHorasBot({ solicitudes: [sol()], estado: {}, perfil: {}, ahora }), '|todas|');
  });
  test('anulación pendiente → repescas', () => {
    const v = P.calcularHorasBot({ solicitudes: [], anular: [{ id: '55' }], estado: { reglas: REGLAS }, perfil: {}, ahora });
    assert.equal(v, '|52 7 * * *|52 13 * * *|52 19 * * *|');
    assert.equal(P.calcularHorasBot({ solicitudes: [], anular: [{ id: '55' }], estado: { anuladas: [{ id: '55' }] }, perfil: {}, ahora }), '|ninguna|');
  });
  test('próxima pasada', () => {
    const t = new Date('2026-12-08T13:00:00Z');
    assert.equal(iso(P.proximaPasada('|52 7 * * *|52 13 * * *|', t)), '2026-12-08T13:52:00.000Z');
    assert.equal(iso(P.proximaPasada('|52 7 * * *|', t)), '2026-12-09T07:52:00.000Z');
    assert.equal(iso(P.proximaPasada('|todas|', t)), '2026-12-08T13:52:00.000Z');
    assert.equal(P.proximaPasada('|ninguna|', t), null);
  });
});

describe('validación de lo que pide la app', () => {
  const hoy = '2026-12-08';
  test('válida', () => assert.deepEqual(P.validarSolicitud(sol(), { reglas: REGLAS, hoy }), []));
  test('hoy: horas ya pasadas y «no se reserva para hoy»', () => {
    const ahora = new Date('2026-12-17T14:58:00Z'); // 15:58 en Madrid
    assert.deepEqual(P.validarSolicitud(sol(), { reglas: REGLAS, hoy: '2026-12-17', ahora }), ['Esa hora ya ha pasado o está a punto de empezar']);
    assert.deepEqual(P.validarSolicitud(sol({ desde: '16:15', hasta: '17:00' }), { reglas: REGLAS, hoy: '2026-12-17', ahora }), []);
    assert.deepEqual(P.validarSolicitud(sol({ desde: '18:00', hasta: '19:00' }), { reglas: { ...REGLAS, bloqueadoHoy: true }, hoy: '2026-12-17', ahora }), ['El conservatorio no deja reservar para el mismo día']);
    assert.deepEqual(P.validarSolicitud(sol({ fecha: '2026-12-18' }), { reglas: { ...REGLAS, bloqueadoHoy: true }, hoy: '2026-12-17', ahora }), []);
  });
  test('duración máxima con normas aparte para días no lectivos', () => {
    assert.equal(P.tiempoMaximo(REGLAS), 180);
    assert.equal(P.tiempoMaximo({ ...REGLAS, noLectivosAparte: true, maxTiempoNL: 240 }), 240);
    assert.equal(P.tiempoMaximo({ ...REGLAS, noLectivosAparte: true, maxTiempoNL: 0 }), 0, 'un tipo de día sin límite: no se puede limitar');
    assert.equal(P.tiempoMaximo({ ...REGLAS, maxTiempo: 2, minutosPorUnidad: 60 }), 120);
    const r = { ...REGLAS, noLectivosAparte: true, maxTiempoNL: 240 };
    assert.deepEqual(P.validarSolicitud(sol({ desde: '16:00', hasta: '20:00' }), { reglas: r, hoy }), []);
    assert.deepEqual(P.validarSolicitud(sol({ desde: '16:00', hasta: '20:15' }), { reglas: r, hoy }), ['El conservatorio permite como mucho 240 min por reserva']);
  });
  test('errores típicos', () => {
    const e = (o, r = REGLAS) => P.validarSolicitud(sol(o), { reglas: r, hoy });
    assert.match(e({ fecha: '2026-12-01' })[0], /pasado/);
    assert.match(e({ fecha: '2027-06-01' })[0], /90 días/);
    assert.match(e({ desde: '16:10' })[0], /15 en 15/);
    assert.match(e({ hasta: '15:00' })[0], /posterior/);
    assert.match(e({ hasta: '20:00' })[0], /180 min/);
    assert.match(e({ desde: '07:00' })[0], /08:00 a 23:45/);
    assert.match(e({ cabinas: [], alternativa: 'no' })[0], /al menos una cabina/);
    assert.match(e({ id: '<script>' })[0], /Identificador/);
    assert.match(e({ alternativa: 'otra' })[0], /alternativa/);
  });
});

describe('elegir cabina', () => {
  const filas = [
    { Aula: '101', AulaDes: 'Cabina 1', Servicios: 'Piano vertical' },
    { Aula: '102', AulaDes: 'Cabina 2', Servicios: 'Piano vertical', Hora_Inicio: '16:00:00', Hora_Fin: '17:00:00' },
    { Aula: '102', AulaDes: 'Cabina 2', Servicios: 'Piano vertical', Hora_Inicio: '20:00:00', Hora_Fin: '21:00:00' },
    { Aula: '103', AulaDes: 'Cabina 3', Servicios: 'Piano de cola' },
    { Aula: '201', AulaDes: 'Aula 20', Servicios: 'Piano vertical, Atril' },
    { Aula: '', AulaDes: 'fila vacía' },
  ];
  const aulas = P.agruparAulas(filas);
  const cods = (lista) => lista.map((a) => a.codigo);
  test('agrupa tramos ocupados por aula', () => {
    assert.equal(aulas.size, 4);
    assert.deepEqual(aulas.get('102').ocupado, [[960, 1020], [1200, 1260]]);
    assert.equal(P.estaLibre(aulas.get('102'), '17:00', '20:00'), true);
    assert.equal(P.estaLibre(aulas.get('102'), '16:30', '17:30'), false);
  });
  test('orden de preferencia, saltando las ocupadas', () => {
    assert.deepEqual(cods(P.elegirCandidatas(aulas, sol({ cabinas: [{ codigo: '102' }, { codigo: '103' }, { codigo: '101' }], alternativa: 'no' }))), ['103', '101']);
  });
  test('«parecida»: mismo tipo y mismos servicios que la 1.ª', () => {
    assert.deepEqual(cods(P.elegirCandidatas(aulas, sol({ cabinas: [{ codigo: '102' }], alternativa: 'parecida' }))), ['101']);
  });
  test('«cualquiera» y sin cabinas elegidas', () => {
    assert.deepEqual(cods(P.elegirCandidatas(aulas, sol({ cabinas: [{ codigo: '102' }], alternativa: 'cualquiera' }))), ['201', '101', '103']);
    assert.deepEqual(cods(P.elegirCandidatas(aulas, sol({ cabinas: [], alternativa: 'cualquiera' }))), ['201', '101', '103']);
  });
  test('reserva que ya cubre la solicitud (entera) o que solo se cruza', () => {
    const r = [{ id: '1', fecha: '2026-12-17', desde: '17:30', hasta: '19:00' }];
    assert.equal(P.reservaQueCubre(r, sol({ desde: '17:30', hasta: '19:00' }))?.id, '1');
    assert.equal(P.reservaQueCubre(r, sol({ desde: '18:00', hasta: '18:30' }))?.id, '1');
    assert.equal(P.reservaQueCubre(r, sol()), null, 'solo se cruza: no es la misma reserva');
    assert.equal(P.reservaQueSolapa(r, sol())?.id, '1');
    assert.equal(P.reservaQueSolapa(r, sol({ desde: '17:30', hasta: '19:00' })), null);
    assert.equal(P.reservaQueCubre(r, sol({ desde: '19:00', hasta: '20:00' })), null);
    assert.equal(P.reservaQueSolapa(r, sol({ desde: '19:00', hasta: '20:00' })), null);
  });
});

describe('textos del Aulario', () => {
  test('limpiarTexto quita etiquetas y entidades', () => {
    assert.equal(P.limpiarTexto('<p>Hola&nbsp;<b>Lucía</b> &amp; co.</p><script>x</script>'), 'Hola Lucía & co.\nx');
    assert.equal(P.limpiarTexto('&lt;img src=x onerror=alert(1)&gt;'), '<img src=x onerror=alert(1)>'); // sigue siendo texto: la app usa textContent
  });
  test('máximos de reservas con normas aparte para no lectivos, y avisos de límite', () => {
    const t = P.textosReglas({ noLectivosAparte: true, maxReservasDia: 0, maxReservasDiaNL: 1, maxReservasTotal: 3, maxReservasTotalNL: 0 });
    assert.ok(t.some((x) => x.includes('por día: sin límite (Días lectivos) / 1 reserva (días no lectivos)')), JSON.stringify(t));
    assert.ok(t.some((x) => x.includes('en total: 3 reservas (Días lectivos) / sin límite (días no lectivos)')), JSON.stringify(t));
    // Tiempo y antelación: con unidades y «sin límite» también en la parte de no lectivos
    const t2 = P.textosReglas({ noLectivosAparte: true, maxTiempo: 120, maxTiempoNL: 0, diasVista: 7, diasVistaNL: 0 }, { Texto51: 'minutos' });
    assert.ok(t2.includes('Tiempo máximo por reserva: 120 minutos (Días lectivos) / sin límite (días no lectivos).'), JSON.stringify(t2));
    assert.ok(t2.includes('Antelación: 7 días (Días lectivos) / sin límite (días no lectivos).'), JSON.stringify(t2));
    const t3 = P.textosReglas({ noLectivosAparte: true, maxTiempo: 0, maxTiempoNL: 90, diasVista: 7, diasVistaNL: 14 });
    assert.ok(t3.includes('Tiempo máximo por reserva: sin límite (Días lectivos) / 90 min (días no lectivos).'), JSON.stringify(t3));
    assert.ok(t3.includes('Antelación: 7 días (Días lectivos) / 14 días (días no lectivos).'), JSON.stringify(t3));
    assert.equal(P.avisoDeLimite('Ha superado el número máximo de reservas'), true);
    assert.equal(P.avisoDeLimite('Esa cabina ya tiene una reserva'), false);
  });
  test('clasificarAviso', () => {
    assert.equal(P.clasificarAviso('Todavía no se puede reservar con tanta antelación'), 'fuera_de_plazo');
    assert.equal(P.clasificarAviso('Contraseña incorrecta'), 'contrasena');
    assert.equal(P.clasificarAviso('Ha superado el máximo de reservas'), 'limite');
    assert.equal(P.clasificarAviso(''), '');
  });
  test('normas según el perfil', () => {
    const r = P.normalizarReglas({ DiasVistaReservaAlumnos: '7', DiasVistaReservaProfesores: '30', MaximoTiempoReservaAlumnos: 120 }, 'ALUM');
    assert.equal(r.diasVista, 7);
    assert.equal(r.maxTiempo, 120);
    assert.equal(P.normalizarReglas({ DiasVistaReservaProfesores: '30' }, 'PROF').diasVista, 30);
    assert.ok(P.textosReglas(r).some((t) => t.includes('7 días')));
  });
  test('perfil y documento se normalizan', () => {
    const p = P.normalizarPerfil({ nombre: 'x'.repeat(99), pausado: 'sí', avisos: { ntfy: 'mal tema!' }, apertura: { modo: 'manual', dias: '3', hora: '08:00' } });
    assert.equal(p.nombre.length, 40);
    assert.equal(p.pausado, false);
    assert.equal(p.avisos.ntfy, '');
    assert.deepEqual(p.apertura, { modo: 'manual', dias: 3, hora: '08:00' });
    assert.equal(p.soloComprobar, null);
    assert.equal(p.secretosEn, null);
    assert.deepEqual(P.normalizarPerfil({ soloComprobar: { marca: 'a', antes: 'b' } }).soloComprobar, { marca: 'a', antes: 'b', cadena: ['b'] });
    assert.deepEqual(P.normalizarPerfil({ soloComprobar: { marca: 'a', antes: 'c', cadena: ['b', 7, 'c', 'b', ''] } }).soloComprobar, { marca: 'a', antes: 'c', cadena: ['b', 'c'] });
    assert.equal(P.normalizarPerfil({ soloComprobar: { marca: 'a', antes: '' } }).soloComprobar, null);
    assert.equal(P.normalizarPerfil({ soloComprobar: { marca: 'a' } }).soloComprobar, null);
    assert.equal(P.normalizarPerfil({ secretosEn: '2026-12-09T08:00:00Z' }).secretosEn, '2026-12-09T08:00:00Z');
    assert.equal(P.normalizarPerfil({ secretosEn: 'ayer' }).secretosEn, null);
    // «Guardar y comprobar»: su marca y la fecha (de GitHub) de los secretos que acaba de guardar
    const M = '2026-12-09T10:00:00.000Z';
    const A = '2026-12-09T09:00:00.000Z';
    const EN = '2026-12-09T09:00:05.000Z'; // GitHub va 5 s por delante del móvil
    const sec = (u, c) => [{ name: 'AULARIO_USUARIO', updated_at: u }, { name: 'AULARIO_CONTRASENA', updated_at: c }, { name: 'OTRO', updated_at: '2026-12-09T09:30:00Z' }];
    assert.deepEqual(P.cambiosGuardarCuenta(A, sec('2026-12-09T09:00:04Z', '2026-12-09T09:00:05Z')), { comprobar: A, soloComprobar: null, secretosEn: EN });
    assert.deepEqual(P.cambiosGuardarCuenta(A, null), { comprobar: A, soloComprobar: null, secretosEn: null });
    // «Comprobar ahora»: «sin secretos nuevos» solo si GitHub no los ha vuelto a guardar desde esa fecha (nunca la hora del móvil)
    const guardada = { comprobar: A, secretosEn: EN };
    assert.deepEqual(P.cambiosComprobarAhora(guardada, M, sec('2026-12-09T09:00:04Z', '2026-12-09T09:00:05Z')), { comprobar: M, soloComprobar: { marca: M, antes: A, cadena: [A] }, secretosEn: EN });
    assert.deepEqual(P.cambiosComprobarAhora(guardada, M, sec('2026-12-09T09:00:04Z', '2026-12-09T09:00:06Z')), { comprobar: M, soloComprobar: null, secretosEn: '2026-12-09T09:00:06.000Z' }); // contraseña nueva sin perfil
    assert.deepEqual(P.cambiosComprobarAhora({ comprobar: A }, M, sec('2026-12-09T08:00:00Z', '2026-12-09T08:00:00Z')).soloComprobar, null); // sin fecha guardada: no se sabe
    assert.deepEqual(P.cambiosComprobarAhora(guardada, M, null), { comprobar: M, soloComprobar: null, secretosEn: null }); // no se pudo leer
    assert.equal(P.cambiosComprobarAhora(guardada, M, [{ name: 'AULARIO_USUARIO', updated_at: '2026-12-09T08:00:00Z' }]).soloComprobar, null); // falta uno
    assert.equal(P.cambiosComprobarAhora({ secretosEn: EN }, M, sec(EN, EN)).soloComprobar, null); // sin petición de antes
    assert.deepEqual(P.cambiosComprobarAhora(null, M, []), { comprobar: M, soloComprobar: null, secretosEn: null });
    // …y su respuesta: si sustituyó a la petición que el Aulario ya rechazó, es ese rechazo (no se vuelve a entrar);
    // si sustituyó a una contestada «ok» (o aún sin contestar), se comprueba
    const solo = { comprobar: M, soloComprobar: { marca: M, antes: A, cadena: [A] } };
    assert.equal(P.comprobacionPendiente(solo, { credenciales: { estado: 'error', peticion: A } }), false);
    assert.equal(P.comprobacionYaRechazada(solo, { credenciales: { estado: 'error', peticion: A } }), true);
    assert.equal(P.comprobacionYaRechazada({ comprobar: M, soloComprobar: { marca: M, antes: A } }, { credenciales: { estado: 'error', peticion: A } }), true); // sin cadena (sin normalizar)
    for (const estado of ['ok', 'pendiente', 'falta']) {
      assert.equal(P.comprobacionPendiente(solo, { credenciales: { estado, peticion: A } }), true, estado);
      assert.equal(P.comprobacionYaRechazada(solo, { credenciales: { estado, peticion: A } }), false, estado);
    }
    assert.equal(P.comprobacionPendiente(solo, { credenciales: { estado: 'error', peticion: '2026-12-09T08:00:00.000Z' } }), true); // rechazó otra
    assert.equal(P.comprobacionPendiente({ comprobar: M, soloComprobar: null }, { credenciales: { estado: 'error', peticion: A } }), true); // con secretos nuevos
    assert.equal(P.comprobacionPendiente(solo, { credenciales: { estado: 'ok', peticion: M } }), false); // ya contestada
    assert.equal(P.comprobacionPendiente(solo, { credenciales: { estado: 'error', peticion: '' } }), true);
    // Cadena: otro «Comprobar ahora» sobre uno sin secretos nuevos (p. ej. su ejecución falló en GitHub) la sigue, y el
    // rechazo de cualquiera de ella es su respuesta; unos secretos nuevos la cortan
    const N = '2026-12-09T10:05:00.000Z';
    const p1 = { ...guardada, ...P.cambiosComprobarAhora(guardada, M, sec(EN, EN)) };
    const p2 = { ...p1, ...P.cambiosComprobarAhora(p1, N, sec(EN, EN)) };
    assert.deepEqual(p2.soloComprobar, { marca: N, antes: M, cadena: [A, M] });
    assert.equal(P.comprobacionYaRechazada(p2, { credenciales: { estado: 'error', peticion: A } }), true);
    assert.equal(P.comprobacionYaRechazada(p2, { credenciales: { estado: 'error', peticion: M } }), true);
    assert.equal(P.comprobacionPendiente(p2, { credenciales: { estado: 'error', peticion: A } }), false);
    assert.equal(P.comprobacionPendiente(p2, { credenciales: { estado: 'ok', peticion: A } }), true);
    assert.equal(P.cambiosComprobarAhora(p1, N, sec(EN, '2026-12-09T10:01:00Z')).soloComprobar, null);
    const p3 = { ...p1, ...P.cambiosComprobarAhora(p1, N, sec(EN, '2026-12-09T10:01:00Z')) };
    assert.deepEqual(P.cambiosComprobarAhora(p3, '2026-12-09T10:06:00.000Z', sec(EN, '2026-12-09T10:01:00Z')).soloComprobar.cadena, [N]); // empieza de nuevo
    // Una cadena que no es de la petición de ahora (p. ej. el perfil se editó a mano) no se hereda
    assert.deepEqual(P.cambiosComprobarAhora({ ...p2, comprobar: A }, N, sec(EN, EN)).soloComprobar, { marca: N, antes: A, cadena: [A] });
    // Muy larga: se queda con la primera («Guardar y comprobar») y las últimas
    let pl = guardada;
    for (let i = 0; i < 30; i++) pl = { ...pl, ...P.cambiosComprobarAhora(pl, new Date(Date.parse(M) + i * 60e3).toISOString(), sec(EN, EN)) };
    assert.equal(pl.soloComprobar.cadena.length, 20);
    assert.equal(pl.soloComprobar.cadena[0], A);
    assert.equal(pl.soloComprobar.cadena.at(-1), pl.soloComprobar.antes);
    assert.equal(P.comprobacionYaRechazada(pl, { credenciales: { estado: 'error', peticion: A } }), true);
    assert.deepEqual(P.normalizarPerfil(pl).soloComprobar, pl.soloComprobar);
    const d = P.normalizarDoc({ solicitudes: [null, sol()], anular: [{ id: '12' }, { id: '../x' }] });
    assert.equal(d.solicitudes.length, 1);
    assert.deepEqual(d.anular, [{ id: '12' }]);
  });
});
