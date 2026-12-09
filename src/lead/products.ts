import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { type Queryable, many, maybeOne, one } from '../db.js';
import { ACTION_CLASSES, type ActionClass, type Env } from './policy.js';

/* Produktregister (Spezifikation §8): je Produkt Repository, Hosting-Projekt, Domain und DNS-Anbieter,
 * verantwortliche Person und erlaubte Aktionen; Resend und Meta sind Produkt und Zweck zugeordnet. */

const expectSchema = z
  .object({
    status: z.number().int().optional(),
    enthaelt: z.string().optional(),
    json: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const functionalStepSchema = z
  .object({
    name: z.string().min(1),
    methode: z.enum(['GET', 'POST', 'PUT', 'DELETE']).default('GET'),
    pfad: z.string().startsWith('/'),
    kopfzeilen: z.record(z.string(), z.string()).optional(),
    /** Kopfzeilen, deren Wert aus der geschützten Ablage kommt (Kopfzeile → Variablenname). */
    kopfzeilen_aus_ablage: z.record(z.string(), z.string()).optional(),
    json: z.unknown().optional(),
    erwartet: expectSchema,
  })
  .strict();
export type FunctionalStep = z.infer<typeof functionalStepSchema>;

const integrationSchema = z.discriminatedUnion('art', [
  z
    .object({
      art: z.literal('resend'),
      zweck: z.string().min(1),
      variable: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
      berechtigung: z.enum(['sending_access', 'full_access']).default('sending_access'),
      absender: z.string().min(3),
      testadresse: z.string().email().default('delivered@resend.dev'),
    })
    .strict(),
  z
    .object({
      art: z.literal('meta'),
      zweck: z.string().min(1),
      variable: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
      berechtigungen: z.array(z.string().min(1)).default([]),
      /** Lesende Abfrage, die den Zugang für diesen Zweck belegt (Pfad unterhalb der API-Version). */
      pruefabfrage: z.string().min(1),
    })
    .strict(),
]);
export type Integration = z.infer<typeof integrationSchema>;

const variableSchema = z
  .object({
    name: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    /** ablage: Wert aus der geschützten Ablage; wert: unkritischer Klartext; hosting: stellt die Plattform bereit. */
    quelle: z.enum(['ablage', 'wert', 'hosting']),
    wert: z.string().optional(),
    umgebungen: z.array(z.enum(['acceptance', 'production'])).optional(),
  })
  .strict()
  .refine((v) => v.quelle !== 'wert' || v.wert !== undefined, { message: 'quelle „wert“ braucht wert' });
export type VariableSpec = z.infer<typeof variableSchema>;

const envSchema = z
  .object({
    hosting_umgebung: z.string().optional(),
    dienst: z.string().optional(),
    basis_url: z.string().url().optional(),
    domain: z.string().optional(),
  })
  .strict();

export const productSchema = z
  .object({
    schluessel: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
    name: z.string().min(1),
    bereich: z.enum(['systems', 'workforce', 'growth']).nullable().default(null),
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    standard_branch: z.string().default('main'),
    verantwortlich: z.string().min(1),
    hosting: z
      .object({
        /** simulation: nachgebildete Anbieter im selben Prozess (nur mit OKUN_SIMULATION=1, nie in der Produktion). */
        anbieter: z.enum(['railway', 'simulation']),
        projekt: z.string().optional(),
        arbeitsbereich: z.string().optional(),
        dienstname: z.string().default('web'),
        mindesttarif: z.enum(['FREE', 'HOBBY', 'PRO']).optional(),
      })
      .strict(),
    dns: z.object({ anbieter: z.string().default('manuell') }).strict().default({ anbieter: 'manuell' }),
    erlaubte_aktionen: z.array(z.enum(ACTION_CLASSES)).optional(),
    umgebungen: z.object({ acceptance: envSchema.default({}), production: envSchema.optional() }).strict(),
    variablen: z.array(variableSchema).default([]),
    integrationen: z.array(integrationSchema).default([]),
    funktionstest: z.object({ schritte: z.array(functionalStepSchema).min(1) }).strict().optional(),
    /** Pfad, unter dem die Anwendung ihre ausgelieferte Version nennt (JSON mit „version“). */
    versionspfad: z.string().startsWith('/').optional(),
    /** Testprodukt der Prüfinstanz: nur dafür dürfen Testkonten Aufträge freigeben. */
    testprodukt: z.boolean().default(false),
  })
  .strict();
export type ProductSpec = z.infer<typeof productSchema>;

export interface ProductEnv {
  env: Env;
  hosting_env_ref: string | null;
  service_ref: string | null;
  base_url: string | null;
  domain: string | null;
}

export interface Product {
  id: string;
  key: string;
  name: string;
  area: string | null;
  repo: string;
  default_branch: string;
  responsible: string;
  hosting_provider: string;
  hosting_project_ref: string | null;
  dns_provider: string;
  spec: ProductSpec;
  envs: Partial<Record<Env, ProductEnv>>;
}

export function parseProduct(body: string): ProductSpec {
  const parsed = productSchema.safeParse(parseYaml(body));
  if (!parsed.success) {
    throw new Error(`Ungültige Produktbeschreibung:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  const names = parsed.data.variablen.map((v) => v.name);
  // Derselbe Name darf je Umgebung einen eigenen Wert haben (z. B. die Betriebsart), aber nur einen je Umgebung.
  for (const env of ['acceptance', 'production'] as const) {
    const inEnv = parsed.data.variablen.filter((v) => !v.umgebungen || v.umgebungen.includes(env)).map((v) => v.name);
    const dup = inEnv.find((n, i) => inEnv.indexOf(n) !== i);
    if (dup) throw new Error(`Variable ${dup} ist für die Umgebung ${env === 'production' ? 'Produktion' : 'Abnahme'} mehrfach beschrieben.`);
  }
  for (const i of parsed.data.integrationen) {
    if (!names.includes(i.variable)) throw new Error(`Integration ${i.art} (${i.zweck}): Variable ${i.variable} fehlt unter „variablen“.`);
  }
  return parsed.data;
}

/** Legt ein Produkt an oder aktualisiert seine Beschreibung. Vom Agenten ermittelte Verweise bleiben erhalten. */
export async function registerProduct(q: Queryable, spec: ProductSpec): Promise<Product> {
  const row = await one<{ id: string }>(
    q,
    `insert into product (key, name, area, repo, default_branch, responsible, hosting_provider, hosting_project_ref, dns_provider, config)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (key) do update set name = excluded.name, area = excluded.area, repo = excluded.repo,
       default_branch = excluded.default_branch, responsible = excluded.responsible, hosting_provider = excluded.hosting_provider,
       hosting_project_ref = coalesce(excluded.hosting_project_ref, product.hosting_project_ref),
       dns_provider = excluded.dns_provider, config = excluded.config
     returning id`,
    [spec.schluessel, spec.name, spec.bereich, spec.repository, spec.standard_branch, spec.verantwortlich, spec.hosting.anbieter, spec.hosting.projekt ?? null, spec.dns.anbieter, JSON.stringify(spec)],
  );
  for (const env of ['acceptance', 'production'] as const) {
    const e = spec.umgebungen[env];
    if (!e) continue;
    await q.query(
      `insert into product_env (product_id, env, hosting_env_ref, service_ref, base_url, domain) values ($1, $2, $3, $4, $5, $6)
       on conflict (product_id, env) do update set
         hosting_env_ref = coalesce(excluded.hosting_env_ref, product_env.hosting_env_ref),
         service_ref = coalesce(excluded.service_ref, product_env.service_ref),
         base_url = coalesce(excluded.base_url, product_env.base_url),
         domain = coalesce(excluded.domain, product_env.domain)`,
      [row.id, env, e.hosting_umgebung ?? null, e.dienst ?? null, e.basis_url ?? null, e.domain ?? null],
    );
  }
  return (await getProduct(q, row.id))!;
}

interface ProductRow extends Omit<Product, 'spec' | 'envs'> {
  config: ProductSpec;
}

async function hydrate(q: Queryable, row: ProductRow): Promise<Product> {
  const envs = await many<ProductEnv>(q, 'select env, hosting_env_ref, service_ref, base_url, domain from product_env where product_id = $1', [row.id]);
  const { config, ...rest } = row;
  return { ...rest, spec: productSchema.parse(config), envs: Object.fromEntries(envs.map((e) => [e.env, e])) };
}

const COLUMNS = 'id, key, name, area, repo, default_branch, responsible, hosting_provider, hosting_project_ref, dns_provider, config';

export async function getProduct(q: Queryable, idOrKey: string): Promise<Product | null> {
  const row = await maybeOne<ProductRow>(q, `select ${COLUMNS} from product where id::text = $1 or key = $1`, [idOrKey]);
  return row ? hydrate(q, row) : null;
}

export async function listProducts(q: Queryable): Promise<Product[]> {
  const rows = await many<ProductRow>(q, `select ${COLUMNS} from product order by key`);
  return Promise.all(rows.map((r) => hydrate(q, r)));
}

/** Hält fest, was der Agent beim Anbieter ermittelt oder angelegt hat (Projekt, Umgebung, Dienst, URL). */
export async function saveRefs(
  q: Queryable,
  productId: string,
  env: Env,
  refs: { projectRef?: string; envRef?: string; serviceRef?: string; baseUrl?: string },
): Promise<void> {
  if (refs.projectRef) await q.query('update product set hosting_project_ref = $2 where id = $1', [productId, refs.projectRef]);
  await q.query(
    `insert into product_env (product_id, env, hosting_env_ref, service_ref, base_url) values ($1, $2, $3, $4, $5)
     on conflict (product_id, env) do update set
       hosting_env_ref = coalesce(excluded.hosting_env_ref, product_env.hosting_env_ref),
       service_ref = coalesce(excluded.service_ref, product_env.service_ref),
       base_url = coalesce(excluded.base_url, product_env.base_url)`,
    [productId, env, refs.envRef ?? null, refs.serviceRef ?? null, refs.baseUrl ?? null],
  );
}

export const isSimulated = (product: Pick<Product, 'hosting_provider'>): boolean => product.hosting_provider === 'simulation';

export function actionAllowed(product: Product, action: ActionClass): boolean {
  return !product.spec.erlaubte_aktionen || product.spec.erlaubte_aktionen.includes(action);
}

export function variablesFor(product: Product, env: Env): VariableSpec[] {
  return product.spec.variablen.filter((v) => !v.umgebungen || v.umgebungen.includes(env));
}
