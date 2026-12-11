import { spawn } from 'node:child_process';
import path from 'node:path';
import type { InterpretedTransferResult, TransferredItem, TransferPlanItem } from './types.js';

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

interface JsonObject {
  [key: string]: unknown;
}

export class BdpanCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BdpanCommandError';
  }
}

export class BdpanAuthorizationError extends BdpanCommandError {
  constructor(
    public readonly status: 'confirmation_required' | 'authorization_required',
    message: string,
    public readonly authUrl: string | null,
  ) {
    super(message);
    this.name = 'BdpanAuthorizationError';
  }
}

export function loadBdpanEnv(): void {
  if (process.env.BDPAN_BIN) return;
  try {
    process.loadEnvFile(new URL('../.env', import.meta.url));
  } catch (error: unknown) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
    if (code !== 'ENOENT') throw new Error('读取 game-transfer/.env 失败', { cause: error });
  }
}

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function stringValue(value: unknown): string | null {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number') return String(value);
  return null;
}

function itemFromJson(value: unknown): TransferredItem | null {
  const entry = asObject(value);
  if (!entry) return null;
  const savedPath = stringValue(entry.saved_path);
  const visiblePrefix = '我的应用数据/bdpan/';
  const remotePath = stringValue(entry.path) ?? stringValue(entry.remote_path)
    ?? (savedPath?.startsWith(visiblePrefix) ? '/apps/bdpan/' + savedPath.slice(visiblePrefix.length) : null);
  if (!remotePath) return null;
  const item: TransferredItem = {
    name: stringValue(entry.server_filename) ?? stringValue(entry.name) ?? path.posix.basename(remotePath),
    path: remotePath,
    saved_path: savedPath,
    is_dir: [entry.isdir, entry.is_dir].some((value) => value === true || value === 1 || value === '1'),
  };
  const size = Number(entry.size ?? NaN);
  if (Number.isSafeInteger(size) && size >= 0) item.size = size;
  const md5 = stringValue(entry.md5);
  if (md5 && /^[a-f0-9]{32}$/iu.test(md5)) item.md5 = md5.toLowerCase();
  const fsId = typeof entry.fsid === 'string' ? entry.fsid : entry.fs_id ?? entry.fsid;
  if (typeof fsId === 'string' || (typeof fsId === 'number' && Number.isSafeInteger(fsId))) {
    item.fs_id = String(fsId);
  }
  return item;
}

function responseError(result: JsonObject, data: JsonObject = result): number | null {
  for (const value of [result.errno, data.errno, result.code]) {
    const code = Number(value ?? 0);
    if (Number.isFinite(code) && code !== 0) return code;
  }
  return null;
}

export function parseJsonOutput(output: string): unknown {
  const trimmed = output.trim();
  if (!trimmed) throw new BdpanCommandError('bdpan 没有返回 JSON');
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const objectStart = trimmed.indexOf('{');
    const arrayStart = trimmed.indexOf('[');
    const candidates = [objectStart, arrayStart].filter((index) => index >= 0).sort((a, b) => a - b);
    for (const start of candidates) {
      try {
        return JSON.parse(trimmed.slice(start)) as unknown;
      } catch {
        // Try the next possible JSON start.
      }
    }
    throw new BdpanCommandError('无法解析 bdpan JSON 输出');
  }
}

function authorizationError(output: string): BdpanAuthorizationError | null {
  if (!/"(?:confirmation_required|authorization_required)"/u.test(output)) return null;

  let result: JsonObject | null;
  try {
    result = asObject(parseJsonOutput(output));
  } catch {
    return null;
  }

  const data = asObject(result?.data);
  if (!data) return null;
  const { status } = data;
  if (status !== 'confirmation_required' && status !== 'authorization_required') return null;
  const message = stringValue(data.message) ?? stringValue(result?.error) ?? '百度网盘需要授权。';
  return new BdpanAuthorizationError(status, message, stringValue(data.auth_url));
}

