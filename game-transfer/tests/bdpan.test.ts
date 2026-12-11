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

test('authorizes separately and resumes a batch without resubmitting transferred shares', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'game-transfer-auth-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const stateFile = path.join(cwd, 'state', '2026-10.json');
  const authUrl = 'https://pan.baidu.com/authorize?key=a1b2-test';
  const confirmation = {
    code: 2,
    data: { status: 'confirmation_required', message: '请先确认安全须知' },
  };
  const browserAuthorization = {
    code: 2,
    data: { status: 'authorization_required', message: '请完成网页授权', auth_url: authUrl },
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
    fs.writeFile(path.join(cwd, 'login'), `
      if (process.env.TEST_AUTH_STAGE === 'ready') {
        console.log(JSON.stringify({ code: 0, data: { status: 'authenticated' } }));
      } else if (process.argv.includes('--auth-confirmed')) {
        console.error(JSON.stringify(${JSON.stringify(browserAuthorization)}));
        process.exitCode = 2;
      } else {
        console.log(JSON.stringify(${JSON.stringify(confirmation)}));
        process.exitCode = 2;
      }
    `),
    fs.writeFile(path.join(cwd, 'transfer'), `
      if (process.argv.includes('--auth-confirmed')) throw new Error('unexpected confirmation flag');
      if (process.env.TEST_AUTH_STAGE === 'pending') {
        console.log(JSON.stringify(${JSON.stringify(confirmation)}));
        console.error('bdpan diagnostic');
        process.exitCode = 2;
      } else if (process.env.TEST_AUTH_STAGE === 'renewal' || process.argv[2].endsWith('-2')) {
        console.log(JSON.stringify({ files: [{ path: '/apps/bdpan/games/2026-10/source', is_dir: true }] }));
      } else {
        throw new Error('unexpected repeat transfer');
      }
    `),
    fs.writeFile(path.join(cwd, 'rename'), `
      if (process.argv.includes('--auth-confirmed')) throw new Error('unexpected confirmation flag');
      if (process.env.TEST_AUTH_STAGE === 'renewal') {
        console.log(JSON.stringify(${JSON.stringify(browserAuthorization)}));
      }
    `),
    fs.writeFile(path.join(cwd, 'ls'), `
      console.log(JSON.stringify([{ path: '/apps/bdpan/games/2026-10/source', isdir: 1 }]));
    `),
  ]);

  const run = (entry: string, stage: string, args: string[], input?: string) => {
    const entrypoint = fileURLToPath(new URL('../src/' + entry, import.meta.url));
    const result = spawnSync(process.execPath, [
      '--import', import.meta.resolve('tsx'), entrypoint, '--bdpan-bin', process.execPath, ...args,
    ], { cwd, input, encoding: 'utf8', env: { ...process.env, TEST_AUTH_STAGE: stage }, timeout: 10_000 });
    assert.ifError(result.error);
    return result;
  };
  const transferArgs = ['--catalog', 'catalog.json', '--state-dir', 'state', '--delay', '0', '--execute'];

  const unconfirmed = run('index.ts', 'pending', transferArgs);
  assert.equal(unconfirmed.status, 1, unconfirmed.stderr);
  assert.match(unconfirmed.stderr, /npm run auth/u);
  assert.doesNotMatch(unconfirmed.stderr, /--auth-confirmed/u);
  assert.doesNotMatch(unconfirmed.stdout, /\[2\/2\]/u);
  await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });

  const cancelled = run('auth.ts', 'pending', [], 'n\n');
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /已取消百度网盘授权/u);
  assert.ok(!cancelled.stdout.includes(authUrl));

  const waitingForBrowser = run('auth.ts', 'pending', [], 'y\n');
  assert.equal(waitingForBrowser.status, 0, waitingForBrowser.stderr);
  assert.match(waitingForBrowser.stderr, /请先确认安全须知/u);
  assert.ok(waitingForBrowser.stdout.includes(authUrl));
  await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });

  const interruptedRename = run('index.ts', 'renewal', transferArgs);
  assert.equal(interruptedRename.status, 1, interruptedRename.stderr);
  assert.match(interruptedRename.stderr, /npm run auth/u);
  assert.ok(!interruptedRename.stderr.includes(authUrl));
  const interrupted = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(interrupted.records['1'].status, 'transferred');
  assert.equal(interrupted.records['1'].last_error, null);
  assert.equal(interrupted.records['2'], undefined);

  const authenticated = run('auth.ts', 'ready', []);
  assert.equal(authenticated.status, 0, authenticated.stderr);
  assert.match(authenticated.stdout, /授权已就绪/u);

  const resumed = run('index.ts', 'ready', transferArgs);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /继续整理 game-1/u);
  assert.match(resumed.stdout, /完成：2，已提交：0，失败：0/u);
  const completed = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(completed.records['1'].attempts, 1);
  assert.equal(completed.records['2'].status, 'completed');
});

