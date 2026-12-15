const os = require('node:os');
const path = require('node:path');

const inject = (name, exports) => {
  const id = require.resolve(`../../src/config/${name}`);
  if (require.cache[id]) throw new Error(`Runtime module loaded before offline setup: ${name}`);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

module.exports = () => {
  const blocked = async () => { throw new Error('Unmocked database call in offline unit test'); };
  const makePool = () => ({ getConnection: blocked, execute: blocked, query: blocked, end: async () => {} });
  inject('database', { pool: makePool() });
  inject('documentCoordinationDatabase', { pool: makePool() });
  inject('env', {
    appEnv: 'development', jwt: { secret: 'offline-test-not-a-real-secret', expiresIn: '1h', refreshTokenExpiresIn: '1d' },
    storage: { driver: 'local', path: path.join(os.tmpdir(), 'edms-mocked-storage-only') },
    upload: { maxFileSizeBytes: 25 * 1024 * 1024, temporaryTtlHours: 24 },
    email: { provider: 'dummy', enableDevEmailOutbox: false, useResend: false },
    slaNotificationScheduler: { enabled: false, batchSize: 200 },
    temporaryUploadCleanupScheduler: { enabled: false, batchSize: 100 },
    cleanupDevelopmentStorage: { enabled: false },
  });
};