export function interpretTransferResult(value: unknown): InterpretedTransferResult {
  const result = asObject(value);
  if (!result) throw new BdpanCommandError('bdpan 返回结果不是 JSON 对象');

  const data = asObject(result.data) ?? result;
  const status = stringValue(data.status ?? result.status)?.toLowerCase() ?? '';
  const id = stringValue(data.task_id ?? data.taskid ?? result.task_id ?? result.taskid);
  const taskId = id === '0' ? null : id;
  const errno = responseError(result, data);
  const savedDir = stringValue(data.saved_path);
  const files = Array.isArray(data.files) ? data.files : [];
  if ((!errno && (status === 'submitted' || (taskId && ['pending', 'queued', 'running'].includes(status))))
    || (taskId && [-6, 13998, 13080, 13081, 13070].includes(errno ?? 0))) {
    return { status: 'submitted', taskId, savedPaths: savedDir ? [savedDir] : [], items: [] };
  }
  if (errno) {
    const message = stringValue(data.message) ?? stringValue(result.error) ?? `errno=${errno}`;
    throw new BdpanCommandError(message);
  }
  if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) {
    throw new BdpanCommandError(stringValue(data.message) ?? stringValue(result.error) ?? `bdpan status=${status}`);
  }

  const items: InterpretedTransferResult['items'] = [];
  for (const file of files) {
    const item = itemFromJson(file);
    if (item) items.push(item);
  }

  const count = data.count ?? files.length;
  if (items.length > 0 && items.length === files.length && items.length === Number(count)) {
    const savedPaths = new Set(items.map((item) => item.saved_path ?? item.path));
    return { status: 'completed', taskId, savedPaths: [...savedPaths], items };
  }
  if (taskId) return { status: 'submitted', taskId, savedPaths: savedDir ? [savedDir] : [], items: [] };

  throw new BdpanCommandError(
    `bdpan 返回内容无法确认转存已经提交或完成（files=${files.length}，可识别路径=${items.length}）`,
  );
}

export function interpretListResult(value: unknown): TransferredItem[] {
  if (!Array.isArray(value)) throw new BdpanCommandError('bdpan ls 返回结果不是 JSON 数组');
  return value.map((entry) => {
    const item = itemFromJson(entry);
    if (!item) throw new BdpanCommandError('bdpan ls 返回了缺少 path 的项目');
    return item;
  });
}

function relativeAppPath(remotePath: string): string {
  const normalized = path.posix.normalize(remotePath.replace(/\\/gu, '/'));
  const prefix = '/apps/bdpan/';
  const relative = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized.replace(/^\/+/, '');
  if (!relative || relative === '..' || relative.startsWith('../')) {
    throw new BdpanCommandError(`拒绝操作应用目录之外的路径：${remotePath}`);
  }
  return relative;
}

function matchesEntry(expected: TransferredItem, actual: TransferredItem): boolean {
  return expected.is_dir === actual.is_dir
    && (expected.is_dir || (
      (expected.size === undefined || actual.size === undefined || expected.size === actual.size)
      && (!expected.md5 || !actual.md5 || expected.md5 === actual.md5)
    ));
}

function matchesStoredEntry(expected: TransferredItem, actual: TransferredItem): boolean {
  return matchesEntry(expected, actual)
    && (!expected.fs_id || !actual.fs_id || expected.fs_id === actual.fs_id);
}

export function redactSensitiveText(text: string, item: TransferPlanItem): string {
  let redacted = text.replaceAll(item.share_url, '[分享链接已隐藏]');
  if (item.share_code) redacted = redacted.replaceAll(item.share_code, '[提取码已隐藏]');
  return redacted.trim();
}

export class BdpanClient {
  constructor(
    private readonly binary: string,
    private readonly timeoutMs = 5 * 60_000,
  ) {}

  async login(confirmed = false): Promise<void> {
    const args = ['login', '--json', '--auth-flow', 'cli', '--no-check-update'];
    if (confirmed) args.push('--auth-confirmed');
    const { stdout } = await this.run(args);
    const result = asObject(parseJsonOutput(stdout));
    if (result?.code !== 0 || asObject(result.data)?.status !== 'authenticated') {
      throw new BdpanCommandError(stringValue(result?.error) ?? 'bdpan 未确认授权成功');
    }
  }

