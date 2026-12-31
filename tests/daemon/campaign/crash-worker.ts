import { CampaignStore, type Boundary } from '../../../src/daemon/campaign/store.js';

const [root, boundary, encoded] = process.argv.slice(2);
const action = JSON.parse(encoded!);
const store = new CampaignStore(root!, {
  now: action.now === undefined ? Date.now : () => action.now,
  boundary: (at: Boundary) => { if (at === boundary) process.kill(process.pid, 'SIGKILL'); },
});
if (action.kind === 'recover') store.recover('lot', action.version, action.to, 1000, action.operationId);
else if (action.kind === 'acquire') store.acquire('lot', action.version, 3_600_000, action.operationId);
else if (action.kind === 'admit') store.admit(action.campaign, action.operationId);
else store.transition(action.input);
throw new Error('Expected to be killed at the requested boundary');
