import { defineConfig } from 'drizzle-kit'

/** Migration generation only: `npx drizzle-kit generate` after editing
 *  server/db/schema.ts, auth-schema.ts or a built-in integration's own tables
 *  (server/<integration>/schema.ts, still in the core migration history).
 *  Migrations are applied at boot by server/db/index.ts (both PGlite and real
 *  Postgres), never by drizzle-kit. */
export default defineConfig({
  dialect: 'postgresql',
  schema: [
    './server/db/schema.ts',
    './server/db/auth-schema.ts',
    './server/linear/schema.ts',
    './server/slack/schema.ts',
    './server/storybook/schema.ts',
  ],
  out: './server/db/migrations',
})