  async transfer(item: TransferPlanItem): Promise<InterpretedTransferResult> {
    const args = ['transfer', item.share_url];
    if (item.share_code) args.push('-p', item.share_code);
    args.push('-d', item.transfer_dir, '--json');

    try {
      const { stdout, stderr, exitCode } = await this.run(args, true);
      if (exitCode !== 0 && !stdout.trim()) {
        throw new BdpanCommandError(stderr.trim() || `bdpan 退出码 ${String(exitCode)}`);
      }
      const result = interpretTransferResult(parseJsonOutput(stdout));
      if (exitCode !== 0 && result.status !== 'submitted') {
        throw new BdpanCommandError(stderr.trim() || `bdpan 退出码 ${String(exitCode)}`);
      }
      return result;
    } catch (error) {
      if (error instanceof BdpanAuthorizationError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new BdpanCommandError(redactSensitiveText(message, item));
    }
  }

  async findTransferredItems(
    item: TransferPlanItem, claimedPaths: string[] = [],
  ): Promise<{ items: TransferredItem[] } | { finalPaths: string[] } | null> {
    const expected = await this.listShare(item);
    if (expected.length === 0) throw new BdpanCommandError('分享目录为空，无法核对转存结果');

    const month = await this.listIfExists(item.transfer_dir);
    const byPath = new Map(month.map((entry) => [relativeAppPath(entry.path), entry]));
    const claimed = new Set(claimedPaths.map(relativeAppPath));
    const target = byPath.get(item.target_dir);
    const sourceFolder = expected.length === 1 && expected[0]?.is_dir ? expected[0] : null;
    if (target) {
      if (claimed.has(item.target_dir)) throw new BdpanCommandError('正式目录已属于另一条转存记录');
      if (target.is_dir) {
        const finalItems = await this.list(item.target_dir);
        const expectedFinal = sourceFolder ? await this.listShare(item, sourceFolder.path) : expected;
        if (await this.matchesShareDirectory(item, expectedFinal, finalItems)) {
          return { finalPaths: sourceFolder ? [target.path] : finalItems.map((entry) => entry.path) };
        }
      }
      throw new BdpanCommandError('正式目录已存在，但内容与分享不一致，需人工核对');
    }

    const found = expected.flatMap((entry) => {
      const actual = byPath.get(path.posix.join(item.transfer_dir, entry.name));
      return actual ? [actual] : [];
    });
    if (found.length === 0) return null;
    if (found.some((entry) => claimed.has(relativeAppPath(entry.path)))) {
      throw new BdpanCommandError('月份目录的同名项目已属于另一条转存记录');
    }
    if (!await this.matchesShareDirectory(item, expected, found)) {
      throw new BdpanCommandError('月份目录有部分文件或同名冲突，需人工核对');
    }
    return { items: found };
  }

  async normalizeTransferredItems(item: TransferPlanItem, transferredItems: TransferredItem[], resume = false): Promise<string[]> {
    if (transferredItems.length === 0) {
      throw new BdpanCommandError('转存已完成，但返回结果没有可用于整理的文件路径');
    }

    for (const transferred of transferredItems) {
      const parent = path.posix.dirname(relativeAppPath(transferred.path));
      if (parent !== item.transfer_dir) {
        throw new BdpanCommandError(`拒绝整理预期目录之外的返回路径：${parent}`);
      }
    }

    const month = resume ? await this.list(item.transfer_dir) : [];
    const byPath = new Map(month.map((entry) => [relativeAppPath(entry.path), entry]));
    const target = byPath.get(item.target_dir);
    if (target && !target.is_dir) throw new BdpanCommandError('正式目录路径被同名文件占用');

    const finalName = path.posix.basename(item.target_dir);
    if (transferredItems.length === 1 && transferredItems[0]?.is_dir) {
      const source = transferredItems[0];
      const sourcePath = relativeAppPath(source.path);
      const current = byPath.get(sourcePath);
      if (resume && (!current || !matchesStoredEntry(source, current))) {
        if (!current && target && matchesStoredEntry(source, target)) {
          if (source.fs_id && source.fs_id === target.fs_id) return [target.path];
          const found = await this.findTransferredItems(item);
          if (found && 'finalPaths' in found) return found.finalPaths;
        }
        throw new BdpanCommandError('找不到可确认的已转存目录，需人工核对');
      }
      if (sourcePath !== item.target_dir) {
        if (target) throw new BdpanCommandError('正式目录已存在，需人工核对');
        await this.change(['rename', sourcePath, finalName, '--json']);
      }
      return [path.posix.join('/apps/bdpan', item.target_dir)];
    }

    const finalEntries = target ? await this.list(item.target_dir) : [];
    const alreadyMoved = new Map(finalEntries.map((entry) => [entry.name, entry]));
    const remaining: TransferredItem[] = [];
    for (const transferred of transferredItems) {
      const current = byPath.get(relativeAppPath(transferred.path));
      const destination = alreadyMoved.get(transferred.name);
      if (!resume || (current && !destination && matchesStoredEntry(transferred, current))) {
        remaining.push(transferred);
      } else if (current || !destination || !matchesStoredEntry(transferred, destination)) {
        throw new BdpanCommandError(`无法核对已转存项目“${transferred.name}”的位置，需人工核对`);
      }
    }
    if (!target) await this.change(['mkdir', item.target_dir, '--json']);
    for (const transferred of remaining) {
      await this.change(['mv', relativeAppPath(transferred.path), item.target_dir, '--json']);
    }
    return transferredItems.map((entry) => path.posix.join('/apps/bdpan', item.target_dir, entry.name));
  }

  async findLegacyNestedDirectory(item: TransferPlanItem): Promise<string> {
    const children = await this.list(item.target_dir);
    if (children.length !== 1 || !children[0]?.is_dir) {
      throw new BdpanCommandError(
        `旧目录修复要求“${item.target_dir}”中恰好只有一个内层文件夹；当前有 ${children.length} 个顶层项目，已拒绝自动处理`,
      );
    }
    const nestedPath = relativeAppPath(children[0].path);
    if (path.posix.dirname(nestedPath) !== item.target_dir) {
      throw new BdpanCommandError(`内层目录不在预期位置，已拒绝处理：${children[0].path}`);
    }
    return nestedPath;
  }

  async repairLegacyNestedDirectory(item: TransferPlanItem, nestedPathInput: string): Promise<string[]> {
    const nestedPath = relativeAppPath(nestedPathInput);
    if (path.posix.dirname(nestedPath) !== item.target_dir || nestedPath === item.target_dir) {
      throw new BdpanCommandError(`修复源目录不在正式游戏目录的下一层，已拒绝处理：${nestedPathInput}`);
    }

    const nestedItems = await this.list(nestedPath);
    for (const nestedItem of nestedItems) {
      const sourcePath = relativeAppPath(nestedItem.path);
      if (path.posix.dirname(sourcePath) !== nestedPath) {
        throw new BdpanCommandError(`内层项目不在预期目录，已拒绝移动：${nestedItem.path}`);
      }
      await this.run(['mv', sourcePath, item.target_dir, '--json']);
    }

    const remaining = await this.list(nestedPath);
    if (remaining.length !== 0) {
      throw new BdpanCommandError(`内层目录仍有 ${remaining.length} 个项目，已拒绝删除：${nestedPath}`);
    }
    await this.run(['rm', nestedPath, '--force', '--json']);
    const finalItems = await this.list(item.target_dir);
    return finalItems.map((entry) => entry.path);
  }

  private async list(remotePath: string): Promise<TransferredItem[]> {
    const args = remotePath === '.' ? ['ls', '--json'] : ['ls', remotePath, '--json'];
    const result = await this.run(args);
    const entries = interpretListResult(parseJsonOutput(result.stdout));
    if (entries.some((entry) => path.posix.dirname(relativeAppPath(entry.path)) !== remotePath)) {
      throw new BdpanCommandError('bdpan ls 返回了预期目录之外的项目');
    }
    return entries;
  }

  private async listIfExists(remotePath: string): Promise<TransferredItem[]> {
    try {
      return await this.list(remotePath);
    } catch (error) {
      if (error instanceof BdpanAuthorizationError || remotePath === '.') throw error;
      // Only a successful ancestor listing can establish that an unreadable directory is absent.
      const siblings = await this.listIfExists(path.posix.dirname(remotePath));
      if (siblings.some((entry) => relativeAppPath(entry.path) === remotePath)) throw error;
      return [];
    }
  }

  private async listShare(item: TransferPlanItem, sourceDir?: string): Promise<TransferredItem[]> {
    const args = ['transfer', 'list', item.share_url, '--page-size', '100', '--json'];
    if (item.share_code) args.push('-p', item.share_code);
    if (sourceDir) args.push('--source-dir', sourceDir);
    const entries = new Map<string, TransferredItem>();
    try {
      for (let page = 1; ; page += 1) {
        const { stdout } = await this.run([...args, '--page', String(page)]);
        const result = asObject(parseJsonOutput(stdout));
        const data = asObject(result?.data) ?? result;
        if (!result || !data) throw new BdpanCommandError('分享目录返回格式无法识别');
        const error = responseError(result, data);
        if (error) throw new BdpanCommandError(stringValue(data.message) ?? stringValue(result.error) ?? `errno=${error}`);
        const files = Array.isArray(result.data) ? result.data : data.items ?? data.files ?? data.list;
        if (!Array.isArray(files)) throw new BdpanCommandError('分享目录返回结果缺少文件列表');
        for (const file of files) {
          const entry = itemFromJson(file);
          if (!entry || entries.has(entry.name) || !entry.name || /[\\/]/u.test(entry.name)
            || entry.name === '.' || entry.name === '..') {
            throw new BdpanCommandError('分享目录存在无法核对的项目');
          }
          entries.set(entry.name, entry);
        }
        const hasMore = data.has_more ?? result.has_more;
        if (![true, 1, '1', 'true'].some((value) => value === hasMore)) return [...entries.values()];
        if (files.length === 0) throw new BdpanCommandError('分享目录分页结果不完整');
      }
    } catch (error) {
      if (error instanceof BdpanAuthorizationError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new BdpanCommandError(redactSensitiveText(message, item));
    }
  }

  private async matchesShareDirectory(item: TransferPlanItem, expected: TransferredItem[], actual: TransferredItem[]): Promise<boolean> {
    if (expected.length !== actual.length) return false;
    const byName = new Map(actual.map((entry) => [entry.name, entry]));
    for (const source of expected) {
      const counterpart = byName.get(source.name);
      if (!counterpart || !matchesEntry(source, counterpart)) return false;
      if (source.is_dir) {
        const sourceChildren = await this.listShare(item, source.path);
        const remoteChildren = await this.list(relativeAppPath(counterpart.path));
        if (!await this.matchesShareDirectory(item, sourceChildren, remoteChildren)) return false;
      }
    }
    return true;
  }

  private async change(args: string[]): Promise<void> {
    const { stdout } = await this.run(args);
    if (!stdout.trim()) return;
    const result = asObject(parseJsonOutput(stdout));
    if (!result) return;
    const data = asObject(result.data) ?? result;
    const error = responseError(result, data);
    if (error) throw new BdpanCommandError(stringValue(data.message) ?? stringValue(result.error) ?? `errno=${error}`);
  }

  private run(args: string[], allowNonZero = false): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, args, {
        env: process.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const maxOutput = 5 * 1024 * 1024;

      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new BdpanCommandError(`bdpan 命令超过 ${this.timeoutMs}ms 未完成`));
      }, this.timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.length > maxOutput) child.kill('SIGTERM');
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        if (stderr.length > maxOutput) child.kill('SIGTERM');
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(new BdpanCommandError(`无法启动 bdpan：${error.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (stdout.length > maxOutput || stderr.length > maxOutput) {
          reject(new BdpanCommandError('bdpan 输出超过安全上限'));
          return;
        }
        const authError = authorizationError(stdout) ?? authorizationError(stderr);
        if (authError) {
          reject(authError);
        } else if (code !== 0 && !allowNonZero) {
          reject(new BdpanCommandError(stderr.trim() || stdout.trim() || `bdpan 退出码 ${String(code)}`));
        } else {
          resolve({ stdout, stderr, exitCode: code });
        }
      });
    });
  }
}
