import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // Closes the database connection on SIGINT/SIGTERM.
  app.enableShutdownHooks();
  // Development only: lets a frontend on any origin call the REST endpoints.
  app.enableCors();
  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  Logger.log(`API running at PORT ${port}`, 'Bootstrap');
}
await bootstrap();
