import { describe, expect, it } from 'vitest';
import { isValidEnvKey, parseEnvText, serializeEnvVars } from '../utils/envParser';

describe('envParser', () => {
  it('parses comments, export prefixes, quotes, inline comments, and multiline values', () => {
    const raw = `
# Database configuration
export DATABASE_URL="postgresql://u:p@postgres:5432/db"
API_KEY = 'abc#123'
PORT=3000 # default port
PRIVATE_KEY="line1\\nline2\\nline3"
MULTILINE="hello
world"
INVALID-KEY=ignored
`;
    const parsed = parseEnvText(raw);
    expect(parsed).toEqual([
      { key: 'DATABASE_URL', value: 'postgresql://u:p@postgres:5432/db' },
      { key: 'API_KEY', value: 'abc#123' },
      { key: 'PORT', value: '3000' },
      { key: 'PRIVATE_KEY', value: 'line1\nline2\nline3' },
      { key: 'MULTILINE', value: 'hello\nworld' },
    ]);
  });

  it('round-trips serialized env vars safely', () => {
    const input = [
      { key: 'SIMPLE', value: 'ok' },
      { key: 'WITH_SPACE', value: 'hello world # keep' },
      { key: 'MULTILINE', value: 'a\nb' },
    ];
    const serialized = serializeEnvVars(input);
    expect(parseEnvText(serialized)).toEqual(input);
  });

  it('validates env keys strictly', () => {
    expect(isValidEnvKey('NODE_ENV')).toBe(true);
    expect(isValidEnvKey('_PRIVATE_1')).toBe(true);
    expect(isValidEnvKey('123BAD')).toBe(false);
    expect(isValidEnvKey('BAD-KEY')).toBe(false);
  });
});
