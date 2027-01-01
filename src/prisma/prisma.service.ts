import {
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnApplicationShutdown
{
  constructor(config: ConfigService) {
    super({
      adapter: new PrismaPg({
        connectionString: config.getOrThrow<string>('DATABASE_URL'),
      }),
    });
  }

  async onModuleInit() {
    await this.$connect();
    // $connect() only creates the pg pool, which connects lazily. Run a query so
    // a wrong URL or password stops startup instead of failing the first request.
    await this.$queryRaw`SELECT 1`;
  }

  // Runs after the HTTP server has closed, so in-flight requests can finish.
  async onApplicationShutdown() {
    await this.$disconnect();
  }
}
