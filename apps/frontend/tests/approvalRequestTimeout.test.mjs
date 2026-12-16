import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { SourceTextModule, SyntheticModule } from 'node:vm';
import axios from 'axios';

const root = new URL('../src/', import.meta.url);
const load = async (path, imports) => {
  const module = new SourceTextModule(await readFile(new URL(path, root), 'utf8'));
  await module.link((specifier) => {
    const exports = imports[specifier];
    assert.ok(exports, `Unexpected import: ${specifier}`);
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    });
  });
  await module.evaluate();
  return module.namespace;
};

const attachmentPath = '/v1/storage/temporary-uploads';
const detailPath = '/v1/documents/DOC-1';
const expectedState = { activeRevisionId: 'REV-1', currentAssigneeUserId: 8, workflowStatus: 'Project Review' };
const expectedPayload = {
  expectedActiveRevisionId: 'REV-1', expectedCurrentAssigneeUserId: 8, expectedWorkflowStatus: 'Project Review',
};
const response = (config, data, status = 200) => ({ config, data: { data }, headers: {}, status });

const createHarness = async (handle) => {
  const { default: setupInterceptors } = await load('shared/api/interceptors.js', {
    '@/features/auth/services/session-takeover.service': { SESSION_REPLACED_CODE: 'SESSION_REPLACED', SessionTakeoverService: {} },
    '@/features/auth/stores/auth.store': { useAuthStore: { getState: () => ({ clearAuth() {} }) } },
  });
  const { default: apiClient } = await load('shared/api/axios.js', {
    axios: { default: axios },
    '@/app/config/env': { env: { API_BASE_URL: 'https://fixture.invalid/api' } },
    './interceptors': { default: setupInterceptors },
  });
  const requests = [];
  apiClient.defaults.adapter = async (config) => {
    requests.push(config);
    if (handle) return handle(config);
    return config.url === attachmentPath
      ? response(config, { temporaryFileId: 'TMP-1' }, 201)
      : response(config, { id: 'DOC-1', workflowStatus: 'Approved' });
  };
  const { DocumentApiService } = await load('features/document-register/services/document-api.service.js', {
    '@/shared/api': { apiClient }, './file.service': { FileService: {} },
  });
  return { apiClient, DocumentApiService, requests };
};

for (const [label, method, suffix] of [
  ['A', 'approveDocument', '/approve'],
  ['B', 'submitApprovalWithComment', '/approve-with-comment'],
  ['C', 'rejectDocument', '/reject'],
]) {
  test(`Approval ${label} alone gets 120 seconds; attachment upload and wire payload are unchanged`, async () => {
    const { apiClient, DocumentApiService, requests } = await createHarness();
    const file = new File(['fixture'], 'review.pdf', { type: 'application/pdf' });
    const doc = await DocumentApiService[method]('DOC-1', { attachmentFile: file, comment: 'Review note', expectedState });

    assert.equal(apiClient.defaults.timeout, 30_000);
    assert.deepEqual(requests.map(({ method, url, timeout }) => [method, url, timeout]), [
      ['post', attachmentPath, 30_000], ['post', detailPath + suffix, 120_000],
    ]);
    assert.equal(requests[0].data.get('file').name, 'review.pdf');
    assert.deepEqual(JSON.parse(requests[1].data), { ...expectedPayload, comment: 'Review note', temporaryFileId: 'TMP-1' });
    assert.equal(doc.id, 'DOC-1');
    assert.equal(doc.status, 'Approved');
  });
}

test('Approval A without attachment keeps its payload and resolves when the adapter responds', async () => {
  const reply = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { DocumentApiService, requests } = await createHarness((config) => {
    started.resolve(config);
    return reply.promise;
  });
  const pending = DocumentApiService.approveDocument('DOC-1', { expectedState });
  const config = await started.promise;
  assert.deepEqual(JSON.parse(config.data), expectedPayload);
  assert.equal(config.timeout, 120_000);
  reply.resolve(response(config, { id: 'DOC-1', workflowStatus: 'Project Review' }));
  assert.equal((await pending).status, 'Project Review');
  assert.equal(requests.length, 1);
});

test('Auth refresh and unrelated requests keep 30 seconds; the existing 401 replay retains the approval override', async () => {
  let firstApproval = true;
  const { apiClient, DocumentApiService, requests } = await createHarness((config) => {
    if (config.url === `${detailPath}/approve` && firstApproval) {
      firstApproval = false;
      throw new axios.AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, null, response(config, null, 401));
    }
    return response(config, { id: 'DOC-1', workflowStatus: 'Approved' });
  });

  await DocumentApiService.approveDocument('DOC-1', { expectedState });
  await apiClient.get(detailPath);
  assert.deepEqual(requests.map(({ url, timeout }) => [url, timeout]), [
    [`${detailPath}/approve`, 120_000], ['/v1/auth/refresh', 30_000], [`${detailPath}/approve`, 120_000], [detailPath, 30_000],
  ]);
  assert.equal(requests[0].data, requests[2].data);
  assert.equal(apiClient.defaults.timeout, 30_000);
});

test('Approval timeout reaches existing error handling without refresh or resubmission', async () => {
  const { DocumentApiService, requests } = await createHarness((config) => {
    throw new axios.AxiosError(`timeout of ${config.timeout}ms exceeded`, 'ECONNABORTED', config);
  });
  await assert.rejects(DocumentApiService.approveDocument('DOC-1', { expectedState }), { message: 'timeout of 120000ms exceeded', status: null });
  assert.deepEqual(requests.map(({ url }) => url), [`${detailPath}/approve`]);
});

test('A temporary upload timeout still stops the approval flow at 30 seconds', async () => {
  const { DocumentApiService, requests } = await createHarness((config) => {
    throw new axios.AxiosError(`timeout of ${config.timeout}ms exceeded`, 'ECONNABORTED', config);
  });
  const attachmentFile = new File(['fixture'], 'review.pdf', { type: 'application/pdf' });
  await assert.rejects(DocumentApiService.approveDocument('DOC-1', { expectedState, attachmentFile }), { message: 'timeout of 30000ms exceeded' });
  assert.deepEqual(requests.map(({ url }) => url), [attachmentPath]);
});

test('Approval rejection still surfaces the backend status and code', async () => {
  const { DocumentApiService, requests } = await createHarness((config) => {
    const conflict = { config, status: 409, data: { code: 'WORKFLOW_CONFLICT', message: 'Workflow changed' } };
    throw new axios.AxiosError('Conflict', 'ERR_BAD_REQUEST', config, null, conflict);
  });
  await assert.rejects(DocumentApiService.rejectDocument('DOC-1', { expectedState }), {
    code: 'WORKFLOW_CONFLICT', message: 'Workflow changed', status: 409,
  });
  assert.equal(requests.length, 1);
});
