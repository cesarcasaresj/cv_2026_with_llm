import express from 'express';
import helmet from 'helmet';
import { LoginThrottle } from './infrastructure/security/LoginThrottle';
import { resolve } from 'node:path';
import { createSecretStore, secretPaths } from './infrastructure/security/SecretStore';
import { runMigrations } from './infrastructure/database/migrations';
import { createDatabasePool } from './infrastructure/database/DatabasePool';
import { PostgresPostRepository } from './infrastructure/database/PostgresPostRepository';
import { PostgresTaxonomyRepository } from './infrastructure/database/PostgresTaxonomyRepository';
import { PostgresUserRepository } from './infrastructure/database/PostgresUserRepository';
import { PostgresSessionRepository } from './infrastructure/database/PostgresSessionRepository';
import { ScryptPasswordHasher } from './infrastructure/security/ScryptPasswordHasher';
import { JoseSessionTokens } from './infrastructure/security/JoseSessionTokens';
import { MarkedMarkdownRenderer } from './infrastructure/content/MarkedMarkdownRenderer';
import { GetTotalPostsCount } from './core/usecases/GetTotalPostsCount';
import { ListPosts } from './core/usecases/ListPosts';
import { GetArticle } from './core/usecases/GetArticle';
import { ListTaxonomyTerms } from './core/usecases/ListTaxonomyTerms';
import { GetCategoryWithPosts } from './core/usecases/GetCategoryWithPosts';
import { ListSitemapEntries } from './core/usecases/ListSitemapEntries';
import { LoginUser } from './core/usecases/LoginUser';
import { GetCurrentUser } from './core/usecases/GetCurrentUser';
import { LogoutUser } from './core/usecases/LogoutUser';
import { PostPresenter } from './infrastructure/controllers/postPresenter';
import { postRoutes } from './infrastructure/controllers/postRoutes';
import { categoryRoutes, tagRoutes } from './infrastructure/controllers/taxonomyRoutes';
import { seoRoutes } from './infrastructure/controllers/seoRoutes';
import { authRoutes } from './infrastructure/controllers/authRoutes';
import { authorRoutes } from './infrastructure/controllers/authorRoutes';
import { errorHandler } from './infrastructure/controllers/errorHandler';
import { PostgresCategoryCatalog } from './infrastructure/database/PostgresCategoryCatalog';
import { PostgresAuthorPostRepository } from './infrastructure/database/PostgresAuthorPostRepository';
import { CreateCategory, DeleteCategory, ListManagedCategories, RenameCategory } from './core/usecases/ManageCategories';
import { AssignPostCategory, ListAuthorPosts } from './core/usecases/AssignPostCategory';
import { GetProfile, ListProjects, ListUpdates } from './core/usecases/Portfolio';
import type { ProjectSource } from './core/domain/Profile';
import { PostgresProfileRepository } from './infrastructure/database/PostgresProfileRepository';
import { CachedProjectSource, GithubProjectSource } from './infrastructure/github/GithubProjectSource';
import { AskAboutCv } from './core/usecases/AskAboutCv';
import { ClaudeCvAssistant } from './infrastructure/ai/ClaudeCvAssistant';
import { MemoryQuestionQuota } from './infrastructure/ai/MemoryQuestionQuota';
import { assistantRoutes } from './infrastructure/controllers/assistantRoutes';
import { GetWeather } from './core/usecases/GetWeather';
import { CachedWeatherSource, OpenMeteoWeatherSource } from './infrastructure/weather/OpenMeteoWeatherSource';
import { weatherRoutes } from './infrastructure/controllers/weatherRoutes';
import { portfolioRoutes } from './infrastructure/controllers/portfolioRoutes';

const GITHUB_CACHE_MS = 60 * 60 * 1000; // 1 hora: muy por debajo del límite de 60 peticiones/hora sin token

/** URL pública opcional; se ignora si no es https para no publicar un enlace roto o inseguro. */
function optionalHttpsUrl(name: string): string | null {
  const value = process.env[name]?.trim();
  if (!value) return null;
  if (!/^https:\/\/\S+$/.test(value)) {
    console.warn(`${name} debe empezar por https://; se ignora`);
    return null;
  }
  return value;
}

/** Correo público de contacto (un alias como contacto@dominio), nunca el de la cuenta del autor. */
function optionalEmail(name: string): string | null {
  const value = process.env[name]?.trim();
  if (!value) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    console.warn(`${name} no es un correo válido; se ignora`);
    return null;
  }
  return value;
}

