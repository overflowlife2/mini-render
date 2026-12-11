import { loadConfig } from './config';
import { createMiniRenderApp } from './app';
import { logger } from './utils/logger';

async function main(): Promise<void> {
  const config = loadConfig();
  const ctx = await createMiniRenderApp(config);
  await ctx.startSchedulers();

  const server = ctx.app.listen(config.port, '0.0.0.0', () => {
    logger.info(`Mini-Render control plane listening on http://0.0.0.0:${config.port}`, {
      demoMode: config.demoMode,
      dataDir: config.dataDir,
    });
  });

  const handleSignal = (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    ctx.shutdown();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}

main().catch((err) => {
  logger.error('Fatal startup error', {
    error: err instanceof Error ? err.stack || err.message : String(err),
  });
  process.exit(1);
});
