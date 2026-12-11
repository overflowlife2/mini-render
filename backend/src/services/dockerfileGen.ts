import fs from 'node:fs';
import path from 'node:path';

export interface GeneratedDockerfile {
  runtime: 'node' | 'python' | 'go' | 'static';
  dockerfileContent: string;
}

export function detectAndGenerateDockerfile(repoDir: string, defaultPort = 3000): GeneratedDockerfile | null {
  const pkgJsonPath = path.join(repoDir, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    let startScript = 'npm start';
    let hasBuildScript = false;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        scripts?: Record<string, string>;
        main?: string;
      };
      if (pkg.scripts?.build) hasBuildScript = true;
      if (!pkg.scripts?.start && pkg.main) {
        startScript = `node ${pkg.main}`;
      }
    } catch {
      // Fall back to default npm start
    }

    const lines = [
      'FROM node:22-bookworm-slim',
      'WORKDIR /app',
      'COPY package*.json ./',
      'RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi',
      'COPY . .',
    ];
    if (hasBuildScript) {
      lines.push('RUN npm run build || true');
    }
    lines.push(`ENV PORT=${defaultPort}`);
    lines.push(`EXPOSE ${defaultPort}`);
    lines.push(`CMD ["sh", "-c", "${startScript}"]`);

    return {
      runtime: 'node',
      dockerfileContent: lines.join('\n') + '\n',
    };
  }

  const reqTxt = path.join(repoDir, 'requirements.txt');
  const pyproject = path.join(repoDir, 'pyproject.toml');
  if (fs.existsSync(reqTxt) || fs.existsSync(pyproject)) {
    const entryCandidates = ['main.py', 'app.py', 'server.py', 'bot.py'];
    const foundEntry = entryCandidates.find((f) => fs.existsSync(path.join(repoDir, f))) || 'main.py';
    const lines = [
      'FROM python:3.12-slim',
      'WORKDIR /app',
      'ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1',
      ...(fs.existsSync(reqTxt)
        ? ['COPY requirements.txt ./', 'RUN pip install --no-cache-dir -r requirements.txt']
        : ['COPY pyproject.toml ./', 'RUN pip install --no-cache-dir .']),
      'COPY . .',
      `ENV PORT=${defaultPort}`,
      `EXPOSE ${defaultPort}`,
      `CMD ["python", "${foundEntry}"]`,
    ];
    return {
      runtime: 'python',
      dockerfileContent: lines.join('\n') + '\n',
    };
  }

  const goMod = path.join(repoDir, 'go.mod');
  if (fs.existsSync(goMod)) {
    const lines = [
      'FROM golang:1.23-alpine AS builder',
      'WORKDIR /src',
      'COPY go.* ./',
      'RUN go mod download',
      'COPY . .',
      'RUN CGO_ENABLED=0 go build -o /out/app .',
      '',
      'FROM alpine:3.21',
      'WORKDIR /app',
      'COPY --from=builder /out/app /app/app',
      `ENV PORT=${defaultPort}`,
      `EXPOSE ${defaultPort}`,
      'CMD ["/app/app"]',
    ];
    return {
      runtime: 'go',
      dockerfileContent: lines.join('\n') + '\n',
    };
  }

  const indexHtml = path.join(repoDir, 'index.html');
  if (fs.existsSync(indexHtml)) {
    const lines = [
      'FROM nginx:alpine',
      'COPY . /usr/share/nginx/html',
      'EXPOSE 80',
    ];
    return {
      runtime: 'static',
      dockerfileContent: lines.join('\n') + '\n',
    };
  }

  return null;
}
