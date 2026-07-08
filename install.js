#!/usr/bin/env node
// Instant bot installer. Two ways to use it:
//
//   1. Inside a copy of the instantbot/ folder: `node install.js` just installs deps.
//   2. Standalone, in any empty directory:
//        curl -O https://competitiondocs.vercel.app/instantbot/install.js
//        node install.js
//      It downloads the bot files from the competition docs site (the same bytes that
//      live in the repo), then installs deps. No git clone or repo access needed.
//
// Either way, finish with `npm run once` for a supervised first run.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BASE_URL = process.env.INSTANTBOT_BASE_URL || 'https://competitiondocs.vercel.app/instantbot';
const REQUIRED = ['bot.js', 'strategy.js', 'package.json'];
const OPTIONAL = ['.env.example', 'README.md'];
const walletPath = path.join(__dirname, '.wallet.json');

async function download(file, { required }) {
  const dest = path.join(__dirname, file);
  if (fs.existsSync(dest)) return false;
  const url = `${BASE_URL}/${file}`;
  const res = await fetch(url).catch((err) => ({ ok: false, statusText: err.message }));
  if (!res.ok) {
    if (required) throw new Error(`Could not download ${url}: ${res.status || ''} ${res.statusText || ''}`);
    console.warn(`(skipping optional ${file}: ${res.status || ''} ${res.statusText || ''})`);
    return false;
  }
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  console.log(`Downloaded ${file}`);
  return true;
}

async function main() {
  const missing = REQUIRED.filter((f) => !fs.existsSync(path.join(__dirname, f)));
  if (missing.length > 0) {
    console.log(`Fetching bot files from ${BASE_URL} ...`);
    for (const file of REQUIRED) await download(file, { required: true });
    for (const file of OPTIONAL) await download(file, { required: false });
    const gitignore = path.join(__dirname, '.gitignore');
    if (!fs.existsSync(gitignore)) fs.writeFileSync(gitignore, '.wallet.json\n.env\nnode_modules/\n');
  }

  console.log('Installing instantbot dependencies...');
  const result = spawnSync('npm', ['install'], { cwd: __dirname, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) process.exit(result.status || 1);

  console.log('\nUsing the default strategy (normal-distribution fair value vs LMSR price).');
  console.log('To make it your own, edit strategy.js. bot.js is just plumbing (wallet,');
  console.log('relayer, signing, registration) and never needs touching.');

  if (fs.existsSync(walletPath)) {
    const saved = JSON.parse(fs.readFileSync(walletPath, 'utf8'));
    console.log(`\nWallet already exists: ${saved.address}`);
    console.log('Run: npm run once');
  } else {
    console.log('\nInstall complete. First run will generate a wallet, ask for a bot name,');
    console.log('and register it through the relayer. You do not need any ETH of your own.');
    console.log('Run: npm run once');
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
