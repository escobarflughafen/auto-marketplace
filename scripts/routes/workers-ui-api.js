'use strict';

function createWorkersUiApi({
  db,
  getTaskStore,
  attachTaskHosts,
  listRemoteWorkersForUiAsync,
  createRemoteWorkerUiCommand,
  normalizeTimeRule,
  getCredentialProfilesForUi,
  upsertCredentialProfile,
  setActiveCredentialProfile,
  normalizeCredentialProfileId,
  defaultCredentialsPath,
  readRequestJson,
  writeJson,
  writeAuthError,
  requireReadAccess,
}) {
  return async function handleWorkersUiApi(request, response, requestUrl, access) {
    if (requestUrl.pathname === '/api/remote-workers' && request.method === 'GET') {
      if (!requireReadAccess(response, access)) {
        return true;
      }
      writeJson(response, 200, {
        workers: await attachTaskHosts(await listRemoteWorkersForUiAsync(db, {
          limit: requestUrl.searchParams.get('limit'),
        })),
      });
      return true;
    }

    const remoteWorkerPolicyMatch = requestUrl.pathname.match(/^\/api\/remote-workers\/([^/]+)\/policy$/);
    if (remoteWorkerPolicyMatch && request.method === 'PATCH') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return true;
      }
      try {
        const workerId = decodeURIComponent(remoteWorkerPolicyMatch[1]).trim();
        if (!workerId) throw Object.assign(new Error('Worker ID is required.'), { statusCode: 400 });
        const body = await readRequestJson(request);
        const site = body.site == null || body.site === '' ? 'all' : String(body.site).trim().toLowerCase();
        if (!['all', 'goofish', 'facebook'].includes(site)) {
          throw Object.assign(new Error('Site must be all, goofish, or facebook.'), { statusCode: 400 });
        }
        const cooldownMinSeconds = body.cooldownMinSeconds == null || body.cooldownMinSeconds === ''
          ? 0 : Number(body.cooldownMinSeconds);
        const cooldownMaxSeconds = body.cooldownMaxSeconds == null || body.cooldownMaxSeconds === ''
          ? cooldownMinSeconds : Number(body.cooldownMaxSeconds);
        if (!Number.isInteger(cooldownMinSeconds) || cooldownMinSeconds < 0 || cooldownMinSeconds > 86400
          || !Number.isInteger(cooldownMaxSeconds) || cooldownMaxSeconds < 0 || cooldownMaxSeconds > 86400) {
          throw Object.assign(new Error('Cooldown min and max must be whole seconds between 0 and 86400.'), { statusCode: 400 });
        }
        if (cooldownMaxSeconds < cooldownMinSeconds) {
          throw Object.assign(new Error('Cooldown max must be greater than or equal to cooldown min.'), { statusCode: 400 });
        }
        const timeRule = normalizeTimeRule(body.timeRule !== undefined ? body.timeRule : body.blackout);
        const store = await getTaskStore();
        const policy = await store.setWorkerPolicy(workerId, { site, cooldownMinSeconds, cooldownMaxSeconds, timeRule });
        writeJson(response, 200, { policy });
      } catch (error) {
        writeJson(response, error.statusCode || 400, {
          error: error.message,
          code: error.code || 'remote_worker_policy_error',
        });
      }
      return true;
    }

    const remoteWorkerCommandMatch = requestUrl.pathname.match(/^\/api\/remote-workers\/([^/]+)\/commands$/);
    if (remoteWorkerCommandMatch && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return true;
      }
      try {
        const body = await readRequestJson(request);
        writeJson(response, 202, createRemoteWorkerUiCommand(
          db,
          decodeURIComponent(remoteWorkerCommandMatch[1]),
          body,
        ));
      } catch (error) {
        writeJson(response, error.statusCode || 400, {
          error: error.message,
          code: error.code || 'remote_worker_command_error',
        });
      }
      return true;
    }

    if (requestUrl.pathname === '/api/credentials' && request.method === 'GET') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return true;
      }
      const result = getCredentialProfilesForUi();
      if (result.error) {
        writeJson(response, 500, { error: result.error });
        return true;
      }
      const { credentialsPath: _redactedPath, ...publicResult } = result;
      writeJson(response, 200, publicResult);
      return true;
    }

    if (requestUrl.pathname === '/api/credentials' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return true;
      }
      try {
        const body = await readRequestJson(request);
        const result = upsertCredentialProfile(defaultCredentialsPath, {
          id: body.id || body.email,
          label: body.label || body.email,
          email: body.email,
          password: body.password,
        }, {
          activate: body.activate !== false,
        });
        writeJson(response, 200, result);
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return true;
    }

    if (requestUrl.pathname === '/api/credentials/active' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return true;
      }
      try {
        const body = await readRequestJson(request);
        const result = setActiveCredentialProfile(defaultCredentialsPath, normalizeCredentialProfileId(body.id));
        writeJson(response, 200, result);
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return true;
    }

    return false;
  };
}

module.exports = {
  createWorkersUiApi,
};
