export interface ParsedEnvVar {
  key: string;
  value: string;
}

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidEnvKey(key: string): boolean {
  return ENV_KEY_REGEX.test(key);
}

/**
 * Parses standard .env text (comments, export prefix, single/double quotes,
 * escaped sequences, and multiline quoted values).
 */
export function parseEnvText(text: string): ParsedEnvVar[] {
  const result = new Map<string, string>();
  const normalized = text.replace(/\r\n/g, '\n');
  let i = 0;
  const len = normalized.length;

  while (i < len) {
    // Skip leading whitespace and blank lines
    while (i < len && (normalized[i] === ' ' || normalized[i] === '\t' || normalized[i] === '\n')) {
      i++;
    }
    if (i >= len) break;

    // Comment line
    if (normalized[i] === '#') {
      while (i < len && normalized[i] !== '\n') i++;
      continue;
    }

    // Optional "export " prefix
    if (normalized.slice(i, i + 7) === 'export ' || normalized.slice(i, i + 7) === 'export\t') {
      i += 7;
      while (i < len && (normalized[i] === ' ' || normalized[i] === '\t')) i++;
    }

    // Read key until '=' or newline
    const keyStart = i;
    while (i < len && normalized[i] !== '=' && normalized[i] !== '\n') {
      i++;
    }
    if (i >= len || normalized[i] === '\n') {
      // Malformed line without '=', skip
      i++;
      continue;
    }

    const key = normalized.slice(keyStart, i).trim();
    i++; // skip '='

    // Skip spaces right after '='
    while (i < len && (normalized[i] === ' ' || normalized[i] === '\t')) {
      i++;
    }

    let value = '';
    if (i < len && (normalized[i] === '"' || normalized[i] === "'")) {
      const quote = normalized[i];
      i++; // skip opening quote
      while (i < len) {
        const ch = normalized[i];
        if (quote === '"' && ch === '\\' && i + 1 < len) {
          const next = normalized[i + 1];
          if (next === 'n') value += '\n';
          else if (next === 'r') value += '\r';
          else if (next === 't') value += '\t';
          else if (next === '"') value += '"';
          else if (next === '\\') value += '\\';
          else value += `\\${next}`;
          i += 2;
          continue;
        }
        if (ch === quote) {
          i++; // skip closing quote
          // skip remainder of line (e.g. inline comment)
          while (i < len && normalized[i] !== '\n') i++;
          break;
        }
        value += ch;
        i++;
      }
    } else {
      const valStart = i;
      while (i < len && normalized[i] !== '\n') {
        i++;
      }
      let raw = normalized.slice(valStart, i);
      // Strip inline comment preceded by whitespace
      const inlineCommentIdx = raw.search(/\s+#/);
      if (inlineCommentIdx !== -1) {
        raw = raw.slice(0, inlineCommentIdx);
      }
      value = raw.trim();
    }

    if (isValidEnvKey(key)) {
      result.set(key, value);
    }
  }

  return Array.from(result.entries()).map(([key, value]) => ({ key, value }));
}

export function serializeEnvVars(vars: ParsedEnvVar[]): string {
  return vars
    .map(({ key, value }) => {
      const needsQuotes =
        value === '' ||
        /[\s#"'\\$`\n\r\t]/.test(value);
      if (!needsQuotes) {
        return `${key}=${value}`;
      }
      const escaped = value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
      return `${key}="${escaped}"`;
    })
    .join('\n') + (vars.length > 0 ? '\n' : '');
}
