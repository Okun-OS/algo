import { type Config } from '../config.js';
import { type Db } from '../db.js';
import { type Worker } from '../jobs.js';
import { type Lead } from '../lead/runtime.js';
import { type Log } from '../util/log.js';

export interface QaServiceDeps {
  cfg: Config;
  db: Db;
  log: Log;
  lead: Lead;
}

export function registerQa(_worker: Worker, _deps: QaServiceDeps): void {
  /* folgt */
}
