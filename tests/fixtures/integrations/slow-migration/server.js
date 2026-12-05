/* A package whose one migration takes a second: two processes booting on one Postgres at once
   would both run it, but for the lock Doop takes around a package's migrations
   (tests/integrationMigrationLock.server.test.ts). */
export default function slowMigration() {
  return { id: 'slow-migration' }
}
