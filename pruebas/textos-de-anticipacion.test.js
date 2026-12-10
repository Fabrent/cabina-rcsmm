// «Anticipación» es plazo cuando es el máximo de anticipación (el texto del 09-12), no cuando es un mínimo
// (demasiado tarde) ni un máximo de reservas que la nombra: esos, como antes
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as P from '../lib/plan.js';

const reserva = (t) => P.clasificarReserva({ ok: false, motivo: 'ocupada', aviso: t, mensaje: t });

test('T1 el texto del 09-12 (entero o cortado) es plazo, no máximo', () => {
  for (const t of ['El tiempo máximo de anticipación para las reservas es de 7 …', 'El tiempo máximo de anticipación para las reservas es de 7 días', 'Máximo anticipación: 7 días.']) {
    assert.equal(P.clasificarAviso(t), 'fuera_de_plazo', t);
    assert.equal(P.avisoDePlazo(t), true, t);
    assert.equal(P.avisoDeLimite(t), false, t);
    assert.equal(reserva(t), 'aun_no', t);
  }
});

test('T2 un mínimo de anticipación, o un máximo de reservas que la nombra, no son «aún no» (como antes)', () => {
  for (const [t, aviso, res] of [
    ['Las reservas deben hacerse con al menos 2 horas de anticipación', 'aviso', 'no'],
    ['El tiempo mínimo de anticipación para las reservas es de 2 horas', 'aviso', 'no'],
    ['Ha superado el número máximo de reservas con anticipación', 'limite', 'limite'],
    ['No puede tener más de 3 reservas con anticipación', 'aviso', 'no'],
    ['Reservas con anticipación no permitidas', 'bloqueado', 'cabina'],
  ]) {
    assert.equal(P.avisoDePlazo(t), false, t);
    assert.equal(P.clasificarAviso(t), aviso, t);
    assert.equal(reserva(t), res, t);
  }
});
