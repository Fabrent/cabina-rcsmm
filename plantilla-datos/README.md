# Plantilla del espacio privado

Cada persona tiene un repositorio **privado** (p. ej. `cabina-datos-lucia`) con un único archivo puesto a mano:

```
.github/workflows/reservar.yml   ← copia de reservar.yml (esta carpeta)
```

Lo demás lo crean solos la app y el bot:

```
datos/perfil.json        ← la app: nombre, pausa, avisos, ajuste de apertura · a mano: horas del despertador (README, paso 5)
datos/solicitudes.json   ← la app: días pedidos y reservas que anular
datos/estado.json        ← el bot: resultado de cada pasada, normas y lista de cabinas
```

Y en *Settings → Secrets and variables → Actions*:

| Nombre | Tipo | Quién lo pone |
|---|---|---|
| `AULARIO_USUARIO`, `AULARIO_CONTRASENA` | Secreto | La app (cifrado en el móvil) |
| `HORAS_BOT` | Variable | La app: en qué pasadas trabaja el bot (ahorra minutos). Sin ella, el bot pasa cada hora |
| `AULARIO_CENTRO` | Variable (opcional) | Tú, solo si el bot no encuentra el RCSMM |

El repositorio del que se descarga el bot está escrito en `reservar.yml` (línea `repository:`), no en una variable: así el token de la app no puede cambiar qué código recibe la contraseña.

Pasos completos en el [README principal](../README.md).
