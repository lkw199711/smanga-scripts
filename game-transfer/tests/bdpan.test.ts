import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BdpanCommandError, interpretListResult, interpretTransferResult, parseJsonOutput, redactSensitiveText } from '../src/bdpan.js';
import type { TransferPlanItem } from '../src/types.js';

test('interprets completed transfer output', () => {
  const result = interpretTransferResult({
    saved_path: '我的应用数据/bdpan/games/demo',
    files: [{
      name: 'share-name',
      path: '/apps/bdpan/games/share-name',
      saved_path: '我的应用数据/bdpan/games/share-name',
      is_dir: true,
    }],
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.savedPaths, ['我的应用数据/bdpan/games/share-name']);
  assert.deepEqual(result.items, [{
    name: 'share-name',
    path: '/apps/bdpan/games/share-name',
    saved_path: '我的应用数据/bdpan/games/share-name',
    is_dir: true,
  }]);
});

test('interprets submitted asynchronous output without claiming completion', () => {
  const result = interpretTransferResult({ status: 'submitted', task_id: '123456' });
  assert.deepEqual(result, { status: 'submitted', taskId: '123456', savedPaths: [], items: [] });
});

test('treats non-zero errno as an error', () => {
  assert.throws(() => interpretTransferResult({ errno: 13004, message: '分享失效' }), BdpanCommandError);
});

test('parses JSON after a harmless CLI banner', () => {
  assert.deepEqual(parseJsonOutput('notice\n{"status":"submitted","task_id":"1"}'), {
    status: 'submitted', task_id: '1',
  });
});

test('redacts the URL and extraction code from errors', () => {
  const item: TransferPlanItem = {
    post_id: 1,
    game_name: 'demo',
    source_url: 'https://acgyyg.cc/demo',
    transfer_dir: 'games/2026-10',
    target_dir: 'games/demo',
    share_url: 'https://pan.baidu.com/s/private',
    share_code: 'a1b2',
    share_fingerprint: 'hash',
  };
  const redacted = redactSensitiveText('failed https://pan.baidu.com/s/private code a1b2', item);
  assert.equal(redacted, 'failed [分享链接已隐藏] code [提取码已隐藏]');
});

test('interprets ls output used by legacy layout repair', () => {
  assert.deepEqual(interpretListResult([{
    path: '/apps/bdpan/games/2026-09/formal/share-name',
    server_filename: 'share-name',
    isdir: true,
  }]), [{
    name: 'share-name',
    path: '/apps/bdpan/games/2026-09/formal/share-name',
    saved_path: null,
    is_dir: true,
  }]);
  assert.throws(() => interpretListResult({}), /JSON 数组/u);
});

test('pauses a batch for authorization and resumes without resubmitting transferred shares', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'game-transfer-auth-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const stateFile = path.join(cwd, 'state', '2026-10.json');
  const authUrl = 'https://pan.baidu.com/authorize?key=a1b2-test';
  const confirmation = {
    code: 2,
    data: { status: 'confirmation_required', message: '请先确认安全须知' },
  };
  await Promise.all([
    fs.writeFile(path.join(cwd, 'catalog.json'), JSON.stringify({
      schema_version: 1,
      source: { month: '2026-10' },
      games: [1, 2].map((id) => ({
        id,
        safe_name: 'game-' + id,
        shares: [{ provider: 'baidu', url: 'https://pan.baidu.com/s/test-' + id, code: 'a1b2' }],
      })),
    })),
    fs.writeFile(path.join(cwd, 'transfer'), [
      "const confirmed = process.argv.includes('--auth-confirmed');",
      "if (process.env.TEST_AUTH_STAGE === 'pending') {",
      "  if (confirmed) {",
      '    console.error(JSON.stringify(' + JSON.stringify({
        code: 2,
        data: { status: 'authorization_required', message: '请完成网页授权', auth_url: authUrl },
      }) + '));',
      '  } else {',
      '    console.log(JSON.stringify(' + JSON.stringify(confirmation) + '));',
      "    console.error('bdpan diagnostic');",
      '    process.exitCode = 2;',
      '  }',
      "} else if (confirmed || process.argv[2].endsWith('-2')) {",
      "  console.log(JSON.stringify({ files: [{ path: '/apps/bdpan/games/2026-10/source', is_dir: true }] }));",
      '} else {',
      "  throw new Error('unexpected repeat transfer');",
      '}',
    ].join('\n')),
    fs.writeFile(path.join(cwd, 'rename'), [
      "if (process.argv.includes('--auth-confirmed')) throw new Error('repeated confirmation flag');",
      "if (process.env.TEST_AUTH_STAGE === 'renewal') {",
      '  console.log(JSON.stringify(' + JSON.stringify(confirmation) + '));',
      '}',
    ].join('\n')),
  ]);

  const entrypoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const run = (stage: string, ...flags: string[]) => {
    const result = spawnSync(process.execPath, [
      '--import', import.meta.resolve('tsx'), entrypoint, '--catalog', 'catalog.json', '--state-dir', 'state',
      '--bdpan-bin', process.execPath, '--delay', '0', '--execute', ...flags,
    ], { cwd, encoding: 'utf8', env: { ...process.env, TEST_AUTH_STAGE: stage } });
    assert.ifError(result.error);
    return result;
  };

  const unconfirmed = run('pending');
  assert.equal(unconfirmed.status, 1, unconfirmed.stderr);
  assert.match(unconfirmed.stderr, /请先确认安全须知/u);
  assert.match(unconfirmed.stderr, /--auth-confirmed/u);
  assert.doesNotMatch(unconfirmed.stdout, /\[2\/2\]/u);
  await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });

  const waitingForBrowser = run('pending', '--auth-confirmed');
  assert.equal(waitingForBrowser.status, 1, waitingForBrowser.stderr);
  assert.ok(waitingForBrowser.stderr.includes(authUrl));
  await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });

  const interruptedRename = run('renewal', '--auth-confirmed');
  assert.equal(interruptedRename.status, 1, interruptedRename.stderr);
  assert.match(interruptedRename.stderr, /请先确认安全须知/u);
  const interrupted = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(interrupted.records['1'].status, 'transferred');
  assert.equal(interrupted.records['1'].last_error, null);
  assert.equal(interrupted.records['2'], undefined);

  const resumed = run('ready');
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /继续整理 game-1/u);
  assert.match(resumed.stdout, /完成：2，已提交：0，失败：0/u);
  const completed = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(completed.records['1'].attempts, 1);
  assert.equal(completed.records['2'].status, 'completed');
});
