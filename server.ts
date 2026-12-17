/**
 * Servidor Express para ejecutar la aplicación en un VPS Linux (Node.js estándar).
 *
 * Este archivo NO reemplaza ni modifica nada de Vercel: Vercel sigue usando
 * `middleware.ts`, `vercel.json` y las funciones de `api/`. `server.ts` sólo
 * monta esos mismos endpoints sobre Express para el caso del VPS.
 *
 * Uso:
 *   npm run build          # genera ./dist
 *   npx tsx server.ts      # levanta el servidor (PORT por defecto 3000)
 *
 * Variables de entorno: se cargan desde .env con dotenv.
 */
import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

// Endpoints (se importan tal cual, sin tocar su contenido).
import cotizacionHandler from './api/cotizacion';
import enviarCorreoHandler from './api/enviar-correo';
import adminLoginHandler from './api/admin/login';
import adminLogoutHandler from './api/admin/logout';
import adminAprobarHandler from './api/admin/aprobar';
import adminCotizacionesHandler from './api/admin/cotizaciones/index';
import adminImportarHandler from './api/admin/cotizaciones/importar';
import adminEnviarHandler from './api/admin/cotizaciones/enviar';

const ADMIN_SESSION_COOKIE = 'admin_session';

const app = express();

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ---------------------------------------------------------------------------
// Replicación de `middleware.ts`
// ---------------------------------------------------------------------------

function coincideRutaAdmin(pathname: string): boolean {
  // matcher: ['/admin', '/admin/:path*', '/api/admin/:path*']
  return (
    pathname === '/admin' ||
    pathname.startsWith('/admin/') ||
    pathname.startsWith('/api/admin/')
  );
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;

  for (const parte of header.split(';')) {
    const indice = parte.indexOf('=');
    if (indice === -1) continue;

    const clave = parte.slice(0, indice).trim();
    const valor = parte.slice(indice + 1).trim();
    if (!clave) continue;

    try {
      cookies[clave] = decodeURIComponent(valor);
    } catch {
      cookies[clave] = valor;
    }
  }

  return cookies;
}

function obtenerCookie(req: Request, nombre: string): string | null {
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (!cookies) return null;
  return cookies[nombre] ?? null;
}

