// El cifrado de la app (sello.js) debe poder abrirse con libsodium, como hace GitHub.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import sodium from '../terceros/libsodium-wrappers.js';
import { sellar } from '../sello.js';

test('sellar() produce una sealed box que libsodium abre', async () => {
  await sodium.ready;
  const par = sodium.crypto_box_keypair();
  const publica = sodium.to_base64(par.publicKey, sodium.base64_variants.ORIGINAL);
  const secreto = 'contraseña con ñ, tildes y símbolos !"#$%&/()=?¿';
  const cifrado = await sellar(publica, secreto);
  assert.match(cifrado, /^[A-Za-z0-9+/]+=*$/);
  const abierto = sodium.crypto_box_seal_open(sodium.from_base64(cifrado, sodium.base64_variants.ORIGINAL), par.publicKey, par.privateKey);
  assert.equal(sodium.to_string(abierto), secreto);
});

test('dos cifrados del mismo texto son distintos (clave efímera)', async () => {
  await sodium.ready;
  const par = sodium.crypto_box_keypair();
  const publica = sodium.to_base64(par.publicKey, sodium.base64_variants.ORIGINAL);
  assert.notEqual(await sellar(publica, 'x'), await sellar(publica, 'x'));
});
