/**
 * Normalizes GitHub / Git URLs for consistent matching between
 * app configs and webhook payloads.
 * Example:
 *  - git@github.com:Mitsuo/LineKakeibo.git -> github.com/mitsuo/linekakeibo
 *  - https://github.com/Mitsuo/LineKakeibo/ -> github.com/mitsuo/linekakeibo
 */
export function normalizeRepoUrl(url: string): string {
  let clean = url.trim();
  if (!clean) return '';

  // Handle SCP-like SSH syntax: git@github.com:owner/repo.git
  const sshMatch = clean.match(/^[^@]+@([^:]+):(.+)$/);
  if (sshMatch && !clean.includes('://')) {
    clean = `${sshMatch[1]}/${sshMatch[2]}`;
  } else {
    clean = clean.replace(/^https?:\/\//i, '').replace(/^ssh:\/\//i, '');
    // Strip embedded credentials if any (user:token@host/path)
    clean = clean.replace(/^[^@/]+@/, '');
  }

  clean = clean.replace(/\.git$/i, '').replace(/\/+$/, '');
  return clean.toLowerCase();
}

export function maskSecrets(text: string, secrets: string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    output = output.split(secret).join('***MASKED***');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      output = output.split(encoded).join('***MASKED***');
    }
    const b64 = Buffer.from(`x-access-token:${secret}`, 'utf8').toString('base64');
    output = output.split(b64).join('***MASKED***');
  }
  return output;
}
