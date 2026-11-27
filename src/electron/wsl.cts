import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function wslLocation(folder: string) {
  if (process.platform !== 'win32') return;
  const unc = folder.replace(/^\\\\\?\\UNC\\/i, '\\\\');
  const match = /^[/\\]{2}wsl(?:\.localhost|\$)[/\\]([^/\\]+)([/\\].*)?$/i.exec(unc);
  if (!match) return;
  return { distro: match[1], path: match[2]?.replace(/\\/g, '/') ?? '/' };
}

export function windowsWslPath(distro: string, linuxPath: string) {
  return `//wsl.localhost/${distro}${linuxPath}`;
}

export function wslCommand(distro: string, command: string[]) {
  return ['--distribution', distro, '--cd', '/', '--exec', ...command];
}

export async function defaultWslFolder() {
  try {
    const { stdout } = await exec('wsl.exe', ['--cd', '~', '--exec', 'wslpath', '-w', '.'], {
      windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024,
    });
    const folder = stdout.trimEnd();
    if (wslLocation(folder)) return folder;
  } catch {
    // The Windows launcher can exist even when no Linux distribution has been installed.
  }
  throw new Error('Git Titan could not open your WSL home folder. Start your default Linux distribution, then try again.');
}
