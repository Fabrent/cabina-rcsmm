#!/usr/bin/env node
// Servidor de archivos SOLO para probar la app en este ordenador.
// Escucha únicamente en 127.0.0.1: no es accesible desde otros equipos de la red.
// Uso: npm run local   →   http://127.0.0.1:8137/

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1';
const PUERTO = Number.parseInt(process.env.PUERTO || '8137', 10);
const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};
// Solo se sirven los archivos de la app (nada de .git, pruebas ni datos)
const PERMITIDOS = /^\/(?:index\.html|app\.(?:js|css)|github\.js|sello\.js|sw\.js|manifest\.webmanifest|README\.md|lib\/[\w-]+\.js|terceros\/[\w.-]+\.(?:js|txt)|iconos\/[\w.-]+\.(?:svg|png))$/;

export function crearServidor() {
  return createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      let ruta = decodeURIComponent(new URL(req.url, `http://${HOST}`).pathname);
      if (ruta === '/') ruta = '/index.html';
      const fichero = path.join(RAIZ, ruta);
      if (!PERMITIDOS.test(ruta) || !fichero.startsWith(RAIZ + path.sep)) {
        res.writeHead(404).end('No encontrado');
        return;
      }
      const datos = await readFile(fichero);
      res.writeHead(200, {
        'Content-Type': TIPOS[path.extname(fichero)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : datos);
    } catch {
      res.writeHead(404).end('No encontrado');
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  crearServidor().listen(PUERTO, HOST, () => console.log(`Cabina RCSMM en http://${HOST}:${PUERTO}/ (solo este ordenador)`));
}