function requiredEnv(name: string): string {
  // trim(): un espacio pegado sin querer en el panel del hosting no debe romper una URL
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Falta la variable de entorno ${name}`);
  return value;
}

/** Quita la barra final para poder concatenar rutas sin duplicarla. */
function withoutTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

// Si Vault o la base de datos no responden, el arranque se detiene con un mensaje claro.
// El error solo muestra la ruta o el código de estado, nunca el valor de un secreto.
async function start(): Promise<void> {
  // Vault, o variables de entorno en un hosting sin Vault (SECRETS_PROVIDER=env, constitution.md, sección 2)
  const secrets = createSecretStore();
  const paths = secretPaths();
  const pool = await createDatabasePool(secrets, paths.database);

  // En un hosting sin Docker, las migraciones pendientes se aplican al arrancar (una sola vez cada una)
  if (process.env.RUN_MIGRATIONS_ON_START === 'true') {
    const directory = process.env.MIGRATIONS_DIR ?? resolve(import.meta.dirname, '../db/init');
    await runMigrations(pool, directory, { log: console.log });
  }

  // La clave de firma de la sesión vive en Vault (constitution.md, sección 2)
  const jwtPath = paths.jwt;
  const jwtSecret = await secrets.readSecret(jwtPath);
  if (!jwtSecret.signing_key) throw new Error(`Falta el campo signing_key en la ruta ${jwtPath}`);

  // Origen público del sitio (sitemap) y base de las imágenes (spec.md, decisión H)
  const siteUrl = withoutTrailingSlash(requiredEnv('PUBLIC_SITE_URL'));
  const imageBaseUrl = withoutTrailingSlash(process.env.IMAGE_BASE_URL ?? '/images/articulos');

  // main.ts es el único lugar que conoce todas las piezas y las conecta
  const posts = new PostgresPostRepository(pool);
  const categories = new PostgresTaxonomyRepository(pool, 'category');
  const tags = new PostgresTaxonomyRepository(pool, 'tag');
  const users = new PostgresUserRepository(pool);
  const sessions = new PostgresSessionRepository(pool);
  const hasher = new ScryptPasswordHasher();
  const tokens = new JoseSessionTokens(jwtSecret.signing_key);
  const presenter = new PostPresenter(imageBaseUrl);
  const catalog = new PostgresCategoryCatalog(pool);
  const authorPosts = new PostgresAuthorPostRepository(pool);
  const getCurrentUser = new GetCurrentUser(users, sessions, tokens);
  const profiles = new PostgresProfileRepository(pool);

  // Portada (spec.md, HU-16): sin usuario de GitHub configurado, la sección de proyectos queda vacía
  const githubUsername = process.env.GITHUB_USERNAME?.trim();
  const projectSource: ProjectSource = githubUsername
    ? new CachedProjectSource(new GithubProjectSource(githubUsername), GITHUB_CACHE_MS)
    : { listPublicProjects: async () => [] };
  const links = {
    github: githubUsername ? `https://github.com/${encodeURIComponent(githubUsername)}` : null,
    linkedin: optionalHttpsUrl('LINKEDIN_PROFILE_URL'),
    // Agenda de llamadas (Cal.com, Calendly…) para el botón principal de contacto (HU-30)
    booking: optionalHttpsUrl('BOOKING_URL'),
    // Correo público de contacto (HU-30): un alias que reenvía al buzón real, no el correo de la cuenta
    email: optionalEmail('CONTACT_EMAIL'),
  };

  // "Pregúntale a mi CV" (spec.md, HU-24): opcional. Sin clave de la API de Claude, la portada no muestra el botón
  const getProfile = new GetProfile(profiles);
  const listProjects = new ListProjects(projectSource);
  let askAboutCv: AskAboutCv | null = null;
  const anthropicKey = await secrets
    .readSecret(paths.anthropic)
    .then((secret) => secret.api_key ?? null)
    .catch(() => null);
  if (anthropicKey) {
    const dailyLimit = Number(process.env.ASSISTANT_DAILY_LIMIT ?? 100);
    askAboutCv = new AskAboutCv(
      getProfile,
      listProjects,
      links,
      new ClaudeCvAssistant(anthropicKey),
      new MemoryQuestionQuota(10, Number.isFinite(dailyLimit) && dailyLimit > 0 ? dailyLimit : 100),
    );
  } else {
    console.log('Asistente "Pregúntale a mi CV" desactivado: no hay clave de la API de Claude');
  }

  const app = express();
  // No anunciar el servidor ("X-Powered-By: Express")
  app.disable('x-powered-by');
  // Cabeceras de seguridad. La API solo devuelve JSON, XML y texto: no necesita cargar nada (default-src 'none')
  // ni dejarse incrustar en un iframe. HSTS lo pone Caddy, que es quien sirve HTTPS.
  app.use(
    helmet({
      contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      strictTransportSecurity: false,
      xFrameOptions: { action: 'deny' },
    }),
  );
  // Detrás de Caddy y del frontend: request.ip es la del proxy; el visitante se identifica con visitorOf()
  app.use(express.json({ limit: '32kb' }));
  app.use(
    '/api/v1/posts',
    postRoutes(
      new GetTotalPostsCount(posts),
      new ListPosts(categories, tags, posts),
      new GetArticle(posts, new MarkedMarkdownRenderer()),
      presenter,
    ),
  );
  app.use(
    '/api/v1/categories',
    categoryRoutes(new ListTaxonomyTerms(categories), new GetCategoryWithPosts(categories, posts), presenter),
  );
  app.use('/api/v1/tags', tagRoutes(new ListTaxonomyTerms(tags)));
  app.use(
    '/api/v1/auth',
    authRoutes(
      new LoginUser(users, hasher, sessions, tokens),
      getCurrentUser,
      new LogoutUser(sessions, tokens),
      new LoginThrottle(),
    ),
  );
  app.use(
    '/api/v1/author',
    authorRoutes({
      getCurrentUser,
      listCategories: new ListManagedCategories(catalog),
      createCategory: new CreateCategory(catalog),
      renameCategory: new RenameCategory(catalog),
      deleteCategory: new DeleteCategory(catalog),
      listPosts: new ListAuthorPosts(authorPosts),
      assignCategory: new AssignPostCategory(catalog, authorPosts),
    }),
  );
  app.use(
    '/api/v1',
    portfolioRoutes(getProfile, listProjects, new ListUpdates(profiles), links),
  );
  app.use('/api/v1/assistant', assistantRoutes(askAboutCv));
  // Clima del visitante para la cabecera (spec.md, HU-25)
  app.use('/api/v1/weather', weatherRoutes(new GetWeather(new CachedWeatherSource(new OpenMeteoWeatherSource()))));
  app.use(seoRoutes(new ListSitemapEntries(posts), siteUrl));
  app.use(errorHandler);

  const port = Number(process.env.PORT ?? 8080);
  app.listen(port, () => console.log(`Backend escuchando en http://localhost:${port}`));
}

start().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Error desconocido al arrancar');
  process.exit(1);
});
