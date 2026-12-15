const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../../src');
const load = (name, dependencies, sandbox = {}) => {
  const filename = path.join(root, name);
  const module = { exports: {} };
  new vm.Script(fs.readFileSync(filename, 'utf8'), { filename }).runInNewContext({
    module, exports: module.exports, __dirname: path.dirname(filename), ...sandbox,
    require(name) { assert.ok(Object.hasOwn(dependencies, name), name); return dependencies[name]; },
  });
  return module.exports;
};

test('disabled Development Reset endpoint denies a valid Admin before seed, database, or storage IO', async () => {
  const env = load('config/env.js', { dotenv: { config() {} } }, { URL, process: { env: {
    APP_NAME: 'Offline test', APP_VERSION: '0', APP_ENV: 'development', PORT: '4000', MYSQL_HOST: 'fixture.invalid',
    MYSQL_PORT: '3306', MYSQL_DATABASE: 'fixture', MYSQL_USER: 'fixture', STORAGE_DRIVER: 'local', STORAGE_PATH: 'unused',
    JWT_SECRET: 'not-a-real-secret', JWT_EXPIRES_IN: '1h', REFRESH_TOKEN_EXPIRES_IN: '1d', PASSWORD_RESET_EXPIRES_IN: '1h',
    CORS_ALLOWED_ORIGINS: 'http://fixture.invalid', BCRYPT_ROUNDS: '10', ENABLE_DEVELOPMENT_RESET: 'false',
  } } });
  assert.equal(env.developmentReset.enabled, false);
  const forbidden = label => () => assert.fail(`Reset must not reach ${label}`);
  const service = load('services/developmentReset.service.js', {
    'node:crypto': {}, 'node:fs/promises': { readFile: forbidden('seed') }, 'node:path': path,
    '../config/env': env, '../config/logger': { log: forbidden('reset start') },
    '../config/database': { pool: { getConnection: forbidden('database') } },
    './storage.service': { cleanupDevelopmentStorage: forbidden('storage') },
    '../utils/administration': { createHttpError: (message, statusCode) => Object.assign(new Error(message), { statusCode }) },
  });
  const controller = load('controllers/developmentReset.controller.js', {
    '../services/developmentReset.service': service, '../utils/response': { successResponse: forbidden('success response') },
  });
  let registered;
  load('routes/developmentReset.routes.js', {
    express: { Router: () => ({ use() {}, post: (...args) => { registered = args; } }) },
    '../controllers/developmentReset.controller': controller, '../middlewares/authenticate': () => {},
    '../middlewares/authorizeRoles': () => () => {}, '../middlewares/authorizePermissions': { authorizeAnyPermission: () => () => {} },
  });
  assert.equal(registered[0], '/reset');
  let failure;
  await registered.at(-1)({ role: { name: 'Admin' }, user: { id: 'admin' }, body: { confirmationText: 'RESET ALL DEMO DATA' } }, {},
    error => { failure = error; });
  assert.equal(failure?.statusCode, 403);
  assert.match(failure.message, /dinonaktifkan oleh konfigurasi backend/);
});
