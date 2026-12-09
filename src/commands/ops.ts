import { type CliContext } from '../cli.js';
import { migrate } from '../db.js';

type Command = (ctx: CliContext) => Promise<number | void>;

export const commands: Record<string, Command> = {
  migrate: async ({ db, out }) => {
    const applied = await migrate(db);
    out(applied.length ? `Angewandt: ${applied.join(', ')}` : 'Schema ist aktuell.');
  },
};
