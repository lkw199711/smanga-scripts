import process from 'node:process';
import { createInterface } from 'node:readline';
import { BdpanAuthorizationError, BdpanClient, loadBdpanEnv } from './bdpan.js';

async function confirmAuthorization(message: string): Promise<boolean> {
  const notice = message.split(/\r?\n/u).filter((line) => !line.includes('--auth-confirmed')).join('\n');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    console.error(notice);
    terminal.setPrompt('明确同意授权请输入 y，按回车或输入其他内容取消 [y/N] ');
    terminal.prompt();
    for await (const answer of terminal) {
      return /^y(?:es)?$/iu.test(answer.trim());
    }
    return false;
  } finally {
    terminal.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(process.argv[2] === '--' ? 3 : 2);
  const usage = 'npm run auth [-- --bdpan-bin FILE]';
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    return;
  }
  if (args.length > 0 && (args.length !== 2 || args[0] !== '--bdpan-bin' || !args[1] || args[1].startsWith('--'))) {
    throw new Error('用法 ' + usage);
  }

  loadBdpanEnv();
  const client = new BdpanClient(args[1] || process.env.BDPAN_BIN || 'bdpan');
  try {
    await client.login();
  } catch (error) {
    if (!(error instanceof BdpanAuthorizationError) || error.status !== 'confirmation_required') throw error;
    if (!await confirmAuthorization(error.message)) {
      console.log('已取消百度网盘授权。');
      return;
    }
    await client.login(true);
  }
  console.log('百度网盘授权已就绪。可以重新运行转存命令。');
}

main().catch((error: unknown) => {
  if (error instanceof BdpanAuthorizationError && error.status === 'authorization_required' && error.authUrl) {
    console.log(error.message);
    if (!error.message.includes(error.authUrl)) console.log(error.authUrl);
    console.log('请在浏览器完成授权。页面显示授权成功后，重新运行原转存命令。');
    return;
  }
  console.error('百度网盘授权失败。', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
