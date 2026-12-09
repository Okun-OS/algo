import { registerLiveView } from './live.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerHandoverRoutes } from './routes/handover.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerProductRoutes } from './routes/products.js';
import { registerQaRoutes } from './routes/qa.js';
import { registerRadarRoutes } from './routes/radar.js';
import { type Web, type WebDeps, buildServer } from './server.js';

/** Die gemeinsame Oberfläche mit allen Seiten: Markt, Empfehlungen, Quellen, Aufträge, Übergaben, Prüfung, Verwaltung. */
export async function createWeb(deps: WebDeps): Promise<Web> {
  const web = await buildServer(deps);
  registerRadarRoutes(web);
  registerOrderRoutes(web);
  registerHandoverRoutes(web);
  registerLiveView(web);
  registerProductRoutes(web);
  registerQaRoutes(web);
  registerAdminRoutes(web);
  return web;
}
