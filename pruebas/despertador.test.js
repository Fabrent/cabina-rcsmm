// Despertador externo (README, paso 5): perfil.despertador y la «próxima» pasada que enseña la app.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../lib/plan.js';

const HB = '|52 7 * * *|52 13 * * *|52 19 * * *|52 20 * * *|52 22 * * *|';

test('normalizarDespertador: solo horas HH:MM válidas, sin repetir, ordenadas y como mucho 4', () => {
  assert.deepEqual(P.normalizarDespertador(['21:56', 'x', '24:00', '21:53', '21:56', '7:5', null, 2153, '25:00']), ['21:53', '21:56']);
  assert.deepEqual(P.normalizarDespertador(['01:00', '02:00', '03:00', '04:00', '05:00']), ['01:00', '02:00', '03:00', '04:00']);
  assert.deepEqual(P.normalizarDespertador('21:53'), []);
  assert.deepEqual(P.normalizarDespertador(undefined), []);
});

test('normalizarPerfil conserva el despertador (y lo deja vacío si no hay)', () => {
  assert.deepEqual(P.normalizarPerfil({ despertador: ['21:56', '21:53'] }).despertador, ['21:53', '21:56']);
  assert.deepEqual(P.normalizarPerfil({}).despertador, []);
  assert.deepEqual(P.normalizarPerfil(null).despertador, []);
});

test('con despertador, la próxima pasada es la siguiente de sus horas (hora de Madrid), aunque HORAS_BOT tenga otras antes', () => {
  const d = ['21:53', '21:56'];
  // 08-12 10:00 Madrid (09:00Z): HORAS_BOT diría 08:52Z (no: 13:52Z); el despertador, hoy 21:53 Madrid = 20:53Z
  assert.equal(P.proximaPasada(HB, new Date('2026-12-08T09:00:00Z'), d).toISOString(), '2026-12-08T20:53:00.000Z');
  // entre las dos: la de las 21:56
  assert.equal(P.proximaPasada(HB, new Date('2026-12-08T20:54:00Z'), d).toISOString(), '2026-12-08T20:56:00.000Z');
  // justo a su hora ya no es «próxima»: la siguiente
  assert.equal(P.proximaPasada(HB, new Date('2026-12-08T20:56:00Z'), d).toISOString(), '2026-12-09T20:53:00.000Z');
  // pasadas las dos: mañana
  assert.equal(P.proximaPasada(HB, new Date('2026-12-08T22:30:00Z'), d).toISOString(), '2026-12-09T20:53:00.000Z');
  // fecha de Madrid ≠ fecha UTC: a las 00:30 de Madrid del 09-12 (23:30Z del 08-12), las 00:10 ya pasaron: mañana
  assert.equal(P.proximaPasada('', new Date('2026-12-08T23:30:00Z'), ['00:10']).toISOString(), '2026-12-09T23:10:00.000Z');
  // HORAS_BOT vacía de cron (p. ej. '||'): el despertador sigue sonando
  assert.equal(P.proximaPasada('||', new Date('2026-12-08T09:00:00Z'), d).toISOString(), '2026-12-08T20:53:00.000Z');
});

test('con HORAS_NINGUNA (pausa, contraseña rechazada o nada que hacer) no hay próxima pasada, tampoco la del despertador', () => {
  assert.equal(P.proximaPasada(P.HORAS_NINGUNA, new Date('2026-12-08T09:00:00Z'), ['21:53', '21:56']), null);
  assert.equal(P.proximaPasada(P.HORAS_NINGUNA, new Date('2026-12-08T09:00:00Z')), null);
});

test('proximaAntesDe: si la del despertador llega con la franja empezada, la de HORAS_BOT; si tampoco, ninguna', () => {
  const d = ['21:53', '21:56'];
  const t = new Date('2026-12-08T22:55:00Z'); // 08-12 23:55 Madrid, pasada ya la de las 23:52
  // franja de mañana 10:00 Madrid (09:00Z): el despertador (mañana 21:53) llega tarde; HORAS_BOT, mañana 07:52Z
  assert.equal(P.proximaAntesDe(new Date('2026-12-09T09:00:00Z'), HB, t, d).toISOString(), '2026-12-09T07:52:00.000Z');
  // franja de pasado mañana: el despertador de mañana llega a tiempo
  assert.equal(P.proximaAntesDe(new Date('2026-12-10T09:00:00Z'), HB, t, d).toISOString(), '2026-12-09T20:53:00.000Z');
  // franja de mañana 07:00 Madrid (06:00Z): ni el despertador ni HORAS_BOT llegan antes
  assert.equal(P.proximaAntesDe(new Date('2026-12-09T06:00:00Z'), HB, t, d), null);
  // justo a la hora de empezar tampoco vale
  assert.equal(P.proximaAntesDe(new Date('2026-12-09T07:52:00Z'), HB, t, d), null);
  // …tampoco la del despertador: si cae justo al empezar, la de HORAS_BOT
  assert.equal(P.proximaAntesDe(P.instanteMadrid('2026-12-08', '22:00'), HB, new Date('2026-12-08T18:00:00Z'), ['22:00']).toISOString(), '2026-12-08T19:52:00.000Z');
  // sin inicio, la próxima sin más
  assert.equal(P.proximaAntesDe(null, HB, t, d).toISOString(), '2026-12-09T20:53:00.000Z');
  // con HORAS_NINGUNA, nada
  assert.equal(P.proximaAntesDe(new Date('2026-12-10T09:00:00Z'), P.HORAS_NINGUNA, t, d), null);
});

test('con despertador, respeta los cambios de hora de Madrid (21:53 de reloj todo el año)', () => {
  const d = ['21:53'];
  // sábado 27-03-2027 (aún CET, UTC+1) → 20:53Z; después, domingo 28-03 (ya CEST, UTC+2) → 19:53Z
  assert.equal(P.proximaPasada('', new Date('2027-03-27T12:00:00Z'), d).toISOString(), '2027-03-27T20:53:00.000Z');
  assert.equal(P.proximaPasada('', new Date('2027-03-27T21:00:00Z'), d).toISOString(), '2027-03-28T19:53:00.000Z');
  // sábado 30-10-2027 (aún CEST) → 19:53Z; después, domingo 31-10 (ya CET) → 20:53Z
  assert.equal(P.proximaPasada('', new Date('2027-10-30T12:00:00Z'), d).toISOString(), '2027-10-30T19:53:00.000Z');
  assert.equal(P.proximaPasada('', new Date('2027-10-30T20:00:00Z'), d).toISOString(), '2027-10-31T20:53:00.000Z');
});

test('sin despertador (o con uno no válido), la próxima pasada sale de HORAS_BOT como siempre', () => {
  const t = new Date('2026-12-08T09:00:00Z');
  for (const sin of [undefined, [], ['x'], ['24:00'], 'nada']) {
    assert.equal(P.proximaPasada(HB, t, sin).toISOString(), '2026-12-08T13:52:00.000Z');
  }
  assert.equal(P.proximaPasada(HB, t).toISOString(), '2026-12-08T13:52:00.000Z');
  assert.equal(P.proximaPasada('||', t), null);
});
