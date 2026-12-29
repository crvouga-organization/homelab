/** Persistent shims make the same tool commands work in interactive shells and agents. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { replaceFile } from './durable';

export function appendOnce(path: string, block: string): void {
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (current.includes(block.trim())) return;
  mkdirSync(dirname(path), { recursive: true });
  replaceFile(path, `${current}\n${block}\n`);
}

export function miseDataDir(env = process.env, home = homedir()): string {
  return (
    env['MISE_DATA_DIR'] ||
    join(env['XDG_DATA_HOME'] || join(home, '.local', 'share'), 'mise')
  );
}

export const shimsDir = (): string =>
  process.env['MISE_SHIMS_DIR'] || join(miseDataDir(), 'shims');

export function configurePosixShellPath(
  bin: string,
  shims: string,
  home = homedir(),
  zdotdir = process.env['ZDOTDIR'] || home
): void {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const paths = quote(`${bin}:${shims}`);
  const block = `# homelab toolchain\ncase ":$PATH:" in\n  *${quote(`:${bin}:${shims}:`)}*) ;;\n  *) export PATH=${paths}:"$PATH" ;;\nesac`;
  const targets = new Set([
    join(home, '.profile'),
    ...['.bash_profile', '.bash_login']
      .map((name) => join(home, name))
      .filter(existsSync),
    join(home, '.bashrc'),
    join(zdotdir, '.zshenv'),
    join(zdotdir, '.zshrc'),
  ]);
  for (const path of targets) {
    const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const body = removeManagedPathBlocks(current);
    // User/vendor PATH edits later in the file keep their precedence. Never
    // force retired harness shims in front of an externally installed CLI.
    const next = `${block}\n${body.replace(/\n*$/, '\n')}`;
    if (next === current) continue;
    mkdirSync(dirname(path), { recursive: true });
    replaceFile(path, next);
  }
}

/** Remove complete blocks written by this toolchain and its earlier names,
 * including old launcher precedence. Leave unmarked user configuration alone.
 */
function removeManagedPathBlocks(text: string): string {
  return text.replace(
    /^# (?:homelab toolchain|dev-fleet toolchain|crvouga\/workspace toolchain|pinned tool shims first \((?:homelab|dev-fleet|crvouga\/workspace), keep this last\)|a worker's agent commands(?: before them)? \((?:homelab|dev-fleet)(?:, keep this last)?\))\n(?:export PATH=[^\n]*\n?|case [\s\S]*?^esac\n?|if [\s\S]*?^fi\n?)/gm,
    ''
  );
}

export function configureShellPath(): void {
  const bin = join(homedir(), '.local', 'bin');
  const shims = shimsDir();
  configurePosixShellPath(bin, shims);
  const fishQuote = (value: string) =>
    `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
  const fish = join(homedir(), '.config/fish/config.fish');
  if (existsSync(fish)) {
    const current = readFileSync(fish, 'utf8');
    const next = current.replace(
      /^# (?:homelab|dev-fleet|crvouga\/workspace) toolchain\nfish_add_path --prepend [^\n]*\n?/gm,
      ''
    );
    if (next !== current) replaceFile(fish, next);
  }
  appendOnce(
    fish,
    `# homelab toolchain\nfish_add_path --prepend ${fishQuote(bin)} ${fishQuote(shims)}`
  );
}
