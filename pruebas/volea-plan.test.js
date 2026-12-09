// Piezas de la volea en lib/plan.js: hora del Aulario, momento del disparo, lectura de respuestas, cupo y candidatas.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as P from '../lib/plan.js';

const fecha = (ms) => new Date(Math.floor(ms / 1000) * 1000).toUTCString();
/** Muestra de una respuesta: enviada en t0 (reloj del bot), atendida en `p` (reloj del bot) con el Aulario desfasado θ. */
const muestra = (t0, p, t1, theta) => ({ t0, t1, fecha: fecha(p + theta) });

describe('volea: piezas de plan.js', () => {
  test('estimarDesfase: el desfase real siempre queda dentro, y se estrecha con muestras en los cambios de segundo', () => {
    for (const theta of [0, 137, -240_000, 5_000, -1_700, 999, -1]) {
      const m = [];
      let t = 1_000_000_000;
      for (let i = 0; i < 6; i++) {
        const p = t + 40;
        m.push(muestra(t, p, t + 85, theta));
        t += 1_013 + i * 177;
      }
      const e = P.estimarDesfase(m);
      assert.ok(!e.motivo, JSON.stringify(e));
      assert.ok(e.lo <= theta && theta <= e.hi, `θ=${theta}: [${e.lo}, ${e.hi}]`);
      assert.ok(e.hi - e.lo <= 1000);
    }
    assert.equal(P.estimarDesfase([]).motivo, 'sin_muestras');
    assert.equal(P.estimarDesfase([{ t0: 1, t1: 20_000, fecha: fecha(10_000) }]).motivo, 'sin_muestras'); // demasiado lenta
    assert.equal(P.estimarDesfase([muestra(0, 40, 85, 20 * 60_000)]).motivo, 'absurdo');
    // Una muestra vieja que no casa (otro servidor, o el reloj se corrigió) no tira la estimación: se usan las recientes
    const m = [muestra(0, 40, 85, 30_000), muestra(5_000, 5_040, 5_085, 0), muestra(6_300, 6_340, 6_385, 0)];
    const e = P.estimarDesfase(m);
    assert.ok(e.lo <= 0 && 0 <= e.hi && e.n === 2, JSON.stringify(e));
  });

  test('momentoDisparo: el principal llega con el Aulario ya en hora en el peor caso; los previos, como mucho 250 ms antes', () => {
    const T = 1_000_000_000_000;
    const est = { n: 4, lo: -120, hi: 80 };
    const m = P.momentoDisparo(T, est, { MARGEN_MS: 60, PREVIOS_MS: [250, 100] });
    // llegada (hora del Aulario) ≥ envío + lo: el principal, ≥ T + 60
    assert.equal(m.principal + est.lo, T + 60);
    for (const [k, a] of [
      [0, 250],
      [1, 100],
    ])
      assert.equal(m.previos[k] + est.lo, T - a);
    assert.ok(m.fiable);
    assert.deepEqual(P.momentoDisparo(T, est, { previos: false }).previos, []);
    // Sin hora del Aulario: un poco después de las 22:00 del bot, sin previos
    assert.deepEqual(P.momentoDisparo(T, { motivo: 'sin_muestras' }, { SIN_RELOJ_MS: 400 }), { principal: T + 400, previos: [], fiable: false });
    // Aulario muy adelantado: como mucho ADELANTO_MAX_MS antes
    assert.equal(P.momentoDisparo(T, { n: 3, lo: 60_000, hi: 61_000 }, { ADELANTO_MAX_MS: 10_000 }).principal, T - 10_000);
    // Aulario atrasado 4 min: se espera a su hora
    assert.equal(P.momentoDisparo(T, { n: 3, lo: -240_200, hi: -239_500 }, { MARGEN_MS: 60 }).principal, T + 240_260);
  });

  test('siguienteSonda: apunta a un cambio de segundo del Aulario, nunca antes de ahora + mínimo', () => {
    const ahora = 1_000_000_000_123;
    const est = { n: 2, lo: -300, hi: 500 };
    const t = P.siguienteSonda(ahora, est, 100, 300);
    assert.ok(t >= ahora + 300 - 50 - 100 && t < ahora + 2_000, String(t - ahora));
    // A la mitad del intervalo, la llegada cae justo en un segundo entero del Aulario
    assert.equal((t + 50 + 100) % 1000, 0);
    assert.equal(P.siguienteSonda(ahora, { motivo: 'sin_muestras' }), ahora + 300);
  });

  test('clasificarReserva: «ocupada» con texto no es «aún no»; plazo, máximo, cabina vetada y contraseña', () => {
    const no = (aviso) => P.clasificarReserva({ ok: false, motivo: 'ocupada', aviso });
    assert.equal(P.clasificarReserva({ ok: true, aviso: '' }), 'ok');
    assert.equal(P.clasificarReserva({ ok: false, motivo: 'contrasena', aviso: '' }), 'contrasena');
    assert.equal(P.clasificarReserva({ ok: false, motivo: 'respuesta', aviso: '' }), 'dudosa');
    assert.equal(no(''), 'no');
    assert.equal(no('La cabina ya no está disponible'), 'no');
    assert.equal(no('El aula no está disponible en ese horario'), 'cabina'); // «horario»: esa cabina a esa hora
    assert.equal(no('Todavía no se puede reservar con tanta antelación'), 'aun_no');
    assert.equal(no('Solo puede reservar con 7 días vista'), 'aun_no');
    assert.equal(no('Fuera de plazo'), 'aun_no');
    assert.equal(no('Ha superado el número máximo de reservas por día'), 'limite');
    assert.equal(no('No puede reservar esta aula'), 'cabina');
    assert.equal(no('Aula bloqueada'), 'cabina');
    // clasificarAviso (el de siempre) sí toma «no está disponible» por plazo: la volea no lo usa para las reservas
    assert.equal(P.clasificarAviso('La cabina ya no está disponible'), 'fuera_de_plazo');
  });

  test('cabeOtra: la 1.ª de cada franja siempre; otra a la vez solo si no deja sin cupo a las demás', () => {
    assert.equal(P.cabeOtra({ propia: 0, usadas: 5, faltan: 5, cupo: 0 }), true);
    assert.equal(P.cabeOtra({ propia: 1, usadas: 1, faltan: 0, cupo: 3 }), true);
    assert.equal(P.cabeOtra({ propia: 1, usadas: 2, faltan: 0, cupo: 3 }), true);
    assert.equal(P.cabeOtra({ propia: 1, usadas: 2, faltan: 1, cupo: 3 }), false);
    assert.equal(P.cabeOtra({ propia: 2, usadas: 3, faltan: 0, cupo: 3 }), false);
    assert.equal(P.cabeOtra({ propia: 1, usadas: 1, faltan: 0, cupo: Infinity }), true);
    assert.equal(P.cabeOtra({ propia: 1, usadas: 1, faltan: 0, cupo: 0 }), false); // sin lista: una sola
  });

  test('candidatasVolea: las elegidas primero y, según la alternativa, las del catálogo (sin buscar antes)', () => {
    const cat = [
      { codigo: '101', nombre: 'Cabina 1', servicios: 'Piano vertical' },
      { codigo: '103', nombre: 'Cabina 3', servicios: 'Piano de cola' },
      { codigo: '102', nombre: 'Cabina 2', servicios: 'Piano vertical' },
      { codigo: '201', nombre: 'Aula 20', servicios: 'Piano vertical, Atril' },
    ];
    const s = (o) => ({ cabinas: [{ codigo: '102' }, { codigo: '101' }], alternativa: 'no', desde: '10:00', hasta: '11:00', ...o });
    assert.deepEqual(P.candidatasVolea(cat, s({})), ['102', '101']);
    assert.deepEqual(P.candidatasVolea(cat, s({ alternativa: 'cualquiera' })), ['102', '101', '201', '103']);
    assert.deepEqual(P.candidatasVolea(cat, s({ alternativa: 'parecida' })), ['102', '101']);
    assert.deepEqual(P.candidatasVolea(cat, s({ cabinas: [{ codigo: '103' }], alternativa: 'parecida' })), ['103']);
    // Una elegida que no está en el catálogo (p. ej. catálogo viejo) también se prueba
    assert.deepEqual(P.candidatasVolea([], s({ cabinas: [{ codigo: '336' }] })), ['336']);
  });

  test('perfil: la volea va salvo "volea": false', () => {
    assert.equal(P.normalizarPerfil({}).volea, true);
    assert.equal(P.normalizarPerfil({ volea: false }).volea, false);
    assert.equal(P.normalizarPerfil({ volea: 'no' }).volea, true);
  });
});