function cookieEliminada(): string {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}`;
}

function respuestaNoAutorizada(
  res: Response,
  pathname: string,
  opciones: { limpiarCookie?: boolean; expirada?: boolean; prohibido?: boolean } = {},
): void {
  if (opciones.limpiarCookie) {
    res.setHeader('Set-Cookie', cookieEliminada());
  }

  if (pathname.startsWith('/api/admin')) {
    res.setHeader('Content-Type', 'application/json');
    res
      .status(opciones.prohibido ? 403 : 401)
      .json({
        ok: false,
        error: opciones.prohibido ? 'Correo no autorizado' : 'No autorizado',
      });
    return;
  }

  const destino = opciones.prohibido
    ? '/admin/login?unauthorized=true'
    : opciones.expirada
      ? '/admin/login?expired=true'
      : '/admin/login';

  res.redirect(307, destino);
}

// Rutas accesibles sin sesión. Se compara SIEMPRE con `req.path` (nunca con
// `req.originalUrl`) para que los query params (?unauthorized=true,
// ?expired=true) no rompan la coincidencia y provoquen un bucle de
// redirecciones (ERR_TOO_MANY_REDIRECTS) en /admin/login.
//
// Se cubren dos formas del mismo path:
//   - completa:  '/admin/login'  (middleware global, `req.path` sin recortar)
//   - recortada: '/login'        (si se monta con `app.use('/admin', ...)`,
//                                 Express elimina el prefijo `/admin`)
function esRutaExcluidaDeSesion(ruta: string): boolean {
  return (
    ruta === '/admin/login' ||
    ruta === '/login' ||
    ruta === '/api/admin/login' ||
    ruta === '/api/admin/logout'
  );
}

// Normaliza la ruta quitando la barra diagonal final (salvo la raíz "/").
// Astro puede servir/emitir rutas con barra final (p. ej. `/admin/login/`),
// y sin normalizar la exclusión no coincidiría y generaría un bucle de
// redirecciones (ERR_TOO_MANY_REDIRECTS).
function normalizarRuta(ruta: string): string {
  if (ruta.length > 1 && ruta.endsWith('/')) {
    return ruta.slice(0, -1);
  }
  return ruta;
}

app.use(async (req, res, next) => {
  // `req.path` ya viene sin query string; además se normaliza sin barra final.
  const pathname = normalizarRuta(req.path);

  if (!coincideRutaAdmin(pathname)) {
    return next();
  }

  // vercel.json: Cache-Control no-store en /admin y /admin/:path*
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    res.setHeader('Cache-Control', 'no-store, max-age=0, must-revalidate');
  }

  // Login y logout deben ser accesibles sin sesión.
  if (esRutaExcluidaDeSesion(pathname)) {
    return next();
  }

  // Deja disponibles las cookies para los handlers (VercelRequest.cookies).
  (req as Request & { cookies?: Record<string, string> }).cookies ??= parseCookies(
    req.headers.cookie,
  );

  const token = obtenerCookie(req, ADMIN_SESSION_COOKIE);
  if (!token) {
    return respuestaNoAutorizada(res, pathname);
  }

  const supabaseUrl = process.env.PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    console.error('[Middleware admin] Faltan variables de entorno de Supabase');
    return respuestaNoAutorizada(res, pathname);
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data.user) {
    return respuestaNoAutorizada(res, pathname, {
      limpiarCookie: true,
      expirada: true,
    });
  }

  const correosAutorizados = (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((correo) => correo.trim().toLowerCase())
    .filter(Boolean);

  const correoUsuario = (data.user.email ?? '').trim().toLowerCase();

  if (correosAutorizados.length === 0) {
    console.error('[Middleware admin] ADMIN_EMAILS no está configurada');
    return respuestaNoAutorizada(res, pathname, {
      limpiarCookie: true,
      prohibido: true,
    });
  }

  if (!correoUsuario || !correosAutorizados.includes(correoUsuario)) {
    return respuestaNoAutorizada(res, pathname, {
      limpiarCookie: true,
      prohibido: true,
    });
  }

  return next();
});

// ---------------------------------------------------------------------------
// Adaptador: Express (Request/Response) -> firma Vercel (VercelRequest/Response)
// ---------------------------------------------------------------------------

type HandlerVercel = (req: any, res: any) => unknown;

function adaptar(handler: unknown) {
  const fn = handler as HandlerVercel;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const reqExt = req as Request & {
      cookies?: Record<string, string>;
      body?: unknown;
    };

    reqExt.cookies ??= parseCookies(req.headers.cookie);
    reqExt.body ??= {};

    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };
}

// ---------------------------------------------------------------------------
// Endpoints (mismos que las funciones serverless de api/)
// ---------------------------------------------------------------------------

app.all('/api/cotizacion', adaptar(cotizacionHandler));
app.all('/api/enviar-correo', adaptar(enviarCorreoHandler));
app.all('/api/admin/login', adaptar(adminLoginHandler));
app.all('/api/admin/logout', adaptar(adminLogoutHandler));
app.all('/api/admin/aprobar', adaptar(adminAprobarHandler));
app.all('/api/admin/cotizaciones', adaptar(adminCotizacionesHandler));
app.all('/api/admin/cotizaciones/importar', adaptar(adminImportarHandler));
app.all('/api/admin/cotizaciones/enviar', adaptar(adminEnviarHandler));

// ---------------------------------------------------------------------------
// Archivos estáticos (build de Astro en ./dist)
// ---------------------------------------------------------------------------

const distDir = path.join(process.cwd(), 'dist');
const notFoundFile = path.join(distDir, '404.html');

app.use(express.static(distDir, { index: 'index.html' }));

// Fallback 404: sirve dist/404.html si existe.
app.use((_req: Request, res: Response) => {
  if (fs.existsSync(notFoundFile)) {
    res.status(404).setHeader('Content-Type', 'text/html; charset=utf-8');
    res.sendFile(notFoundFile);
    return;
  }

  res.status(404).type('text/plain').send('404 Not Found');
});

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT) || 3000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Maskel] Servidor Express escuchando en http://0.0.0.0:${PORT}`);
});
