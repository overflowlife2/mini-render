import fs from 'node:fs';
import path from 'node:path';
import { resolveSetupTokenValue } from './config';

export function getActiveSetupTokenForDisplay(
  env: NodeJS.ProcessEnv = process.env,
): { token: string; source: 'env' | 'file' } {
  const envToken = resolveSetupTokenValue(env.SETUP_TOKEN);
  if (envToken) {
    return { token: envToken, source: 'env' };
  }

  const dataDir = path.resolve(env.DATA_DIR || path.join(process.cwd(), 'data'));
  const tokenFilePath = path.join(dataDir, 'setup-token');
  if (!fs.existsSync(tokenFilePath)) {
    throw new Error(
      `No active setup token found in SETUP_TOKEN or "${tokenFilePath}" (admin setup may already be completed).`,
    );
  }

  const fileToken = fs.readFileSync(tokenFilePath, 'utf8').trim();
  if (!fileToken) {
    throw new Error(`Setup token file "${tokenFilePath}" is empty.`);
  }

  return { token: fileToken, source: 'file' };
}

if (require.main === module) {
  try {
    const { token } = getActiveSetupTokenForDisplay();
    process.stdout.write(`${token}\n`);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
