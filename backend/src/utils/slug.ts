export function toSubdomainSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return (cleaned || 'app').slice(0, 48).replace(/-+$/, '');
}

const PG_IDENTIFIER_REGEX = /^[a-z][a-z0-9_]{1,48}$/;

export function isValidPgIdentifier(identifier: string): boolean {
  return PG_IDENTIFIER_REGEX.test(identifier);
}

export function toPgIdentifier(input: string, prefix = 'mr_'): string {
  const raw = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_');

  const combined = `${prefix}${raw || 'db'}`.slice(0, 48).replace(/_+$/, '');
  if (!isValidPgIdentifier(combined)) {
    throw new Error(`Invalid PostgreSQL identifier derived from "${input}": "${combined}"`);
  }
  return combined;
}

export function toContainerName(slug: string, suffix = ''): string {
  const base = toSubdomainSlug(slug).slice(0, 36);
  return suffix ? `mr-${base}-${suffix}` : `mr-${base}`;
}