test('checks failed transfers in one more round and resumes only the unfinished work', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'game-transfer-retry-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await Promise.all([
    fs.writeFile(path.join(cwd, 'catalog.json'), JSON.stringify({
      schema_version: 1,
      source: { month: '2026-10' },
      games: [1, 2, 3, 4, 5, 6].map((id) => ({
        id,
        safe_name: 'game-' + id,
        shares: [{ provider: 'baidu', url: 'https://pan.baidu.com/s/' + id, code: null }],
      })),
    })),
    fs.writeFile(path.join(cwd, 'remote.json'), '{}'),
    fs.writeFile(path.join(cwd, 'bdpan.cjs'), `
      const fs = require('node:fs');
      const { basename, posix: path } = require('node:path');
      const month = 'games/2026-10';
      const [script, ...args] = process.argv.slice(1);
      const command = basename(script);
      const remote = JSON.parse(fs.readFileSync('remote.json', 'utf8'));
      const prior = fs.existsSync('events.jsonl')
        ? fs.readFileSync('events.jsonl', 'utf8').trim().split('\\n').map((line) => JSON.parse(line))
        : [];
      fs.appendFileSync('events.jsonl', JSON.stringify([command, ...args]) + '\\n');
      const save = () => fs.writeFileSync('remote.json', JSON.stringify(remote));
      const entry = (file, isDir = false, size = 100) => ({
        path: '/apps/bdpan/' + file, is_dir: isDir, size, fs_id: file,
      });
      const print = (value) => console.log(JSON.stringify(value));
      const [source, target] = args;

      if (command === 'transfer' && source === 'list') {
        const id = path.basename(target);
        const sourceDir = args.includes('--source-dir');
        const expected = id === '2'
          ? [entry(sourceDir ? 'source-2/setup.bin' : 'source-2', !sourceDir)]
          : [entry('source-' + id + '.bin')];
        print({ code: 0, data: { items: expected, has_more: false } });
      } else if (command === 'transfer') {
        const id = path.basename(source);
        const attempts = prior.filter(([name, arg]) => name === 'transfer' && arg === source).length;
        const original = month + '/source-' + id;
        if (id === '6') {
          print({ errno: 13070, task_id: 'task-6', saved_path: month });
          process.exitCode = 2;
        } else if (id === '1' && attempts === 0) {
          print({ files: [] });
        } else if (id === '2') {
          remote[original] = entry(original, true);
          remote[original + '/setup.bin'] = entry(original + '/setup.bin');
          print({ files: [] });
        } else if (id === '3') {
          remote[original] = entry(original, true);
          print({ code: 0, data: { count: 1, files: [remote[original]] } });
        } else {
          const suffixes = id === '4' ? ['-one.bin', '-two.bin'] : ['.bin'];
          const names = suffixes.map((suffix) => original + suffix);
          for (const name of names) remote[name] = entry(name, false, id === '5' ? 200 : 100);
          print({ files: id === '5' ? [] : names.map((name) => remote[name]) });
        }
        save();
      } else if (command === 'ls') {
        print(Object.entries(remote).filter(([name]) => path.dirname(name) === source).map(([, file]) => file));
      } else if (command === 'rename') {
        const dest = path.join(path.dirname(source), target);
        for (const file of Object.keys(remote)) {
          if (file === source || file.startsWith(source + '/')) {
            const next = dest + file.slice(source.length);
            remote[next] = { ...remote[file], path: '/apps/bdpan/' + next };
            delete remote[file];
          }
        }
        save();
        if (target === 'game-3') {
          console.error('connection closed after rename');
          process.exitCode = 2;
        }
      } else if (command === 'mkdir') {
        if (remote[source]) throw new Error('unexpected repeated mkdir');
        remote[source] = entry(source, true);
        save();
      } else if (command === 'mv') {
        if (source.endsWith('-two.bin') && !prior.some(([name, file]) => name === 'mv' && file === source)) {
          print({ errno: 2, message: 'temporary move failure' });
        } else {
          if (!remote[source]) throw new Error('unexpected repeated move');
          const dest = path.join(target, path.basename(source));
          remote[dest] = { ...remote[source], path: '/apps/bdpan/' + dest };
          delete remote[source];
          save();
        }
      }
    `),
    ...['transfer', 'ls', 'rename', 'mkdir', 'mv'].map((command) =>
      fs.writeFile(path.join(cwd, command), "require('./bdpan.cjs');\n")),
  ]);

  const entrypoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const result = spawnSync(process.execPath, [
    '--import', import.meta.resolve('tsx'), entrypoint, '--bdpan-bin', process.execPath,
    '--catalog', 'catalog.json', '--state-dir', 'state', '--delay', '0', '--execute',
  ], { cwd, encoding: 'utf8', timeout: 15_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stdout, /开始第二轮/u);
  assert.match(result.stdout, /完成：4，已提交：1，失败：1/u);
  assert.match(result.stderr, /转存已确认，整理失败/u);
  assert.match(result.stderr, /网盘核对失败/u);

  const state = JSON.parse(await fs.readFile(path.join(cwd, 'state', '2026-10.json'), 'utf8'));
  const records = Object.values(state.records) as Array<{ status: string; attempts: number }>;
  assert.deepEqual(records.map(({ status, attempts }) => [status, attempts]), [
    ['completed', 2], ['completed', 1], ['completed', 1], ['completed', 1], ['failed', 1], ['submitted', 1],
  ]);
  assert.equal(state.records['6'].task_id, 'task-6');

  const events = (await fs.readFile(path.join(cwd, 'events.jsonl'), 'utf8')).trim().split('\n').map(
    (line) => JSON.parse(line) as string[],
  );
  assert.equal(events.filter(([command, , name]) => command === 'rename' && name === 'game-3').length, 1);
  assert.equal(events.filter(([command, source]) => command === 'mv' && source.endsWith('-one.bin')).length, 1);
  assert.equal(events.filter(([command, source]) => command === 'mv' && source.endsWith('-two.bin')).length, 2);
});
