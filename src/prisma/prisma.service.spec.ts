import { ConfigService } from '@nestjs/config';
import { PrismaService } from './prisma.service.js';

describe('PrismaService', () => {
  it('refuses to start without DATABASE_URL', () => {
    const config = new ConfigService();
    vi.spyOn(config, 'getOrThrow').mockImplementation(() => {
      throw new Error('missing');
    });

    expect(() => new PrismaService(config)).toThrow('missing');
  });

  it('fails startup when the database is unreachable', async () => {
    const config = new ConfigService();
    vi.spyOn(config, 'getOrThrow').mockReturnValue(
      'postgresql://user:password@127.0.0.1:1/db',
    );
    const prisma = new PrismaService(config);

    await expect(prisma.onModuleInit()).rejects.toThrow();
    await prisma.onApplicationShutdown();
  });
});
