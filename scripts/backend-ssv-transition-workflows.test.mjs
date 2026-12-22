import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';

const deploy = fs.readFileSync('.github/workflows/backend-ssv-transition-deploy.yml', 'utf8');
const rollback = fs.readFileSync('.github/workflows/backend-ssv-transition-rollback.yml', 'utf8');
const ci = fs.readFileSync('.github/workflows/ci.yml', 'utf8');
const transitionConfig = fs.readFileSync('backend/wrangler.transition.toml', 'utf8');
const backendReadme = fs.readFileSync('backend/README.md', 'utf8');
const readiness = fs.readFileSync('docs/PLAY_PRODUCTION_READINESS.md', 'utf8');

function ordered(content, tokens) {
  const positions = tokens.map((token) => content.indexOf(token));
  assert.ok(positions.every((position) => position >= 0), `Missing ordered token: ${tokens[positions.indexOf(-1)]}`);
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(positions[index - 1] < positions[index], `${tokens[index - 1]} must precede ${tokens[index]}`);
  }
}

function stepBlock(content, stepName) {
  const lines = content.split('\n');
  const start = lines.findIndex((line) => line === `      - name: ${stepName}`);
  assert.ok(start >= 0, `Missing step: ${stepName}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^      - /.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

test('transition deploy keeps legacy forwarding disabled without relaxing future deadline bounds', () => {
  const section = deploy.slice(deploy.indexOf('name: Validate disabled or bounded future legacy forwarding deadline'));
  const code = section.match(/node <<'NODE'\n([\s\S]*?)\n          NODE/)?.[1]?.replace(/^          /gm, '');
  assert.ok(code, 'Missing embedded deadline validation script');
  const check = (value) =>
    spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, LEGACY_FORWARD_UNTIL: value },
      encoding: 'utf8'
    });
  assert.equal(check('1970-01-01T00:00:00Z').status, 0);
  assert.equal(check(new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')).status, 0);
  assert.notEqual(check('2026-01-01T00:00:00Z').status, 0);
  assert.notEqual(check(new Date(Date.now() + 35 * 24 * 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')).status, 0);
  assert.notEqual(check('1971-01-01T00:00:00Z').status, 0);
  assert.match(deploy, /source\.split\(marker\)\.length !== 2/);
  assert.match(fs.readFileSync('scripts/check-ssv-transition-route.mjs', 'utf8'), /legacyForwardUntil: process\.env\.LEGACY_FORWARD_UNTIL/);
  assert.doesNotMatch(deploy, /if \(rendered === source\)/);
});

test('transition config cannot attach production routes by itself', () => {
  assert.match(transitionConfig, /name = "astrology-ssv-transition"/);
  assert.match(transitionConfig, /workers_dev = false/);
  assert.doesNotMatch(transitionConfig, /\[\[routes\]\]/);
  assert.doesNotMatch(transitionConfig, /astrology\.parsfilo\.com\/api\/v1\/rewards/);
});

test('deploy workflow validates gates and attaches route only after worker and secrets are ready', () => {
  assert.match(deploy, /confirm:[\s\S]*DEPLOY_TRANSITION/);
  assert.match(deploy, /legacy_forward_until/);
  assert.match(deploy, /ENABLE_PRODUCTION_RELEASE/);
  assert.match(deploy, /must remain false|== "false"|!= "false"/);
  assert.match(deploy, /30 days|30 \* 24 \* 60 \* 60/);
  assert.match(deploy, /astrology-ssv-transition/);
  assert.match(deploy, /astrology\.parsfilo\.com\/api\/v1\/rewards\/\*/);

  ordered(deploy, [
    'migrate-reward-ssv.sql',
    'deploy:transition',
    'transition:secrets',
    'wrangler secret list',
    '/workers/routes',
    'check-ssv-transition-route.mjs'
  ]);

  assert.doesNotMatch(deploy, /deploy:doppler/);
  assert.doesNotMatch(deploy, /npm run deploy\s*$/m);
  assert.doesNotMatch(deploy, /backend-production-deploy/);
  assert.match(deploy, /CLOUDFLARE_API_TOKEN/);
  assert.match(deploy, /wrangler secret list[^\n]*--format json/);
  assert.match(deploy, /body\.result\?\.deployments\?\.\[0\]\?\.id/);
  assert.doesNotMatch(deploy, /body\.result\?\.\[0\]\?\.id/);
  assert.match(deploy, /for \(const name of required\)[\s\S]*::add-mask::\$\{value\(name\)\}/);
  assert.equal((deploy.match(/persist-credentials: false/g) ?? []).length, 1);
  assert.equal((rollback.match(/persist-credentials: false/g) ?? []).length, 1);
  assert.ok((deploy.match(/node --input-type=module <<'NODE'/g) ?? []).length >= 2);
  ordered(deploy, [
    'id: attach_route',
    'check-ssv-transition-route.mjs',
    'Remove exact transition route after failed live verification'
  ]);
  assert.match(deploy, /id: attach_route[\s\S]*GITHUB_OUTPUT[\s\S]*created=/);
  assert.match(deploy, /id: verify_route[\s\S]*check-ssv-transition-route\.mjs/);
  const cleanupStart = deploy.indexOf('name: Remove exact transition route after failed live verification');
  const cleanupEnd = deploy.indexOf('name: Remove temporary deployment files', cleanupStart);
  const cleanup = deploy.slice(cleanupStart, cleanupEnd);
  assert.match(
    cleanup,
    /if: failure\(\) && steps\.verify_route\.outcome == 'failure' && steps\.attach_route\.outputs\.created == 'true'/
  );
  assert.match(cleanup, /route\.pattern === process\.env\.TRANSITION_ROUTE_PATTERN/);
  assert.match(cleanup, /route\.script !== process\.env\.TRANSITION_WORKER_NAME/);
  assert.match(cleanup, /route\.id !== process\.env\.TRANSITION_ROUTE_ID/);
  assert.match(cleanup, /fetch\(`\$\{api\}\/\$\{route\.id\}`,[\s\S]*method: 'DELETE'/);
});

test('rollback removes only the exact route before origin verification and optional deletion', () => {
  assert.match(rollback, /REMOVE_TRANSITION_ROUTE/);
  assert.match(rollback, /astrology\.parsfilo\.com\/api\/v1\/rewards\/\*/);
  assert.match(rollback, /DELETE/);
  assert.match(rollback, /route\.id|route_id|ROUTE_ID/);
  assert.match(rollback, /api\/v1\/health/);
  assert.match(rollback, /api\/v1\/rewards\/ssv/);
  assert.match(rollback, /403/);

  ordered(rollback, [
    '/workers/routes',
    'method: \'DELETE\'',
    '/api/v1/health',
    '/api/v1/rewards/ssv',
    'wrangler delete'
  ]);
  assert.match(rollback, /delete_worker/);
  assert.match(rollback, /node --input-type=module <<'NODE'/);
  assert.match(rollback, /Leave rewarded SSV D1 migration intact|D1 migration remains/);
});

test('CI runs transition bundle and runtime verification with minimal permissions', () => {
  assert.match(ci, /backend-verify:[\s\S]*permissions:[\s\S]*contents: read/);
  assert.match(ci, /npm run build:transition/);
  assert.match(ci, /npm run test:runtime:transition/);
  assert.match(ci, /backend-ssv-transition-workflows\.test\.mjs|scripts\/\*\.test\.mjs/);
});


test('product operator docs preserve fail-closed transition and rollback guidance', () => {
  for (const content of [backendReadme, readiness]) {
    assert.doesNotMatch(content, /\x60\x60\x60bash/);
  }
  assert.match(backendReadme, /legacy_forward_until=1970-01-01T00:00:00Z/);
  assert.match(readiness, /legacy_forward_until=1970-01-01T00:00:00Z/);
  assert.match(readiness, /REMOVE_TRANSITION_ROUTE/);
  assert.match(readiness, /D1 migration/);
});

test('rollback summary treats dynamic workflow inputs as shell data', () => {
  const summary = rollback.slice(rollback.indexOf('name: Publish rollback evidence'));
  assert.ok(summary.includes('DELETE_WORKER: ' + String.fromCharCode(36) + '{{ inputs.delete_worker }}'));
  assert.match(summary, /echo "- Worker deleted: \$DELETE_WORKER"/);
  assert.doesNotMatch(summary, /echo[^\n]*\$\{\{/);
});


test('transition workflows install the pinned Doppler CLI', () => {
  const production = fs.readFileSync('.github/workflows/backend-production-deploy.yml', 'utf8');
  const expected = stepBlock(production, 'Install pinned Doppler CLI');
  for (const workflow of [deploy, rollback]) {
    assert.equal(stepBlock(workflow, 'Install pinned Doppler CLI'), expected);
    assert.match(workflow, /DOPPLER_VERSION: 3\.76\.1/);
    assert.match(workflow, /DOPPLER_SHA256: e35230bd21fdbd7e41ddcb24672ec61cecefdb22de244d0216ea6b59853f63f2/);
    assert.match(workflow, /sha256sum --check/);
    assert.match(workflow, /GITHUB_PATH/);
    assert.doesNotMatch(workflow, /cli\.doppler\.com\/install\.sh/);
  }
});

test('rollback installs backend dependencies and uses the locked wrangler for the optional worker deletion', () => {
  assert.match(rollback, /- name: Install backend dependencies/);
  assert.match(rollback, /working-directory: backend/);
  assert.match(rollback, /run: npm ci/);
  assert.match(rollback, /npx --no-install wrangler delete --name astrology-ssv-transition --force/);
  assert.doesNotMatch(rollback, /run: npx wrangler delete/);
  const npmCi = rollback.indexOf('run: npm ci');
  const wranglerDelete = rollback.indexOf('npx --no-install wrangler delete');
  assert.ok(npmCi >= 0, 'Missing npm ci step');
  assert.ok(wranglerDelete >= 0, 'Missing locked wrangler delete');
  assert.ok(npmCi < wranglerDelete, 'npm ci must precede the locked wrangler delete');
  const deleteStepStart = rollback.indexOf('- name: Optionally delete transition Worker');
  assert.ok(deleteStepStart >= 0, 'Missing optional worker deletion step');
  const deleteStep = rollback.slice(deleteStepStart, rollback.indexOf('- name: Publish rollback evidence', deleteStepStart));
  assert.match(deleteStep, /if: inputs\.delete_worker == true/);
  assert.match(deleteStep, /working-directory: backend/);
  assert.match(deleteStep, /npx --no-install wrangler delete --name astrology-ssv-transition --force/);
});
