import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Not Prisma's env() helper: it throws when the variable is missing, which
    // would break `prisma generate` in places with no database, such as CI.
    url: process.env.DATABASE_URL,
  },
});
