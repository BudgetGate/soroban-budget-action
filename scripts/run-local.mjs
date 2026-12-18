import { run } from '../dist/index.js';

// Provide a default event file if not set.
if (!process.env.GITHUB_EVENT_PATH) {
  const sample = process.argv.includes('--push')
    ? 'sample-events/push.json'
    : 'sample-events/pull_request.json';
  process.env.GITHUB_EVENT_PATH = sample;
  process.env.GITHUB_EVENT_NAME = process.argv.includes('--push') ? 'push' : 'pull_request';
}
process.env.GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY || 'local/repo';
process.env.GITHUB_SHA = process.env.GITHUB_SHA || '0000000000000000000000000000000000000000';
process.env.GITHUB_REF = process.env.GITHUB_REF || 'refs/heads/main';
process.env.GITHUB_SERVER_URL = process.env.GITHUB_SERVER_URL || 'https://github.com';

// Map INPUT_* from CLI args: --input key=value
for (const a of process.argv) {
  const m = a.match(/^--input=(.+?)=(.*)$/);
  if (m) process.env[`INPUT_${m[1].toUpperCase().replace(/-/g, '_')}`] = m[2];
}

// Local stand-ins: print instead of calling GitHub.
process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || 'local';

run().then(() => {
  console.log('Local run finished.');
}).catch((e) => {
  console.error(e);
  process.exit(1);
});