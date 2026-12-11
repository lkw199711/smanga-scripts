import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { BdpanAuthorizationError, BdpanClient, loadBdpanEnv } from './bdpan.js';
import { buildTransferPlan, validateCatalog } from './planner.js';
import { clearStateRecord, loadState, needsLegacyLayoutRepair, saveState, shouldProcess } from './state.js';
import type { CatalogFile, TransferPlanItem, TransferRecord, TransferStateFile } from './types.js';

const TOOL_DIR = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));

interface CliOptions {
  catalogPath: string;
  stateDir: string;
  targetRoot: string;
  bdpanBin: string;
  execute: boolean;
  retryFailed: boolean;
  repairCompleted: boolean;
  clearRecord: boolean;
  postId: number | null;
  limit: number | null;
  delayMs: number;
}

function readValue(args: string[], index: number, option: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${option} 缺少参数`);
  return value;
}

function positiveInteger(value: string, option: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${option} 必须是正整数`);
  return parsed;
}

function nonNegativeInteger(value: string, option: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${option} 必须是非负整数`);
  return parsed;
}

function parseArgs(input: string[]): CliOptions {
  const args = input[0] === '--' ? input.slice(1) : input;
  let catalogPath = '';
  let stateDir = path.join(TOOL_DIR, 'data', 'transfer-state');
  let targetRoot = 'games';
  let bdpanBin = process.env.BDPAN_BIN || 'bdpan';
  let execute = false;
  let retryFailed = false;
  let repairCompleted = false;
  let clearRecord = false;
  let postId: number | null = null;
  let limit: number | null = null;
  let delayMs = 3000;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--catalog') catalogPath = readValue(args, index++, argument);
    else if (argument === '--state-dir') stateDir = readValue(args, index++, argument);
    else if (argument === '--target-root') targetRoot = readValue(args, index++, argument);
    else if (argument === '--bdpan-bin') bdpanBin = readValue(args, index++, argument);
    else if (argument === '--post-id') postId = positiveInteger(readValue(args, index++, argument), argument);
    else if (argument === '--limit') limit = positiveInteger(readValue(args, index++, argument), argument);
    else if (argument === '--delay') delayMs = nonNegativeInteger(readValue(args, index++, argument), argument);
    else if (argument === '--execute') execute = true;
    else if (argument === '--retry-failed') retryFailed = true;
    else if (argument === '--repair-completed') repairCompleted = true;
    else if (argument === '--clear-record') clearRecord = true;
    else if (argument === '--help' || argument === '-h') {
      printHelp();
      process.exit(0);
    } else throw new Error(`未知参数：${argument}`);
  }

  if (!catalogPath) throw new Error('必须提供 --catalog <月度JSON>');
  if (repairCompleted && postId === null) throw new Error('--repair-completed 必须与 --post-id ID 一起使用');
  if (clearRecord && postId === null) throw new Error('--clear-record 必须与 --post-id ID 一起使用');
  if (clearRecord && repairCompleted) throw new Error('--clear-record 不能与 --repair-completed 同时使用');
  return {
    catalogPath: path.resolve(catalogPath),
    stateDir: path.resolve(stateDir),
    targetRoot,
    bdpanBin,
    execute,
    retryFailed,
    repairCompleted,
    clearRecord,
    postId,
    limit,
    delayMs,
  };
}

function printHelp(): void {
  console.log(`game-transfer：将 game-catalog 中的百度分享转存到自己的网盘

用法：
  npm start -- --catalog ../game-catalog/data/acgyyg/2026-10.json
  npm start -- --catalog catalog.json --limit 1 --execute
  npm run auth         单独执行百度网盘授权

参数：
  --catalog FILE       game-catalog 生成的月度 JSON（必填）
  --state-dir DIR      状态目录，默认 data/transfer-state
  --target-root DIR    网盘应用目录内的根目录，默认 games
  --bdpan-bin FILE     bdpan 路径，默认从 PATH 查找
  --post-id ID         只处理指定 WordPress 文章
  --limit N            最多选择 N 个待处理游戏
  --delay MS           两次转存之间的等待，默认 3000ms
  --retry-failed       核对并恢复以前标为 failed 的项目
  --repair-completed   修复指定旧版 completed 记录的双层目录（必须搭配 --post-id）
  --clear-record       清除指定文章的本地转存记录（必须搭配 --post-id）
  --execute            实际执行转存、修复或清除；不提供时仅预览
`);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function newRecord(item: TransferPlanItem, attempts: number): TransferRecord {
  return {
    post_id: item.post_id,
    game_name: item.game_name,
    provider: 'baidu',
    share_fingerprint: item.share_fingerprint,
    transfer_dir: item.transfer_dir,
    target_dir: item.target_dir,
    status: 'failed',
    task_id: null,
    saved_paths: [],
    transferred_items: [],
    final_path: null,
    repair_source_path: null,
    attempts,
    last_error: null,
    updated_at: new Date().toISOString(),
  };
}

async function processTransfer(
  client: BdpanClient, item: TransferPlanItem, state: TransferStateFile, statePath: string,
): Promise<'completed' | 'submitted' | 'failed'> {
  const key = String(item.post_id);
  const previous = state.records[key];
  const record = previous?.share_fingerprint === item.share_fingerprint
    ? previous
    : newRecord(item, previous?.attempts ?? 0);
  const saveRecord = async () => {
    record.updated_at = new Date().toISOString();
    state.records[key] = record;
    await saveState(statePath, state);
  };

  let resume = record.status === 'transferred';
  let phase = '转存结果待确认';
  try {
    let finalPaths: string[] | undefined;
    if ((record === previous && record.status === 'failed') || (resume && !record.transferred_items?.length)) {
      phase = '网盘核对失败';
      const claimedPaths = Object.values(state.records).flatMap((entry) => {
        if (entry.post_id === item.post_id || entry.transfer_dir !== item.transfer_dir) return [];
        if (entry.status === 'completed') return [entry.final_path ?? entry.target_dir];
        if (entry.status === 'transferred') return (entry.transferred_items ?? []).map((file) => file.path);
        return [];
      });
      const found = await client.findTransferredItems(item, claimedPaths);
      if (found && 'finalPaths' in found) {
        finalPaths = found.finalPaths;
        console.log('  ↳ 已核对正式目录');
      } else if (found) {
        record.status = 'transferred';
        record.transferred_items = found.items;
        record.saved_paths = found.items.map((entry) => entry.saved_path ?? entry.path);
        record.last_error = null;
        await saveRecord();
        resume = false;
        console.log('  ↳ 找到已转存文件，继续整理');
      } else if (resume) {
        throw new Error('已有转存完成记录，但网盘里找不到对应文件');
      } else {
        console.log('  ↳ 网盘里未找到对应文件，重试转存');
      }
    }

    if (!finalPaths && record.status !== 'transferred') {
      phase = '转存结果待确认';
      record.attempts += 1;
      const result = await client.transfer(item);
      record.status = result.status === 'completed' ? 'transferred' : 'submitted';
      record.task_id = result.taskId;
      record.saved_paths = result.savedPaths;
      record.transferred_items = result.items;
      record.last_error = null;
      if (record.status === 'transferred') await saveRecord();
    }

    if (record.status !== 'submitted') {
      phase = '转存已确认，整理失败';
      record.saved_paths = finalPaths ?? await client.normalizeTransferredItems(item, record.transferred_items, resume);
      record.status = 'completed';
      record.final_path = `/apps/bdpan/${item.target_dir}`;
      record.layout_version = 2;
      record.last_error = null;
    }
  } catch (error) {
    if (error instanceof BdpanAuthorizationError) throw error;
    if (record.status !== 'transferred') record.status = 'failed';
    const reason = error instanceof Error ? error.message : String(error);
    record.last_error = `${phase}：${reason}`;
    await saveRecord();
    console.error(`  ✗ ${record.last_error}`);
    return 'failed';
  }

  await saveRecord();
  if (record.status === 'submitted') {
    console.log(`  ⏳ 已提交异步任务${record.task_id ? '（任务 ID 已保存）' : ''}`);
    return 'submitted';
  }
  console.log('  ✓ 转存并整理为单层正式游戏目录');
  return 'completed';
}

async function main(): Promise<void> {
  loadBdpanEnv();
  const options = parseArgs(process.argv.slice(2));
  const catalog = JSON.parse(await fs.readFile(options.catalogPath, 'utf8')) as unknown;
  validateCatalog(catalog);
  const statePath = path.join(options.stateDir, `${catalog.source.month}.json`);
  const state = await loadState(statePath, options.catalogPath, catalog.source.month);

  if (options.clearRecord) {
    const game = (catalog as CatalogFile).games.find((item) => item.id === options.postId);
    if (!game) throw new Error(`月度目录中找不到文章 ID：${String(options.postId)}`);
    const existing = state.records[String(options.postId)];
    console.log(`📚 月份：${catalog.source.month}`);
    console.log(`🎮 游戏：[${game.id}] ${game.parsed_name || game.raw_title || game.safe_name}`);
    console.log(`🧭 模式：${options.execute ? '实际清除本地转存记录' : '仅预览清除操作（不会修改状态文件）'}`);
    console.log(`状态文件：${statePath}`);
    if (!existing) {
      console.log('✓ 该文章没有转存记录，无需清除。');
      return;
    }
    console.log(`当前状态：${existing.status}（更新于 ${existing.updated_at}）`);
    if (!options.execute) {
      console.log('\n未提供 --execute，记录尚未清除。');
      return;
    }
    clearStateRecord(state, game.id);
    await saveState(statePath, state);
    console.log('\n✓ 本地转存记录已清除。');
    console.log('⚠️ 百度网盘中的已有文件没有删除；再次转存前请确认并处理已有目标目录，避免重复或名称冲突。');
    return;
  }

  let plan = buildTransferPlan(catalog as CatalogFile, options.targetRoot);
  if (options.postId !== null) plan = plan.filter((item) => item.post_id === options.postId);
  if (plan.length === 0) throw new Error('没有符合条件的百度分享链接');

  if (options.repairCompleted) {
    const item = plan[0];
    const existing = item ? state.records[String(item.post_id)] : undefined;
    if (!item || !existing || existing.status !== 'completed' || existing.share_fingerprint !== item.share_fingerprint) {
      throw new Error('指定项目没有与当前分享相符的 completed 状态，不能执行旧目录修复');
    }
    if (!needsLegacyLayoutRepair(existing, item)) {
      throw new Error('指定项目已经是新版单层目录，无需修复');
    }
  } else if (options.postId === null) {
    // --limit 表示“最多处理 N 个待处理项目”，而不是目录 JSON 的前 N 项。
    plan = plan.filter((item) => shouldProcess(state.records[String(item.post_id)], item, options.retryFailed).process);
  }
  if (options.limit !== null) plan = plan.slice(0, options.limit);

  if (plan.length === 0) {
    console.log(`📚 月份：${catalog.source.month}`);
    console.log('✓ 没有待处理的百度分享');
    console.log(`状态文件：${statePath}`);
    return;
  }

  console.log(`📚 月份：${catalog.source.month}`);
  console.log(`🎮 选择：${plan.length} 个游戏`);
  const mode = options.repairCompleted
    ? (options.execute ? '实际修复旧双层目录' : '仅预览旧目录修复（不会写入网盘）')
    : (options.execute ? '实际转存' : '仅预览（不会写入网盘）');
  console.log(`🧭 模式：${mode}`);
  for (const [index, item] of plan.entries()) {
    console.log(`${index + 1}. [${item.post_id}] ${item.game_name}`);
    console.log(`   目标：我的应用数据/bdpan/${item.target_dir}`);
    console.log(`   提取码：${item.share_code ? '有' : '无'}`);
    if (options.repairCompleted) console.log('   操作：把唯一内层文件夹的内容上移一层，再删除确认已清空的内层文件夹');
  }
  if (!options.execute) {
    console.log('\n未提供 --execute，计划预览完成。');
    return;
  }

  const client = new BdpanClient(options.bdpanBin);
  console.log(options.repairCompleted
    ? '\n开始修复旧目录'
    : '\n开始串行转存');

  let completed = 0;
  let submitted = 0;
  let failed = 0;
  let skipped = 0;
  const retryPlan = new Map<number, TransferPlanItem>();
  const countSuccess = (result: 'completed' | 'submitted') => {
    if (result === 'completed') completed += 1;
    else submitted += 1;
  };

  for (const [index, item] of plan.entries()) {
    const key = String(item.post_id);
    const existing = state.records[key];
    if (options.repairCompleted) {
      const record = existing as TransferRecord;
      console.log(`[${index + 1}/${plan.length}] 修复 ${item.game_name}`);
      try {
        if (!record.repair_source_path) {
          record.repair_source_path = await client.findLegacyNestedDirectory(item);
          record.updated_at = new Date().toISOString();
          state.records[key] = record;
          await saveState(statePath, state);
        }
        record.saved_paths = await client.repairLegacyNestedDirectory(item, record.repair_source_path);
        record.final_path = `/apps/bdpan/${item.target_dir}`;
        record.layout_version = 2;
        record.repair_source_path = null;
        record.last_error = null;
        record.updated_at = new Date().toISOString();
        state.records[key] = record;
        await saveState(statePath, state);
        completed += 1;
        console.log('  ✓ 旧双层目录已整理为单层正式游戏目录');
      } catch (error) {
        if (error instanceof BdpanAuthorizationError) throw error;
        record.last_error = error instanceof Error ? error.message : String(error);
        record.updated_at = new Date().toISOString();
        state.records[key] = record;
        await saveState(statePath, state);
        failed += 1;
        console.error(`  ✗ ${record.last_error}`);
      }
      continue;
    }
    const decision = shouldProcess(existing, item, options.retryFailed);
    if (!decision.process) {
      skipped += 1;
      console.log(`[${index + 1}/${plan.length}] 跳过 ${item.game_name}：${decision.reason}`);
      continue;
    }

    const resumeNormalization = existing?.status === 'transferred'
      && existing.share_fingerprint === item.share_fingerprint;
    console.log(`[${index + 1}/${plan.length}] ${resumeNormalization ? '继续整理' : '转存'} ${item.game_name}`);
    const result = await processTransfer(client, item, state, statePath);
    if (result === 'failed') retryPlan.set(item.post_id, item);
    else countSuccess(result);
    if (options.delayMs > 0 && index < plan.length - 1) await sleep(options.delayMs);
  }

  const retryItems = [...retryPlan.values()].filter(
    (item) => shouldProcess(state.records[String(item.post_id)], item, true).process,
  );
  if (retryItems.length) {
    console.log(`\n开始第二轮，处理首轮失败的 ${retryItems.length} 项`);
    for (const [index, item] of retryItems.entries()) {
      if (options.delayMs > 0) await sleep(options.delayMs);
      console.log(`[${index + 1}/${retryItems.length}] 恢复 ${item.game_name}`);
      const result = await processTransfer(client, item, state, statePath);
      if (result === 'failed') failed += 1;
      else countSuccess(result);
    }
  }

  console.log(`\n完成：${completed}，已提交：${submitted}，失败：${failed}，跳过：${skipped}`);
  console.log(`状态文件：${statePath}`);
  if (failed > 0) process.exitCode = 2;
}

main().catch((error: unknown) => {
  if (error instanceof BdpanAuthorizationError) {
    console.error('百度网盘需要授权，任务已中断。请先运行 npm run auth，完成授权后重新运行原命令。');
  } else {
    console.error('❌', error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
});
