const assert = require('node:assert/strict');
const test = require('node:test');

const load = () => import('../frontend/marketplace-monitor/workers-roster.js');

const session = (workerId, extra = {}) => ({ sessionId: `s-${workerId}`, workerId, livenessState: 'online', displayState: 'standby', ...extra });
const local = (id, extra = {}) => ({ id, running: true, stopping: false, exited: false, startedAt: '2026-12-08T10:00:00Z', goofishProfile: '', facebookProfile: '', ...extra });

test('workers started here and workers that run on their own are one list, one row per name', async () => {
  const { mergeWorkerRoster, rosterType } = await load();
  const roster = mergeWorkerRoster(
    [session('generic-staging-remote-worker-01', { sourceId: 'installable-runtime' }), session('local-worker-01', { sourceId: 'local-dashboard' })],
    [local('local-worker-01'), local('local-worker-03', { running: false, exited: true })],
  );
  assert.deepEqual(roster.map((entry) => entry.workerId), ['generic-staging-remote-worker-01', 'local-worker-01', 'local-worker-03']);
  const [own, here, gone] = roster;
  assert.equal(rosterType(own), 'Remote');
  assert.equal(rosterType(here), 'Local');
  assert.equal(rosterType(gone), 'Local', 'still local after it ended');
  assert.equal(here.session.sessionId, 's-local-worker-01', 'a worker started here shows its registration');
  assert.equal(gone.session, null);
  assert.equal(gone.state, 'exited');
});

test('a worker started here reads starting until it registers, ending while it stops, ended after', async () => {
  const { mergeWorkerRoster } = await load();
  const state = (sessions, record) => mergeWorkerRoster(sessions, [record])[0].state;
  assert.equal(state([], local('w')), 'starting');
  assert.equal(state([session('w')], local('w')), 'standby');
  assert.equal(state([session('w')], local('w', { stopping: true })), 'ending');
  assert.equal(state([session('w', { livenessState: 'offline' })], local('w', { running: false, stoppedAt: 'x' })), 'ended');
  assert.equal(mergeWorkerRoster([session('x', { endedAt: 'y' })], [])[0].state, 'offline');
});

test('each worker offers the controls that fit it', async () => {
  const { mergeWorkerRoster, rosterActions } = await load();
  const [own] = mergeWorkerRoster([session('own', { capabilities: { resumeControl: true } })], []);
  assert.deepEqual(rosterActions(own, { canWrite: true, canStartHere: true }), ['drain', 'resume', 'stop']);
  const [running] = mergeWorkerRoster([session('here')], [local('here')]);
  assert.deepEqual(rosterActions(running, { canWrite: true, canStartHere: true }), ['drain', 'stop', 'output']);
  const [ended] = mergeWorkerRoster([], [local('here', { running: false, stoppedAt: 'x' })]);
  assert.deepEqual(rosterActions(ended, { canWrite: true, canStartHere: true }), ['start', 'remove', 'output']);
  assert.deepEqual(rosterActions(ended, { canWrite: true, canStartHere: false }), ['remove', 'output'], 'no worker token: no start');
  assert.deepEqual(rosterActions(running, { canWrite: false }), [], 'read-only viewers get no controls');
  const [offline] = mergeWorkerRoster([session('gone', { livenessState: 'offline' })], []);
  assert.deepEqual(rosterActions(offline, { canWrite: true }), []);
});

test('browsers are the live ones when registered, else what it was started with', async () => {
  const { mergeWorkerRoster, rosterProfiles } = await load();
  const [live] = mergeWorkerRoster([session('w', { hosts: [
    { profileId: 'c0ffee11aa', profileName: 'goofish-a', site: 'goofish' },
    { profileId: 'deadbeef99887766', site: 'facebook' },
  ] })], [local('w')]);
  assert.deepEqual(rosterProfiles(live), ['goofish-a', 'profile deadbeef'], 'named when the server knows the folder, else a short id');
  const [pinned] = mergeWorkerRoster([], [local('w', { running: false, facebookProfile: 'fb-1' })]);
  assert.deepEqual(rosterProfiles(pinned), ['fb-1']);
  const [pool] = mergeWorkerRoster([], [local('w', { running: false })]);
  assert.deepEqual(rosterProfiles(pool), ['shared pool']);
});
