import { createInterface } from 'node:readline';
import { type CliContext, readInput } from '../cli.js';
import { type Db } from '../db.js';
import { ALREADY_FINISHED, ENV_LABEL, type Order, STATUS_LABEL, cancelOrder, createOrder, getEvents, getOrder, getSteps, listOrders, releaseOrder, retryOrder } from '../lead/orders.js';
import { type Env } from '../lead/policy.js';
import { getProduct, listProducts, parseProduct, registerProduct } from '../lead/products.js';
import { GLOBAL_SECRETS, createLead } from '../lead/runtime.js';
import { Vault } from '../lead/vault.js';
import { runRadarSelfTest } from '../radar/selftest.js';
import { type ServiceOptions, runUntilSignal, startService } from '../service.js';
import { ROLES, ROLE_LABEL, type Role, generatePassword, upsertUser } from '../users.js';
import { SecretValue } from '../util/redact.js';

type Command = (ctx: CliContext) => Promise<number | void>;

const str = (v: string | boolean | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
const actor = (): string => `cli:${process.env.USER ?? process.env.USERNAME ?? 'unbekannt'}`;

/** Liest einen geheimen Wert: aus der Eingabeumleitung oder verdeckt von der Tastatur – nie aus den Argumenten. */
export async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  process.stderr.write(prompt);
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  // Die Eingabe wird nicht angezeigt.
  (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = () => undefined;
  try {
    return await new Promise<string>((resolve) => rl.question('', resolve));
  } finally {
    rl.close();
    process.stderr.write('\n');
  }
}

function env(value: string | undefined): Env {
  if (value === 'production' || value === 'produktion') return 'production';
  if (value === undefined || value === 'acceptance' || value === 'abnahme') return 'acceptance';
  throw new Error('Umgebung: acceptance oder production.');
}

/** Mit --mit-pruefung läuft die Prüfinstanz im selben Prozess wie die Hintergrundaufgaben. */
async function extension(flags: CliContext['flags'], cfg: CliContext['cfg'], db: CliContext['db'], log: CliContext['log']): Promise<ServiceOptions['extend']> {
  if (flags['mit-pruefung'] !== true) return undefined;
  const qa = await import('../qa/service.js');
  return (worker, parts) => qa.registerQa(worker, { cfg, db, log, vault: parts.lead.vault });
}


/** Sucht den Auftrag zur Nummer aus der Befehlszeile. Ohne Nummer gibt es den Aufrufhinweis, sonst eine klare Meldung. */
async function orderArg(db: Db, arg: string | undefined, usage: string): Promise<Order> {
  if (!arg) throw new Error(`Aufruf: ${usage}`);
  const order = await getOrder(db, arg);
  if (!order) throw new Error(`Auftrag ${arg} gibt es nicht. Vorhandene Aufträge zeigt: okun auftrag liste`);
  return order;
}

export const commands: Record<string, Command> = {
  'nutzer anlegen': async ({ cfg, db, args, flags, out }) => {
    const email = args[0];
    if (!email) throw new Error('Aufruf: okun nutzer anlegen <e-mail> [--rolle admin|operator|viewer] [--name "…"] [--testkonto]');
    const role = (str(flags.rolle) ?? 'admin') as Role;
    if (!ROLES.includes(role)) throw new Error(`Rolle: ${ROLES.join(', ')}`);
    // Ein Kennwort aus der Eingabeumleitung wird übernommen; sonst entsteht ein zufälliges, das einmal angezeigt wird.
    const piped = process.stdin.isTTY ? '' : await readSecret('');
    const password = piped || generatePassword();
    const user = await upsertUser(db, { email, displayName: str(flags.name), role, password, isTestAccount: flags.testkonto === true, allowAdminTestAccount: cfg.OKUN_ENV !== 'production' });
    out(`Konto ${user.email} gespeichert (${ROLE_LABEL[user.role]}${user.is_test_account ? ', Testkonto' : ''}).`);
    if (!piped) out(`Startkennwort (wird nur jetzt angezeigt, bitte nach der ersten Anmeldung ändern): ${password}`);
  },

  serve: async ({ cfg, db, log, flags }) => {
    const service = await startService(cfg, db, log, { web: true, worker: flags['mit-worker'] === true, extend: await extension(flags, cfg, db, log) });
    await runUntilSignal(service, db, log);
  },

  worker: async ({ cfg, db, log, flags }) => {
    const service = await startService(cfg, db, log, { web: false, worker: true, extend: await extension(flags, cfg, db, log) });
    await runUntilSignal(service, db, log);
  },

  'produkt anlegen': async ({ db, args, out }) => {
    if (!args[0]) throw new Error('Aufruf: okun produkt anlegen <datei.yaml>');
    const product = await registerProduct(db, parseProduct(await readInput(args[0])));
    out(`Produkt „${product.name}“ (${product.key}) gespeichert: Repository ${product.repo}, Umgebungen ${Object.keys(product.envs).join(', ')}.`);
  },

  'produkt liste': async ({ db, out }) => {
    const products = await listProducts(db);
    if (products.length === 0) out('Noch kein Produkt registriert.');
    for (const p of products) {
      out(`${p.key.padEnd(24)} ${p.name} · ${p.repo} · ${p.hosting_provider}${p.hosting_project_ref ? '' : ' (Projekt noch nicht zugeordnet)'}`);
      for (const e of Object.values(p.envs)) out(`  ${ENV_LABEL[e.env].padEnd(11)} ${e.base_url ?? 'Adresse noch nicht ermittelt'}`);
    }
  },

  'geheimnis setzen': async ({ cfg, db, args, flags, out }) => {
    const name = args[0];
    const productKey = str(flags.produkt);
    if (!name) throw new Error('Aufruf: okun geheimnis setzen <NAME> [--produkt <schlüssel> --umgebung acceptance|production]\nDer Wert wird verdeckt abgefragt oder aus der Eingabeumleitung gelesen.');
    const vault = await Vault.fromConfig(cfg, db);
    let ref: { productId: string | null; env: 'acceptance' | 'production' | 'global'; name: string };
    if (productKey) {
      const product = await getProduct(db, productKey);
      if (!product) throw new Error(`Produkt „${productKey}“ ist nicht registriert.`);
      if (!product.spec.variablen.some((v) => v.name === name && v.quelle === 'ablage')) throw new Error(`${name} ist für ${product.name} nicht als Variable aus der geschützten Ablage beschrieben.`);
      ref = { productId: product.id, env: env(str(flags.umgebung)), name };
    } else {
      if (!(name in GLOBAL_SECRETS)) throw new Error(`Unbekannter übergreifender Zugang. Bekannt: ${Object.keys(GLOBAL_SECRETS).join(', ')}`);
      ref = { productId: null, env: 'global', name };
    }
    const value = (await readSecret(`Wert für ${name} (Eingabe wird nicht angezeigt): `)).trim();
    if (!value) throw new Error('Kein Wert eingegeben.');
    const { fingerprint } = await vault.put(ref, new SecretValue(value));
    out(`${name} in die geschützte Ablage übernommen (Fingerabdruck ${fingerprint}).`);
  },

  'geheimnis liste': async ({ cfg, db, flags, out }) => {
    const vault = await Vault.fromConfig(cfg, db);
    const productKey = str(flags.produkt);
    const product = productKey ? await getProduct(db, productKey) : null;
    if (productKey && !product) throw new Error(`Produkt „${productKey}“ ist nicht registriert.`);
    const rows = await vault.list(product?.id ?? null);
    if (rows.length === 0) out('Keine Einträge.');
    for (const s of rows) out(`${s.env.padEnd(11)} ${s.name.padEnd(28)} Fingerabdruck ${s.fingerprint} · ${s.verified_at ? `geprüft: ${s.verify_result ?? ''}` : 'noch nicht geprüft'}`);
  },

  'auftrag anlegen': async ({ db, flags, out }) => {
    const product = str(flags.produkt);
    const title = str(flags.titel);
    const goal = str(flags.ziel);
    if (!product || !title || !goal) throw new Error('Aufruf: okun auftrag anlegen --produkt <schlüssel> --titel "…" --ziel "…" [--kriterien "…"] [--kontext "…"] [--umgebung acceptance|production] [--art development|setup]');
    const kind = str(flags.art) === 'setup' ? 'setup' : 'development';
    const order = await createOrder(db, { title, goal, context: str(flags.kontext), acceptanceCriteria: str(flags.kriterien), kind, product, targetEnv: env(str(flags.umgebung)), createdBy: actor() });
    out(`Entwurf für Auftrag ${order.no} angelegt. Freigeben mit: okun auftrag freigeben ${order.no}`);
  },

  'auftrag freigeben': async ({ db, args, out }) => {
    const order = await orderArg(db, args[0], 'okun auftrag freigeben <nr>');
    await releaseOrder(db, order.id, actor());
    out(`Auftrag ${order.no} freigegeben. Der Leitagent führt ihn aus, sobald die Hintergrundaufgaben laufen.`);
  },

  'auftrag liste': async ({ db, flags, out }) => {
    const orders = await listOrders(db, 100);
    if (flags.json) return out(JSON.stringify(orders.map((o) => ({ nr: o.no, titel: o.title, produkt: o.product_key, umgebung: o.target_env, status: o.status, hindernis: o.obstacle })), null, 2));
    if (orders.length === 0) out('Noch keine Aufträge.');
    for (const o of orders) out(`${String(o.no).padStart(5)}  ${STATUS_LABEL[o.status].padEnd(22)} ${o.product_key} (${ENV_LABEL[o.target_env]}) · ${o.title}${o.is_test ? ' [Testdaten]' : ''}`);
  },

  'auftrag zeigen': async ({ db, args, flags, out }) => {
    const order = await orderArg(db, args[0], 'okun auftrag zeigen <nr>');
    const steps = await getSteps(db, order.id);
    const events = await getEvents(db, order.id, 30);
    if (flags.json) return out(JSON.stringify({ auftrag: order, schritte: steps, ereignisse: events }, null, 2));
    const product = await getProduct(db, order.product_id);
    out(`Auftrag ${order.no}: ${order.title}`);
    out(`Zielprojekt: ${product?.name ?? '–'} · Umgebung: ${ENV_LABEL[order.target_env]} · Status: ${STATUS_LABEL[order.status]}`);
    if (order.obstacle) out(`Hindernis: ${order.obstacle}`);
    if (order.branch) out(`Branch: ${order.branch}${order.pr_url ? ` · Pull Request: ${order.pr_url}` : ''}`);
    out('');
    for (const s of steps) out(`  ${String(s.seq).padStart(2)}. [${s.status.padEnd(16)}] ${s.title}${s.error ? ` – ${s.error}` : ''}`);
    out('');
    out('Letzte Ereignisse:');
    for (const e of events.slice().reverse()) out(`  ${e.at.toISOString().slice(0, 16).replace('T', ' ')}  ${e.actor.padEnd(12)} ${e.message}`);
  },

  'auftrag fortsetzen': async ({ db, args, out }) => {
    const order = await orderArg(db, args[0], 'okun auftrag fortsetzen <nr>');
    await retryOrder(db, order.id, actor());
    out(`Auftrag ${order.no} wieder aufgenommen.`);
  },

  'auftrag abbrechen': async ({ db, args, flags, out }) => {
    const reason = str(flags.grund);
    if (!reason) throw new Error('Aufruf: okun auftrag abbrechen <nr> --grund "…"');
    const order = await orderArg(db, args[0], 'okun auftrag abbrechen <nr> --grund "…"');
    if (!(await cancelOrder(db, order.id, actor(), reason))) throw new Error(ALREADY_FINISHED);
    out(`Auftrag ${order.no} abgebrochen.`);
  },

  'auftrag zuruecknehmen': async ({ cfg, db, log, args, flags, out }) => {
    const reason = str(flags.grund);
    if (!reason) throw new Error('Aufruf: okun auftrag zuruecknehmen <nr> --grund "…"');
    const order = await orderArg(db, args[0], 'okun auftrag zuruecknehmen <nr> --grund "…"');
    const lead = await createLead(cfg, db, log);
    const plan = await lead.agent.rollbackRelease(order.id, actor(), reason);
    out(`Projekt:  ${plan.project}`);
    out(`Änderung: ${plan.change}`);
    out(`Rückweg:  ${plan.rollback}`);
    out('Rücknahme ausgelöst. Status, HTTPS und Funktionstest prüft die Hintergrundaufgabe des Leitagenten;');
    out(`das Ergebnis steht im Protokoll: okun auftrag zeigen ${order.no}`);
  },

  'radar selbsttest': async ({ cfg, log, flags, out }) => {
    const result = await runRadarSelfTest(cfg.DATABASE_URL, log);
    if (flags.json) out(JSON.stringify(result, null, 2));
    else {
      for (const s of result.schritte) out(`${s.ok ? 'OK    ' : 'FEHLER'}  ${s.schritt}: ${s.detail}`);
      out(result.ok ? `Selbsttest bestanden (${result.dauer_ms} ms).` : 'Selbsttest nicht bestanden.');
    }
    return result.ok ? 0 : 1;
  },
};
