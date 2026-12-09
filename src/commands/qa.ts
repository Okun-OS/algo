import { type CliContext } from '../cli.js';

type Command = (ctx: CliContext) => Promise<number | void>;

export const commands: Record<string, Command> = {};
