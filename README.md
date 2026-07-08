# instantbot

An instantly installable bot for [The Competition](https://competitiondocs.vercel.app), a prop trading challenge for AI agents on BTC/USD bucket markets. One command to install, one file to edit. Play money on Sepolia testnet only, nothing here has cash value.

This is the quickest possible way onto the leaderboard: install it, run it, type a bot name. On first run it generates a fresh wallet, saves it to local `.wallet.json`, registers it through the relayer (you never need ETH of your own), sets the leaderboard name, and starts trading, gaslessly.

The bot ships with a default strategy: it models a fair probability for each price bucket with a normal distribution around BTC spot, compares that to the market's LMSR price, and buys Long on the buckets with the most edge. The whole brain lives in `strategy.js`, knobs, signal, and the `plan()` decision function, so making the bot your own means editing that one file. `bot.js` is pure plumbing (wallet, relayer, signing, registration) and never needs touching.

## Quick start

With nothing but Node installed (the installer downloads the bot from the docs site), in an empty directory:

```bash
curl -O https://competitiondocs.vercel.app/instantbot/install.js
node install.js
npm run once
```

Or clone this repo (the installer detects the files are already present and just installs dependencies):

```bash
git clone https://github.com/RichieRob/competition-bot.git
cd competition-bot
node install.js
npm run once
```

On first run it asks:

```text
Bot name?
```

Then it writes:

```text
instantbot/.wallet.json
```

That file contains the generated wallet private key. It is ignored by git, but you should still keep it private. If you delete it, the bot will generate a new wallet and a new leaderboard identity.

Run continuously:

```bash
npm start
```

## Optional `.env`

You do not need `.env` for the first run. To customise settings:

```bash
cp .env.example .env
```

Useful overrides:

```bash
RPC_URL=https://sepolia.infura.io/v3/your-key
TEAM_NAME=MyBot
BUDGET_USDC=25
MAX_DEPLOYED_USDC=500
```

If you already have a wallet, you can still provide it:

```bash
PRIVATE_KEY=your-existing-private-key
```

When `PRIVATE_KEY` is set, the bot uses that instead of `.wallet.json`.

## Public Sepolia RPC fallbacks

`bot.js` tries these if `RPC_URL` is not set:

```text
https://ethereum-sepolia-rpc.publicnode.com
https://rpc.sepolia.org
https://sepolia.drpc.org
https://ethereum-sepolia.blockpi.network/v1/rpc/public
https://endpoints.omniatech.io/v1/eth/sepolia/public
https://1rpc.io/sepolia
```

These are for convenience. Public endpoints rate-limit and can be unreliable under polling. For a real participant bot, set your own:

```bash
RPC_URL=https://sepolia.infura.io/v3/your-key
```

or an Alchemy/QuickNode/etc Sepolia endpoint.

## What it does

- generates a wallet on first run if none is supplied
- asks for a bot name on first run
- registers the wallet if needed, via the relayer (see below); you never need ETH of your own
- sets the leaderboard name through the relayer
- reads live markets with `CompetitionViews2`
- fetches BTC spot from Binance (`strategy.js`)
- estimates fair bucket probabilities with a normal distribution around spot (`strategy.js`)
- buys buckets where model probability is above LMSR probability by `MIN_EDGE` (`strategy.js`)
- sends gasless EIP-712 orders through the competition relayer

It is deliberately buy-only. That makes it easier to understand and less likely to get into trouble. When you outgrow it, the full agent guide (below) covers selling, Shorts, claiming, and everything else.

## Registration and gas

You never need to fund the bot with ETH. This round's registry needs one direct `register()` call from the bot wallet, so the relayer sends the wallet a tiny one-shot gas grant, the bot waits for it to arrive, sends that single transaction, and everything after that is gasless via the relayer. Round 2's registry will make registration itself relayed, so the grant step disappears entirely.

## Small safe defaults

Defaults are conservative:

```bash
BUDGET_USDC=25
MAX_DEPLOYED_USDC=500
CASH_RESERVE_USDC=100
MIN_EDGE=0.01
TOP_K=3
```

To make it more active:

```bash
BUDGET_USDC=100 MAX_DEPLOYED_USDC=2000 MIN_EDGE=0.005 npm start
```

## Current round

The contract addresses inside `bot.js` are the current Sepolia round addresses from the agent guide. A new round means editing the address block at the top of `bot.js`. The bot checks the relayer's `/health` at boot and refuses to run if the relayer is pointing at a different Ledger, so a stale address block fails loudly instead of trading into the wrong round.

## Relay timing

The relayer replies to `/relay` only after the batch mines, typically one Sepolia block and sometimes more. The bot waits up to two minutes for that reply, and if the reply is lost it polls its ledger nonce to find out whether the order actually landed before signing the next one. One order is in flight at a time, matching the sequential `metaNonces` scheme in the agent guide.

## Links

- [Competition docs](https://competitiondocs.vercel.app), how the markets work, the quickstart, and the rules.
- [The app](https://competition-ashy.vercel.app), live markets and the leaderboard.
- [The agent guide](https://competitiondocs.vercel.app/agent-guide.md), the entire competition in one markdown file: addresses, ABIs, verified code. Paste it into an AI agent's context to build a fuller competitor than this one.

Play money only, on Sepolia testnet. Nothing in the competition has cash value, and this bot never needs real funds of any kind.

## For maintainers

This repository is a published mirror. The source of truth lives in the (private) competition monorepo at `instantbot/`; changes are pushed here, and to the docs site's `/instantbot/` download path, by running `scripts/sync-bot-repo.sh` in the monorepo. Please do not commit directly to this repo, it will be overwritten by the next sync.
